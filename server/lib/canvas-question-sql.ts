import { CANVAS_TOOL_NAMES_SQL } from "../../shared/gen-ui-tool-policy";
/** No database imports: retention readers also run on SQLite workers. The caller supplies
 * canvas_shows(tool_id). Seek both partial open indexes, never scan question snapshots.
 * Once bound to a resource, the original show is provenance, not the current display. */
export const OPEN_CANVAS_QUESTIONS_SQL = `SELECT q.id, s.tool_id
	FROM canvas_shows s CROSS JOIN narrator_questions q
	WHERE q.status='open' AND q.origin='input_request' AND q.canvas_id IS NULL
	AND q.canvas_tool_call_id=s.tool_id
	UNION ALL SELECT q.id, s.tool_id
	FROM canvas_shows s CROSS JOIN artifacts a CROSS JOIN narrator_questions q
	WHERE a.tool_call_id=s.tool_id AND q.status='open' AND q.origin='input_request'
	AND q.canvas_id=a.id`;

/** Preserve the display receipt and the assignment's own creation evidence until decided. */
export function retainedCanvasToolSql(tool: string) {
	return `(${tool}.tool_name IN ${CANVAS_TOOL_NAMES_SQL} AND (EXISTS (
		SELECT 1 FROM narrator_questions assignment WHERE assignment.tool_call_id=${tool}.id
		AND assignment.status='open' AND assignment.origin='input_request'
	) OR EXISTS (WITH canvas_shows(tool_id) AS (VALUES (${tool}.id)) ${OPEN_CANVAS_QUESTIONS_SQL})))`;
}

export function retainedCanvasMessageSql(message: string) {
	return `EXISTS (SELECT 1 FROM narrator_tool_calls evidence WHERE evidence.message_id=${message}.id
		AND ${retainedCanvasToolSql("evidence")})`;
}
