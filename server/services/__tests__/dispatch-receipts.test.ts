import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { and, eq } from "drizzle-orm";
import { cleanDb, readTestMessageContent } from "../../../tests/setup";
import {
	agentMessageTasks,
	narratorBufferedMessages,
	narratorMessages,
	narrators,
	users,
} from "../../db/schema";
import type { ProviderAdapter } from "../../lib/agent/provider";
import { withRuntimePolicyTrait } from "../../lib/runtime-policy-trait";
import type { ExecuteLoopOptions, ExecuteLoopResult } from "../narrator-executor";
import type { ActiveNarrator } from "../narrator-session-state";

/**
 * The real run service, orchestrator and inbox over the isolated file database the read
 * workers share; only the model pass is scripted.
 */
const { db, sqlite } = await import("../../db");
const provider = await import("../../lib/agent/provider");
const executor = await import("../narrator-executor");
const inbox = await import("../agent-runtime/inbox");
const { writeAgentSteps } = await import("../agent-steps");
const { drainCommunicationWork } = await import("../agent-runtime/async-work");
const { getExecutionOwner } = await import("../agent-runtime/ownership");
const { controlRun, startNarratorRun } = await import("../agent-runtime/run");
const { activeNarrators } = await import("../narrator-session-state");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");
const { compileDelegationCeiling } = await import("../custom-subagent-service");
const { settings } = await import("../../lib/settings");
const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");

const MODEL = "dispatchfixture:model";
const never = () => {
	throw new Error("The model is scripted");
};
const unregister = provider.registerExternalProviderResolver({
	resolve: (name) =>
		name === "dispatchfixture"
			? ({
					formatTools: () => [],
					buildHistory: async (messages) => ({
						history: messages.map(({ role, contentJson }) => ({ role, content: contentJson })),
					}),
					injectSystemPrompt: () => {},
					chat: never,
					generate: async () => never(),
					generateWithMeta: async () => never(),
					generateWithHistory: async () => never(),
				} as ProviderAdapter)
			: null,
	listReadiness: () => [],
});
const ceiling = withRuntimePolicyTrait([], await compileDelegationCeiling("general"));
const ids = ["boss", "child", "helper"];
const done: ExecuteLoopResult = {
	finalText: "done",
	hasError: false,
	shouldUpdateTitle: false,
	completedAssistantTurn: true,
	completedNaturally: true,
};
type Step = ExecuteLoopResult | ((options: ExecuteLoopOptions) => Promise<ExecuteLoopResult>);
let wakes: string[] = [];

beforeEach(async () => {
	backgroundOccupancyStore.resetForTests();
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	await backgroundOccupancyStore.start();
	settings.agent.autoContinuationMode = "off";
	const now = new Date().toISOString();
	db.insert(users).values({ id: "u", username: "u", passwordHash: "x", createdAt: now }).run();
	for (const id of ids)
		db.insert(narrators)
			.values({
				id,
				title: `${id} title`,
				type: id === "boss" ? "primary" : "subagent",
				variant: id === "boss" ? "primary" : "subagent:general",
				parentNarratorId: id === "boss" ? null : id === "child" ? "boss" : "child",
				traits: id === "boss" ? [] : ceiling,
				model: MODEL,
				cwd: process.env.HOME,
				status: "idle",
				createdAt: now,
				updatedAt: now,
			})
			.run();
	wakes = [];
	spyOn(inbox, "wakeInboxIfEligible").mockImplementation(async (id) => {
		wakes.push(id);
		return false;
	});
});
afterEach(async () => {
	await drainCommunicationWork();
	for (const id of ids) {
		getExecutionOwner(id)?.release();
		activeNarrators.delete(id);
	}
	mock.restore();
});
afterAll(async () => {
	await closePrefixSnapshotStore();
	backgroundOccupancyStore.resetForTests();
	unregister();
	await shutdownDbWorkerPool();
});

function dispatch(id: string, senderId: string, recipientId: string, createdAt = new Date()) {
	db.insert(agentMessageTasks)
		.values({
			sourceInboxId: id,
			senderId,
			recipientId,
			text: `task ${id}`,
			createdAt: createdAt.toISOString(),
		})
		.run();
}
const receipt = (id: string) =>
	db
		.update(agentMessageTasks)
		.set({ receiptInboxId: `${id}-receipt` })
		.where(eq(agentMessageTasks.sourceInboxId, id))
		.run();
/** Notices about dispatches still queued for a session. */
const queued = (narratorId: string) =>
	db
		.select()
		.from(narratorBufferedMessages)
		.where(
			and(
				eq(narratorBufferedMessages.narratorId, narratorId),
				eq(narratorBufferedMessages.kind, "task_notice"),
				eq(narratorBufferedMessages.state, "queued"),
			),
		)
		.all();
const reminders = (narratorId: string) =>
	db
		.select()
		.from(narratorMessages)
		.where(eq(narratorMessages.narratorId, narratorId))
		.all()
		.filter((row) => row.contentText?.includes("has no receipt yet"));

async function run(id: string, script: Step[], traits?: string[]) {
	if (traits) db.update(narrators).set({ traits }).where(eq(narrators.id, id)).run();
	const session = {
		narratorId: id,
		conversationId: `${id}-conversation`,
		cwd: process.env.HOME as string,
		model: MODEL,
		provider: "dispatchfixture",
		systemPrompt: null,
		events: new EventEmitter(),
		alive: true,
		locale: "en",
		abortController: new AbortController(),
		_enabledOptionalTools: new Set(),
		_disabledTools: new Set(),
		_blockedSkills: { all: false, names: new Set() },
		_substatus: new Set(),
	} as unknown as ActiveNarrator;
	activeNarrators.set(id, session);
	let passes = 0;
	const execute = spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
		const step = script[passes++];
		if (!step) throw new Error("Unexpected extra model pass");
		return typeof step === "function" ? step(options) : { ...step };
	});
	const handle = await startNarratorRun({
		narratorId: id,
		locale: "en",
		text: "go",
		principal: "u",
		active: session,
	});
	const result = await handle.completion;
	execute.mockRestore();
	return { result, passes };
}

test("a session without open dispatches ends in one pass", async () => {
	dispatch("closed", "boss", "child");
	receipt("closed");
	expect((await run("child", [done])).passes).toBe(1);
	expect(reminders("child")).toHaveLength(0);
	expect(queued("boss")).toHaveLength(0);
});

test("a missing receipt is asked for once, and answered in time the assigner hears nothing", async () => {
	dispatch("t1", "boss", "child");
	const { passes } = await run("child", [
		done,
		async () => {
			receipt("t1");
			return done;
		},
	]);
	expect(passes).toBe(2);
	const [reminder] = reminders("child");
	expect(reminder.contentText).toContain('Send({ resolve: "t1"');
	expect(reminder.contentText).toContain("task t1");
	expect(queued("boss")).toHaveLength(0);
	expect(wakes).not.toContain("boss");
});

test("still no receipt: the assigner is told once and woken; later runs repeat neither", async () => {
	dispatch("t1", "boss", "child");
	expect((await run("child", [done, done])).passes).toBe(2);
	const [notice, ...rest] = queued("boss");
	expect(rest).toHaveLength(0);
	expect(notice.text).toContain("Not delivered");
	expect(notice.text).toContain('"child title" (child)');
	expect(notice.text).toContain("t1");
	expect(wakes).toContain("boss");

	wakes = [];
	expect((await run("child", [done])).passes).toBe(1);
	expect(reminders("child")).toHaveLength(1);
	expect(queued("boss")).toHaveLength(1);
	expect(wakes).not.toContain("boss");
	// The dispatch itself stays open for a late receipt.
	expect(db.select().from(agentMessageTasks).get()?.receiptInboxId).toBeNull();
});

test("the notice says how far the agent got, by its own step list", async () => {
	settings.outline.replaceSpec = true;
	dispatch("t1", "boss", "child");
	await writeAgentSteps("child", [
		{ text: "read the code", status: "done" },
		{ text: "write the fix", status: "doing" },
	]);
	await run("child", [done, done]);
	expect(queued("boss")[0].text).toContain(
		'1/2 of its steps are done; it stopped at "write the fix".',
	);
	settings.outline.replaceSpec = false;
});

test("the assigner reads the notice as a labelled system message on its next run", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [done, done]);
	await run("boss", [done]);
	const row = db
		.select()
		.from(narratorMessages)
		.where(eq(narratorMessages.narratorId, "boss"))
		.all()
		.find((message) => message.contentText?.includes("Not delivered"));
	expect(row?.role).toBe("sys");
	expect(JSON.stringify(readTestMessageContent(sqlite, row?.id ?? ""))).toContain(
		"dispatch_undelivered",
	);
	expect(queued("boss")).toHaveLength(0);
});

test("a session waiting for its own dispatch is left alone until that one is known undelivered", async () => {
	dispatch("t1", "boss", "child");
	dispatch("t2", "child", "helper");
	expect((await run("child", [done])).passes).toBe(1);
	expect(reminders("child")).toHaveLength(0);
	expect(queued("boss")).toHaveLength(0);

	await run("helper", [done, done]);
	expect(queued("child")).toHaveLength(1);
	expect((await run("child", [done, done])).passes).toBe(2);
	expect(queued("boss")).toHaveLength(1);
});

test("background work and an open question to a person count as waiting", async () => {
	dispatch("t1", "boss", "child");
	const busy = spyOn(backgroundOccupancyStore, "countActiveWakeWork").mockReturnValue(1);
	expect((await run("child", [done])).passes).toBe(1);
	busy.mockRestore();
	const questions = await import("../narrator-question-service");
	const open = spyOn(questions, "countOpenAsyncQuestions").mockResolvedValue(1);
	expect((await run("child", [done])).passes).toBe(1);
	open.mockRestore();
	expect(queued("boss")).toHaveLength(0);
});

test("plan mode waits for a person: no reminder and no notice", async () => {
	dispatch("t1", "boss", "child");
	expect((await run("child", [done], [...ceiling, "plan"])).passes).toBe(1);
	expect(queued("boss")).toHaveLength(0);
});

test("a failed run is not reminded; the assigner is told it failed", async () => {
	dispatch("t1", "boss", "child");
	const { result, passes } = await run("child", [{ ...done, hasError: true, finalText: "boom" }]);
	expect(result.hasError).toBe(true);
	expect(passes).toBe(1);
	expect(reminders("child")).toHaveLength(0);
	expect(queued("boss")[0].text).toContain("ended with an error");
	expect(wakes).toContain("boss");
});

test("a run someone stopped leaves a note that does not start the assigner", async () => {
	dispatch("t1", "boss", "child");
	const stop = async () => {
		await controlRun("child", { kind: "stop" });
		return { ...done, aborted: true, completedNaturally: false };
	};
	await run("child", [stop]);
	const [notice] = queued("boss");
	expect(notice.text).toContain("was stopped");
	expect(JSON.parse(notice.metadataJson ?? "{}").passive).toBe(true);
	expect(wakes).not.toContain("boss");
	expect(await inbox.hasWakeEligibleInboxWork("boss")).toBe(false);

	// Continued later and ended by itself: the assigner is told, this time to act on it.
	await run("child", [done, done]);
	expect(queued("boss")).toHaveLength(2);
	expect(wakes).toContain("boss");
});

test("a run cut short for a message is not an end", async () => {
	dispatch("t1", "boss", "child");
	const cutIn = async () => {
		await controlRun("child", { kind: "interrupt" });
		return { ...done, aborted: true, completedNaturally: false };
	};
	await run("child", [cutIn]);
	expect(queued("boss")).toHaveLength(0);
});

test("old dispatches and those of an archived assigner are history", async () => {
	dispatch("old", "boss", "child", new Date(Date.now() - 8 * 24 * 60 * 60 * 1000));
	expect((await run("child", [done])).passes).toBe(1);
	dispatch("t1", "boss", "child");
	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "boss")).run();
	expect((await run("child", [done])).passes).toBe(1);
	expect(queued("boss")).toHaveLength(0);
});
