import { messageBody, type MessageWithBody } from "@shared/narrator-blocks/message-blocks";
import { resolveDisplayText } from "@shared/pretext-layout/tool-detail";
import { readSideCarBody } from "@shared/sidecar-body";
import { isNestedRow } from "../message/nested-rows";

/** Structural minimum of a message: its elements and its tool-call rows. */
export interface QuestionReceiptMessage extends MessageWithBody<unknown> {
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
