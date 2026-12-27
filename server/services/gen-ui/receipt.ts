import { CANVAS_TOOL_NAMES_SQL } from "@shared/gen-ui-tool-policy";
import { normalizeNativeInjectionBlock } from "@shared/native-injection";
import { sql } from "drizzle-orm";
import { toolOutputBytesSql, toolOutputSql } from "../../lib/tool-output-sql";

/** Match only a visible original tool, never a shared message's historical copy. This
 * predicate is also safe in attention lists: no input or result payload is read. */
export const visibleCanvasCall = sql`narrator_tool_calls.tool_name in ${sql.raw(CANVAS_TOOL_NAMES_SQL)}
	and narrator_tool_calls.status = 'success' and not narrator_tool_calls.output_cleared
	and not narrator_tool_calls.is_internal and not narrator_tool_calls.is_file_history_checkpoint
	and narrator_tool_calls.execution_origin_tool_call_id is null
	and exists (select 1 from narrator_message_refs r
		where r.narrator_id = narrator_tool_calls.narrator_id and r.message_id = narrator_tool_calls.message_id)`;

type Session = { id: string; type: string; aclRootNarratorId: string | null };

export function canvasRoot(s: Session) {
	return s.type === "subagent" ? s.aclRootNarratorId : s.id;
}

/** Fork ancestry and project membership do not grant access to a different tree. */
export function sharesCanvasTree(a: Session, b: Session) {
	return a.id === b.id || (!!canvasRoot(a) && canvasRoot(a) === canvasRoot(b));
}

/** Indexed provenance for a user receipt, including pre-marker rows shared by a fork. */
export const genUiReceiptSql = sql`CASE WHEN narrator_messages.role = 'user' THEN EXISTS (
	SELECT 1 FROM narrator_questions q WHERE q.answer_message_id = narrator_messages.id
	AND q.origin = 'input_request'
) OR EXISTS (
	SELECT 1 FROM narrator_question_events e JOIN narrator_questions q ON q.id = e.question_id
	WHERE e.message_id = narrator_messages.id AND q.origin = 'input_request'
) ELSE FALSE END`.mapWith(Boolean);

/** Only the small, successful creation receipt is evidence. Never inspect the form input. */
export function genUiRequestIdSql(ledger: string) {
	const output = toolOutputSql(ledger);
	return `CASE WHEN ${ledger}.tool_name IN ${CANVAS_TOOL_NAMES_SQL} AND ${ledger}.status = 'success'
		AND NOT ${ledger}.output_cleared AND ${toolOutputBytesSql(ledger)} <= 8192
		THEN CASE WHEN json_valid(${output}) THEN
			CASE WHEN json_extract(${output}, '$._metadata.genUiRequest.version') = 1
			THEN json_extract(${output}, '$._metadata.genUiRequest.requestId') END END END`;
}

/** Before origin was recorded, a ZIP could retain just the question id and tool result.
 * For a single page, seek from the question's creation time, not the much later answer.
 * Time only bounds the index probe: the structured request id must match exactly. */
export const archivedGenUiReceiptSql = `(
	json_type(el.value, '$.body.questionId') = 'text'
	AND NOT EXISTS (SELECT 1 FROM narrator_questions WHERE id = json_extract(el.value, '$.body.questionId'))
	AND EXISTS (
		SELECT 1 FROM (
			SELECT id, tool_name, status, output_cleared FROM narrator_tool_calls
			WHERE narrator_id = narrator_messages.narrator_id AND status = 'success'
			AND created_at <= coalesce(json_extract(el.value, '$.body.createdAt'), narrator_messages.created_at)
			ORDER BY created_at DESC LIMIT 64
		) c WHERE ${genUiRequestIdSql("c")} = json_extract(el.value, '$.body.questionId')
	)
)`;
export function genUiReceiptBody(block: unknown) {
	const injection = normalizeNativeInjectionBlock(block);
	if (injection?.source === "async_question" && injection.body?.kind === "asyncQuestionAnswers")
		return injection.body;
}

/** CLI already reads the whole transcript, including preceding request tool receipts. */
export function isGenUiReceiptBlock(block: unknown, requestIds: ReadonlySet<string>): boolean {
	const body = genUiReceiptBody(block);
	return (
		body?.origin === "input_request" || (!!body?.questionId && requestIds.has(body.questionId))
	);
}
