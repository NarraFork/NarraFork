/** Races at independent run admission and settlement must not deliver a child result. */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	backgroundTasks,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	runtimePublicationOutbox,
} from "../../db/schema";
import type { ProviderAdapter } from "../../lib/agent/provider";
import type { ExecuteLoopOptions, ExecuteLoopResult } from "../narrator-executor";
import {
	closeRuntimeTestDb,
	drainRuntimeTestWork,
	getRuntimeTestDb,
} from "./agent-runtime-test-database";

const fixture = getRuntimeTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const { registerExternalProviderResolver } = await import("../../lib/agent/provider");
const { settings } = await import("../../lib/settings");
const executor = await import("../narrator-executor");
const { controlRun, startNarratorRun, stopNarratorRunAdmission } = await import(
	"../agent-runtime/run"
);
const { getExecutionOwner, getRunControl, tryClaimExecution } = await import(
	"../agent-runtime/ownership"
);
const { activeNarrators } = await import("../narrator-session-state");
const session = await import("../narrator-session");
const { backgroundTaskService } = await import("../background-task-service");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");
const provider: ProviderAdapter = {
	formatTools: () => [],
	buildHistory: async () => ({ history: [] }),
	injectSystemPrompt: () => {},
	chat() {
		throw new Error("Test must never call a model");
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
const unregisterProvider = registerExternalProviderResolver({
	resolve: (name) => (name === "test" ? provider : null),
	listReadiness: () => [],
});

const CALLER = "race-caller";
const RUN = "race-run";
const ORIGIN = "race-origin";
const ORIGIN_ROW = "race-origin-row";
const NOW = "2026-09-30T00:00:00.000Z";
let cwd: string;
let seq = 0;

beforeEach(async () => {
	backgroundOccupancyStore.resetForTests();
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	await backgroundOccupancyStore.start();
	seq = 0;
	settings.agent.autoContinuationMode = "off";
	cwd = mkdtempSync(join(tmpdir(), "nf-run-races-"));
});
afterEach(async () => {
	getExecutionOwner(RUN)?.release();
	activeNarrators.delete(RUN);
	await drainRuntimeTestWork();
	mock.restore();
	backgroundOccupancyStore.resetForTests();
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	rmSync(cwd, { recursive: true, force: true });
});
afterAll(async () => {
	await closeRuntimeTestDb(sqlite, { sessionTails: true });
	unregisterProvider();
	mock.module("../../db", () => realDb);
});

function seed() {
	db.insert(narrators)
		.values([
			{ id: CALLER, variant: "primary", model: "test:model", cwd, createdAt: NOW, updatedAt: NOW },
			{
				id: RUN,
				type: "subagent",
				variant: "subagent:general",
				parentNarratorId: CALLER,
				policySourceNarratorId: CALLER,
				subagentType: "general",
				cwd,
				status: "idle",
				model: "test:model",
				autoContinuationOverride: "off",
				createdAt: NOW,
				updatedAt: NOW,
			},
		])
		.run();
	db.insert(narratorMessages)
		.values({
			id: "origin-message",
			narratorId: CALLER,
			role: "assistant",
			contentJson: [{ type: "tool_use", id: ORIGIN, name: "Agent", input: {} }],
			createdAt: NOW,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: "origin-ref", narratorId: CALLER, messageId: "origin-message", seq: seq++ })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: ORIGIN_ROW,
			narratorId: CALLER,
			messageId: "origin-message",
			toolUseId: ORIGIN,
			toolName: "Agent",
			inputJson: {},
			legacyOutputJson: "PENDING",
			status: "running",
			executionIdentityVersion: 1,
			executionAttempt: 1,
			createdAt: NOW,
		})
		.run();
}

/** Scripted model passes: each step may block, then replies with a persisted answer. */
function scriptPasses(
	steps: Array<(options: ExecuteLoopOptions) => Promise<Partial<ExecuteLoopResult> | undefined>>,
) {
	const calls: ExecuteLoopOptions[] = [];
	spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
		calls.push(options);
		const step = steps[calls.length - 1];
		const result = (step ? await step(options) : undefined) ?? {};
		const finalText = result.finalText ?? `reply ${calls.length}`;
		const id = `reply-${calls.length}-${seq}`;
		db.insert(narratorMessages)
			.values({
				id,
				narratorId: RUN,
				role: "assistant",
				contentText: finalText,
				contentJson: [{ type: "text", text: finalText }],
				parentToolUseId: ORIGIN,
				createdAt: NOW,
			})
			.run();
		db.insert(narratorMessageRefs)
			.values({ id: `ref-${id}`, narratorId: RUN, messageId: id, seq: seq++ })
			.run();
		return { finalText, hasError: false, shouldUpdateTitle: false, ...result } as ExecuteLoopResult;
	});
	return calls;
}

const toolOutput = () =>
	String(
		db.select().from(narratorToolCalls).where(eq(narratorToolCalls.id, ORIGIN_ROW)).get()
			?.legacyOutputJson,
	);
const taskRow = () => db.select().from(backgroundTasks).where(eq(backgroundTasks.id, RUN)).get();
const sessionRow = () => db.select().from(narrators).where(eq(narrators.id, RUN)).get();
const notices = () =>
	db
		.select()
		.from(narratorBufferedMessages)
		.where(
			and(
				eq(narratorBufferedMessages.narratorId, CALLER),
				eq(narratorBufferedMessages.kind, "task_notice"),
			),
		)
		.all();

function assertIsolated() {
	expect(toolOutput()).toBe("PENDING");
	expect(taskRow()).toBeUndefined();
	expect(notices()).toEqual([]);
	expect(
		db
			.select()
			.from(runtimePublicationOutbox)
			.where(eq(runtimePublicationOutbox.taskId, RUN))
			.all(),
	).toEqual([]);
}
const request = () => ({ narratorId: RUN, locale: "en" as const, text: "work", principal: null });

test("a duplicate start cannot steal or restart an admitted run", async () => {
	seed();
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const calls = scriptPasses([
		async () => {
			entered.resolve();
			await gate.promise;
			return { finalText: "one answer" };
		},
	]);
	const handle = await startNarratorRun(request());
	try {
		await entered.promise;
		const owner = getExecutionOwner(RUN);
		const duplicate = await startNarratorRun(request());
		expect(duplicate).toMatchObject({ started: false, notStartedReason: "owned" });
		expect((await duplicate.terminal).started).toBe(false);
		expect(getExecutionOwner(RUN)).toBe(owner);
	} finally {
		gate.resolve();
		await handle.completion;
	}
	expect(calls).toHaveLength(1);
	expect((await handle.terminal).finalText).toBe("one answer");
	expect(getExecutionOwner(RUN)).toBeUndefined();
	expect(await controlRun(RUN, { kind: "cancel" })).toBe(false);
	assertIsolated();
});

test("a child keeps its registered scheduled scope without inheriting a result destination", async () => {
	seed();
	const { getRuntimePublicationService } = await import("../agent-runtime/publication");
	const { binding } = await getRuntimePublicationService().startRun({
		narratorId: RUN,
		binding: {
			principal: { userId: null },
			scheduledTaskId: "scheduled-origin",
			crossRecallRestricted: true,
		},
	});
	const calls = scriptPasses([]);
	const child = await startNarratorRun({ ...request(), resumeRunId: binding.logicalRunId });
	expect(await child.completion).toMatchObject({
		logicalRunId: binding.logicalRunId,
		hasError: false,
	});
	expect(calls[0]?.config.scheduledTaskId).toBe("scheduled-origin");
	expect(calls[0]?.config.isCrossRecallRestricted?.()).toBe(true);
	const human = await startNarratorRun({ ...request(), freshHumanInput: true });
	const next = await human.completion;
	expect(next.hasError).toBe(false);
	expect(next.logicalRunId).not.toBe(binding.logicalRunId);
	expect(calls[1]?.config.scheduledTaskId).toBeUndefined();
	expect(calls[1]?.config.isCrossRecallRestricted?.()).toBe(false);
	assertIsolated();
});

test("a preparation failure releases the owner and keeps the error on the child", async () => {
	seed();
	const err = new Error("could not prepare session");
	spyOn(session, "ensureNarrator").mockRejectedValueOnce(err);
	const calls = scriptPasses([]);
	const handle = await startNarratorRun({ ...request(), skipModelReselect: true });
	await expect(handle.completion).rejects.toBe(err);
	expect(await handle.terminal).toMatchObject({
		started: true,
		hasError: true,
		finalText: expect.stringContaining(err.message),
	});
	expect(getExecutionOwner(RUN)).toBeUndefined();
	expect(sessionRow()?.substatus).toContain("error");
	expect(calls).toHaveLength(0);
	assertIsolated();
	const retry = await startNarratorRun(request());
	expect((await retry.completion).hasError).toBe(false);
	expect(calls).toHaveLength(1);
	assertIsolated();
});

test("an expired deadline ends the local run before the model and leaves the caller alone", async () => {
	seed();
	const calls = scriptPasses([]);
	const handle = await startNarratorRun({
		...request(),
		binding: { deadlineAt: new Date(Date.now() - 1000).toISOString() },
	});
	expect(await handle.completion).toMatchObject({
		timedOut: true,
		hasError: true,
		interrupted: false,
	});
	expect(sessionRow()?.substatus).toContain("timeout");
	expect(calls).toHaveLength(0);
	assertIsolated();
});

test("recovery of an already consumed legacy result does not replay the model or rewrite the call", async () => {
	seed();
	const logicalRunId = "legacy-run";
	const { runtimeAwaitedTerminalConsumptions } = await import("../../db/schema");
	db.update(narrators)
		.set({
			logicalRunId,
			status: "working",
			runtimeRegistrationJson: {
				version: 1,
				run: {
					logicalRunId,
					principal: { userId: null },
					deliverTo: { narratorId: CALLER, toolUseId: ORIGIN, toolCallId: ORIGIN_ROW, attempt: 1 },
				},
			},
		})
		.where(eq(narrators.id, RUN))
		.run();
	db.insert(runtimeAwaitedTerminalConsumptions)
		.values({
			producerKind: "agent",
			taskId: RUN,
			logicalRunId,
			recipientId: CALLER,
			consumedAt: NOW,
			sourceResultRef: "message-original:missing-snapshot",
		})
		.run();
	const calls = scriptPasses([]);
	for (let attempt = 0; attempt < 2; attempt++) {
		const recovery = await startNarratorRun({
			...request(),
			resumeRunId: logicalRunId,
			recovered: true,
		});
		expect((await recovery.completion).logicalRunId).toBe(logicalRunId);
		expect(getExecutionOwner(RUN)).toBeUndefined();
	}
	expect(calls).toHaveLength(0);
	expect(sessionRow()?.status).toBe("idle");
	assertIsolated();
});

test("with the occupancy store stopped for a restart, the task rows say what is pending", async () => {
	seed();
	const { hasPendingWork } = await import("../agent-runtime/pending-wake");
	await backgroundOccupancyStore.stop();
	expect(await hasPendingWork(RUN)).toBe(false);
	await backgroundTaskService.createBashTask({
		id: "pending-bash",
		parentNarratorId: RUN,
		command: "bun test",
	});
	expect(await hasPendingWork(RUN)).toBe(true);
});

test("not-started distinguishes another owner from closed admission", async () => {
	seed();
	const owner = tryClaimExecution(RUN, "run");
	if (!owner) throw new Error("Expected an unowned run");
	try {
		expect(await startNarratorRun(request())).toMatchObject({
			started: false,
			notStartedReason: "owned",
		});
	} finally {
		owner.release();
	}
	stopNarratorRunAdmission();
	expect(await startNarratorRun(request())).toMatchObject({
		started: false,
		notStartedReason: "admission_closed",
	});
	expect(getRunControl(RUN)).toBeUndefined();
	assertIsolated();
});
