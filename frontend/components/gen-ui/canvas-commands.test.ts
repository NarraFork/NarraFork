import { expect, mock, test } from "bun:test";
import { ApiError } from "@frontend/lib/api/client";
import { parseCanvasCommand } from "@shared/canvas-commands";
import { type CanvasCommandApi, prepareCanvasCommand } from "./canvas-commands";

function fixture() {
	const calls: unknown[][] = [];
	const record =
		(name: string, result: unknown = {}) =>
		async (...args: unknown[]) => {
			calls.push([name, ...args]);
			return result;
		};
	const board = {
		sections: [{ open: [{ id: "t", title: "Write a test", versionSeq: 7 }], finished: [] }],
	};
	const client = {
		getNarrator: async (id: string) => {
			if (id === "gone") throw new ApiError("no", 404);
			return id === "named" ? { title: null, handle: "helper" } : { title: `Title ${id}` };
		},
		getProject: async () => ({ name: "Repo" }),
		getSessionTaskBoard: async () => board,
		createNarrator: record("create", { id: "new" }),
		updateNarratorModel: record("model"),
		updateNarratorReasoningEffort: record("effort"),
		updateNarratorTitle: record("title"),
		interruptNarrator: record("interrupt"),
		archiveNarrator: record("archive"),
		unarchiveNarrator: record("unarchive"),
		deleteNarrator: record("delete"),
		mutateCommunication: record("communication"),
		addBoardTask: record("task"),
		updateBoardTask: record("taskStatus"),
	} as unknown as CanvasCommandApi;
	const send = mock(async (id: string, text: string) => void calls.push(["send", id, text]));
	const prepare = (name: string, input: unknown) => {
		const command = parseCanvasCommand(name, input);
		if (!command) throw new Error("bad test input");
		return prepareCanvasCommand(command, send, new AbortController().signal, client);
	};
	return { calls, prepare };
}

test("a command is described with the server's names and does nothing until it is run", async () => {
	const { calls, prepare } = fixture();
	const { steps, run } = await prepare("narrators.update", {
		id: "a",
		title: "New",
		model: "p:m",
		reasoningEffort: "high",
	});
	expect(steps).toEqual([
		{ key: "model", values: { target: "Title a", model: "p:m" } },
		{ key: "effort", values: { target: "Title a", effort: "high" } },
		{ key: "rename", values: { target: "Title a", title: "New" } },
	]);
	expect(calls).toEqual([]);
	await run();
	expect(calls).toEqual([
		["model", "a", "p:m"],
		["effort", "a", "high"],
		["title", "a", "New"],
	]);
});

test("each command makes its one call", async () => {
	for (const [name, input, key, expected] of [
		["narrators.interrupt", { id: "a" }, "interrupt", [["interrupt", "a"]]],
		["narrators.archive", { id: "named" }, "archive", [["archive", "named"]]],
		["narrators.unarchive", { id: "a" }, "unarchive", [["unarchive", "a"]]],
		["narrators.delete", { id: "a" }, "delete", [["delete", "a"]]],
		[
			"narrators.connect",
			{ id: "a", to: "b" },
			"connect",
			[["communication", "a", { kind: "connect", targetNarratorId: "b" }]],
		],
		[
			"narrators.disconnect",
			{ id: "a", linkId: "l" },
			"disconnect",
			[["communication", "a", { kind: "disconnect", peerId: "l" }]],
		],
		[
			"tasks.add",
			{ id: "a", text: "Do", start: true },
			"taskAddStart",
			[["task", "a", { text: "Do", start: true }]],
		],
		[
			"tasks.setStatus",
			{ id: "a", taskId: "t", status: "done" },
			"task_done",
			[["taskStatus", "t", { status: "done", baseVersionSeq: 7 }]],
		],
	] as const) {
		const { calls, prepare } = fixture();
		const { steps, run } = await prepare(name, input);
		expect(steps.map((step) => step.key)).toEqual([key]);
		await run();
		expect(calls).toEqual(expected as unknown as unknown[][]);
	}
});

test("a new session gets its first message; a missing target fails before anything is shown", async () => {
	const { calls, prepare } = fixture();
	const { steps, run } = await prepare("narrators.create", {
		title: "T",
		projectId: "p",
		message: "Go",
	});
	expect(steps.map((step) => step.key)).toEqual(["createNamed", "inProject", "withMessage"]);
	await run();
	expect(calls).toEqual([
		["create", { title: "T", model: undefined, contextProjectId: "p" }],
		["send", "new", "Go"],
	]);
	await expect(prepare("narrators.archive", { id: "gone" })).rejects.toThrow("no");
	await expect(
		prepare("tasks.setStatus", { id: "a", taskId: "other", status: "done" }),
	).rejects.toThrow("Task not found");
});
