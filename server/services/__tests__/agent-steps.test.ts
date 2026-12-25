import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { agentMessageTasks, narrators, narratorSteps } from "../../db/schema";
import { stepsTool } from "../../lib/agent/tools/steps";
import { teamStatusTool } from "../../lib/agent/tools/team-status";
import type { ToolContext } from "../../lib/agent/types";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import { clearStepsAfterReceipt, readAgentSteps, readAgentStepsTree } from "../agent-steps";
import { writeSpecFile } from "../spec-vfs-service";
import { taskSourceForNarrator } from "../task-source";
import { invalidateTaskBackend } from "../task-source/backend";
import { assertAgentUsesTasksFile } from "../task-source/steps";

const { db, sqlite } = await import("../../db");
const ws = await import("../../websocket/narrator-ws");
const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");

const PARENT_OF: Record<string, string | null> = { boss: null, child: "boss", helper: "child" };
const sent = spyOn(ws, "broadcastToNarrator").mockImplementation(() => {});

beforeEach(() => {
	cleanDb(sqlite);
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
		expect(db.select().from(narratorSteps).all()).toHaveLength(0);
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
	expect(await readAgentStepsTree("helper")).toEqual({ agents: [] });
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

describe("the task source of a subagent", () => {
	const goal = (narratorId: string) =>
		writeSpecFile(
			narratorId,
			"spec://tasks.json",
			JSON.stringify({ tasks: [{ text: "the goal", status: "doing", protected: true }] }),
			{ allowProtectedTaskMutation: true },
		);

	test("shows and repeats its steps, and never owes a pass for them", async () => {
		const source = await taskSourceForNarrator("child");
		expect(source.backend).toBe("spec");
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
			taskBackend: "steps",
			variant: "current",
			tasks: [
				{ role: "doing", text: "write" },
				{ role: "todo", text: "test" },
			],
		});
		expect(await source.compactContext("en")).toContain("- [done] read");
		expect(await source.openTasks()).toEqual({ tasks: [], revision: null });
	});

	test("a person's goal on it is still the spec source's", async () => {
		await steps("child", [["write", "doing"]]);
		await goal("child");
		const source = await taskSourceForNarrator("child");
		expect(await source.currentTask()).toMatchObject({ text: "the goal", protected: true });
		await assertAgentUsesTasksFile("child", "spec://tasks.json");
	});

	test("it cannot keep tasks in tasks.json; a main session can", async () => {
		await expect(assertAgentUsesTasksFile("child", "spec://tasks.json")).rejects.toThrow("Steps");
		await assertAgentUsesTasksFile("child", "spec://notes.md");
		await assertAgentUsesTasksFile("boss", "spec://tasks.json");
		const main = await taskSourceForNarrator("boss");
		expect(await main.taskDigest()).not.toHaveProperty("taskBackend");
	});
});
