import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import {
	backgroundTasks,
	fileChangeExecutionSegments,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	runtimePublicationOutbox,
} from "../../db/schema";
import { generateId } from "../../lib/id";
import { settings } from "../../lib/settings";
import * as websocket from "../../websocket/narrator-ws";
import { getExecutionOwner, getRunControl } from "../agent-runtime/ownership";
import { getRuntimePublicationService } from "../agent-runtime/publication";
import * as passExecutor from "../narrator-executor";
import { clearAliasRegistry } from "../subagent-alias";
import { readSubagentExecutionBoundary } from "../subagent-execution-boundary";
import { runSubagent } from "../subagent-runner";

/** No run of `id` is live: the run service released its owner. */
const runEnded = (id: string) => !getExecutionOwner(id) && !getRunControl(id);

// tests/preload.ts gives this real DB a temporary NARRAFORK_HOME. Only delete
// rows owned by this fixture; never sweep a shared DB or touch a running service.
const ids: string[] = [];
const MODEL = "anthropic:claude-sonnet-4-20250514";
const originalProviders = settings.anthropicProviders;
const originalDefaultModel = settings.agent.defaultModel;
const originalAllowedModels = settings.agent.subagentAllowedModels;
const broadcasts: Array<{ target: string; event: unknown }> = [];
let parentId: string;
let releaseExecution: (() => void) | undefined;
let activeChildId: string | undefined;
let restoreSpies: Array<() => void> = [];

async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for background runner");
		await Bun.sleep(5);
	}
}

beforeEach(async () => {
	parentId = generateId();
	ids.push(parentId);
	broadcasts.length = 0;
	activeChildId = undefined;
	releaseExecution = undefined;
	settings.anthropicProviders = [
		{
			id: "independent-create-test",
			name: "Test provider (no network)",
			prefix: "anthropic",
			apiKey: "not-a-real-key",
			baseUrl: "https://independent-create.invalid",
			defaultModel: "claude-sonnet-4-20250514",
		},
	];
	settings.agent.defaultModel = MODEL;
	settings.agent.subagentAllowedModels = { general: [MODEL], explore: [], plan: [] };
	const now = new Date().toISOString();
	await db.insert(narrators).values({
		id: parentId,
		type: "primary",
		variant: "primary",
		status: "working",
		model: MODEL,
		cwd: process.env.HOME,
		createdAt: now,
		updatedAt: now,
	});
	const broadcast = spyOn(websocket, "broadcastToNarrator").mockImplementation((target, event) => {
		broadcasts.push({ target, event });
	});
	const network = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			() => {
				throw new Error("Real model/network access is forbidden in creation tests");
			},
			{ preconnect: () => {} },
		),
	);
	restoreSpies = [() => broadcast.mockRestore(), () => network.mockRestore()];
});

afterEach(async () => {
	// Release even when an assertion failed, then wait for the fire-and-forget
	// runner's finally block before removing its rows or restoring the executor.
	releaseExecution?.();
	if (activeChildId) {
		const child = activeChildId;
		await until(() => runEnded(child));
	}
	for (const restore of restoreSpies.reverse()) restore();
	settings.anthropicProviders = originalProviders;
	settings.agent.defaultModel = originalDefaultModel;
	settings.agent.subagentAllowedModels = originalAllowedModels;
	for (const id of ids) {
		clearAliasRegistry(id);
	}
	if (ids.length) {
		await db.delete(narratorToolCalls).where(inArray(narratorToolCalls.narratorId, ids));
		await db
			.delete(fileChangeExecutionSegments)
			.where(inArray(fileChangeExecutionSegments.narratorId, ids));
		await db.delete(narratorMessageRefs).where(inArray(narratorMessageRefs.narratorId, ids));
		await db.delete(narratorMessages).where(inArray(narratorMessages.narratorId, ids));
		// Child first: parentNarratorId is a real FK.
		for (const id of [...ids].reverse()) await db.delete(narrators).where(eq(narrators.id, id));
	}
	ids.length = 0;
});

/** A durable v1 receipt for the parent's Agent call, as the live tool executor records it. */
async function insertParentAgentCall(toolUseId: string) {
	const now = new Date().toISOString();
	const callId = generateId();
	const segmentId = generateId();
	const messageId = generateId();
	await db.insert(fileChangeExecutionSegments).values({
		id: segmentId,
		narratorId: parentId,
		sourceToolCallId: callId,
		sourceExecutionAttempt: 1,
		createdAt: now,
	});
	await db.insert(narratorMessages).values({
		id: messageId,
		narratorId: parentId,
		role: "assistant",
		contentJson: [],
		createdAt: now,
	});
	await db
		.insert(narratorMessageRefs)
		.values({ id: generateId(), narratorId: parentId, messageId, seq: 1 });
	await db.insert(narratorToolCalls).values({
		id: callId,
		messageId,
		narratorId: parentId,
		toolUseId,
		toolName: "Agent",
		inputJson: {},
		status: "running",
		executionStartedAt: now,
		executionAttempt: 1,
		executionIdentityVersion: 1,
		executionSegmentId: segmentId,
		createdAt: now,
	});
	return { toolCallId: callId, attempt: 1, executionSegmentId: segmentId };
}

function input() {
	return {
		parentNarratorId: parentId,
		toolUseId: generateId(),
		subagentType: "general",
		prompt: "do the work",
		cwd: process.env.HOME as string,
		title: "Independent child",
		model: MODEL,
		locale: "en",
		signal: new AbortController().signal,
		onCreated(id: string) {
			activeChildId = id;
			ids.push(id);
		},
	};
}
function createdId() {
	if (!activeChildId) throw new Error("Agent creation did not register a child");
	return activeChildId;
}
function childRow(id: string) {
	return db.select().from(narrators).where(eq(narrators.id, id)).get();
}
/** The child's result never reaches the parent; only the system's word on a dead task may. */
function expectNoDelivery(id: string, undelivered = false) {
	expect(db.select().from(backgroundTasks).where(eq(backgroundTasks.id, id)).get()).toBeUndefined();
	expect(
		db.select().from(runtimePublicationOutbox).where(eq(runtimePublicationOutbox.taskId, id)).all(),
	).toEqual([]);
	expect(
		db
			.select()
			.from(narratorBufferedMessages)
			.where(eq(narratorBufferedMessages.narratorId, parentId))
			.all()
			.map((row) => row.sourceKey?.split(":")[0]),
	).toEqual(undelivered ? ["dispatch-undelivered"] : []);
	expect(
		broadcasts.filter(
			({ event }) => (event as { type: string }).type === "background_task_started",
		),
	).toEqual([]);
}

describe("independent Agent admission", () => {
	test("a refusing work item archives the new session without admitting the run", async () => {
		const runtime = await import("../agent-runtime/run");
		const start = spyOn(runtime, "startNarratorRun");
		restoreSpies.push(() => start.mockRestore());
		const refusal = new Error("Work item already has a worker");
		const req = input();
		await expect(
			runSubagent({
				...req,
				onCreated: (id) => {
					req.onCreated(id);
					throw refusal;
				},
			}),
		).rejects.toBe(refusal);
		expect(start).not.toHaveBeenCalled();
		expect(childRow(createdId())).toMatchObject({ status: "archived" });
		expectNoDelivery(createdId());
	});
	test.each(["registration", "start"] as const)(
		"failure in %s archives the unstarted session and preserves the error",
		async (phase) => {
			const runtime = await import("../agent-runtime/run");
			const failure = new Error(`refused ${phase}`);
			const fail =
				phase === "start"
					? spyOn(runtime, "startNarratorRun").mockRejectedValue(failure)
					: spyOn(getRuntimePublicationService(), "startRun").mockRejectedValue(failure);
			restoreSpies.push(() => fail.mockRestore());
			await expect(runSubagent(input())).rejects.toBe(failure);
			expect(childRow(createdId())).toMatchObject({ status: "archived" });
			expect(runEnded(createdId())).toBe(true);
			expectNoDelivery(createdId());
		},
	);
	test.each(["owned", "admission_closed"] as const)(
		"refused admission (%s) archives only an unowned session",
		async (reason) => {
			const runtime = await import("../agent-runtime/run");
			const terminal = Promise.resolve({
				started: false,
				output: "",
				finalText: "",
				hasError: false,
				interrupted: false,
				timedOut: false,
			});
			const start = spyOn(runtime, "startNarratorRun").mockResolvedValue({
				started: false,
				notStartedReason: reason,
				terminal,
				completion: terminal,
			});
			restoreSpies.push(() => start.mockRestore());
			await expect(runSubagent(input())).rejects.toThrow(reason);
			expect(childRow(createdId())?.status === "archived").toBe(reason === "admission_closed");
			expectNoDelivery(createdId());
		},
	);
	test.each(["success", "error", "throw"] as const)(
		"returns the immutable launch receipt before a %s terminal",
		async (outcome) => {
			const gate = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			releaseExecution = gate.resolve;
			const execute = spyOn(passExecutor, "executeAgentLoop").mockImplementation(async () => {
				entered.resolve();
				await gate.promise;
				if (outcome === "throw") throw new Error("Child exception");
				return {
					finalText: "child answer",
					hasError: outcome === "error",
					shouldUpdateTitle: false,
				};
			});
			restoreSpies.push(() => execute.mockRestore());
			const req = input();
			const caller = new AbortController();
			const { eventBus } = await import("../../lib/event-bus");
			const lifecycle: unknown[] = [];
			const onCompleted = (event: unknown) => {
				lifecycle.push(event);
			};
			eventBus.on("narrator:subagent_completed", onCompleted);
			restoreSpies.push(() => eventBus.off("narrator:subagent_completed", onCompleted));
			const binding = await insertParentAgentCall(req.toolUseId);
			const task = `${"Check the implementation. ".repeat(12)}Keep the fixture unchanged.`;
			const { narratorService } = await import("../narrator-service");
			const initial = spyOn(narratorService, "persistSubagentUserMessage");
			restoreSpies.push(() => initial.mockRestore());
			const output = await runSubagent({
				...req,
				task,
				toolCallBinding: binding,
				signal: caller.signal,
			});
			const id = createdId();
			expect(output).toBe(
				`<subagent_id>independent-child</subagent_id>\n\n[Independent child](nf-agent://open?id=${id})`,
			);
			await entered.promise;
			expect(initial.mock.calls[0]?.[1]).toBe(`${req.prompt}\n\nTask: ${task}`);
			const run = getRunControl(id);
			if (!run) throw new Error("Expected the child to be running while the model is blocked");
			expect(run.logicalRunId).toBeTruthy();
			expect(childRow(id)?.originToolCallId).toBe(binding.toolCallId);
			expect(await readSubagentExecutionBoundary(id)).toMatchObject({
				sourceToolCallId: binding.toolCallId,
				executionAttempt: 1,
				executionSegmentId: binding.executionSegmentId,
			});
			expectNoDelivery(id);
			caller.abort("caller turn ended");
			expect(run.cancel.signal.aborted).toBe(false);
			gate.resolve();
			const result = await run.terminal;
			expect(result.hasError).toBe(outcome !== "success");
			expect(runEnded(id)).toBe(true);
			expect(childRow(id)?.status).toBe("idle");
			// The team work-item observer needs identity, not a copy of the answer.
			expect(lifecycle).toEqual([
				{
					type: "narrator:subagent_completed",
					narratorId: id,
					parentNarratorId: parentId,
					toolUseId: req.toolUseId,
				},
			]);
			expectNoDelivery(id, outcome !== "success");
			expect(
				db
					.select()
					.from(narratorToolCalls)
					.where(eq(narratorToolCalls.id, binding.toolCallId))
					.get()?.status,
			).toBe("running");
		},
	);
	test.each([
		["a briefing", '[Team awareness] Other work in this project:\n- your team: "Schema"'],
		["whitespace only", " \n\t "],
	] as const)(
		"an appendix (%s) follows the first message, never the task",
		async (_name, appendix) => {
			const gate = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			releaseExecution = gate.resolve;
			const execute = spyOn(passExecutor, "executeAgentLoop").mockImplementation(async () => {
				entered.resolve();
				await gate.promise;
				return { finalText: "done", hasError: false, shouldUpdateTitle: false };
			});
			restoreSpies.push(() => execute.mockRestore());
			const req = input();
			const binding = await insertParentAgentCall(req.toolUseId);
			const { narratorService } = await import("../narrator-service");
			// Observed, not replaced: the message is really saved.
			const initial = spyOn(narratorService, "persistSubagentUserMessage");
			restoreSpies.push(() => initial.mockRestore());
			await runSubagent({ ...req, task: "Fix the parser.", appendix, toolCallBinding: binding });
			await entered.promise;
			const id = createdId();
			const asked = `${req.prompt}\n\nTask: Fix the parser.`;
			const expected = appendix.trim() ? `${asked}\n\n${appendix}` : asked;
			const call = initial.mock.calls[0];
			expect(call?.[1]).toBe(expected);
			expect((call?.[3] as { messageTask?: { text: string } } | undefined)?.messageTask?.text).toBe(
				"Fix the parser.",
			);
			const saved = db
				.select({ text: narratorMessages.contentText })
				.from(narratorMessages)
				.where(eq(narratorMessages.narratorId, id))
				.all()
				.map((row) => row.text ?? "");
			expect(saved.some((text) => text.includes(expected))).toBe(true);
			if (!appendix.trim())
				expect(saved.some((text) => text.includes("Task: Fix the parser.\n"))).toBe(false);
			gate.resolve();
			await getRunControl(id)?.terminal;
		},
	);
});
