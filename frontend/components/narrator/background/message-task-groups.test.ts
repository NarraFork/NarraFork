import { describe, expect, test } from "bun:test";
import type { AgentMessageTaskSummary } from "@shared/agent-message-tasks";
import {
	countOpenMessageTasks,
	dedupeMessageTasks,
	groupMessageTasks,
	matchesMessageTaskQuery,
	messageTaskHeadline,
} from "./message-task-groups";

function task(
	sourceMessageId: string,
	overrides: Partial<AgentMessageTaskSummary> = {},
): AgentMessageTaskSummary {
	return {
		sourceMessageId,
		direction: "sent",
		peerId: "child-a",
		text: `Task ${sourceMessageId}`,
		textTruncated: false,
		receiptMessageId: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

describe("groupMessageTasks", () => {
	test("tasks with a subagent row go on that row in server order; the rest are other", () => {
		const tasks = [
			task("a2"),
			task("parent", { direction: "received", peerId: "parent" }),
			task("b1", { peerId: "child-b" }),
			task("a1", { receiptMessageId: "r1" }),
		];
		const groups = groupMessageTasks(tasks, new Set(["child-a", "child-b"]));
		expect(groups.byAgent.get("child-a")?.map((t) => t.sourceMessageId)).toEqual(["a2", "a1"]);
		expect(groups.byAgent.get("child-b")?.map((t) => t.sourceMessageId)).toEqual(["b1"]);
		expect(groups.other.map((t) => t.sourceMessageId)).toEqual(["parent"]);
	});

	test("a subagent whose row is not loaded stays in other", () => {
		const groups = groupMessageTasks([task("a1")], new Set());
		expect(groups.byAgent.size).toBe(0);
		expect(groups.other).toHaveLength(1);
	});
});

test("dedupeMessageTasks keeps the first copy of a repeated source message", () => {
	const tasks = dedupeMessageTasks([task("x"), task("y"), task("x", { text: "later copy" })]);
	expect(tasks.map((t) => t.text)).toEqual(["Task x", "Task y"]);
});

test("countOpenMessageTasks counts tasks without a receipt", () => {
	expect(countOpenMessageTasks([task("a"), task("b", { receiptMessageId: "r" }), task("c")])).toBe(
		2,
	);
});

test("matchesMessageTaskQuery matches every term in the text or the peer", () => {
	const t = task("a", { text: "Migrate the Alerts panel", peerId: "Peer-42" });
	expect(matchesMessageTaskQuery(t, "")).toBe(true);
	expect(matchesMessageTaskQuery(t, "alerts migrate")).toBe(true);
	expect(matchesMessageTaskQuery(t, "peer-42")).toBe(true);
	expect(matchesMessageTaskQuery(t, "alerts recording")).toBe(false);
});

test("messageTaskHeadline is the first non-blank line", () => {
	expect(messageTaskHeadline("\n  \n  First line  \nSecond")).toBe("First line");
	expect(messageTaskHeadline("")).toBe("");
});
