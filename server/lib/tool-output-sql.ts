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

/**
 * Stored size of the effective result, without reading it: the length of the side row's result
 * when there is one, else of the legacy column. Size checks must use this rather than a length of
 * `toolOutputSql()`, because SQLite reads a plain column's length from the record header but has
 * to load the whole payload to measure a COALESCE. `lengthOf` wraps one column reference; keep it
 * a plain call on the column (PostgreSQL: `octet_length(c::text)`; the model-history PG rewrite
 * matches `length(CAST(c AS BLOB))` with no nested parentheses).
 */
export function toolOutputBytesSql(
	ledger = "narrator_tool_calls",
	lengthOf: (column: string) => string = (column) => `octet_length(${column})`,
): string {
	const side = TOOL_OUTPUT_SIDE_ALIAS;
	return `COALESCE((SELECT ${lengthOf(`${side}.output_json`)} FROM narrator_tool_outputs ${side} WHERE ${side}.tool_call_id = ${ledger}.id), ${lengthOf(`${ledger}.output_json`)})`;
}

/** `lengthOf` for SQLite text read as bytes; the PostgreSQL history rewrite turns it into octet_length. */
export function blobLength(column: string): string {
	return `length(CAST(${column} AS BLOB))`;
}
