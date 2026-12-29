import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { agentMessageTasks, narrators, narratorSteps } from "../../db/schema";
import { stepsTool } from "../../lib/agent/tools/steps";
import { grantTaskReflection } from "../../lib/agent/tools/task-reflection";
import { teamStatusTool } from "../../lib/agent/tools/team-status";
import type { ToolContext } from "../../lib/agent/types";
import { settings } from "../../lib/settings";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import {
	addAgentGoal,
	clearStepsAfterReceipt,
	forkAgentSteps,
	readAgentSteps,
	readAgentStepsTree,
	readSessionWork,
	removeAgentGoal,
} from "../agent-steps";
import { addTask, readTasks, writeTasks } from "../plugin-steps-compat";
import { readSpecFile, writeSpecFile } from "../spec-vfs-service";
import { taskSourceForNarrator } from "../task-source";
import { invalidateTaskBackend } from "../task-source/backend";

const { db, sqlite } = await import("../../db");
const ws = await import("../../websocket/narrator-ws");
const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");

const PARENT_OF: Record<string, string | null> = { boss: null, child: "boss", helper: "child" };
const sent = spyOn(ws, "broadcastToNarrator").mockImplementation(() => {});

beforeEach(() => {
	cleanDb(sqlite);
	settings.outline.replaceSpec = true;
	const now = new Date().toISOString();
	for (const [id, parent] of Object.entries(PARENT_OF)) {
		db.insert(narrators)
			.values({
				id,
				title: `${id} title`,
				type: parent ? "subagent" : "primary",
				variant: parent ? "subagent:general" : "primary",
				parentNarratorId: parent,
				aclRootNarratorId: parent ? "boss" : null,
				...(parent ? { runtimeRegistrationJson: delegationRegistration(parent, "general") } : {}),
				status: "idle",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		invalidateTaskBackend(id);
	}
	sent.mockClear();
});
afterAll(async () => {
	settings.outline.replaceSpec = false;
	sent.mockRestore();
	await shutdownDbWorkerPool();
});

const context = (narratorId: string) =>
	({ narratorId, locale: "en", signal: new AbortController().signal }) as ToolContext;
const steps = (narratorId: string, list: [string, string][]) =>
	stepsTool.execute(
		{ steps: list.map(([text, status]) => ({ text, status })) },
		context(narratorId),
	);
const list = async (narratorId: string) =>
	(await readAgentSteps([narratorId])).get(narratorId) ?? null;

describe("Steps", () => {
	test("each call replaces the whole list; an empty one removes it", async () => {
		const result = await steps("child", [
			["read  the\ncode", "done"],
			["write it", "doing"],
			["test it", "todo"],
		]);
		expect(result.output).toBe("Steps saved: 1/3 done.");
		expect(await list("child")).toEqual([
			{ text: "read the code", status: "done" },
			{ text: "write it", status: "doing" },
			{ text: "test it", status: "todo" },
		]);
		await steps("child", [["only this", "todo"]]);
		expect(await list("child")).toEqual([{ text: "only this", status: "todo" }]);
		await steps("child", []);
		expect(await list("child")).toBeNull();
	});

	test("long texts are cut; too many steps and empty ones are refused", async () => {
		await steps("child", [["x".repeat(500), "todo"]]);
		expect((await list("child"))?.[0].text).toHaveLength(200);
		const many = await steps(
			"child",
			Array.from({ length: 21 }, (_, i): [string, string] => [`${i}`, "todo"]),
		);
		expect(many.isError).toBe(true);
		expect((await steps("child", [["  ", "todo"]])).isError).toBe(true);
		expect(await list("child")).toHaveLength(1);
	});

	test("a change reaches the session's own page, its parent's and the root's", async () => {
		await steps("helper", [["dig", "doing"]]);
		expect(sent.mock.calls.map(([id]) => id).sort()).toEqual(["boss", "child", "helper"]);
	});

	test("the list goes with the session", async () => {
		await steps("helper", [["dig", "doing"]]);
		db.delete(narrators).where(eq(narrators.id, "helper")).run();
		expect(db.select().from(narratorSteps).all()).toHaveLength(0);
	});
});

test("a receipt clears the list once nothing else is owed", async () => {
	const owe = (id: string) =>
		db
			.insert(agentMessageTasks)
			.values({
				sourceInboxId: id,
				senderId: "boss",
				recipientId: "child",
				text: id,
				createdAt: new Date().toISOString(),
			})
			.run();
	const answer = (id: string) =>
		db
			.update(agentMessageTasks)
			.set({ receiptInboxId: `${id}-receipt` })
			.where(eq(agentMessageTasks.sourceInboxId, id))
			.run();
	owe("a");
	owe("b");
	await steps("child", [["work", "doing"]]);
	answer("a");
	await clearStepsAfterReceipt("child");
	expect(await list("child")).toHaveLength(1);
	answer("b");
	await clearStepsAfterReceipt("child");
	expect(await list("child")).toBeNull();
});

test("the tree holds a session's subagents with their helpers", async () => {
	expect(await readAgentStepsTree("helper")).toEqual({ goals: [], steps: [], agents: [] });
	await steps("helper", [["dig", "doing"]]);
	const { agents } = await readAgentStepsTree("boss");
	expect(agents.map(({ narratorId, parentId, steps: own }) => [narratorId, parentId, own])).toEqual(
		[
			["child", "boss", []],
			["helper", "child", [{ text: "dig", status: "doing" }]],
		],
	);
});

test("TeamStatus says how far each agent is", async () => {
	await steps("child", [
		["read", "done"],
		["write", "doing"],
	]);
	await steps("helper", [["dig", "done"]]);
	const { output } = await teamStatusTool.execute({ action: "list_agents" }, context("boss"));
	const lines = String(output).split("\n");
	expect(lines.find((line) => line.includes("id=child"))).toContain('| steps=1/2 | at="write"');
	expect(lines.find((line) => line.includes("id=helper"))).toEndWith("| steps=1/1");
});

const tasksJson = (narratorId: string, tasks: object[]) =>
	writeSpecFile(narratorId, "spec://tasks.json", JSON.stringify({ tasks }), {
		allowProtectedTaskMutation: true,
	});
const finish = (narratorId: string, goal: string) =>
	stepsTool.execute(
		{ steps: [], finished: [{ goal, result: "done and tested" }] },
		context(narratorId),
	);

describe("goals", () => {
	test("a person adds one, once; the session finishes it by its id, or the person takes it back", async () => {
		expect(await addAgentGoal("boss", " ship it ")).toEqual({ added: true });
		expect(await addAgentGoal("boss", "ship it")).toEqual({ added: false });
		await addAgentGoal("boss", "write it up");
		await steps("boss", [["build", "doing"]]);
		const { goals } = await readSessionWork("boss");
		expect(goals.map((goal) => goal.text)).toEqual(["ship it", "write it up"]);

		expect((await finish("boss", "nope")).isError).toBe(true);
		expect((await readSessionWork("boss")).steps).toHaveLength(1);
		const result = await finish("boss", goals[0].id);
		expect(result.output).toContain(`Goals finished: ${goals[0].id}`);
		expect(result.output).toContain("write it up");
		expect(await removeAgentGoal("boss", goals[1].id)).toBe(true);
		expect(await removeAgentGoal("boss", goals[1].id)).toBe(false);
		expect(await readSessionWork("boss")).toEqual({ goals: [], steps: [] });
	});

	const edit = (narratorId: string, goals: object[], reviewed = true) => {
		const toolUseId = `edit-${goals.length}`;
		if (reviewed) grantTaskReflection(narratorId, toolUseId);
		return stepsTool.execute(
			{ steps: [], goals: goals.map((goal) => ({ reason: "they asked", ...goal })) },
			{ ...context(narratorId), currentToolUseId: toolUseId },
		);
	};

	test("the session rewords, splits, adds and drops them; a person's words are kept", async () => {
		await addAgentGoal("boss", "ship everything");
		const [{ id }] = (await readSessionWork("boss")).goals;
		const result = await edit("boss", [
			{ goal: id, text: "ship the server" },
			{ text: "ship the app" },
		]);
		const { goals } = await readSessionWork("boss");
		expect(goals).toEqual([
			{ id, text: "ship the server", original: "ship everything" },
			{ id: goals[1].id, text: "ship the app", byAgent: true },
		]);
		expect(result.output).toContain("ship the app");
		expect(result.metadata?.tasks).toEqual(
			goals.map(({ text }) => ({ text, status: "doing", protected: true })),
		);
		// Compact keeps the words the goal came from; later rewordings do not replace them.
		await edit("boss", [{ goal: id, text: "ship the API" }]);
		const source = await taskSourceForNarrator("boss");
		expect(await source.compactContext("en")).toContain(
			`[${id}] ship the API (the person's own words: ship everything)`,
		);
		expect(await source.openTasks()).toMatchObject({
			tasks: [{ text: `[${id}] ship the API` }, { text: `[${goals[1].id}] ship the app` }],
		});
		await forkAgentSteps("boss", "helper", false);
		expect((await readSessionWork("helper")).goals[0].original).toBe("ship everything");

		await edit("boss", [{ goal: id, text: "ship everything" }]);
		expect((await readSessionWork("boss")).goals[0]).toEqual({ id, text: "ship everything" });
		const dropped = await edit("boss", [{ goal: goals[1].id }]);
		expect(dropped.metadata?.tasks).toEqual([
			{ text: "ship the app", status: "dropped", protected: true },
			{ text: "ship everything", status: "doing", protected: true },
		]);
	});

	test("an edit without a review, or with a mistake in it, changes nothing", async () => {
		await addAgentGoal("boss", "ship it");
		await addAgentGoal("boss", "write it up");
		const before = await readSessionWork("boss");
		const [{ id }] = before.goals;
		expect((await edit("boss", [{ goal: id }], false)).output).toContain("taskReflection");
		for (const goals of [
			[{ goal: id, text: "smaller" }, { goal: "nope" }],
			[{ goal: id }, { goal: id, text: "again" }],
			[{ goal: id, text: "write it up" }],
			[{}],
			Array.from({ length: 19 }, (_, index) => ({ text: `more ${index}` })),
		])
			expect((await edit("boss", goals)).isError).toBe(true);
		expect(await readSessionWork("boss")).toEqual(before);
	});

	test("an open one continues the session; steps alone never do", async () => {
		const source = await taskSourceForNarrator("boss");
		await steps("boss", [["build", "doing"]]);
		expect(await source.prepareContinuation({ promoteTodo: true })).toEqual({
			openTask: null,
			protectedOpenCount: 0,
		});
		await addAgentGoal("boss", "ship it");
		const [{ id }] = (await readSessionWork("boss")).goals;
		const target = await source.prepareContinuation({ promoteTodo: true });
		expect(target).toEqual({
			openTask: { text: `[${id}] ship it`, protected: true, status: "doing" },
			protectedOpenCount: 1,
		});
		if (!target.openTask) throw new Error("goal missing");
		const prompt = source.continuationPrompt({ form: "open", task: target.openTask, locale: "en" });
		expect(prompt).toContain(id);
		expect(prompt).toContain("Steps({");
		expect(prompt).not.toContain("spec://");
	});

	test("a receipt leaves them open", async () => {
		await addAgentGoal("child", "ship it");
		await steps("child", [["build", "doing"]]);
		await clearStepsAfterReceipt("child");
		const work = await readSessionWork("child");
		expect(work.steps).toEqual([]);
		expect(work.goals).toHaveLength(1);
	});

	test("a fork goes on with them, or starts empty", async () => {
		await addAgentGoal("boss", "ship it");
		await forkAgentSteps("boss", "helper", false);
		expect((await readSessionWork("helper")).goals).toHaveLength(1);
		await forkAgentSteps("boss", "helper", true);
		expect((await readSessionWork("helper")).goals).toEqual([]);
	});
});

describe("the task source", () => {
	test("shows and repeats the steps", async () => {
		const source = await taskSourceForNarrator("child");
		expect(source.backend).toBe("steps");
		expect(await source.taskDigest()).toMatchObject({
			taskBackend: "steps",
			variant: "emptyNever",
		});
		await steps("child", [
			["read", "done"],
			["write", "doing"],
			["test", "todo"],
		]);
		expect(await source.currentTask()).toMatchObject({ text: "write", status: "doing" });
		expect((await source.statusBar("u")).current?.text).toBe("1/3 · write");
		expect(await source.taskDigest()).toMatchObject({
			variant: "current",
			tasks: [
				{ role: "doing", text: "write" },
				{ role: "todo", text: "test" },
			],
		});
		expect(await source.compactContext("en")).toContain("- [done] read");
		expect(await source.openTasks()).toEqual({ tasks: [], revision: null });
		// A subagent gets another pass only for a spent turn budget.
		expect(await source.prepareContinuation({ promoteTodo: false })).toMatchObject({
			openTask: null,
			turnBudgetOnly: true,
		});
	});
});

describe("periodic task digest injection", () => {
	test("a Steps empty digest is skipped while an attached behavior fence is still delivered", async () => {
		const { drainInjectionsIntoHistory } = await import("../narrator-session");
		await writeSpecFile("boss", "spec://behavior_fence", "Keep this boundary.", {
			actor: "user",
		});

		const projected = await drainInjectionsIntoHistory(
			{
				narratorId: "boss",
				cwd: ".",
				_todoReminderCompletedToolCount: 1,
				_lastTasksReminderCompletedToolCount: 0,
				_lastFenceCompletedToolCount: 0,
				_tasksReminderInterval: 1,
				_fenceInterval: -1,
				_fenceAttach: true,
			} as Parameters<typeof drainInjectionsIntoHistory>[0],
			"en",
		);
		expect(projected.parts).toHaveLength(1);
		expect(projected.text).toContain("Keep this boundary.");
		expect(projected.text).not.toContain("no open tasks");
	});

	test("Spec suppresses an empty list digest but keeps the all-done reminder", async () => {
		const { drainInjectionsIntoHistory } = await import("../narrator-session");
		settings.outline.replaceSpec = false;
		invalidateTaskBackend("boss");
		try {
			await tasksJson("boss", []);
			const empty = await drainInjectionsIntoHistory(
				{
					narratorId: "boss",
					cwd: ".",
					_todoReminderCompletedToolCount: 1,
					_lastTasksReminderCompletedToolCount: 0,
					_tasksReminderInterval: 1,
					_fenceInterval: -1,
				} as Parameters<typeof drainInjectionsIntoHistory>[0],
				"en",
			);
			expect(empty.parts).toHaveLength(0);

			await tasksJson("boss", [{ text: "Finished work", status: "done" }]);
			const done = await drainInjectionsIntoHistory(
				{
					narratorId: "boss",
					cwd: ".",
					_todoReminderCompletedToolCount: 1,
					_lastTasksReminderCompletedToolCount: 0,
					_tasksReminderInterval: 1,
					_fenceInterval: -1,
				} as Parameters<typeof drainInjectionsIntoHistory>[0],
				"en",
			);
			expect(done.parts).toHaveLength(1);
			expect(done.text).toContain("Previous phase is done");
		} finally {
			settings.outline.replaceSpec = true;
			invalidateTaskBackend("boss");
		}
	});
});

describe("the switch", () => {
	test("what was open in spec://tasks.json comes along once; the file stays", async () => {
		settings.outline.replaceSpec = false;
		await tasksJson("boss", [
			{ text: "the goal", status: "doing", protected: true },
			{ text: "old step", status: "done" },
			{ text: "stuck step", status: "blocked" },
		]);
		const before = (await readSpecFile("boss", "spec://tasks.json")).content;
		expect((await taskSourceForNarrator("boss")).backend).toBe("spec");

		settings.outline.replaceSpec = true;
		const { goals, steps: moved } = await readSessionWork("boss");
		expect(goals.map((goal) => goal.text)).toEqual(["the goal"]);
		expect(moved).toEqual([{ text: "stuck step", status: "todo" }]);
		await addAgentGoal("boss", "another goal");
		const [, another] = (await readSessionWork("boss")).goals;
		grantTaskReflection("boss", "switch");
		await stepsTool.execute(
			{ steps: [], goals: [{ goal: another.id, text: "reworded", reason: "asked" }] },
			{ ...context("boss"), currentToolUseId: "switch" },
		);
		await finish("boss", goals[0].id);
		const here = await readSessionWork("boss");
		expect(here.goals).toEqual([{ id: another.id, text: "reworded", original: "another goal" }]);

		settings.outline.replaceSpec = false;
		expect((await taskSourceForNarrator("boss")).backend).toBe("spec");
		expect((await readSpecFile("boss", "spec://tasks.json")).content).toBe(before);
		expect((await readAgentSteps(["boss"])).size).toBe(0);

		settings.outline.replaceSpec = true;
		expect(await readSessionWork("boss")).toEqual(here);
	});

	test("spec:// is closed to the session; people keep writing the behavior rules", async () => {
		await expect(tasksJson("boss", [])).rejects.toThrow();
		await expect(
			writeSpecFile("boss", "spec://notes.md", "x", { actor: "user" }),
		).rejects.toThrow();
		await writeSpecFile("boss", "spec://behavior_fence", "Ask before pushing.", { actor: "user" });
		const source = await taskSourceForNarrator("boss");
		expect(JSON.stringify(await source.behaviorFence())).toContain("Ask before pushing.");
	});

	test("plugins that dispatch through the Spec commands keep working", async () => {
		expect(await addTask("boss", "do this", false)).toMatchObject({
			added: true,
			protected: false,
		});
		expect(await addTask("boss", "reach this", true)).toMatchObject({
			added: true,
			protected: true,
		});
		expect(await addTask("boss", "reach this", true)).toMatchObject({ added: false });
		const { document } = await readTasks("boss");
		expect(document.tasks).toEqual([
			{ text: "reach this", status: "doing", protected: true },
			{ text: "do this", status: "todo" },
		]);
		await writeTasks("boss", JSON.stringify({ tasks: [{ text: "do this", status: "done" }] }));
		expect(await readSessionWork("boss")).toMatchObject({
			goals: [{ text: "reach this" }],
			steps: [{ text: "do this", status: "done" }],
		});
	});
});
