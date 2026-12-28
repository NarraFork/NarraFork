/**
 * The session's edits to its goals (`Steps` `goals`) through the production gate: rewording or
 * dropping one runs taskReflection first, as changing a protected task does under Dynamic Spec.
 * Only the reviewing model is a fake.
 */
import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { narrators } from "../../db/schema";
import type { ProviderAdapter } from "../../lib/agent/provider";
import type { AgentConfig } from "../../lib/agent/types";
import { settings } from "../../lib/settings";
import { invalidateTaskBackend } from "../task-source/backend";

let verdict: "confirm" | "revise" | "none" = "confirm";
let reviews = 0;
const provider: ProviderAdapter = {
	formatTools: (tools) => tools,
	buildHistory: async () => ({ history: [] }),
	injectSystemPrompt: () => {},
	async *chat(params) {
		params.onRequestStart?.();
		reviews++;
		if (verdict === "none") yield { text: "Looks fine to me." };
		else
			yield {
				toolUses: [
					verdict === "confirm"
						? {
								toolUseId: `review-${reviews}`,
								name: "TaskReflectConfirm",
								input: { confirm: true, evidence: "The person asked for the smaller scope." },
							}
						: {
								toolUseId: `review-${reviews}`,
								name: "TaskReflectRevise",
								input: { confirm: true, feedback: "Still wanted.", nextSteps: "Fix the login." },
							},
				],
			};
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
const realProvider = { ...(await import("../../lib/agent/provider")) };
mock.module("../../lib/agent/provider", () => ({
	...realProvider,
	getProvider: () => provider,
	resolveProviderAndModel: () => ({
		requestedProvider: "test",
		requestedModel: "test:model",
		provider: "test",
		adapter: provider,
		model: "test:model",
	}),
}));

const { db, sqlite } = await import("../../db");
const ws = await import("../../websocket/narrator-ws");
const sent = spyOn(ws, "broadcastToNarrator").mockImplementation(() => {});
const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");
const { executePersistedToolAfterReflections } = await import("../../lib/agent/loop");
const { addAgentGoal, readSessionWork } = await import("../agent-steps");

beforeEach(async () => {
	cleanDb(sqlite);
	settings.outline.replaceSpec = true;
	verdict = "confirm";
	reviews = 0;
	const now = new Date().toISOString();
	db.insert(narrators)
		.values([
			{ id: "boss", createdAt: now, updatedAt: now },
			{
				id: "child",
				type: "subagent",
				parentNarratorId: "boss",
				aclRootNarratorId: "boss",
				createdAt: now,
				updatedAt: now,
			},
		])
		.run();
	for (const id of ["boss", "child"]) invalidateTaskBackend(id);
	await addAgentGoal("boss", "fix the login everywhere");
	sent.mockClear();
});
afterAll(async () => {
	settings.outline.replaceSpec = false;
	sent.mockRestore();
	mock.module("../../lib/agent/provider", () => realProvider);
	mock.restore();
	await shutdownDbWorkerPool();
});

let calls = 0;
function call(input: Record<string, unknown>, narratorId = "boss") {
	const config: AgentConfig = {
		narratorId,
		conversationId: narratorId,
		...(narratorId === "child" ? { parentNarratorId: "boss" } : {}),
		model: "test:model",
		provider: "test",
		cwd: "/tmp",
		locale: "en",
		taskBackend: "steps",
		signal: new AbortController().signal,
		permissionHandler: async () => ({ behavior: "allow" }),
	};
	return executePersistedToolAfterReflections(
		{ name: "Steps", input: { steps: [], ...input }, toolUseId: `steps-${++calls}` },
		config,
		[],
	);
}
const goals = async (id = "boss") => (await readSessionWork(id)).goals;

test("a confirmed rewording is saved, and says on what basis", async () => {
	const [{ id }] = await goals();
	const result = await call({
		goals: [{ goal: id, text: "fix the web login", reason: "They said web only." }],
	});
	expect(result.isError).not.toBe(true);
	expect(String(result.output)).toContain("asked for the smaller scope");
	expect(await goals()).toEqual([
		{ id, text: "fix the web login", original: "fix the login everywhere" },
	]);
	expect(reviews).toBe(1);
});

test("a refused one, and one whose check failed, change nothing", async () => {
	const before = await goals();
	const drop = { goals: [{ goal: before[0].id, reason: "Too hard." }] };
	verdict = "revise";
	const refused = await call(drop);
	expect(refused.isError).toBe(true);
	expect(String(refused.output)).toContain("Still wanted.");
	// What stops the auto-continuation from asking for the same thing over and over.
	expect(refused.metadata?.taskReflection).toMatchObject({ decision: "revise" });
	verdict = "none";
	expect((await call(drop)).isError).toBe(true);
	expect(await goals()).toEqual(before);
});

test("only what takes something from a goal is reviewed", async () => {
	await call({ steps: [{ text: "look", status: "doing" }] });
	await call({ goals: [{ text: "write it up", reason: "They demanded it." }] });
	const [{ id }] = await goals();
	await call({ finished: [{ goal: id, result: "done and tested" }] });
	expect(reviews).toBe(0);
	expect((await goals()).map((goal) => goal.text)).toEqual(["write it up"]);
	// An id that is not open is the tool's own error, not a question for the reviewer.
	expect((await call({ goals: [{ goal: "nope", reason: "x" }] })).isError).toBe(true);
	expect(reviews).toBe(0);
});

test("a subagent edits its own goals only; its parent's page follows the review", async () => {
	const [parents] = await goals();
	await addAgentGoal("child", "fix the app");
	const [{ id }] = await goals("child");
	expect(
		(await call({ goals: [{ goal: parents.id, reason: "Not mine." }] }, "child")).isError,
	).toBe(true);
	await call({ goals: [{ goal: id, text: "fix the Android app", reason: "Said so." }] }, "child");
	expect(await goals("child")).toEqual([
		{ id, text: "fix the Android app", original: "fix the app" },
	]);
	expect(await goals()).toEqual([parents]);
	const pages = sent.mock.calls
		.filter(([, message]) => message.type === "task_reflection_resolved")
		.map(([page]) => page);
	expect(pages.sort()).toEqual(["boss", "child"]);
});
