/**
 * tool-output-sql.ts — raw SQL for a tool call's effective result, with no imports so worker
 * readers can use it. A call's result is its `narrator_tool_outputs` row when it has one, and
 * its legacy `narrator_tool_calls.output_json` column otherwise; whoever writes a side row nulls
 * the legacy column in the same transaction, so COALESCE(side, legacy) is that result
 * (server/services/tool-call-output.ts explains the move). Works on SQLite and PostgreSQL.
 */

/** Alias of the side table inside these expressions; unusual so it cannot shadow a caller's. */
export const TOOL_OUTPUT_SIDE_ALIAS = "nto_side";

/**
 * The effective result of a `narrator_tool_calls` row. `ledger` is how the calling query names
 * that row: the table name (default) or its alias.
 */
export function toolOutputSql(ledger = "narrator_tool_calls"): string {
	const side = TOOL_OUTPUT_SIDE_ALIAS;
	return `COALESCE((SELECT ${side}.output_json FROM narrator_tool_outputs ${side} WHERE ${side}.tool_call_id = ${ledger}.id), ${ledger}.output_json)`;
}
