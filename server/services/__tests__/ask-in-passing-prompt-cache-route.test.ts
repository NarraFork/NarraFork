/**
 * The ask-in-passing route pins the prompt cache key an aside sends to the key its
 * source's requests were cached under (see ask-in-passing-prompt-cache.test.ts for what
 * the providers do with it). The aside keeps its own upstream session.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import { narratorMessageRefs, narratorMessages, narrators, users } from "../../db/schema";
import { AppError } from "../../lib/errors";
import {
	askInPassingStickySessionSeed,
	codexLineageFromTraits,
	promptCacheKeyFromTraits,
	withCodexLineageTrait,
} from "../../lib/narrator-utils";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
afterAll(() => fixture.close());
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite, activeDatabaseBackend: "sqlite" }));
// The question is sent to the aside; this test only looks at the aside it creates.
const sent: string[] = [];
const realSession = { ...(await import("../narrator-session")) };
mock.module("../narrator-session", () => ({
	...realSession,
	sendHumanMessage: async (narratorId: string) => {
		sent.push(narratorId);
	},
}));
const { narratorService } = await import("../narrator-service");
const { narratorRoutes } = await import("../../routes/narrators");
const now = new Date().toISOString();

function app() {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: "owner", role: "user", iat: 0, exp: 2_147_483_647 });
		await next();
	});
	app.onError(
		(error) =>
			new Response(JSON.stringify({ error: error.message }), {
				status: error instanceof AppError ? error.statusCode : 500,
				headers: { "Content-Type": "application/json" },
			}),
	);
	app.route("/narrators", narratorRoutes);
	return app;
}
async function post(path: string, body: unknown) {
	const response = await app().request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const json = await response.json();
	if (response.status !== 201)
		throw new Error(`${path}: ${response.status} ${JSON.stringify(json)}`);
	return json;
}
/** Ask a question in passing about `messageId` in `narratorId`; returns the aside's row. */
async function ask(narratorId: string, messageId = "message") {
	const { messageId: pendingMessageId } = await post(
		`/narrators/${narratorId}/ask-in-passing/start`,
		{ sourceMessageId: messageId },
	);
	const response = await post(`/narrators/${narratorId}/ask-in-passing`, {
		question: "What does fusing mean here?",
		pendingMessageId,
	});
	const row = await db.query.narrators.findFirst({
		where: (table, { eq }) => eq(table.id, response.id),
	});
	if (!row) throw new Error("aside not created");
	return { row, response };
}
async function source(apiConversationId: string | null) {
	await db.insert(narrators).values({
		id: "source",
		traits: ["standalone"],
		ownerUserId: "owner",
		visibility: "private",
		writeAudience: "owner",
		model: "parent-model",
		apiConversationId,
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(narratorMessages).values({
		id: "message",
		narratorId: "source",
		role: "assistant",
		messageUuid: "source-uuid",
		contentJson: [{ type: "text", text: "Fixed it by fusing the two passes." }],
		createdAt: now,
	});
	await db
		.insert(narratorMessageRefs)
		.values({ id: "ref", narratorId: "source", messageId: "message", seq: 1 });
}

beforeEach(async () => {
	cleanDb(sqlite);
	sent.length = 0;
	await db.insert(users).values({
		id: "owner",
		username: "owner",
		passwordHash: "fixture",
		role: "user",
		createdAt: now,
	});
});
afterEach(() => cleanDb(sqlite));
afterAll(() => {
	mock.module("../narrator-session", () => realSession);
	mock.module("../../db", () => realDb);
});

describe("an aside borrows its source's prompt cache key", () => {
	test("the aside sends the source's key but keeps its own upstream session", async () => {
		await source("host-conversation");
		const { row, response } = await ask("source");

		expect(promptCacheKeyFromTraits(row.traits)).toBe("host-conversation");
		expect(codexLineageFromTraits(row.traits)).toEqual({
			kind: "side",
			sessionId: "host-conversation",
			forkedFromThreadId: "host-conversation",
		});
		expect(row.apiConversationId).toBeNull();
		expect(row.isAskInPassing).toBe(true);
		expect(sent).toEqual([row.id]);
		// Internal bookkeeping: never sent to a client.
		expect(JSON.stringify(response)).not.toContain("prompt-cache-key:");
		expect(JSON.stringify(response)).not.toContain("codex-lineage:");
	});

	test("an aside asked from an aside uses the host's key, not the first aside's session", async () => {
		await source("host-conversation");
		const { row: first } = await ask("source");
		// The first aside has since sent its own request under its own session.
		await db
			.update(narrators)
			.set({ apiConversationId: "first-aside-session" })
			.where(eq(narrators.id, first.id));
		const { row: second } = await ask(first.id);

		expect(promptCacheKeyFromTraits(second.traits)).toBe("host-conversation");
		expect(codexLineageFromTraits(second.traits)).toEqual({
			kind: "side",
			sessionId: "host-conversation",
			forkedFromThreadId: "first-aside-session",
		});
		// Both asides start from the host narrator's account, not from each other's.
		expect(askInPassingStickySessionSeed(first)).toBe("source");
		expect(askInPassingStickySessionSeed(second)).toBe("source");
	});

	test("an aside from a subagent keeps generic and Codex cache ancestry separate", async () => {
		await source("child-thread");
		await db.insert(narrators).values({
			id: "main",
			traits: ["standalone"],
			ownerUserId: "owner",
			visibility: "private",
			writeAudience: "owner",
			createdAt: now,
			updatedAt: now,
		});
		await db
			.update(narrators)
			.set({
				type: "subagent",
				variant: "subagent:worker",
				subagentType: "worker",
				parentNarratorId: "main",
				aclRootNarratorId: "main",
				policySourceNarratorId: "main",
				runtimeRegistrationJson: delegationRegistration("main", "worker"),
				traits: withCodexLineageTrait(["standalone"], {
					kind: "subagent",
					sessionId: "codex-root",
					parentThreadId: "parent-thread",
				}),
			})
			.where(eq(narrators.id, "source"));
		const { row } = await ask("source");

		expect(row).toMatchObject({
			type: "primary",
			isAskInPassing: true,
			askInPassingGroupId: "source",
			permissionMode: "readOnly",
			parentNarratorId: "source",
		});
		expect(promptCacheKeyFromTraits(row.traits)).toBe("child-thread");
		expect(codexLineageFromTraits(row.traits)).toEqual({
			kind: "side",
			sessionId: "codex-root",
			forkedFromThreadId: "child-thread",
		});
	});

	test("a source that has sent nothing yet has no cache to share", async () => {
		await source(null);
		const { row } = await ask("source");

		expect(promptCacheKeyFromTraits(row.traits)).toBeUndefined();
		expect(codexLineageFromTraits(row.traits)).toEqual({ kind: "side" });
	});

	test("an ordinary fork of an aside is its own conversation again", async () => {
		await source("host-conversation");
		const { row: aside } = await ask("source");
		const fork = await narratorService.forkNarrator(aside.id, null, { inheritMode: "full" });

		expect(promptCacheKeyFromTraits(fork.traits)).toBeUndefined();
		expect(codexLineageFromTraits(fork.traits)).toBeUndefined();
		expect(askInPassingStickySessionSeed(fork)).toBeUndefined();
	});

	test("promoting an aside clears its borrowed cache and side lineage", async () => {
		await source("host-conversation");
		const { row: aside } = await ask("source");
		const response = await app().request(`/narrators/${aside.id}/promote`, { method: "POST" });
		expect(response.status).toBe(200);
		const promoted = await db.query.narrators.findFirst({
			where: (table, { eq }) => eq(table.id, aside.id),
		});

		expect(promoted?.isAskInPassing).toBe(false);
		expect(promptCacheKeyFromTraits(promoted?.traits)).toBeUndefined();
		expect(codexLineageFromTraits(promoted?.traits)).toBeUndefined();
		expect(JSON.stringify(await response.json())).not.toContain("codex-lineage:");
	});
});
