/**
 * tool-output-sql.ts — raw SQL for a tool call's result, with no imports so worker readers can
 * use it. A call's result is its `narrator_tool_outputs` row; a call without one has no result
 * (server/services/tool-call-output.ts explains the split). Works on SQLite and PostgreSQL.
 */

/** Alias of the side table inside these expressions; unusual so it cannot shadow a caller's. */
export const TOOL_OUTPUT_SIDE_ALIAS = "nto_side";

/**
 * The result of a `narrator_tool_calls` row. `ledger` is how the calling query names that row:
 * the table name (default) or its alias.
 */
export function toolOutputSql(ledger = "narrator_tool_calls"): string {
	const side = TOOL_OUTPUT_SIDE_ALIAS;
	return `(SELECT ${side}.output_json FROM narrator_tool_outputs ${side} WHERE ${side}.tool_call_id = ${ledger}.id)`;
}

/**
 * Stored size of the result, without reading it. Size checks must use this rather than a length
 * of `toolOutputSql()`: SQLite reads a plain column's length from the record header, so the
 * length goes inside the subquery. `lengthOf` wraps one column reference; keep it a plain call on
 * the column (PostgreSQL: `octet_length(c::text)`; the model-history PG rewrite matches
 * `length(CAST(c AS BLOB))` with no nested parentheses).
 */
export function toolOutputBytesSql(
	ledger = "narrator_tool_calls",
	lengthOf: (column: string) => string = (column) => `octet_length(${column})`,
): string {
	const side = TOOL_OUTPUT_SIDE_ALIAS;
	return `(SELECT ${lengthOf(`${side}.output_json`)} FROM narrator_tool_outputs ${side} WHERE ${side}.tool_call_id = ${ledger}.id)`;
}

/** `lengthOf` for SQLite text read as bytes; the PostgreSQL history rewrite turns it into octet_length. */
export function blobLength(column: string): string {
	return `length(CAST(${column} AS BLOB))`;
}
