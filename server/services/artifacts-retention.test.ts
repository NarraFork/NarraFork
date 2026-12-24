import { beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { db } from "@server/db";
import {
	artifactChunks,
	artifacts,
	artifactShares,
	narratorMessageRefs,
	narratorMessages,
	narratorQuestions,
	narrators,
	users,
} from "@server/db/schema";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import { eq } from "drizzle-orm";
import { insertToolCalls } from "../../tests/tool-output";
import { createArtifactHandoff } from "./artifacts-handoff";
import { sweepExpiredArtifacts } from "./artifacts-retention";
import { reclaimArtifactOrphans } from "./artifacts-store";
import { canvasResourceKey } from "./gen-ui/canvas-identity";

const day = 86_400_000;
const createdAt = new Date(Date.now() - 60 * day).toISOString();
const owner = { userId: "retention-owner", isAdmin: false };
const rootId = "retention-root";
const narratorId = "retention-child";
const messageId = "retention-message";

beforeAll(() => {
	for (const id of [owner.userId, "recipient"]) {
		db.insert(users).values({ id, username: id, passwordHash: "x", createdAt }).run();
	}
	const session = { ownerUserId: owner.userId, createdAt, updatedAt: createdAt };
	db.insert(narrators)
		.values([
			{ ...session, id: rootId },
			{ ...session, id: narratorId, type: "subagent", aclRootNarratorId: rootId },
		])
		.run();
	db.insert(narratorMessages)
		.values({ id: messageId, narratorId, role: "assistant", contentJson: [], createdAt })
		.run();
	db.insert(narratorMessageRefs).values({ id: "ref", narratorId, messageId, seq: 1 }).run();
});
beforeEach(() => {
	db.delete(narratorQuestions).run();
	db.delete(artifacts).run();
});
function put(id: string, patch: Partial<typeof artifacts.$inferInsert> = {}) {
	db.insert(artifacts)
		.values({
			id,
			rootId,
			narratorId,
			creatorId: owner.userId,
			title: id,
			description: "",
			format: "canvas",
			toolCallId: `show-${id}`,
			resourceKey: `key-${id}`,
			revision: "current",
			usage: "temporary",
			createdAt,
			updatedAt: createdAt,
			...patch,
		})
		.run();
}
function kept() {
	return db
		.select({ id: artifacts.id })
		.from(artifacts)
		.orderBy(artifacts.id)
		.all()
		.map((row) => row.id);
}
function share(artifactId: string, internal = false) {
	db.insert(artifactShares)
		.values({
			id: `share-${artifactId}`,
			artifactId,
			createdBy: owner.userId,
			createdAt,
			...(internal ? { recipientId: "recipient", revision: "older" } : { tokenHash: "hash" }),
		})
		.run();
}
function tool(id: string, outputJson?: unknown) {
	insertToolCalls(db, {
		id,
		toolUseId: `use-${id}`,
		narratorId,
		messageId,
		toolName: "GenUI",
		status: "success",
		createdAt,
		outputJson,
	});
}
function ask(id: string, canvasId: string | null, canvasToolCallId: string) {
	tool(id);
	db.insert(narratorQuestions)
		.values({
			id,
			narratorId,
			toolCallId: id,
			toolUseId: `use-${id}`,
			origin: "input_request",
			canvasId,
			canvasToolCallId,
			questionsJson: {},
			createdAt,
		})
		.run();
}

test("only temporary metadata inactive for 30 days expires; chunks are reclaimed separately", async () => {
	put("fresh", { updatedAt: new Date(Date.now() - 29 * day).toISOString() });
	put("permanent", { usage: "long_term" });
	put("expired", { updatedAt: new Date(Date.now() - 30 * day).toISOString() });
	put("detached-file", { format: "document", rootId: null, narratorId: null, toolCallId: null });
	db.insert(artifactChunks)
		.values({
			artifactId: "expired",
			revision: "current",
			kind: "content",
			part: 0,
			data: "dGVzdA==",
			createdAt,
		})
		.run();
	expect(await sweepExpiredArtifacts()).toBe(2);
	expect(kept()).toEqual(["fresh", "permanent"]);
	expect(db.select().from(artifactChunks).get()).toBeDefined();
	await reclaimArtifactOrphans();
	expect(db.select().from(artifactChunks).get()).toBeUndefined();
});

test("public, internal fixed, open canvas and pre-ID bindings pin until released", async () => {
	for (const id of ["public", "internal", "modern", "legacy"]) put(id);
	share("public");
	share("internal", true);
	ask("modern-request", "modern", "earlier-show");
	ask("legacy-request", null, "show-legacy");
	expect(await sweepExpiredArtifacts()).toBe(0);
	expect(kept()).toEqual(["internal", "legacy", "modern", "public"]);
	db.delete(artifactShares).run();
	db.update(narratorQuestions).set({ status: "answered" }).run();
	expect(await sweepExpiredArtifacts()).toBe(4);
});

function reshow(id: string, toolCallId: string) {
	const ref: GenUiFileReference = {
		version: 1,
		title: "Example",
		entry: "App.tsx",
		cwd: "/workspace",
		directory: "/workspace/view",
		deviceId: "local",
		workspaceKey: "workspace",
		toolCallId,
		toolUseId: `use-${toolCallId}`,
	};
	tool(toolCallId, { _metadata: { genUiShow: { version: 1 }, genUi: ref } });
	put(id, { resourceKey: canvasResourceKey(rootId, ref) });
}

test("pre-ID request still pins the same directory after a re-show, not the whole tree", async () => {
	reshow("reshown", "first");
	ask("old-request", null, "first");
	put("unrelated");
	expect(await sweepExpiredArtifacts()).toBe(1);
	expect(kept()).toEqual(["reshown"]);
	db.update(narratorQuestions).set({ status: "withdrawn" }).run();
	expect(await sweepExpiredArtifacts()).toBe(1);
});

test("reopening a legacy request during the receipt lookup invalidates the deletion", async () => {
	reshow("reopened", "original");
	ask("reverted", null, "original");
	db.update(narratorQuestions).set({ status: "answered" }).run();
	ask("other-request", null, "other-show");
	const requests = await import("./gen-ui/input-request");
	const lookup = requests.legacyRequest;
	const race = spyOn(requests, "legacyRequest").mockImplementationOnce(async (...args) => {
		const result = await lookup(...args);
		db.update(narratorQuestions)
			.set({ status: "open" })
			.where(eq(narratorQuestions.id, "reverted"))
			.run();
		return result;
	});
	try {
		const count = await sweepExpiredArtifacts();
		expect(race).toHaveBeenCalledTimes(1);
		expect(count).toBe(0);
		expect(kept()).toEqual(["reopened"]);
	} finally {
		race.mockRestore();
	}
});

test("rechecks metadata and new pins including in-memory handoffs after worker selection", async () => {
	for (const id of ["edited", "saved", "shared", "question", "handoff", "unprotected"]) put(id);
	const transaction = db.transaction.bind(db);
	const race = spyOn(db, "transaction").mockImplementationOnce((fn, config) => {
		db.update(artifacts)
			.set({ updatedAt: new Date().toISOString() })
			.where(eq(artifacts.id, "edited"))
			.run();
		db.update(artifacts).set({ usage: "long_term" }).where(eq(artifacts.id, "saved")).run();
		share("shared");
		ask("new-request", "question", "first-show");
		createArtifactHandoff(owner, "handoff", rootId);
		return transaction(fn, config);
	});
	try {
		expect(await sweepExpiredArtifacts()).toBe(1);
		expect(kept()).toEqual(["edited", "handoff", "question", "saved", "shared"]);
	} finally {
		race.mockRestore();
	}
});

test("seeks past a fully protected page with equal timestamps and wraps for released pins", async () => {
	for (let i = 0; i < 16; i++) {
		put(`pin-${i}`);
		share(`pin-${i}`);
	}
	put("victim");
	expect(await sweepExpiredArtifacts()).toBe(0);
	expect(kept()).toContain("victim");
	db.delete(artifactShares).run();
	expect(await sweepExpiredArtifacts()).toBe(1);
	expect(kept()).not.toContain("victim");
	expect(await sweepExpiredArtifacts()).toBe(16);
	expect(await sweepExpiredArtifacts()).toBe(0);
});
