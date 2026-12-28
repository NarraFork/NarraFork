import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { backgroundTasks, narrators } from "../../db/schema";
import { closeRuntimeTestDb, getRuntimeTestDb } from "./agent-runtime-test-database";

// Use a functional test db rather than empty stubs. Bun's mock.module
// is process-global and leaks to later suites, so empty stubs ({}) would make
// `db.insert`/`db.delete` undefined in every subsequently-loaded real-db test.
const { db, sqlite, ready } = getRuntimeTestDb();
await ready;
// Snapshot real db before mocking; afterAll re-points it back (Bun mock.module is global and leaks; mock.restore() does not undo it).
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ db, sqlite }));

const { awaitAgentResultDetailed, waitForSubagentResult } = await import("../agent-communication");
const { formatRecentSubagentActivity, summarizeSubagentToolCall } =
	await import("../subagent-activity");
const { formatQuestionResult, formatResult } = await import("../../lib/agent/tools/await");
const {
	backgroundTaskService,
	getBackgroundTaskTerminalVersion,
	resolveBackgroundTaskEffectiveStatus,
} = await import("../background-task-service");
const { getRunControl, setRunControl, tryClaimExecution } =
	await import("../agent-runtime/ownership");
const { registerRun, runDeadlineAt } = await import("../../lib/validators/runtime-registration");
const { runtimePublication } = await import("../agent-runtime/publication");
const { wakeInboxIfEligible } = await import("../agent-runtime/inbox");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");

beforeEach(async () => {
	// Wording/lifecycle fixtures have no model; keep publication durable without starting a loop.
	runtimePublication.setWake(() => {});
	backgroundOccupancyStore.resetForTests();
	cleanDb(sqlite);
	await backgroundOccupancyStore.start();
});

afterAll(async () => {
	runtimePublication.stop();
	runtimePublication.setWake(async (narratorId) => {
		await wakeInboxIfEligible(narratorId);
	});
	backgroundOccupancyStore.resetForTests();
	mock.module("../../db", () => realDbModule);
	mock.restore();
	await closeRuntimeTestDb(sqlite);
});

afterEach(async () => {
	await backgroundOccupancyStore.flush();
	// Let the fire-and-forget list deltas finish before their database/index are reset.
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
	await backgroundOccupancyStore.flush();
	backgroundOccupancyStore.resetForTests();
	cleanDb(sqlite);
});

const TASK_ID = "bg-task-123";

describe("retired agent observations", () => {
	test("neither an old snapshot nor a live waiter can resolve a session or read its output", async () => {
		const input = {
			callerNarratorId: "legacy-observer",
			id: "unresolvable-child",
			signal: new AbortController().signal,
			onTargetResolved: mock(() => {}),
		};
		for (const snapshotOnly of [true, false]) {
			await expect(awaitAgentResultDetailed({ ...input, snapshotOnly })).rejects.toThrow(
				"Agent observation is no longer available",
			);
		}
		await expect(
			waitForSubagentResult({ subagentId: input.id, recipientId: input.callerNarratorId }),
		).rejects.toThrow("Agent observation is no longer available");
		expect(input.onTargetResolved).not.toHaveBeenCalled();
	});
});

describe("subagent activity summaries", () => {
	test("empty recent activity explains that the subagent may still be reasoning", () => {
		const activity = formatRecentSubagentActivity([]);
		expect(activity).toContain("no tool calls have been recorded yet");
		expect(activity).toContain("may still be reasoning");
	});

	test("tool activity summaries ignore long parameters and cap safe hints", () => {
		const secretCommand = `bun test ${"very-long-secret-argument ".repeat(20)}`;
		const summary = summarizeSubagentToolCall("Bash", {
			description: "Run focused tests ".repeat(20),
			command: secretCommand,
		} as Parameters<typeof summarizeSubagentToolCall>[1] & { command: string });

		expect(summary).toBeDefined();
		expect(summary?.length).toBeLessThanOrEqual(96);
		expect(summary).not.toContain(secretCommand);
		expect(summary).not.toContain("very-long-secret-argument");
	});
});

describe("Await bash result wording", () => {
	test("aborted wait makes clear the task is still running and can be awaited again", () => {
		const text = formatResult(TASK_ID, "aborted", null);
		expect(text.toLowerCase()).toContain("still running");
		expect(text.toLowerCase()).toContain("watch");
		// The old wording implied the await/task was over.
		expect(text).not.toMatch(/await was aborted/i);
	});

	test("timeout/running wait keeps the task alive in the wording", () => {
		const text = formatResult(TASK_ID, "timeout", "partial log line");
		expect(text.toLowerCase()).toContain("still running");
		expect(text.toLowerCase()).toContain("watch");
		expect(text).toContain("partial log line");
	});

	test("completed/failed/cancelled keep their terminal wording", () => {
		expect(formatResult(TASK_ID, "completed", "ok")).toContain("completed");
		expect(formatResult(TASK_ID, "failed", "err")).toContain("failed");
		expect(formatResult(TASK_ID, "cancelled", null)).toContain("was cancelled");
	});

	test("execution timeout is distinct from an Await deadline", () => {
		const text = formatResult(TASK_ID, "timed_out", "command exceeded 30 minutes");
		expect(text).toContain("execution time limit");
		expect(text).toContain("was stopped");
		expect(text).not.toContain("Await again");
	});
});

/**
 * Wording for `Await({ type: "question" })`.
 *
 * The answers also arrive as a message row, so this text is a restatement — but it is
 * the ONLY copy the agent has at the moment the wait returns, before its next history
 * rebuild. What each status must convey differs sharply: after a timeout the agent
 * should feel free to continue, after a dismissal it must decide itself and stop asking.
 */
describe("Await question result wording", () => {
	const QUESTION_ID = "q-abc";
	const record = {
		questions: [
			{ question: "cache", header: "Which cache layer?" },
			{ question: "retry", header: "Retry policy?" },
		],
		answers: { cache: "Redis", retry: "Exponential" },
	};

	test("an answer restates each question with what the user chose", () => {
		const text = formatQuestionResult(QUESTION_ID, "answered", record);
		expect(text).toContain("Which cache layer?");
		expect(text).toContain("Redis");
		expect(text).toContain("Retry policy?");
		expect(text).toContain("Exponential");
	});

	test("a question with no recorded answer says so instead of rendering nothing", () => {
		const text = formatQuestionResult(QUESTION_ID, "answered", {
			questions: [{ question: "cache", header: "Which cache layer?" }],
			answers: null,
		});
		expect(text).toContain("Which cache layer?");
		expect(text).toContain("no answer recorded");
	});

	test("a timeout ends only the wait and does not select a default", () => {
		const text = formatQuestionResult(QUESTION_ID, "timeout", record);
		expect(text.toLowerCase()).toContain("still open");
		expect(text.toLowerCase()).not.toContain("default");
		expect(text).toContain("Question action=get");
		expect(text).toContain("Answers notify automatically");
	});

	test("a dismissal reports no selected answer without inventing permission to proceed", () => {
		const text = formatQuestionResult(QUESTION_ID, "dismissed", record);
		expect(text).toContain("No answer was selected");
		expect(text).toContain("Question action=get");
		expect(text.toLowerCase()).not.toContain("best judgement");
		expect(text.toLowerCase()).not.toContain("do not ask again");
	});

	test("a withdrawal makes clear no answer is coming", () => {
		const text = formatQuestionResult(QUESTION_ID, "withdrawn", record);
		expect(text.toLowerCase()).toContain("no further answer is pending");
	});

	test("an interrupted wait preserves the question and asks for its current status", () => {
		const text = formatQuestionResult(QUESTION_ID, "aborted", record);
		expect(text.toLowerCase()).toContain("remains stored");
		expect(text.toLowerCase()).toContain("interrupted");
		expect(text).toContain("Question action=get");
		expect(text.toLowerCase()).not.toContain("default");
	});
});

describe("recovered run execution deadline", () => {
	test("a run's deadline is absolute: re-registering the same run never restarts it", () => {
		const startedAt = Date.parse("2026-07-20T12:00:00.000Z");
		const deadlineAt = runDeadlineAt(10_000, startedAt);
		expect(deadlineAt).toBe("2026-07-20T12:00:10.000Z");
		const deliverTo = { narratorId: "parent-agent", toolUseId: "origin-tool" };
		const first = registerRun(null, "run-1", { deliverTo, deadlineAt }, 0);
		// Recovery (or detach) four seconds later restates the binding with a fresh timeout.
		const recovered = registerRun(
			first,
			"run-1",
			{ deliverTo, deadlineAt: runDeadlineAt(10_000, startedAt + 4_000) },
			7,
		);
		expect(recovered.run?.deadlineAt).toBe("2026-07-20T12:00:10.000Z");
		expect(recovered.run?.historyStartSeq).toBe(0);
		// A new logical run starts its own deadline.
		const next = registerRun(
			recovered,
			"run-2",
			{ deliverTo, deadlineAt: runDeadlineAt(10_000, startedAt + 4_000) },
			7,
		);
		expect(next.run?.deadlineAt).toBe("2026-07-20T12:00:14.000Z");
	});

	test("no timeout registers no deadline", () => {
		expect(runDeadlineAt(0)).toBeUndefined();
		expect(runDeadlineAt(undefined)).toBeUndefined();
	});
});

describe("independent run metadata", () => {
	test("keeps the deadline on its own run without a parent delivery binding", () => {
		const id = "background-checkpoint-agent";
		const owner = tryClaimExecution(id, "run");
		if (!owner) throw new Error("expected a free execution slot");
		try {
			setRunControl(owner, {
				startedAt: Date.now(),
				cancel: new AbortController(),
				timedOut: false,
				terminal: new Promise(() => {}),
				logicalRunId: "checkpoint-run",
				deadlineAt: "2026-07-20T12:05:00.000Z",
			});
			expect(getRunControl(id)).toMatchObject({
				deadlineAt: "2026-07-20T12:05:00.000Z",
				logicalRunId: "checkpoint-run",
			});
			expect(getRunControl(id)).not.toHaveProperty("deliverTo");
		} finally {
			owner.release();
		}
		// The run record is gone with its owner.
		expect(getRunControl(id)).toBeUndefined();
	});
});

describe("background task status resolution", () => {
	test("a completed historical run becomes continued while its narrator is active", () => {
		expect(
			resolveBackgroundTaskEffectiveStatus({
				taskStatus: "completed",
				currentNarratorStatus: "working",
			}),
		).toBe("continued");
	});

	test("active tracked child work remains visible after the agent run completes", () => {
		expect(
			resolveBackgroundTaskEffectiveStatus({
				taskStatus: "completed",
				currentNarratorStatus: "idle",
				activeChildTaskCount: 2,
			}),
		).toBe("child_running");
	});

	test("a stale timeout row becomes completed after the subagent finishes a resumed run", () => {
		expect(
			resolveBackgroundTaskEffectiveStatus({
				taskStatus: "timeout",
				currentNarratorStatus: "idle",
				currentNarratorIsBackground: false,
				currentNarratorSubstatus: ["unread"],
			}),
		).toBe("completed");
	});

	test("reading a resumed subagent does not bring its previous outcome back", () => {
		for (const taskStatus of ["timeout", "failed", "cancelled"] as const) {
			const resolve = (currentNarratorSubstatus: string[]) =>
				resolveBackgroundTaskEffectiveStatus({
					taskStatus,
					currentNarratorStatus: "idle",
					currentNarratorIsBackground: false,
					currentNarratorBackgroundStatus: taskStatus === "timeout" ? "failed" : taskStatus,
					currentNarratorSubstatus,
				});
			expect(resolve(["unread"])).toBe("completed");
			expect(resolve(["completed"])).toBe("completed");
			// No tag proves nothing: the row keeps its own outcome.
			expect(resolve([])).not.toBe("completed");
		}
	});

	test("a genuine background execution timeout remains a timeout", () => {
		expect(
			resolveBackgroundTaskEffectiveStatus({
				taskStatus: "timeout",
				currentNarratorStatus: "idle",
				currentNarratorIsBackground: true,
				currentNarratorBackgroundStatus: "failed",
				currentNarratorSubstatus: ["error"],
				currentNarratorErrorMessage: "execution limit reached",
			}),
		).toBe("timeout");
	});

	test("a resumed subagent error supersedes the previous timeout", () => {
		expect(
			resolveBackgroundTaskEffectiveStatus({
				taskStatus: "timeout",
				currentNarratorStatus: "idle",
				currentNarratorIsBackground: false,
				currentNarratorSubstatus: ["error"],
				currentNarratorErrorMessage: "follow-up failed",
			}),
		).toBe("failed");
	});
});

async function seedAgentTaskEntities(suffix: string): Promise<{
	parentNarratorId: string;
	subagentNarratorId: string;
}> {
	const parentNarratorId = `bg-parent-${suffix}`;
	const subagentNarratorId = `bg-subagent-${suffix}`;
	const now = new Date().toISOString();
	await db.insert(narrators).values([
		{
			id: parentNarratorId,
			type: "primary",
			variant: "primary",
			createdAt: now,
			updatedAt: now,
		},
		{
			id: subagentNarratorId,
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId,
			createdAt: now,
			updatedAt: now,
		},
	]);
	backgroundOccupancyStore.refreshNarrators([parentNarratorId, subagentNarratorId]);
	await backgroundOccupancyStore.flush();
	return { parentNarratorId, subagentNarratorId };
}

describe("background agent task lifecycle", () => {
	test("syncs a resumed completion over a previous timeout", async () => {
		const { parentNarratorId, subagentNarratorId } = await seedAgentTaskEntities("resume");
		await backgroundTaskService.createAgentTask({
			id: subagentNarratorId,
			subagentNarratorId,
			subagentType: "general",
			binding: { deliverTo: { narratorId: parentNarratorId, toolUseId: "origin-tool" } },
		});
		await backgroundTaskService.markTimedOut(subagentNarratorId, "old timeout");
		const timedOut = await backgroundTaskService.getById(subagentNarratorId);
		const version = getBackgroundTaskTerminalVersion(timedOut);
		expect(version).not.toBeNull();

		const reconciled = await backgroundTaskService.finalizeResumedAgentTask({
			taskId: subagentNarratorId,
			version: version as NonNullable<typeof version>,
			status: "completed",
			output: "actual completed result",
		});
		expect(reconciled).toBe(true);
		expect(await backgroundTaskService.getById(subagentNarratorId)).toMatchObject({
			status: "completed",
			output: "actual completed result",
		});
	});

	test("list summaries repair a stale timeout badge from the current narrator state", async () => {
		const { parentNarratorId, subagentNarratorId } = await seedAgentTaskEntities("summary");
		await backgroundTaskService.createAgentTask({
			id: subagentNarratorId,
			subagentNarratorId,
			subagentType: "general",
			binding: { deliverTo: { narratorId: parentNarratorId, toolUseId: "summary-tool" } },
		});
		await backgroundTaskService.markTimedOut(subagentNarratorId, "stale timeout");
		await db
			.update(narrators)
			.set({
				isBackground: false,
				backgroundStatus: null,
				status: "idle",
				substatus: JSON.stringify(["unread"]),
				errorMessage: null,
			})
			.where(eq(narrators.id, subagentNarratorId));
		backgroundOccupancyStore.refreshNarrator(subagentNarratorId);
		await backgroundOccupancyStore.flush();

		const summaries = await backgroundTaskService.listSummariesByParent(parentNarratorId);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toMatchObject({ effectiveStatus: "completed", output: null });
	});

	test("reuses a terminal row and rejects an old continuation version", async () => {
		const { parentNarratorId, subagentNarratorId } = await seedAgentTaskEntities("reuse");
		await backgroundTaskService.createAgentTask({
			id: subagentNarratorId,
			subagentNarratorId,
			subagentType: "general",
			binding: { deliverTo: { narratorId: parentNarratorId, toolUseId: "first-tool" } },
		});
		await backgroundTaskService.markTimedOut(subagentNarratorId, "first timeout");
		const oldVersion = getBackgroundTaskTerminalVersion(
			await backgroundTaskService.getById(subagentNarratorId),
		);
		expect(oldVersion).not.toBeNull();

		const restarted = await backgroundTaskService.createAgentTask({
			id: subagentNarratorId,
			subagentNarratorId,
			subagentType: "general",
			binding: { deliverTo: { narratorId: parentNarratorId, toolUseId: "second-tool" } },
		});
		expect(restarted.status).toBe("running");
		expect(restarted.output).toBeNull();
		expect(
			await backgroundTaskService.finalizeResumedAgentTask({
				taskId: subagentNarratorId,
				version: oldVersion as NonNullable<typeof oldVersion>,
				status: "completed",
				output: "stale result",
			}),
		).toBe(false);
		expect(await backgroundTaskService.getById(subagentNarratorId)).toMatchObject({
			status: "running",
			toolUseId: "second-tool",
		});
	});

	test("cancelling a recovered Agent aborts its registered persistent controller", async () => {
		const { parentNarratorId, subagentNarratorId } = await seedAgentTaskEntities("cancel-resume");
		await db
			.update(narrators)
			.set({ isBackground: true, backgroundStatus: "running", status: "working" })
			.where(eq(narrators.id, subagentNarratorId));
		backgroundOccupancyStore.refreshNarrator(subagentNarratorId);
		await backgroundOccupancyStore.flush();
		await backgroundTaskService.createAgentTask({
			id: subagentNarratorId,
			subagentNarratorId,
			subagentType: "general",
			binding: { deliverTo: { narratorId: parentNarratorId, toolUseId: "test-tool-use" } },
		});
		const staleController = new AbortController();
		const controller = new AbortController();
		backgroundTaskService.registerAbortController(subagentNarratorId, staleController);
		backgroundTaskService.registerAbortController(subagentNarratorId, controller);
		backgroundTaskService.unregisterAbortController(subagentNarratorId, staleController);

		expect(
			await backgroundTaskService.markFailed(
				subagentNarratorId,
				"stale runner failure",
				undefined,
				staleController,
			),
		).toBe(false);
		expect(await backgroundTaskService.getById(subagentNarratorId)).toMatchObject({
			status: "running",
		});

		expect(await backgroundTaskService.cancel(subagentNarratorId)).toBe(true);
		expect(staleController.signal.aborted).toBe(false);
		expect(controller.signal.aborted).toBe(true);
		expect(await backgroundTaskService.getById(subagentNarratorId)).toMatchObject({
			status: "cancelled",
		});
	});

	test("does not clean a terminal task while its subagent continues in foreground", async () => {
		const { parentNarratorId, subagentNarratorId } = await seedAgentTaskEntities("cleanup-guard");
		// A historical row does not need a retired parent-publication reservation.
		const completedAt = "2026-01-01T00:00:00.000Z";
		await db.insert(backgroundTasks).values({
			id: subagentNarratorId,
			parentNarratorId,
			type: "agent",
			status: "timeout",
			subagentNarratorId,
			subagentType: "general",
			startedAt: completedAt,
			completedAt,
			createdAt: completedAt,
			updatedAt: completedAt,
		});
		backgroundTaskService.beginAgentContinuation(subagentNarratorId);
		try {
			expect(await backgroundTaskService.cleanupCompleted(-1)).toBe(0);
			expect(await backgroundTaskService.getById(subagentNarratorId)).not.toBeNull();
		} finally {
			backgroundTaskService.endAgentContinuation(subagentNarratorId);
		}
		expect(await backgroundTaskService.cleanupCompleted(-1)).toBe(1);
	});

	test("preserves protected running Agent rows during planned-update startup", async () => {
		const { parentNarratorId, subagentNarratorId } = await seedAgentTaskEntities("protected");
		await db
			.update(narrators)
			.set({ isBackground: true, backgroundStatus: "running", status: "working" })
			.where(eq(narrators.id, subagentNarratorId));
		backgroundOccupancyStore.refreshNarrator(subagentNarratorId);
		await backgroundOccupancyStore.flush();
		await backgroundTaskService.createAgentTask({
			id: subagentNarratorId,
			subagentNarratorId,
			subagentType: "general",
			binding: { deliverTo: { narratorId: parentNarratorId, toolUseId: "test-tool-use" } },
		});

		expect(
			await backgroundTaskService.recoverStaleAgentTasksAfterRestart(new Set([subagentNarratorId])),
		).toBe(0);
		expect(await backgroundTaskService.getById(subagentNarratorId)).toMatchObject({
			status: "running",
		});
		const protectedNarrator = await db.query.narrators.findFirst({
			where: eq(narrators.id, subagentNarratorId),
		});
		expect(protectedNarrator).toMatchObject({
			isBackground: true,
			backgroundStatus: "running",
		});
	});

	test("serves a bounded live tail for a running bash task, then the stored tail", async () => {
		const { parentNarratorId } = await seedAgentTaskEntities("tail");
		const taskId = "bash-tail-task";
		await backgroundTaskService.createBashTask({
			id: taskId,
			parentNarratorId,
			command: "echo hello && sleep 1",
			title: "tail probe",
		});

		// Nothing emitted yet: a running task reports an empty live tail, not the
		// (still null) stored column.
		expect(await backgroundTaskService.readOutputTail(taskId)).toMatchObject({
			status: "running",
			type: "bash",
			command: "echo hello && sleep 1",
			tail: "",
			totalChars: 0,
			truncated: false,
			live: true,
		});

		// Chunk boundaries must not leak into the tail: ask for fewer chars than the
		// last chunk contains and the result is still a clean suffix of the stream.
		backgroundTaskService.appendOutput(taskId, "aaaa");
		backgroundTaskService.appendOutput(taskId, "bbbb");
		backgroundTaskService.appendOutput(taskId, "cccc");
		const partial = await backgroundTaskService.readOutputTail(taskId, 6);
		expect(partial).toMatchObject({
			tail: "bbcccc",
			totalChars: 12,
			truncated: true,
			live: true,
		});

		// A tail wider than the buffer returns everything without duplication.
		expect(await backgroundTaskService.readOutputTail(taskId, 100)).toMatchObject({
			tail: "aaaabbbbcccc",
			totalChars: 12,
			truncated: false,
		});

		// Once terminal the live buffer is gone; the tail comes from the stored column.
		await backgroundTaskService.markCompleted(taskId, "aaaabbbbcccc\ndone", 0);
		const finished = await backgroundTaskService.readOutputTail(taskId, 5);
		expect(finished).toMatchObject({
			status: "completed",
			exitCode: 0,
			tail: "\ndone",
			totalChars: 17,
			truncated: true,
			live: false,
		});
	});

	test("readOutputTail reports a missing task as null", async () => {
		expect(await backgroundTaskService.readOutputTail("no-such-task")).toBeNull();
	});

	test("reaps stale running bash rows after an unclean restart", async () => {
		// The leak this closes: recovery filtered `type = "agent"`, so a bash row stayed at
		// `running` forever after an unclean exit. Its child process is gone, so no
		// markCompleted can ever fire; `Await` would wait out its whole timeout on an
		// event that cannot arrive; and `cleanupCompleted`'s `ne(status,"running")` refuses
		// to reap it, so the row outlives the database's usefulness.
		const { parentNarratorId } = await seedAgentTaskEntities("bash-restart");
		const taskId = "bash-stale-task";
		await backgroundTaskService.createBashTask({
			id: taskId,
			parentNarratorId,
			command: "sleep 100",
			title: "orphan probe",
		});

		expect(await backgroundTaskService.recoverStaleTasksAfterRestart()).toBe(1);
		expect(await backgroundTaskService.getById(taskId)).toMatchObject({
			status: "failed",
			output: "Execution outcome unknown after restart; the command was not rerun.",
			type: "bash",
		});
	});

	test("reaps a stale bash row even when the protection set names it", async () => {
		// `narrator_tool_continuations` has no `background_bash` kind, so a background
		// command has no resume path — nothing can re-adopt a dead child process. A bash id
		// appearing in the protected set can therefore only be stale bookkeeping, and
		// honouring it would reintroduce exactly the permanent `running` leak.
		const { parentNarratorId } = await seedAgentTaskEntities("bash-protected");
		const taskId = "bash-protected-task";
		await backgroundTaskService.createBashTask({
			id: taskId,
			parentNarratorId,
			command: "sleep 100",
			title: "protected probe",
		});

		expect(await backgroundTaskService.recoverStaleTasksAfterRestart(new Set([taskId]))).toBe(1);
		expect(await backgroundTaskService.getById(taskId)).toMatchObject({
			status: "failed",
			output: "Execution outcome unknown after restart; the command was not rerun.",
		});
	});

	test("a reaped bash row unblocks Await instead of stranding it", async () => {
		// The property that matters to the model: reaching a terminal state is what lets a
		// pending `Await` return. Before the fix the row stayed `running`, so this wait
		// could only end by timing out.
		const { parentNarratorId } = await seedAgentTaskEntities("bash-await");
		const taskId = "bash-await-task";
		await backgroundTaskService.createBashTask({
			id: taskId,
			parentNarratorId,
			command: "sleep 100",
			title: "await probe",
		});

		const waiting = backgroundTaskService.waitForCompletion(taskId, 15_000);
		await backgroundTaskService.recoverStaleTasksAfterRestart();
		// The post-subscription recheck can still be waiting for a DB Worker. Let the
		// normal event loop deliver it instead of entering Bun's nested `.resolves` loop.
		expect(await waiting).toMatchObject({
			status: "failed",
			terminalResultReceived: true,
			output: "Execution outcome unknown after restart; the command was not rerun.",
		});
	}, 20_000);

	test("a reaped bash row satisfies the predicate cleanupCompleted reaps on", async () => {
		// The second half of the leak: `cleanupCompleted` deletes only rows that are BOTH
		// non-running and older than the retention cutoff, so a permanently-running row was
		// also permanently un-reapable — the table grew without bound.
		//
		// This asserts the row's own reapability (terminal status + a completedAt to compare
		// against) rather than calling `cleanupCompleted`, deliberately:
		//   - that function is global, so invoking it here would delete OTHER tests' rows
		//     from the shared database and make this suite order-dependent;
		//   - its `completedAt < cutoff` is a STRICT comparison, so a just-reaped row is
		//     never old enough at `olderThanMs: 0` — asserting through it would be a race on
		//     clock resolution, not a statement about recovery.
		const { parentNarratorId } = await seedAgentTaskEntities("bash-cleanup");
		const taskId = "bash-cleanup-task";
		await backgroundTaskService.createBashTask({
			id: taskId,
			parentNarratorId,
			command: "sleep 100",
			title: "cleanup probe",
		});

		// While running it fails the predicate on both counts — this is the leak.
		const running = await backgroundTaskService.getById(taskId);
		expect(running).toMatchObject({ status: "running", completedAt: null });

		await backgroundTaskService.recoverStaleTasksAfterRestart();

		const reaped = await backgroundTaskService.getById(taskId);
		expect(reaped?.status).not.toBe("running");
		// A timestamp to compare against, which a running row never had.
		expect(typeof reaped?.completedAt).toBe("string");
	});

	test("recovers stale running Agent rows after an unclean restart", async () => {
		const { parentNarratorId, subagentNarratorId } = await seedAgentTaskEntities("restart");
		await db
			.update(narrators)
			.set({ isBackground: true, backgroundStatus: "running" })
			.where(eq(narrators.id, subagentNarratorId));
		backgroundOccupancyStore.refreshNarrator(subagentNarratorId);
		await backgroundOccupancyStore.flush();
		await backgroundTaskService.createAgentTask({
			id: subagentNarratorId,
			subagentNarratorId,
			subagentType: "general",
			binding: { deliverTo: { narratorId: parentNarratorId, toolUseId: "test-tool-use" } },
		});

		expect(await backgroundTaskService.recoverStaleAgentTasksAfterRestart()).toBe(1);
		expect(await backgroundTaskService.getById(subagentNarratorId)).toMatchObject({
			status: "cancelled",
			output: null,
			outputBytes: 0,
		});
		const recoveredNarrator = await db.query.narrators.findFirst({
			where: eq(narrators.id, subagentNarratorId),
		});
		expect(recoveredNarrator).toMatchObject({
			isBackground: false,
			backgroundStatus: "cancelled",
		});
	});
});
