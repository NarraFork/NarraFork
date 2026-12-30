/**
 * Forking a subagent (`subagent-fork.ts`): an independent primary session holding the
 * subagent's conversation up to the chosen message, on its main session's terms.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { and, asc, eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	aclGrants,
	narratorBlacklistCmds,
	narratorBlacklistDirs,
	narratorMessageRefs,
	narratorMessages,
	narratorProjectLinks,
	narrators,
	narratorWhitelistCmds,
	projects,
	users,
} from "../../db/schema";
import { drainContextCharacterRefreshes } from "../../lib/context-characters";
import { hasRuntimePolicyTrait } from "../../lib/runtime-policy-trait";
import { isTopLevelMessage } from "../../lib/runtime-source";
import { compileDelegationPolicy } from "../agent-runtime/policy";
import { captureWorkerRejectionThrower, getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite, activeDatabaseBackend: "sqlite" }));

const { narratorService } = await import("../narrator-service");
const { canReadNarrator, canWriteNarrator } = await import("../narrator-acl");
const { resolveNarratorRuntimePolicy } = await import("../trait-layer-service");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");
const { drainNarratorPurge } = await import("../narrator-purge");

const now = "2026-12-29T00:00:00.000Z";
const TOOL_USE = "toolu_spawn";
const member = { userId: "member", isAdmin: false };

async function main(fields: Partial<typeof narrators.$inferInsert> = {}) {
	await db.insert(narrators).values({
		id: "main",
		title: "Main session",
		traits: ["standalone", "disabledTools:dangerous-tool"],
		ownerUserId: "owner",
		visibility: "private",
		writeAudience: "owner",
		model: "main-model",
		reasoningEffort: "high",
		permissionMode: "default",
		cwd: "/work/a",
		createdAt: now,
		updatedAt: now,
		...fields,
	});
	const { insertNarratorContextBlobsSync } = await import("../narrator-context-blobs");
	db.transaction((tx) =>
		insertNarratorContextBlobsSync(tx, "main", { systemPrompt: "Main custom prompt" }),
	);
}

/** A subagent as `Agent` creates it: ceiling, registration and the mount of its first message. */
async function subagent(
	template: "explore" | "worker" = "worker",
	options: { parent?: string; cwd?: string; mount?: string } = {},
) {
	const { parent = "main", cwd = "/work/a", mount = TOOL_USE } = options;
	const row = await narratorService.createSubagent({
		parentNarratorId: parent,
		subagentType: template,
		historyToolUseId: mount,
		title: `${template} errand`,
		cwd,
		systemPrompt: `You are the ${template} template.`,
		runtimePolicy: compileDelegationPolicy({ template }),
	});
	await db.update(narrators).set({ status: "idle" }).where(eq(narrators.id, row.id));
	return row.id;
}

/** The task it was sent (under the spawning call), then its own turns. */
async function converse(id: string, mount = TOOL_USE) {
	const rows = [
		{ role: "user" as const, text: "task", parentToolUseId: mount },
		{ role: "assistant" as const, text: "looking", parentToolUseId: null },
		{ role: "user" as const, text: "follow-up", parentToolUseId: null },
		{ role: "assistant" as const, text: "answer", parentToolUseId: null },
	];
	for (const [index, row] of rows.entries()) {
		const messageId = `${id}-m${index}`;
		await db.insert(narratorMessages).values({
			id: messageId,
			narratorId: id,
			role: row.role,
			parentToolUseId: row.parentToolUseId,
			messageUuid: `uuid-${messageId}`,
			contentJson: [{ type: "text", text: row.text }],
			contentText: row.text,
			createdAt: `2026-12-29T00:00:0${index}.000Z`,
		});
		await db
			.insert(narratorMessageRefs)
			.values({ id: `ref-${messageId}`, narratorId: id, messageId, seq: index + 1 });
	}
	return rows.map((_, index) => `${id}-m${index}`);
}

const refsOf = async (id: string) =>
	(
		await db
			.select({ messageId: narratorMessageRefs.messageId })
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.narratorId, id))
			.orderBy(asc(narratorMessageRefs.seq))
	).map((row) => row.messageId);

const text = (message: { contentJson: unknown }) =>
	(message.contentJson as { text?: string }[]).map((block) => block.text).join("");
/** The rows the page draws. */
const shown = async (id: string) =>
	(await narratorService.getPretextDocumentPage(id)).messages.map(text);
/** The rows a provider's history builder keeps: the session's own turns. */
const modelSees = async (id: string) => {
	const placement = await narratorService.ownTurnPlacement(id);
	return (await narratorService.getModelHistorySinceLastCompact(id))
		.filter((message) => isTopLevelMessage(message, placement))
		.map(text);
};

const project = (id: string, gitPath: string, visibility: "public" | "private" = "public") =>
	db.insert(projects).values({
		id,
		name: id,
		gitPath,
		ownerUserId: "owner",
		visibility,
		createdAt: now,
		updatedAt: now,
	});
const link = (narratorId: string, projectId: string, directory = `/work/${projectId}`) =>
	db.insert(narratorProjectLinks).values({
		narratorId,
		projectId,
		role: "primary",
		source: "cwd",
		deviceId: "local",
		directory,
		updatedAt: now,
	});
const share = (id: string) =>
	db.insert(aclGrants).values({
		id: `grant-${id}`,
		scopeType: "narrator",
		scopeId: id,
		principalType: "user",
		principalId: member.userId,
		capability: "write",
		createdAt: now,
	});

async function drain() {
	await drainContextCharacterRefreshes({ deadlineAt: Date.now() + 30_000 });
	await backgroundOccupancyStore.drain();
}
beforeEach(async () => {
	await drain();
	cleanDb(sqlite);
	for (const id of ["owner", "member"])
		await db
			.insert(users)
			.values({ id, username: id, passwordHash: "x", role: "user", createdAt: now });
});
afterEach(drain);
afterAll(async () => {
	await drain();
	mock.module("../../db", () => realDb);
	cleanDb(sqlite);
	await fixture.close();
});

describe("the conversation", () => {
	test("goes up to the chosen message, opening task included, and leaves the subagent alone", async () => {
		await main();
		const sub = await subagent();
		const messages = await converse(sub);
		const before = await narratorService.getById(sub);

		const fork = await narratorService.forkNarrator(sub, null, {
			inheritMode: "full",
			forkMessageId: messages[1],
		});

		expect(fork).toMatchObject({
			type: "primary",
			variant: "primary",
			parentNarratorId: sub,
			aclRootNarratorId: null,
			forkMessageId: messages[1],
			status: "idle",
		});
		expect(await refsOf(fork.id)).toEqual(messages.slice(0, 2));
		expect(await shown(fork.id)).toEqual(["task", "looking"]);
		expect(await modelSees(fork.id)).toEqual(["task", "looking"]);
		expect(await narratorService.getById(sub)).toEqual(before);
		expect(await refsOf(sub)).toEqual(messages);
	});

	test("a fork of the fork still holds the opening task", async () => {
		await main();
		const sub = await subagent();
		await converse(sub);
		const first = await narratorService.forkNarrator(sub, null, { inheritMode: "full" });
		const second = await narratorService.forkNarrator(first.id, null, { inheritMode: "full" });
		expect(await shown(second.id)).toEqual(["task", "looking", "follow-up", "answer"]);
		expect(await modelSees(second.id)).toEqual(["task", "looking", "follow-up", "answer"]);
	});

	test("selected messages can be forked", async () => {
		await main();
		const sub = await subagent();
		const messages = await converse(sub);
		const fork = await narratorService.forkFromMessages(sub, [messages[0], messages[3]]);
		expect(fork.type).toBe("primary");
		expect(fork.systemPrompt).toBe("Main custom prompt");
		expect(await shown(fork.id)).toEqual(["task", "answer"]);
	});

	test("a helper of a subagent can be forked", async () => {
		await main();
		const sub = await subagent();
		const helper = await subagent("worker", { parent: sub, mount: "toolu_nested" });
		await converse(helper, "toolu_nested");
		const fork = await narratorService.forkNarrator(helper, null, { inheritMode: "full" });
		expect(fork).toMatchObject({ ownerUserId: "owner", policySourceNarratorId: null });
		expect(await shown(fork.id)).toEqual(["task", "looking", "follow-up", "answer"]);
	});

	test("an archived subagent can be forked", async () => {
		await main();
		const sub = await subagent();
		await converse(sub);
		await db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, sub));
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "full" });
		expect(fork.status).toBe("idle");
		expect(await shown(fork.id)).toHaveLength(4);
	});

	test("deleting the main session keeps the fork and its history", async () => {
		await main();
		const sub = await subagent();
		await converse(sub);
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "full" });
		await narratorService.remove("main");
		await drainNarratorPurge();
		expect(await db.select({ id: narrators.id }).from(narrators)).toEqual([{ id: fork.id }]);
		expect((await narratorService.getById(fork.id)).parentNarratorId).toBeNull();
		expect(await shown(fork.id)).toEqual(["task", "looking", "follow-up", "answer"]);
	});
});

describe("whose settings it takes", () => {
	test("the main session's prompt and limits, not the template's", async () => {
		await main();
		const sub = await subagent("explore");
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });

		expect(fork.systemPrompt).toBe("Main custom prompt");
		expect(fork.traits).toEqual(["standalone", "disabledTools:dangerous-tool"]);
		expect(hasRuntimePolicyTrait(fork.traits)).toBe(false);
		expect(fork.runtimeRegistrationJson).toEqual({
			version: 1,
			historyPlacement: { toolUseId: TOOL_USE },
		});
		const policy = await resolveNarratorRuntimePolicy(fork.id);
		expect(policy.capabilities).toMatchObject({
			askUserQuestion: "sync-or-async",
			spawnAgent: true,
			planApproval: true,
		});
		// A session of its own starts nesting from the top again.
		expect(policy.delegationDepth).toBe(0);
	});

	test("the main session planning does not put the fork in plan mode", async () => {
		await main({ traits: ["standalone", "plan"], relaxedPlan: false });
		const sub = await subagent();
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });
		expect(fork.traits).toEqual(["standalone"]);
		expect(fork.permissionMode).toBe("readOnly");
	});

	test("a ceiling on the main session itself stays", async () => {
		const ceiling = compileDelegationPolicy({ template: "explore" });
		const { withRuntimePolicyTrait } = await import("../../lib/runtime-policy-trait");
		await main({ traits: withRuntimePolicyTrait(["standalone"], { ...ceiling, deny: [] }) });
		const sub = await subagent("worker");
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });
		expect((await resolveNarratorRuntimePolicy(fork.id)).tools.readOnly).toBe(true);
	});

	test.each([
		["worker", "bypassPermissions", "bypassPermissions"],
		["worker", "acceptEdits", "acceptEdits"],
		["explore", "bypassPermissions", "default"],
		["explore", "acceptEdits", "default"],
		["explore", "default", "default"],
		["explore", "readOnly", "readOnly"],
	] as const)("%s in %s forks into %s", async (template, mode, expected) => {
		await main({ permissionMode: mode });
		const sub = await subagent(template);
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });
		expect(fork.permissionMode).toBe(expected);
	});

	test("a followed model and effort become the fork's own", async () => {
		await main();
		const sub = await subagent();
		expect((await narratorService.getById(sub)).model).toBe(FOLLOW_PARENT_MODEL);
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });
		expect(fork.model).toBe("main-model");
		expect(fork.reasoningEffort).toBe("high");
	});

	test("a model of its own stays, and its directory too", async () => {
		await main();
		const sub = await subagent("worker", { cwd: "/work/a/packages/one" });
		await db.update(narrators).set({ model: "own-model" }).where(eq(narrators.id, sub));
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });
		expect(fork.model).toBe("own-model");
		expect(fork.reasoningEffort).toBeNull();
		expect(fork.cwd).toBe("/work/a/packages/one");
	});
});

describe("who may open it, and its rules", () => {
	test("the main session's audience and shares", async () => {
		await project("a", "/work/a");
		await main({ visibility: "project", writeAudience: "project" });
		await link("main", "a");
		await share("main");
		const sub = await subagent();
		await link(sub, "a");
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });
		expect(fork).toMatchObject({
			ownerUserId: "owner",
			visibility: "project",
			writeAudience: "project",
		});
		expect(await canWriteNarrator(fork, member)).toBe(true);
	});

	test.each(["full", "selected"])(
		"%s fork keeps named shares behind the cwd gate",
		async (mode) => {
			await project("a", "/work/a", "private");
			await main();
			await link("main", "a");
			await share("main");
			const cwd = "/work/a/packages/one";
			const sub = await subagent("worker", { cwd });
			await link(sub, "a", cwd);
			const messages = await converse(sub);
			expect(await canReadNarrator(await narratorService.getById(sub), member)).toBe(false);

			const fork =
				mode === "selected"
					? await narratorService.forkFromMessages(sub, [messages[0]])
					: await narratorService.forkNarrator(sub, null, { inheritMode: "full" });
			expect(await canReadNarrator(fork, member)).toBe(false);
			expect(await canWriteNarrator(fork, member)).toBe(false);
			expect(fork.contextProjectId).toBeNull();
			expect(
				await db.query.narratorProjectLinks.findFirst({
					where: eq(narratorProjectLinks.narratorId, fork.id),
				}),
			).toMatchObject({ projectId: "a", role: "primary", source: "cwd", directory: cwd });
			const next = await narratorService.forkNarrator(fork.id, null);
			expect(await canReadNarrator(next, member)).toBe(false);
			// The share is still there once the user can enter the project.
			await db.update(projects).set({ visibility: "public" }).where(eq(projects.id, "a"));
			expect(await canWriteNarrator(fork, member)).toBe(true);
		},
	);

	test.each(["main", "subagent"])(
		"a changed %s project link invalidates the fork",
		async (side) => {
			await project("a", "/work/a", "private");
			await main();
			await link("main", "a");
			await share("main");
			const sub = await subagent();
			await link(sub, "a");
			const reply = await import("../narrator-reply-context");
			const original = reply.ensureReplyContext;
			const spy = spyOn(reply, "ensureReplyContext").mockImplementationOnce(async (...args) => {
				await db
					.delete(narratorProjectLinks)
					.where(eq(narratorProjectLinks.narratorId, side === "main" ? "main" : sub));
				return original(...args);
			});
			try {
				expect(
					await captureWorkerRejectionThrower(narratorService.forkNarrator(sub, null)),
				).toThrow("Runtime state changed while reading");
				expect(await db.select({ id: narrators.id }).from(narrators)).toHaveLength(2);
			} finally {
				spy.mockRestore();
			}
		},
	);

	test.each(["b", null])("public write cannot escape a private project into %s", async (target) => {
		await project("a", "/work/a", "private");
		await main({ visibility: "public", writeAudience: "public" });
		await link("main", "a");
		const sub = await subagent("worker", { cwd: "/work/b" });
		if (target) {
			await project(target, "/work/b");
			await link(sub, target);
		}
		expect(await canWriteNarrator(await narratorService.getById(sub), member)).toBe(false);
		const fork = await narratorService.forkNarrator(sub, null);
		expect(await canReadNarrator(fork, member)).toBe(true);
		expect(await canWriteNarrator(fork, member)).toBe(false);
	});

	test("public write from a projectless main session has no gate to lose", async () => {
		await main({ visibility: "public", writeAudience: "public" });
		await project("b", "/work/b");
		const sub = await subagent("worker", { cwd: "/work/b" });
		await link(sub, "b");
		const fork = await narratorService.forkNarrator(sub, null);
		expect(await canWriteNarrator(fork, member)).toBe(true);
	});

	test("a private main session gives a private fork", async () => {
		await main();
		const sub = await subagent();
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });
		expect(await canReadNarrator(fork, member)).toBe(false);
		expect(await canReadNarrator(fork, { userId: "owner", isAdmin: false })).toBe(true);
	});

	test("a subagent working in another project does not open the fork to that project", async () => {
		await project("a", "/work/a");
		await project("b", "/work/b");
		await main({ visibility: "project", writeAudience: "project" });
		await link("main", "a");
		await share("main");
		const sub = await subagent("worker", { cwd: "/work/b" });
		await link(sub, "b");
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });
		// Its directory puts it in project b, whose members must not gain it.
		expect(
			await db.query.narratorProjectLinks.findFirst({
				where: eq(narratorProjectLinks.narratorId, fork.id),
			}),
		).toMatchObject({ projectId: "b", role: "primary", source: "cwd" });
		expect(fork).toMatchObject({ visibility: "private", writeAudience: "owner" });
		expect(await canReadNarrator(fork, member)).toBe(false);
		expect(
			await db.query.aclGrants.findFirst({ where: eq(aclGrants.scopeId, fork.id) }),
		).toBeUndefined();
	});

	test("rules of the main session and of the subagent both apply, the stricter deny winning", async () => {
		await main();
		const sub = await subagent();
		const base = { createdAt: now };
		await db.insert(narratorBlacklistDirs).values([
			{ ...base, id: "d1", narratorId: "main", path: "/shared", denyLevel: "denyWrite" },
			{ ...base, id: "d2", narratorId: "main", path: "/off", enabled: false },
			{ ...base, id: "d3", narratorId: sub, path: "/shared", denyLevel: "denyAll" },
			{ ...base, id: "d4", narratorId: sub, path: "/off", denyLevel: "denyWrite" },
			{ ...base, id: "d5", narratorId: sub, path: "/sub-only", denyLevel: "denyAll" },
		]);
		await db.insert(narratorBlacklistCmds).values([
			{ ...base, id: "c1", narratorId: "main", pattern: "rm *", enabled: false },
			{ ...base, id: "c2", narratorId: sub, pattern: "rm *" },
		]);
		await db.insert(narratorWhitelistCmds).values([
			{ ...base, id: "w1", narratorId: "main", pattern: "git status" },
			{ ...base, id: "w2", narratorId: sub, pattern: "git status" },
			{ ...base, id: "w3", narratorId: sub, pattern: "git log" },
		]);
		const fork = await narratorService.forkNarrator(sub, null, { inheritMode: "fresh" });
		const dirs = await db
			.select()
			.from(narratorBlacklistDirs)
			.where(eq(narratorBlacklistDirs.narratorId, fork.id));
		expect(dirs.map((row) => [row.path, row.denyLevel, row.enabled]).sort()).toEqual([
			["/off", "denyWrite", true],
			["/shared", "denyAll", true],
			["/sub-only", "denyAll", true],
		]);
		expect(
			await db.query.narratorBlacklistCmds.findFirst({
				where: and(
					eq(narratorBlacklistCmds.narratorId, fork.id),
					eq(narratorBlacklistCmds.pattern, "rm *"),
				),
			}),
		).toMatchObject({ enabled: true });
		const allowed = await db
			.select()
			.from(narratorWhitelistCmds)
			.where(eq(narratorWhitelistCmds.narratorId, fork.id));
		expect(allowed.map((row) => row.pattern).sort()).toEqual(["git log", "git status"]);
	});

	test("a subagent whose main session is not recorded is refused, creating nothing", async () => {
		await main();
		const sub = await subagent();
		await db.update(narrators).set({ aclRootNarratorId: null }).where(eq(narrators.id, sub));
		expect(await captureWorkerRejectionThrower(narratorService.forkNarrator(sub, null))).toThrow(
			"its main session is not recorded",
		);
		expect(await db.select({ id: narrators.id }).from(narrators)).toHaveLength(2);
	});
});

test("the model's own ForkNarrator tool still refuses a subagent", async () => {
	await main();
	const sub = await subagent();
	expect(
		await captureWorkerRejectionThrower(narratorService.forkStandaloneFromTool(sub, "fork")),
	).toThrow("Cannot fork from a subagent narrator");
});
