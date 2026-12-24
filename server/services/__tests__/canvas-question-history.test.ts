import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { insertToolCalls } from "../../../tests/tool-output";
import * as schema from "../../db/schema";
import { runStorageHistoryRead } from "../../lib/db-worker/storage-history-query";
import { eventBus } from "../../lib/event-bus";
import { reconcileQuestionHistoryInTransaction } from "../narrator-question-history";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const original = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...original, db, sqlite }));
await import("../narrator-service");
const { narratorMessageQueries } = await import("../narrator-messages");
const { drainNarratorPurge } = await import("../narrator-purge");
const { databaseCleanupService } = await import("../database-cleanup-service");
const { clearStorageHistoryCandidate } = await import("../storage-history-mutations");
const { RevertSelectionService, closeRevertBodyWorkers } =
	await import("../revert-selection-service");
const { RevertHistoryCommitService, closeRevertRewriteWorkers } =
	await import("../revert-history-commit");
const createdAt = "2020-02-01T00:00:00.000Z";
const cutoffAt = "2022-02-01T00:00:00.000Z";
const owner = "owner";
const principal = { userId: owner, isAdmin: false };
const authorize = async (_principal: typeof principal, row: { ownerUserId: string | null }) => {
	if (row.ownerUserId !== owner) throw new Error("not the history owner");
};

beforeEach(() => {
	cleanDb(sqlite);
	db.insert(schema.users)
		.values({ id: owner, username: owner, passwordHash: "x", createdAt })
		.run();
	for (const id of ["asker", "source", "fork"]) {
		db.insert(schema.narrators)
			.values({ id, ownerUserId: owner, createdAt, updatedAt: createdAt })
			.run();
		db.insert(schema.narratorRuntime).values({ narratorId: id, messageVersion: 1 }).run();
	}
	tool("show1", "source", 1, "show");
	db.insert(schema.artifacts)
		.values({
			id: "canvas",
			resourceKey: "resource",
			narratorId: "source",
			rootId: "source",
			ownerUserId: owner,
			creatorId: owner,
			toolCallId: "show1",
			toolUseId: "use-show1",
			title: "Canvas",
			description: "",
			usage: "temporary",
			format: "canvas",
			revision: "1",
			createdAt,
			updatedAt: createdAt,
		})
		.run();
});

afterAll(async () => {
	await closeRevertBodyWorkers();
	await closeRevertRewriteWorkers();
	mock.module("../../db", () => original);
	mock.restore();
	await fixture.close();
});

function message(
	id: string,
	narratorId: string,
	seq: number,
	tool?: { id: string; action: string; name?: string },
) {
	db.insert(schema.narratorMessages)
		.values({
			id,
			narratorId,
			role: tool ? "assistant" : "user",
			createdAt,
			contentJson: [
				{ type: "text", text: id },
				...(tool
					? [
							{
								type: "tool_use",
								name: tool.name ?? "GenUI",
								id: tool.id,
								input: { action: tool.action },
							},
						]
					: []),
			],
		})
		.run();
	db.insert(schema.narratorMessageRefs)
		.values({ id: `ref-${id}`, narratorId, messageId: id, seq })
		.run();
}
function tool(id: string, narratorId: string, seq: number, action: "request" | "show") {
	const toolUseId = `use-${id}`;
	const messageId = `msg-${id}`;
	message(messageId, narratorId, seq, { id: toolUseId, action });
	insertToolCalls(db, {
		id,
		narratorId,
		messageId,
		toolUseId,
		toolName: "GenUI",
		status: "success",
		inputJson: { action },
		outputJson: { ok: true },
		createdAt,
		executionIdentityVersion: 1,
		executionAttempt: 1,
		executionDeviceId: "local",
		executionPathFlavor: "posix",
		runtimeGeneration: 1,
	});
}
function nextShow() {
	tool("show2", "source", 2, "show");
	db.update(schema.artifacts)
		.set({ toolCallId: "show2", toolUseId: "use-show2", revision: "2" })
		.run();
}
function ask(id: string, seq: number, show = "show1", legacy = false) {
	tool(id, "asker", seq, "request");
	db.insert(schema.narratorQuestions)
		.values({
			id,
			narratorId: "asker",
			toolCallId: id,
			toolUseId: `use-${id}`,
			assignedUserId: owner,
			canvasId: legacy ? null : "canvas",
			canvasToolCallId: show,
			origin: "input_request",
			questionsJson: { title: "Choose" },
			createdAt,
		})
		.run();
}
function answerFirst() {
	ask("q1", 1);
	message("answer", "asker", 2);
	db.update(schema.narratorQuestions)
		.set({
			status: "answered",
			answersJson: { a: 1 },
			answerMessageId: "answer",
			submissionId: "sent",
		})
		.where(eq(schema.narratorQuestions.id, "q1"))
		.run();
	db.insert(schema.narratorQuestionEvents)
		.values({ questionId: "q1", messageId: "answer", kind: "answer", createdAt })
		.run();
}
function get(id: string) {
	return db
		.select()
		.from(schema.narratorQuestions)
		.where(eq(schema.narratorQuestions.id, id))
		.get();
}
function reconcile(narratorId: string, ...deletedMessageIds: string[]) {
	return db.transaction((tx) =>
		reconcileQuestionHistoryInTransaction(tx, narratorId, { deletedMessageIds }),
	);
}
async function prepare(narratorId: string, ...messageIds: string[]) {
	const fixedSelection = await new RevertSelectionService(db, { authorize }).collect({
		principal,
		narratorId,
		selector: { kind: "messages", messageIds },
		expectedMessageVersion: 1,
	});
	expect(fixedSelection.issues).toEqual([]);
	const commit = new RevertHistoryCommitService(db, { authorize });
	const token = await commit.prepare({ principal, fixedSelection });
	return () => db.transaction((tx) => commit.applyToTransaction(tx, token));
}

for (const mode of ["answer-first", "creation-first", "truncate", "prepared"]) {
	test(`deleting an answer and the next open creation reopens the survivor: ${mode}`, async () => {
		answerFirst();
		ask("q2", 3);
		if (mode === "prepared") (await prepare("asker", "answer", "msg-q2"))();
		else if (mode === "truncate")
			await narratorMessageQueries.deleteMessage("asker", "answer", { skipRevert: true });
		else if (mode === "creation-first") reconcile("asker", "msg-q2", "answer");
		else reconcile("asker", "answer", "msg-q2");
		expect(get("q1")).toMatchObject({
			status: "open",
			assignmentVersion: 2,
			submissionId: null,
			answerMessageId: null,
			answersJson: null,
		});
		expect(get("q2")?.status).not.toBe("open");
		expect(db.select().from(schema.narratorQuestionEvents).all()).toEqual([]);
	});
}

test("a newer display's surviving open assignment wins by resource, not original call", () => {
	answerFirst();
	nextShow();
	ask("q2", 3, "show2");
	expect(reconcile("asker", "answer").withdrawnQuestionIds).toEqual(["q1"]);
	expect(get("q2")?.status).toBe("open");
});

test("deleting the live display retires only open dependants, not answered history", async () => {
	answerFirst();
	ask("q2", 3);
	nextShow();
	reconcile("source", "msg-show1");
	expect(get("q2")?.status).toBe("open");
	const notices: unknown[] = [];
	const changed = (event: unknown) => notices.push([event, sqlite.inTransaction]);
	eventBus.on("human_attention:changed", changed);
	try {
		await narratorMessageQueries.deleteMessageBlock("source", "msg-show2", 1, { skipRevert: true });
	} finally {
		eventBus.off("human_attention:changed", changed);
	}
	expect(notices).toContainEqual([{ type: "human_attention:changed" }, false]);
	expect(get("q2")?.status).toBe("withdrawn");
	expect(get("q1")).toMatchObject({
		status: "answered",
		submissionId: "sent",
		answersJson: { a: 1 },
	});
	expect(reconcile("asker", "answer").withdrawnQuestionIds).toEqual(["q1"]);
});

test("archive is reversible; a fork-only unlink cannot retire the legacy source", () => {
	answerFirst();
	db.update(schema.narrators)
		.set({ status: "archived" })
		.where(eq(schema.narrators.id, "source"))
		.run();
	reconcile("asker", "answer");
	expect(get("q1")?.status).toBe("open");
	db.update(schema.narratorQuestions).set({ canvasId: null }).run();
	db.insert(schema.narratorMessageRefs)
		.values({ id: "fork-ref", narratorId: "fork", messageId: "msg-show1", seq: 1 })
		.run();
	reconcile("fork", "msg-show1");
	expect(get("q1")?.status).toBe("open");
	expect(reconcile("source", "msg-show1").canvasRequestsChanged).toBe(true);
	expect(get("q1")?.status).toBe("withdrawn");
});

for (const mode of ["range", "block"]) {
	test(`${mode}: physical deletion of an orphan child display retires its surviving assignment`, async () => {
		ask("q1", 1);
		message("agent", "fork", 1, { id: "use-agent", action: "spawn", name: "Agent" });
		insertToolCalls(db, {
			id: "agent-call",
			narratorId: "fork",
			messageId: "agent",
			toolUseId: "use-agent",
			toolName: "Agent",
			status: "success",
			inputJson: {},
			createdAt,
		});
		db.update(schema.narrators)
			.set({
				type: "subagent",
				variant: "subagent:general",
				parentNarratorId: "fork",
				originToolCallId: "agent-call",
			})
			.where(eq(schema.narrators.id, "source"))
			.run();
		db.update(schema.narratorMessages)
			.set({ parentToolUseId: "use-agent" })
			.where(eq(schema.narratorMessages.id, "msg-show1"))
			.run();
		db.delete(schema.narratorMessageRefs)
			.where(eq(schema.narratorMessageRefs.id, "ref-msg-show1"))
			.run();
		if (mode === "range")
			await narratorMessageQueries.deleteMessage("fork", "agent", { skipRevert: true });
		else await narratorMessageQueries.deleteMessageBlock("fork", "agent", 1, { skipRevert: true });
		expect(
			db
				.select()
				.from(schema.narratorToolCalls)
				.where(eq(schema.narratorToolCalls.id, "show1"))
				.get(),
		).toBeUndefined();
		expect(get("q1")?.status).toBe("withdrawn");
	});
}

test("display dependencies and direct targets each retain their own 2048 limit", () => {
	ask("q1", 1);
	db.delete(schema.narratorMessageRefs)
		.where(eq(schema.narratorMessageRefs.id, "ref-msg-show1"))
		.run();
	const ids = Array.from({ length: 2048 }, (_, i) => `tool-${i}`);
	const run = (deletedMessageIds: string[], derivedDisplayToolIds: string[]) =>
		db.transaction((tx) =>
			reconcileQuestionHistoryInTransaction(tx, "fork", {
				deletedMessageIds,
				derivedDisplayToolIds,
			}),
		);
	expect(() => run([...ids, "one-more"], [])).toThrow("bounded target set");
	expect(() => run([], [...ids, "show1"])).toThrow("Too many canvas displays");
	expect(get("q1")?.status).toBe("open");
	ids[ids.length - 1] = "show1";
	expect(run(["direct"], ids)).toEqual({
		affectedQuestionIds: [],
		withdrawnQuestionIds: [],
		canvasRequestsChanged: true,
	});
	expect(get("q1")?.status).toBe("withdrawn");
});

test("prepared display deletion pins assignments, handles drift and never publishes foreign ids", async () => {
	const stale = await prepare("source", "msg-show1");
	ask("q1", 1);
	expect(stale).toThrow("Selected history changed");
	expect(get("q1")?.status).toBe("open");
	const apply = await prepare("source", "msg-show1");
	expect(apply()).toMatchObject({ canvasRequestsChanged: true, affectedQuestionIds: [] });
	expect(get("q1")?.status).toBe("withdrawn");
});

test("a same-count replacement after prepare aborts instead of following the new request", async () => {
	ask("q1", 1);
	const apply = await prepare("source", "msg-show1");
	db.update(schema.narratorQuestions).set({ status: "dismissed" }).run();
	ask("q2", 2);
	expect(apply).toThrow("fixed mutation");
	expect(get("q1")?.status).toBe("dismissed");
	expect(get("q2")?.status).toBe("open");
	expect(
		db
			.select()
			.from(schema.narratorToolOutputs)
			.where(eq(schema.narratorToolOutputs.toolCallId, "show1"))
			.get(),
	).toBeDefined();
});

test("COW of a shared display retires the original only when its owner loses the ref", async () => {
	ask("q1", 1);
	db.insert(schema.narratorMessageRefs)
		.values({ id: "fork-ref", narratorId: "fork", messageId: "msg-show1", seq: 1 })
		.run();
	await narratorMessageQueries.deleteMessageBlock("source", "msg-show1", 0, { skipRevert: true });
	expect(get("q1")?.status).toBe("withdrawn");
	expect(
		db
			.select()
			.from(schema.narratorToolOutputs)
			.where(eq(schema.narratorToolOutputs.toolCallId, "show1"))
			.get(),
	).toBeDefined();
});

test("source purge retires a live dependency even if the shared show is transferred", async () => {
	ask("q1", 1);
	db.insert(schema.narratorMessageRefs)
		.values({ id: "fork-ref", narratorId: "fork", messageId: "msg-show1", seq: 1 })
		.run();
	db.update(schema.narrators)
		.set({ deletedAt: createdAt })
		.where(eq(schema.narrators.id, "source"))
		.run();
	expect(await drainNarratorPurge()).toEqual(["source"]);
	expect(get("q1")?.status).toBe("withdrawn");
});

test("payload cleanup and source purge reach a live canvas beyond their first page", async () => {
	insertToolCalls(
		db,
		Array.from({ length: 260 }, (_, i) => ({
			id: `old-${i}`,
			narratorId: "source",
			messageId: "msg-show1",
			toolName: "Read",
			toolUseId: `old-${i}`,
			status: "success" as const,
			inputJson: {},
			outputJson: { ok: true },
			createdAt,
		})),
	);
	nextShow();
	ask("q1", 1);
	const result = await databaseCleanupService.executeCleanup("toolCallPayloads");
	expect(result.counts.toolCalls).toBe(261);
	expect(
		db
			.select({ id: schema.narratorToolOutputs.toolCallId })
			.from(schema.narratorToolOutputs)
			.all()
			.map((row) => row.id)
			.sort(),
	).toEqual(["q1", "show2"]);
	db.update(schema.narrators)
		.set({ deletedAt: createdAt })
		.where(eq(schema.narrators.id, "source"))
		.run();
	expect(await drainNarratorPurge()).toEqual(["source"]);
	expect(get("q1")?.status).toBe("withdrawn");
});

for (const legacy of [false, true]) {
	test(`age cleanup protects live ${legacy ? "legacy" : "resource"} evidence and releases it after closure`, async () => {
		ask("q1", 1, "show1", legacy);
		nextShow();
		const keep = legacy ? "show1" : "show2";
		const clear = legacy ? "show2" : "show1";
		const preview = await databaseCleanupService.previewCleanup("toolCallPayloads", {
			olderThanDays: 180,
		});
		expect(preview.samples.map(({ id }) => id)).toEqual([clear]);
		for (const target of ["toolCallPayloads", "messageHistory"] as const) {
			const candidates = runStorageHistoryRead(sqlite, {
				kind: "storageHistoryRead",
				target,
				mode: "candidates",
				cutoffAt,
				afterRowid: 0,
				limit: 32,
			});
			expect(candidates).toMatchObject([
				{ id: target === "toolCallPayloads" ? clear : `msg-${clear}` },
			]);
			const id = target === "toolCallPayloads" ? keep : `msg-${keep}`;
			const mutation = await clearStorageHistoryCandidate({
				target,
				cutoffAt,
				clearedAt: cutoffAt,
				candidate: { id, rowid: 1, messageId: `msg-${keep}`, revision: 0, approxBytes: 1 },
			});
			expect(mutation).toEqual({ cleared: false, retained: true });
		}
		const result = await databaseCleanupService.executeCleanup("toolCallPayloads", {
			olderThanDays: 180,
		});
		expect(result.counts.toolCalls).toBe(1);
		expect(
			db
				.select({ id: schema.narratorToolOutputs.toolCallId })
				.from(schema.narratorToolOutputs)
				.all()
				.map((row) => row.id)
				.sort(),
		).toEqual(["q1", keep]);
		db.update(schema.narratorQuestions).set({ status: "dismissed" }).run();
		expect((await databaseCleanupService.executeCleanup("toolCallPayloads")).counts.toolCalls).toBe(
			2,
		);
		expect(get("q1")?.status).toBe("dismissed");
	});
}
