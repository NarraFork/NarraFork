import type { AsyncQuestion } from "@frontend/types/narrator";
import { messageBody, type MessageWithBody } from "@shared/narrator-blocks/message-blocks";
import { ASK_QUESTIONS_MAX, resolveDisplayText } from "@shared/pretext-layout/tool-detail";
import { readSideCarBody } from "@shared/sidecar-body";
import { isForeignSubagentRow, isNestedRow } from "../message/nested-rows";
import type { TranscriptQuestionLayout } from "../question/transcript-question-layout";

/** Structural minimum of a message: its elements and its tool-call rows. */
export interface QuestionReceiptMessage extends MessageWithBody<unknown> {
	id?: string;
	parentToolUseId?: string | null;
	narratorId?: string;
	role?: string;
	toolCalls?:
		| readonly {
				id?: string;
				toolName?: string;
				inputJson?: unknown;
				outputJson?: unknown;
		  }[]
		| null;
	parentMessageId?: string | null;
}

/** Reuse only the exact answer event named by the authorized visible-row lookup.
 * A fork's copy, a supplement from another request, or an old prompt isn't a match. */
export function answersFromMessage(
	message: QuestionReceiptMessage | undefined,
	question: Pick<AsyncQuestion, "narratorId" | "id" | "status" | "answerMessageId">,
	layout?: TranscriptQuestionLayout,
) {
	if (
		!message ||
		message.role !== "user" ||
		isForeignSubagentRow(message) ||
		isNestedRow(message) ||
		message.narratorId !== question.narratorId ||
		question.status !== "answered" ||
		!question.answerMessageId ||
		message.id !== question.answerMessageId
	)
		return;
	for (const block of messageBody(message)) {
		const body = readSideCarBody(block);
		if (
			body?.kind !== "asyncQuestionAnswers" ||
			body.origin === "input_request" ||
			body.outcome !== "answered" ||
			body.questionId !== question.id ||
			body.answerMessageId !== message.id
		)
			continue;
		if (
			!body.items.length ||
			body.items.length > ASK_QUESTIONS_MAX ||
			body.items.some(
				(item) => !item || typeof item.answer !== "string" || typeof item.header !== "string",
			)
		)
			return;
		if (
			layout &&
			(layout.questions.length !== body.items.length ||
				(layout.context && layout.context.text !== body.context) ||
				layout.questions.some((q, i) => {
					const item = body.items[i];
					return (
						item.header !== [q.header.text, q.description?.text].filter(Boolean).join("\n") ||
						!!item.multiSelect !== q.multiSelect ||
						(item.options?.length ?? 0) !== q.options.length ||
						q.options.some((option, j) => {
							const source = item.options?.[j];
							// The frozen event does not carry preview text. Let the exact detail verify it.
							return (
								!source ||
								!!source.hasPreview ||
								option.header.text !== source.header ||
								option.description?.text !== source.description
							);
						})
					);
				}))
		)
			return;
		return body.items.map((item) =>
			item.answerProvided === false ? undefined : item.answer || undefined,
		);
	}
}
// The receipt names the record it created: "… (id: <question id>)".
const RECEIPT_ID = /\(id: ([\w-]+)\)/;
const WITHDRAW_FAILED = /^Failed to withdraw questions/m;

/** Questions this call withdrew (or found already closed). */
function withdrawnIds(toolName: string | undefined, input: unknown, output: string): unknown[] {
	if (!output || typeof input !== "object" || !input) return [];
	const { withdraw, action, id, ids } = input as Record<string, unknown>;
	if (toolName === "AskUserQuestion")
		return Array.isArray(withdraw) && !WITHDRAW_FAILED.test(output) ? withdraw : [];
	// Its receipt is JSON that lists the withdrawn records; a refusal is a plain message.
	if (toolName !== "Question" || action !== "withdraw" || !output.includes('"withdrawn"'))
		return [];
	return Array.isArray(ids) ? ids : [id];
}

/**
 * Asked rows the loaded transcript itself shows as settled, as `tool row id → status`.
 *
 * The live status of a question arrives after its row mounts. A row laid out as an open form
 * until then would shrink under the reader when an old session opens. The answer, though, is a
 * message further down the same transcript, and a withdrawal is a later call.
 *
 * A row a fork inherited belongs to another session's question: no live card will mount there,
 * so it keeps its replay.
 */
export function settledQuestionRows(
	messages: readonly QuestionReceiptMessage[],
	narratorId?: string,
): ReadonlyMap<string, string> {
	const settled = new Map<string, string>();
	const asked: [rowId: string, questionId: string][] = [];
	for (const msg of messages) {
		if (isNestedRow(msg)) continue;
		if (narratorId && msg.narratorId && msg.narratorId !== narratorId) continue;
		if (msg.role === "user") {
			for (const block of messageBody(msg)) {
				const body = readSideCarBody(block);
				if (body?.kind === "asyncQuestionAnswers" && body.questionId)
					settled.set(body.questionId, body.outcome);
			}
			continue;
		}
		for (const { id: rowId, toolName, inputJson, outputJson } of msg.toolCalls ?? []) {
			if (toolName !== "AskUserQuestion" && toolName !== "Question") continue;
			const output = resolveDisplayText(outputJson);
			for (const id of withdrawnIds(toolName, inputJson, output))
				if (typeof id === "string" && !settled.has(id)) settled.set(id, "withdrawn");
			if (toolName !== "AskUserQuestion" || !rowId) continue;
			const id = RECEIPT_ID.exec(output.slice(0, 1000))?.[1];
			if (id) asked.push([rowId, id]);
		}
	}
	const rows = new Map<string, string>();
	for (const [rowId, id] of asked) {
		const status = settled.get(id);
		if (status) rows.set(rowId, status);
	}
	return rows;
}
