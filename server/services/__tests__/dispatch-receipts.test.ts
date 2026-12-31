import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { and, eq } from "drizzle-orm";
import { cleanDb, readTestMessageContent } from "../../../tests/setup";
import {
	agentMessageTasks,
	narratorBufferedMessages,
	narratorCommunicationNodes,
	narratorMessages,
	narrators,
	narratorToolCalls,
	scheduledTaskRuns,
	scheduledTasks,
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
const { readAgentSteps, writeAgentSteps } = await import("../agent-steps");
const { sendSubagentMessageDetailed } = await import("../agent-communication");
const { recordScheduledRun } = await import("../scheduled-task-runs");
const { drainCommunicationWork } = await import("../agent-runtime/async-work");
const { getExecutionOwner } = await import("../agent-runtime/ownership");
const { controlRun, startNarratorRun } = await import("../agent-runtime/run");
const { activeNarrators } = await import("../narrator-session-state");
const { buildAgentMessageTaskContext, listAgentMessageTasks } =
	await import("../agent-message-task-view");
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
const says = (finalText: string): ExecuteLoopResult => ({ ...done, finalText });
type Step = ExecuteLoopResult | ((options: ExecuteLoopOptions) => Promise<ExecuteLoopResult>);
let wakes: string[] = [];

beforeEach(async () => {
	backgroundOccupancyStore.resetForTests();
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	await backgroundOccupancyStore.start();
	settings.agent.autoContinuationMode = "off";
	settings.outline.replaceSpec = false;
	const now = new Date().toISOString();
	db.insert(users).values({ id: "u", username: "u", passwordHash: "x", createdAt: now }).run();
	for (const id of ids) {
		const parentNarratorId = id === "boss" ? null : id === "child" ? "boss" : "child";
		db.insert(narrators)
			.values({
				id,
				title: `${id} title`,
				type: id === "boss" ? "primary" : "subagent",
				variant: id === "boss" ? "primary" : "subagent:general",
				ownerUserId: "u",
				aclRootNarratorId: id === "boss" ? null : "boss",
				parentNarratorId,
				traits: id === "boss" ? [] : ceiling,
				model: MODEL,
				cwd: process.env.HOME,
				status: "idle",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		db.insert(narratorCommunicationNodes)
			.values({
				narratorId: id,
				parentNarratorId,
				originalParentNarratorId: parentNarratorId,
				version: 1,
			})
			.run();
	}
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
let calls = 0;
/** The rows of one tool call the session makes. */
function toolCall(narratorId: string, toolName: string): string {
	const id = `call-${++calls}`;
	const createdAt = new Date().toISOString();
	db.insert(narratorMessages)
		.values({ id, narratorId, role: "assistant", contentJson: [], createdAt })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: `${id}-tool`,
			narratorId,
			messageId: id,
			toolUseId: `${id}-use`,
			toolName,
			executionAttempt: 1,
			executionIdentityVersion: 1,
			status: "running",
			createdAt,
		})
		.run();
	return id;
}
/** A real Send from one session to another; the recipient reads it on its next run. */
async function send(
	callerNarratorId: string,
	input: { id?: string; message: string; task?: string; resolve?: string },
) {
	const id = toolCall(callerNarratorId, "Send");
	const result = await sendSubagentMessageDetailed({
		callerNarratorId,
		...input,
		toolUseId: `${id}-use`,
		toolCallBinding: { toolCallId: `${id}-tool`, attempt: 1 },
		signal: new AbortController().signal,
		locale: "en",
	});
	const [target] = result.targets;
	if (target?.status === "failed") throw new Error(target.error);
	return target;
}
/** Open message tasks, as "assigner>recipient". */
const openTasks = () =>
	db
		.select()
		.from(agentMessageTasks)
		.all()
		.filter((task) => task.receiptInboxId === null)
		.map((task) => `${task.senderId}>${task.recipientId}`)
		.sort();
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

test("a session that stops to wait is left idle, and its last words reach the assigner", async () => {
	dispatch("t1", "boss", "child");
	const waiting = "The tests are written.\nI wait for the production change before I run them.";
	expect((await run("child", [says(waiting)])).passes).toBe(1);
	expect(reminders("child")).toHaveLength(0);
	expect(queued("child")).toHaveLength(0);
	const [notice, ...rest] = queued("boss");
	expect(rest).toHaveLength(0);
	expect(notice.text).toContain('Session "child title" (child) stopped');
	expect(notice.text).toContain('- t1: "task t1"');
	expect(notice.text).toContain(
		"> The tests are written.\n> I wait for the production change before I run them.",
	);
	expect(notice.text).toContain(`Send({ resolve: "${notice.recipientMessageId}"`);
	expect(wakes.filter((id) => id === "boss")).toHaveLength(1);
	// The dispatch itself stays open for its receipt; the request is a task the other way round.
	expect(openTasks()).toEqual(["boss>child", "child>boss"]);
});

test("the whole exchange: assigned, waiting, given the result, going on, receipt", async () => {
	const { taskId } = await send("boss", { id: "child", message: "write the tests", task: "tests" });
	await run("child", [says("Written. I wait for the change.")]);
	const [request] = queued("boss");
	await run("boss", [
		async () => {
			await send("boss", {
				resolve: request.recipientMessageId ?? "",
				message: "the change is in",
			});
			return done;
		},
	]);
	expect(openTasks()).toEqual(["boss>child"]);
	const { passes } = await run("child", [
		async () => {
			await send("child", { resolve: taskId, message: "all 12 pass" });
			return done;
		},
	]);
	expect(passes).toBe(1);
	expect(queued("boss")).toHaveLength(0);
	const [inboxRow, ...more] = db
		.select()
		.from(narratorBufferedMessages)
		.where(
			and(
				eq(narratorBufferedMessages.narratorId, "boss"),
				eq(narratorBufferedMessages.state, "queued"),
			),
		)
		.all();
	expect(more).toHaveLength(0);
	expect(inboxRow).toMatchObject({ kind: "agent_message", text: "all 12 pass" });
	expect(openTasks()).toEqual([]);
});

test("while its request is open, no message to it starts another notice", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [says("waiting for the change")]);
	const [request] = queued("boss");
	await run("boss", [done]);
	for (let round = 0; round < 5; round++) {
		await send("boss", { id: "child", message: "not yet" });
		await run("child", [says("still waiting")]);
	}
	// Nor does a person who chats with it.
	await run("child", [says("hello, person")]);
	expect(queued("boss")).toHaveLength(0);
	expect(await inbox.hasWakeEligibleInboxWork("boss")).toBe(false);
	expect(openTasks()).toEqual(["boss>child", "child>boss"]);

	// Handed over: what it leaves unfinished now is news again.
	await send("boss", { resolve: request.recipientMessageId ?? "", message: "the change is in" });
	await run("child", [says("All 12 pass.")]);
	expect(queued("boss")).toHaveLength(1);
	expect(queued("boss")[0].text).toContain("> All 12 pass.");
	expect(await inbox.hasWakeEligibleInboxWork("boss")).toBe(true);
});

test("what a third session sends may be what it waited for: its next stop is told", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [says("waiting for the helper's schema")]);
	await run("boss", [done]);
	await send("helper", { id: "child", message: "here is the schema" });
	await run("child", [says("All done, 12 pass.")]);
	expect(queued("boss")).toHaveLength(1);
	expect(queued("boss")[0].text).toContain("> All done, 12 pass.");
	expect(openTasks()).toEqual(["boss>child", "child>boss"]);
	await run("child", [says("anything else?")]);
	expect(queued("boss")).toHaveLength(1);
});

test("a message sent before the request was read, and the receipt, take it back", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [says("waiting for the change")]);
	await send("boss", { id: "child", message: "the change is in" });
	expect(queued("boss")).toHaveLength(0);
	expect(openTasks()).toEqual(["boss>child"]);

	await run("child", [says("one test fails, I wait for a fix")]);
	await run("boss", [done]);
	expect(openTasks()).toEqual(["boss>child", "child>boss"]);
	await send("child", { resolve: "t1", message: "it was the environment, all pass" });
	expect(openTasks()).toEqual([]);
});

test("answering a request does not clear the assigner's own steps", async () => {
	settings.outline.replaceSpec = true;
	dispatch("t1", "boss", "child");
	await writeAgentSteps("boss", [{ text: "change production", status: "doing" }]);
	await run("child", [says("waiting")]);
	const [request] = queued("boss");
	await send("boss", { resolve: request.recipientMessageId ?? "", message: "here" });
	await drainCommunicationWork();
	expect((await readAgentSteps(["boss"])).get("boss")).toHaveLength(1);
	settings.outline.replaceSpec = false;
});

test("handed over with a plain message, and the receipt forgotten: work done since is told", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [says("waiting for the change")]);
	await run("boss", [done]);
	await send("boss", { id: "child", message: "the change is in" });
	await run("child", [
		async () => {
			toolCall("child", "Bash");
			return says("All 12 pass.");
		},
	]);
	expect(queued("boss")).toHaveLength(1);
	expect(queued("boss")[0].text).toContain("> All 12 pass.");
	expect(openTasks()).toEqual(["boss>child", "child>boss"]);

	// Telling others and planning is what a waiting session does too.
	await run("boss", [done]);
	await send("boss", { id: "child", message: "not yet" });
	await run("child", [
		async () => {
			toolCall("child", "Send");
			toolCall("child", "Steps");
			return says("still waiting");
		},
	]);
	// Nor is work a person asked of it an answer to the request.
	await run("child", [
		async () => {
			toolCall("child", "Read");
			return says("here you are, person");
		},
	]);
	expect(queued("boss")).toHaveLength(1);
});

test("a request is no debt: the assigner that leaves it open is neither reminded nor reported", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [says("waiting")]);
	for (let round = 0; round < 3; round++)
		expect((await run("boss", [says("later")])).passes).toBe(1);
	expect(queued("child")).toHaveLength(0);
	expect(openTasks()).toEqual(["boss>child", "child>boss"]);
	// Also when the notice itself is gone, as in a restored backup.
	db.delete(narratorBufferedMessages).run();
	await run("boss", [says("later")]);
	expect(queued("child")).toHaveLength(0);
	expect(openTasks()).toEqual(["boss>child", "child>boss"]);
});

test("the request of an archived session leaves the lists, and comes back with it", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [says("waiting")]);
	const listed = async (id: string) =>
		(await listAgentMessageTasks(id)).tasks.map((task) => `${task.direction} ${task.peerId}`);
	const status = (value: "archived" | "idle") =>
		db.update(narrators).set({ status: value }).where(eq(narrators.id, "child")).run();
	expect(await listed("boss")).toEqual(["received child", "sent child"]);
	status("archived");
	expect(await listed("boss")).toEqual(["sent child"]);
	expect(await buildAgentMessageTaskContext("boss", "en")).not.toContain('"received"');
	status("idle");
	expect(await listed("boss")).toHaveLength(2);
});

test("stopped early or without the receipt: the assigner sends it back to finish the task", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [says("Half of the tests are written.")]);
	const [first] = queued("boss");
	expect(first.text).toContain("tell it now to finish");
	await run("boss", [done]);
	await send("boss", { resolve: first.recipientMessageId ?? "", message: "finish it" });
	await run("child", [says("All written, 12 pass.")]);
	const [second] = queued("boss");
	expect(second.text).toContain("ask it for the receipt");
	await run("boss", [done]);
	await send("boss", { resolve: second.recipientMessageId ?? "", message: "send the receipt" });
	expect(openTasks()).toEqual(["boss>child"]);
	await run("child", [
		async () => {
			await send("child", { resolve: "t1", message: "12 pass" });
			return done;
		},
	]);
	expect(openTasks()).toEqual([]);
});

test("several dispatches of one assigner make one request; each assigner gets its own", async () => {
	dispatch("t1", "boss", "child");
	dispatch("t2", "boss", "child");
	dispatch("t3", "helper", "child");
	await run("child", [says("waiting")]);
	expect(queued("boss")).toHaveLength(1);
	expect(queued("boss")[0].text).toContain("- t1:");
	expect(queued("boss")[0].text).toContain("- t2:");
	expect(queued("helper")).toHaveLength(1);
	expect(queued("helper")[0].text).not.toContain("- t1:");
});

test("a session that asked with a task of its own is not asked for a second time", async () => {
	dispatch("t1", "boss", "child");
	dispatch("t2", "child", "boss");
	for (let round = 0; round < 3; round++) {
		await run("child", [says("I wait for t2")]);
		await run("boss", [says("not now")]);
	}
	expect(openTasks()).toEqual(["boss>child", "child>boss"]);
	expect(queued("boss")).toHaveLength(0);
	expect(queued("child")).toHaveLength(0);
});

test("long or missing last words", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [says("x".repeat(5000))]);
	expect(queued("boss")[0].text).toContain(`${"x".repeat(2000)}…`);
	expect(queued("boss")[0].text).not.toContain("x".repeat(2001));
	dispatch("t2", "boss", "helper");
	await run("helper", [says("")]);
	expect(queued("boss")[1].text).toContain("It left no words.");
	expect(queued("boss")[1].text).not.toContain("(no output)");
});

test("the notice says how far the agent got, by its own step list", async () => {
	settings.outline.replaceSpec = true;
	dispatch("t1", "boss", "child");
	await writeAgentSteps("child", [
		{ text: "read the code", status: "done" },
		{ text: "write the fix", status: "doing" },
	]);
	await run("child", [done]);
	expect(queued("boss")[0].text).toContain(
		'1/2 of its steps are done; it stopped at "write the fix".',
	);
	settings.outline.replaceSpec = false;
});

test("the assigner reads the notice as a labelled system message on its next run", async () => {
	dispatch("t1", "boss", "child");
	await run("child", [done]);
	await run("boss", [done]);
	const row = db
		.select()
		.from(narratorMessages)
		.where(eq(narratorMessages.narratorId, "boss"))
		.all()
		.find((message) => message.contentText?.includes("has no receipt yet"));
	expect(row?.role).toBe("sys");
	expect(JSON.stringify(readTestMessageContent(sqlite, row?.id ?? ""))).toContain(
		"dispatch_stopped",
	);
	expect(queued("boss")).toHaveLength(0);
});

test("a session waiting for its own dispatch is left alone until that one stops too", async () => {
	dispatch("t1", "boss", "child");
	dispatch("t2", "child", "helper");
	expect((await run("child", [done])).passes).toBe(1);
	expect(reminders("child")).toHaveLength(0);
	expect(queued("boss")).toHaveLength(0);

	// Each waits for the one above it: the top hears of it instead of nobody.
	await run("helper", [says("I need the schema from you")]);
	expect(queued("child")).toHaveLength(1);
	await run("child", [says("I do not have the schema")]);
	expect(queued("boss")).toHaveLength(1);
	expect(queued("boss")[0].text).toContain("I do not have the schema");

	// Set to work again, the helper may come back by itself: nothing to tell above.
	await send("boss", { id: "child", message: "here it is" });
	await send("child", { id: "helper", message: "here it is" });
	db.update(narrators).set({ status: "working" }).where(eq(narrators.id, "helper")).run();
	await run("child", [done]);
	expect(queued("boss")).toHaveLength(0);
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
	await run("child", [done]);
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

/** What the scheduler leaves when it hands a run to a session. */
function scheduledRun(narratorId: string) {
	const at = new Date().toISOString();
	db.insert(scheduledTasks)
		.values({
			id: "daily",
			name: "Daily digest",
			cronExpr: "0 9 * * *",
			prompt: "sum up the news",
			createdBy: "u",
			createdAt: at,
			updatedAt: at,
		})
		.run();
	recordScheduledRun({
		id: "run-1",
		taskId: "daily",
		narratorId,
		runContext: "standalone",
		manual: false,
		startedAt: at,
		status: "running",
	});
}
const runRow = () => db.select().from(scheduledTaskRuns).get();
const taskRow = () => db.select().from(scheduledTasks).get();
const answer = (callerNarratorId: string, message: string) =>
	sendSubagentMessageDetailed({
		callerNarratorId,
		resolve: "run-1",
		message,
		toolUseId: "call",
		signal: new AbortController().signal,
		locale: "en",
	});
const deliver =
	(message: string): Step =>
	async () => {
		await answer("boss", message);
		return { ...done };
	};

test("a scheduled run ends with its session's receipt, which reaches no inbox", async () => {
	settings.outline.replaceSpec = true;
	scheduledRun("boss");
	await writeAgentSteps("boss", [{ text: "Read", status: "done" }]);
	expect((await run("boss", [deliver("3 items today")])).passes).toBe(1);
	expect(runRow()).toMatchObject({ status: "delivered", result: "3 items today", error: null });
	expect(runRow()?.finishedAt).toBeTruthy();
	expect(taskRow()).toMatchObject({ lastStatus: "delivered", lastNarratorId: "boss" });
	expect(db.select().from(narratorBufferedMessages).all()).toEqual([]);
	expect((await readAgentSteps(["boss"])).get("boss") ?? []).toEqual([]);

	// A second receipt changes nothing.
	const again = await answer("boss", "other");
	expect(again.output).toContain("already has its result");
	expect(runRow()?.result).toBe("3 items today");
});

test("a scheduled run without a receipt is asked for once and then recorded as undelivered", async () => {
	settings.outline.replaceSpec = true;
	scheduledRun("boss");
	await writeAgentSteps("boss", [
		{ text: "Read", status: "done" },
		{ text: "Write", status: "doing" },
	]);
	expect((await run("boss", [done, done])).passes).toBe(2);
	const [reminder] = reminders("boss");
	expect(reminder?.contentText).toContain('Send({ resolve: "run-1"');
	expect(reminder?.contentText).toContain("recorded as not delivered");
	expect(runRow()).toMatchObject({
		status: "undelivered",
		error: expect.stringContaining('1/2 of its steps are done; it stopped at "Write"'),
	});
	expect(taskRow()?.lastStatus).toBe("undelivered");

	// Late is better than never.
	await run("boss", [deliver("done after all")]);
	expect(runRow()).toMatchObject({ status: "delivered", result: "done after all", error: null });
	expect(taskRow()).toMatchObject({ lastStatus: "delivered", lastError: null });
});

test("a scheduled run waits with its session, and fails with it", async () => {
	scheduledRun("boss");
	dispatch("t", "boss", "child");
	expect((await run("boss", [done])).passes).toBe(1);
	expect(runRow()?.status).toBe("running");
	await run("boss", [{ ...done, hasError: true, finalText: "no quota" }]);
	expect(runRow()).toMatchObject({
		status: "failed",
		error: expect.stringContaining("no quota"),
	});
});

test("only the session that got a scheduled run can answer it", async () => {
	scheduledRun("boss");
	await expect(answer("child", "mine")).rejects.toThrow();
	expect(runRow()?.status).toBe("running");
});
