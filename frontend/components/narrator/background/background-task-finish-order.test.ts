import { describe, expect, test } from "bun:test";
import type { AskInPassingSession } from "@shared/ask-in-passing-sessions";
import {
	type FinishedEntry,
	type FinishedTaskDescriptor,
	finishedTaskEndedAt,
	mergeFinishedEntries,
} from "./background-task-finish-order";

const task = (id: string, finishedAt: string, kind = "bash"): FinishedTaskDescriptor => ({
	id,
	kind,
	finishedAt,
});

const session = (id: string, updatedAt: string): AskInPassingSession => ({
	id,
	title: null,
	status: "archived",
	substatus: [],
	parentNarratorId: "parent",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt,
	traits: [],
	permissionMode: "readOnly",
	canWrite: true,
});

/**
 * `task:<id>` / `ask:<id>` per entry.
 *
 * Typed against the descriptor rather than `ReturnType<typeof mergeFinishedEntries>`:
 * the merge is generic, so its `ReturnType` is the UNSPECIALIZED instantiation and
 * would not describe what the call actually produced.
 */
const labels = (entries: FinishedEntry<FinishedTaskDescriptor>[]) =>
	entries.map((entry) =>
		entry.kind === "task" ? `task:${entry.task.id}` : `ask:${entry.session.id}`,
	);

describe("finished task end time", () => {
	test("prefers completion, then start, then creation", () => {
		expect(
			finishedTaskEndedAt({
				completedAt: "2026-02-01T00:00:00.000Z",
				startedAt: "2026-01-01T00:00:00.000Z",
				createdAt: "2025-12-01T00:00:00.000Z",
			}),
		).toBe("2026-02-01T00:00:00.000Z");
		expect(
			finishedTaskEndedAt({
				completedAt: null,
				startedAt: "2026-01-01T00:00:00.000Z",
				createdAt: "2025-12-01T00:00:00.000Z",
			}),
		).toBe("2026-01-01T00:00:00.000Z");
	});
});

describe("mergeFinishedEntries", () => {
	test("interleaves by end time, newest first", () => {
		const merged = mergeFinishedEntries(
			[task("build", "2026-03-01T00:00:00.000Z"), task("test", "2026-01-01T00:00:00.000Z")],
			[session("archived-ask", "2026-02-01T00:00:00.000Z")],
		);
		expect(labels(merged)).toEqual(["task:build", "ask:archived-ask", "task:test"]);
		expect(merged.map((entry) => entry.kind)).toEqual(["task", "ask-in-passing", "task"]);
	});

	test("a session with no update falls back to its creation time", () => {
		const merged = mergeFinishedEntries(
			[task("build", "2026-03-01T00:00:00.000Z")],
			[{ ...session("legacy", ""), createdAt: "2026-04-01T00:00:00.000Z" }],
		);
		expect(labels(merged)).toEqual(["ask:legacy", "task:build"]);
	});

	test("equal timestamps keep each kind's own order", () => {
		const at = "2026-03-01T00:00:00.000Z";
		const merged = mergeFinishedEntries(
			[task("b", at, "bash"), task("a", at, "bash")],
			[session("c", at), session("d", at)],
		);
		// Kind decides the interleaving (`ask-in-passing` < `bash`); inside a kind
		// nothing moves, because that order is the server's already.
		expect(labels(merged)).toEqual(["ask:c", "ask:d", "task:b", "task:a"]);
		// Sorting the same input twice must not move anything.
		expect(
			labels(mergeFinishedEntries([task("b", at, "bash"), task("a", at, "agent")], [])),
		).toEqual(["task:a", "task:b"]);
	});

	test("empty lists produce an empty merge and never mutate the inputs", () => {
		expect(mergeFinishedEntries([], [])).toEqual([]);
		const tasks = [task("build", "2026-03-01T00:00:00.000Z")];
		const sessions = [session("archived-ask", "2026-02-01T00:00:00.000Z")];
		const merged = mergeFinishedEntries(tasks, sessions);
		expect(merged).toHaveLength(2);
		expect(tasks).toHaveLength(1);
		expect(sessions).toHaveLength(1);
		// The entries wrap the caller's own rows; nothing is copied or rewritten.
		expect(merged[0].kind === "task" ? merged[0].task : merged[0].session).toBe(tasks[0]);
		expect(merged[1].kind === "ask-in-passing" ? merged[1].session : merged[1].task).toBe(
			sessions[0],
		);
		expect(Object.keys(tasks[0])).toEqual(["id", "kind", "finishedAt"]);
	});
});
