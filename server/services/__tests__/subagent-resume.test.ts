/** Subsequent entries use the normal session path, even for a child with a historical Agent result. */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { modelInputText, rowsAsHistory } from "../../../tests/fixtures/model-input";
import { cleanDb } from "../../../tests/setup";
import { insertToolCalls, storedToolOutput } from "../../../tests/tool-output";
import {
	backgroundTasks,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	runtimePublicationOutbox,
	users,
} from "../../db/schema";
import type { ProviderAdapter } from "../../lib/agent/provider";
import { exactly, writeRuntimeCountersSync } from "../narrator-runtime-counters";
import { allowRetainedFileHistoryForTests } from "./retained-file-history";

// The snapshot worker shares the preload-isolated file-backed database.
const { db, sqlite } = await import("../../db");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const { registerExternalProviderResolver } = await import("../../lib/agent/provider");
const { settings } = await import("../../lib/settings");
const executor = await import("../narrator-executor");
const runModule = await import("../agent-runtime/run");
const { controlRun, startNarratorRun } = runModule;
const { getExecutionOwner, getRunControl } = await import("../agent-runtime/ownership");
const { enqueueInboxAgent, wakeInboxIfEligible } = await import("../agent-runtime/inbox");
const { createAgentMessageDelivery } = await import("../agent-message-delivery");
const session = await import("../narrator-session");
const { activeNarrators } = await import("../narrator-session-state");
const { narratorService } = await import("../narrator-service");
const scopedRevert = await import("../narrator-scoped-revert");
const { emptyRevertResult, SnapshotRevertError } = await import("../snapshot-revert");

const provider: ProviderAdapter = {
	formatTools: () => [],
	buildHistory: rowsAsHistory,
	injectSystemPrompt: () => {},
	chat() {
		throw new Error("Resume test must never call a model");
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
const unregisterProvider = registerExternalProviderResolver({
	resolve: (name) => (name === "test" ? provider : null),
	listReadiness: () => [],
});

const PARENT = "resume-parent";
const CHILD = "resume-child";
const ORIGIN = "origin-agent-call";
const ORIGIN_ROW = "origin-agent-row";
const NOW = "2026-09-30T00:00:00.000Z";
let cwd: string;
let seq = 0;

/** What each scripted model pass received as its current input. */
const passes: string[] = [];
/** Scripted pass outcomes, consumed in order; default: one reply "done". */
let script: Array<() => Promise<{ finalText: string; hasError?: boolean }>> = [];

beforeEach(async () => {
	allowRetainedFileHistoryForTests();
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	seq = 0;
	passes.length = 0;
	script = [];
	settings.agent.autoContinuationMode = "off";
	cwd = mkdtempSync(join(tmpdir(), "nf-resume-"));
});
afterEach(async () => {
	await closePrefixSnapshotStore();
	for (const id of [PARENT, CHILD]) {
		getExecutionOwner(id)?.release();
		activeNarrators.delete(id);
	}
	mock.restore();
	cleanDb(sqlite);
	rmSync(cwd, { recursive: true, force: true });
});
afterAll(async () => {
	await closePrefixSnapshotStore();
	unregisterProvider();
});

const shapes = [
	{
		name: "delegated session",
		row: { type: "subagent", variant: "subagent:general", parentNarratorId: PARENT },
	},
	{ name: "session without a parent", row: { type: "primary", variant: "primary" } },
] as const;

/** A session whose last run delivered to the parent's Agent call, now idle. */
function seed(shape: (typeof shapes)[number] = shapes[0]) {
	db.insert(narrators)
		.values([
			{ id: PARENT, variant: "primary", cwd, createdAt: NOW, updatedAt: NOW },
			{
				id: CHILD,
				...shape.row,
				cwd,
				status: "idle",
				model: "test:model",
				autoContinuationOverride: "off",
				runtimeRegistrationJson: {
					version: 1,
					run: {
						logicalRunId: "first-run",
						deliverTo: {
							narratorId: PARENT,
							toolUseId: ORIGIN,
							toolCallId: ORIGIN_ROW,
							attempt: 1,
						},
						principal: { userId: null },
					},
				},
				logicalRunId: "first-run",
				createdAt: NOW,
				updatedAt: NOW,
			},
		])
		.run();
	db.insert(narratorMessages)
		.values({
			id: "origin-message",
			narratorId: PARENT,
			role: "assistant",
			contentJson: [{ type: "tool_use", id: ORIGIN, name: "Agent", input: {} }],
			createdAt: NOW,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: "origin-ref", narratorId: PARENT, messageId: "origin-message", seq: 1 })
		.run();
	insertToolCalls(db, {
		id: ORIGIN_ROW,
		narratorId: PARENT,
		messageId: "origin-message",
		toolUseId: ORIGIN,
		toolName: "Agent",
		inputJson: {},
		outputJson: "FIRST RESULT",
		status: "success",
		executionIdentityVersion: 1,
		executionAttempt: 1,
		createdAt: NOW,
	});
	message("task", "user", "the task", ORIGIN);
	message("first-reply", "assistant", "first answer", ORIGIN);
}

async function seedSendContact(shape: (typeof shapes)[number] = shapes[0]) {
	const { ensureCommunicationNodeTx, grantFixtureNarratorWrite, seedFixtureCommunicationPeer } =
		await import("./runtime-communication-fixtures");
	const userId = "resume-sender";
	db.transaction((tx) => {
		tx.insert(users)
			.values({ id: userId, username: userId, passwordHash: "test", createdAt: NOW })
			.run();
		tx.update(narrators).set({ ownerUserId: userId }).where(eq(narrators.id, PARENT)).run();
		const delegated = shape.row.type === "subagent";
		ensureCommunicationNodeTx(tx, PARENT, null);
		ensureCommunicationNodeTx(tx, CHILD, delegated ? PARENT : null);
		if (delegated) {
			tx.update(narrators).set({ aclRootNarratorId: PARENT }).where(eq(narrators.id, CHILD)).run();
		} else {
			grantFixtureNarratorWrite(tx, CHILD, userId);
			seedFixtureCommunicationPeer(tx, PARENT, CHILD, userId);
		}
	});
}

function message(
	id: string,
	role: "user" | "assistant",
	text: string,
	parentToolUseId: string | null,
	blocks: unknown[] = [{ type: "text", text }],
) {
	db.insert(narratorMessages)
		.values({
			id,
			narratorId: CHILD,
			role,
			contentText: text,
			contentJson: blocks,
			parentToolUseId,
			createdAt: NOW,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: `ref-${id}`, narratorId: CHILD, messageId: id, seq: seq++ })
		.run();
	// Raw fixture rows bypass the seq allocator; keep its counter ahead of them.
	writeRuntimeCountersSync(db, CHILD, [exactly("next_seq", seq)]);
}

/**
 * Script the model boundary only: the real orchestrator runs (holds, boundaries,
 * placement); each pass records what it gives the model and returns a reply.
 */
function scriptPasses(signalAt = 1) {
	// Real request preparation can still be running on the snapshot worker. Signal entry
	// at the model boundary instead of guessing its timing with a polling loop.
	const entered = Promise.withResolvers<void>();
	spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
		passes.push(modelInputText(options));
		if (passes.length === signalAt) entered.resolve();
		const step = script.shift();
		const outcome = step ? await step() : { finalText: "done" };
		if (!outcome.hasError)
			message(`reply-${passes.length}`, "assistant", outcome.finalText, ORIGIN);
		return { finalText: outcome.finalText, hasError: !!outcome.hasError, shouldUpdateTitle: false };
	});
	return entered.promise;
}

const toolOutput = () => storedToolOutput(sqlite, ORIGIN_ROW);

/** The parent's Send: a receipted tool call of the parent session. */
function sendCall() {
	db.insert(narratorMessages)
		.values({
			id: "send-msg",
			narratorId: PARENT,
			role: "assistant",
			contentJson: [],
			createdAt: NOW,
		})
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: "send-call",
			narratorId: PARENT,
			messageId: "send-msg",
			toolUseId: "send-use",
			toolName: "Send",
			status: "running",
			executionAttempt: 1,
			executionIdentityVersion: 1,
			createdAt: NOW,
		})
		.run();
}

const task = () => db.select().from(backgroundTasks).where(eq(backgroundTasks.id, CHILD)).get();

async function expectSingleCompletedPass(entered: Promise<void>) {
	await entered;
	await getRunControl(CHILD)?.terminal;
	expect(passes).toHaveLength(1);
	expect(getExecutionOwner(CHILD)).toBeUndefined();
}

for (const shape of shapes) {
	describe(`follow-up of a ${shape.name}`, () => {
		test("a follow-up is a new local run, never a background task or parent result", async () => {
			seed(shape);
			const entered = scriptPasses();
			script = [async () => ({ finalText: "second answer" })];
			await session.acceptUserMessage(CHILD, "follow up", { locale: "en", userId: null });
			await expectSingleCompletedPass(entered);
			expect(task()).toBeUndefined();
			// The call's result was delivered by the first run and is never rewritten.
			expect(toolOutput()).toBe("FIRST RESULT");
			expect(passes[0]).toContain("follow up");
			const turn = db
				.select()
				.from(narratorMessages)
				.where(eq(narratorMessages.contentText, "follow up"))
				.get();
			expect(turn?.narratorId).toBe(CHILD);
			expect(
				db
					.select()
					.from(runtimePublicationOutbox)
					.where(eq(runtimePublicationOutbox.taskId, CHILD))
					.all(),
			).toEqual([]);
		});

		test("Send wakes an independent run which its own Stop can reach", async () => {
			seed(shape);
			await seedSendContact(shape);
			const gate = Promise.withResolvers<void>();
			const entered = scriptPasses();
			script = [
				async () => {
					await gate.promise;
					return { finalText: "sent answer" };
				},
			];
			sendCall();
			const delivery = createAgentMessageDelivery(
				CHILD,
				{ id: PARENT, title: "Parent", label: "parent", type: "primary", isParent: true },
				"send-use",
				"one more thing",
				{ toolCallId: "send-call", attempt: 1 },
			);
			await enqueueInboxAgent(delivery, delivery.text, { createdBy: null, userId: null });
			expect(await wakeInboxIfEligible(CHILD)).toBe(true);
			await entered;
			const run = getRunControl(CHILD);
			try {
				expect(passes).toHaveLength(1);
				if (!run) throw new Error("The Send did not start the target session");
				expect(run.logicalRunId).toBeTruthy();
				expect(task()).toBeUndefined();
				expect(await controlRun(CHILD, { kind: "stop" })).toBe(true);
			} finally {
				gate.resolve();
			}
			expect((await run.terminal).interrupted).toBe(true);
			expect(toolOutput()).toBe("FIRST RESULT");
		});

		test("a second start while a run is executing is refused, not run twice", async () => {
			seed(shape);
			const gate = Promise.withResolvers<void>();
			scriptPasses();
			script = [
				async () => {
					await gate.promise;
					return { finalText: "only answer" };
				},
			];
			const first = await startNarratorRun({ narratorId: CHILD, locale: "en", text: "go" });
			const second = await startNarratorRun({ narratorId: CHILD, locale: "en", text: "again" });
			expect(first.started).toBe(true);
			expect(second.started).toBe(false);
			gate.resolve();
			await first.terminal;
			expect(passes).toHaveLength(1);
			expect(passes[0]).toContain("go");
			expect(passes[0]).not.toContain("again");
		});
	});

	describe(`retry and edit of a ${shape.name}`, () => {
		test("retry reruns the last own user turn without deleting file history", async () => {
			seed(shape);
			const path = join(cwd, "kept.txt");
			writeFileSync(path, "kept file bytes\n");
			// The last turn failed: only its user input remains at the tail.
			db.delete(narratorMessageRefs).where(eq(narratorMessageRefs.messageId, "first-reply")).run();
			const entered = scriptPasses();
			const truncation = spyOn(narratorService, "deleteMessagesAfter");
			expect((await session.retryLastMessage(CHILD)).ok).toBe(true);
			await expectSingleCompletedPass(entered);
			expect(passes[0]).toContain("the task");
			// Plain retry is not consent to roll back files.
			expect(truncation.mock.calls.at(-1)?.[2]).toMatchObject({ skipRevert: true });
			expect(readFileSync(path, "utf8")).toBe("kept file bytes\n");
		});

		test("a confirmed edit returns its history advisory and runs with the editing principal", async () => {
			seed(shape);
			db.insert(users)
				.values({
					id: "edit-actor",
					username: "edit-actor",
					passwordHash: "test",
					role: "admin",
					createdAt: NOW,
				})
				.run();
			const entered = scriptPasses();
			const revertPlan = {
				planId: "confirmed-edit-plan",
				planHash: "a".repeat(64),
				action: "edit_and_regenerate" as const,
			};
			// Fault injection at the restore boundary only: file/plan execution is covered
			// by narrator-scoped-revert.test; this suite keeps the unified run service real.
			const revertResult = {
				...emptyRevertResult(),
				planId: revertPlan.planId,
				historyCommitted: true,
				historyStatus: "unavailable" as const,
			};
			const restore = spyOn(scopedRevert, "revertNarratorScopedForEdit").mockResolvedValue(
				revertResult,
			);
			const start = spyOn(runModule, "startNarratorRun");
			const result = await session.editAndRegenerate(
				CHILD,
				"task",
				"confirmed edited task",
				"en",
				false,
				{
					userId: "edit-actor",
					revertPlan,
				},
			);
			expect(result).toEqual({ ok: true, revertResult });
			expect(restore).toHaveBeenCalledWith(CHILD, "task", 0, {
				principal: { userId: "edit-actor", isAdmin: true },
				revertPlan,
			});
			await expectSingleCompletedPass(entered);
			expect(start).toHaveBeenCalledTimes(1);
			expect(start.mock.calls[0][0]).toMatchObject({ narratorId: CHILD, principal: "edit-actor" });
			expect(passes[0]).toContain("confirmed edited task");
			expect(task()).toBeUndefined();
			expect(toolOutput()).toBe("FIRST RESULT");
		});

		test("a partial edit restore does not start a unified run or replace the user's input", async () => {
			seed(shape);
			db.insert(users)
				.values({
					id: "edit-actor",
					username: "edit-actor",
					passwordHash: "test",
					role: "admin",
					createdAt: NOW,
				})
				.run();
			scriptPasses();
			const start = spyOn(runModule, "startNarratorRun");
			const revertResult = {
				...emptyRevertResult(),
				status: "partial" as const,
				historyCommitted: false,
			};
			spyOn(scopedRevert, "revertNarratorScopedForEdit").mockResolvedValue(revertResult);
			await expect(
				session.editAndRegenerate(CHILD, "task", "must not save", "en", false, {
					userId: "edit-actor",
					revertPlan: {
						planId: "confirmed-edit-plan",
						planHash: "a".repeat(64),
						action: "edit_and_regenerate",
					},
				}),
			).rejects.toBeInstanceOf(SnapshotRevertError);
			expect(start).not.toHaveBeenCalled();
			expect(passes).toHaveLength(0);
			expect(
				db.select().from(narratorMessages).where(eq(narratorMessages.id, "task")).get()
					?.contentText,
			).toBe("the task");
			expect(toolOutput()).toBe("FIRST RESULT");
		});

		test("an edit regenerates through the same session path and keeps the user's revert choice", async () => {
			seed(shape);
			const entered = scriptPasses();
			const truncation = spyOn(narratorService, "deleteMessagesAfter");
			const result = await session.editAndRegenerate(CHILD, "task", "edited task", "en", false, {
				revertFiles: false,
			});
			expect(result.ok).toBe(true);
			await expectSingleCompletedPass(entered);
			expect(passes[0]).toContain("edited task");
			for (const call of truncation.mock.calls) expect(call[2]).toMatchObject({ skipRevert: true });
		});
	});
}

describe("a revert reserves the session against every entry", () => {
	test("retry and a run start refuse while a revert holds the session", async () => {
		seed();
		scriptPasses();
		const release = await session.acquireNarratorRevertAdmission(CHILD, {
			signal: new AbortController().signal,
			interrupt: false,
		});
		try {
			await expect(session.retryLastMessage(CHILD)).rejects.toMatchObject({
				statusCode: 409,
				code: "NARRATOR_REVERT_IN_PROGRESS",
			});
			// Refused at start or by its admitted work: either way no pass runs.
			const refusal = await startNarratorRun({ narratorId: CHILD, locale: "en", text: "go" })
				.then((handle) => handle.completion)
				.then(
					() => null,
					(error: unknown) => error,
				);
			expect(refusal).toMatchObject({ statusCode: 409, code: "NARRATOR_REVERT_IN_PROGRESS" });
		} finally {
			release();
		}
		expect(passes).toHaveLength(0);
	});

	test("an executing run keeps the session busy for a non-interrupting revert", async () => {
		seed();
		const gate = Promise.withResolvers<void>();
		const entered = scriptPasses();
		script = [
			async () => {
				await gate.promise;
				return { finalText: "answer" };
			},
		];
		const handle = await startNarratorRun({ narratorId: CHILD, locale: "en", text: "go" });
		try {
			await entered;
			expect(passes).toHaveLength(1);
			await expect(
				session.acquireNarratorRevertAdmission(CHILD, {
					signal: new AbortController().signal,
					interrupt: false,
				}),
			).rejects.toMatchObject({ code: "NARRATOR_REVERT_BUSY" });
		} finally {
			gate.resolve();
			await handle.terminal;
		}
	});
});

test("a late abort of the prior run cannot cancel its successor", async () => {
	seed();
	const gate = Promise.withResolvers<void>();
	const secondEntered = scriptPasses(2);
	script = [
		async () => ({ finalText: "turn one" }),
		async () => {
			await gate.promise;
			return { finalText: "turn two" };
		},
	];
	const first = await startNarratorRun({ narratorId: CHILD, locale: "en", text: "go" });
	const stale = getRunControl(CHILD)?.cancel;
	if (!stale) throw new Error("Expected the first run controller");
	const oldRun = await first.completion;
	const second = await startNarratorRun({ narratorId: CHILD, locale: "en", text: "next" });
	try {
		await secondEntered;
		expect(passes).toHaveLength(2);
		stale.abort("late abort of prior run");
		expect(getRunControl(CHILD)?.cancel.signal.aborted).toBe(false);
	} finally {
		gate.resolve();
	}
	const result = await second.completion;
	expect(result.logicalRunId).not.toBe(oldRun.logicalRunId);
	expect(result).toMatchObject({ interrupted: false, finalText: "turn two" });
	expect(toolOutput()).toBe("FIRST RESULT");
});
