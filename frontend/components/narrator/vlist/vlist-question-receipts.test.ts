import { expect, test } from "bun:test";
import { type QuestionReceiptMessage, settledQuestionRows } from "./vlist-question-receipts";

const call = (
	id: string,
	inputJson: unknown,
	outputJson: unknown,
	toolName = "AskUserQuestion",
): QuestionReceiptMessage => ({
	narratorId: "n1",
	role: "assistant",
	toolCalls: [{ id, toolName, inputJson, outputJson }],
});
const asked = (id: string) =>
	call(
		`row-${id}`,
		{ async: true },
		`Question submitted asynchronously (id: ${id}). Continue working.`,
	);
const decided = (questionId: string, outcome: string): QuestionReceiptMessage => ({
	narratorId: "n1",
	role: "user",
	blocks: [
		{
			elements: [
				{ type: "text", body: { kind: "asyncQuestionAnswers", questionId, outcome, items: [] } },
			],
		},
	] as unknown as QuestionReceiptMessage["blocks"],
});
const rows = (...messages: QuestionReceiptMessage[]) =>
	Object.fromEntries(settledQuestionRows(messages, "n1"));

test("answers and withdrawals further down settle the row that asked", () => {
	expect(
		rows(
			asked("a"),
			asked("b"),
			asked("c"),
			asked("d"),
			asked("open"),
			decided("a", "answered"),
			decided("b", "dismissed"),
			call("w1", { withdraw: ["c"] }, "Withdrew 1 pending question(s)."),
			call("w2", { action: "withdraw", id: "d" }, '{"withdrawn":["d"],"skipped":[]}', "Question"),
		),
	).toEqual({
		"row-a": "answered",
		"row-b": "dismissed",
		"row-c": "withdrawn",
		"row-d": "withdrawn",
	});
});

test("an answer outranks a later withdrawal, and a refused or running withdrawal settles nothing", () => {
	expect(
		rows(
			asked("a"),
			asked("b"),
			asked("c"),
			decided("a", "answered"),
			call("w1", { withdraw: ["a"] }, "Could not withdraw 1 id(s)."),
			call("w2", { withdraw: ["b"] }, undefined),
			call("w3", { withdraw: ["b"] }, "Failed to withdraw questions: locked"),
			call("w4", { action: "withdraw", ids: ["c"] }, "Question error: no reason", "Question"),
		),
	).toEqual({ "row-a": "answered" });
});

test("a row inherited from another session keeps its replay", () => {
	const inherited = (message: QuestionReceiptMessage) => ({ ...message, narratorId: "origin" });
	expect(rows(inherited(asked("a")), inherited(decided("a", "answered")))).toEqual({});
});
