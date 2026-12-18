import { isHistoryClearedContent } from "../storage-retention";

/**
 * Whether a tool call's output was cleared by retention: the explicit
 * `narrator_tool_calls.output_cleared` flag. Every writer that stores the
 * `clearedToolOutput()` marker sets it in the same transaction, and every writer that stores
 * any other output resets it; the migration that dropped the ledger's legacy result column
 * flagged the markers left there. `table` qualifies the column when a query joins. The result
 * is a boolean expression on both SQLite (0/1) and PostgreSQL (boolean).
 */
export function clearedToolOutputSql(table?: string): string {
	return `(${table ? `${table}.` : ""}output_cleared)`;
}

/**
 * The probe for the compact JSON emitted by clearedToolOutput(), for data that predates
 * `output_cleared`: imports of older snapshots, whose tool calls carry their result and no flag.
 * The byte-length guard comes first so neither engine loads a large payload: SQLite answers
 * `octet_length` from the record header, PostgreSQL from the TOAST header. It is a `CASE`, not an
 * `AND`: SQLite evaluates both sides of a scalar `AND`, so the prefix checks would still read the
 * whole result.
 */
export function legacyClearedToolOutputSql(column = "output_json"): string {
	const prefix = `substr(CAST(${column} AS TEXT), 1, 512)`;
	return `CASE WHEN octet_length(${column}) <= 512 THEN coalesce((${prefix} LIKE '{"!_text":"[Tool details cleared]","!_payloadClearedAt":"%' ESCAPE '!'
		OR ${prefix} LIKE '{"!_payloadClearedAt":"%","!_text":"[Tool details cleared]"}' ESCAPE '!'), FALSE) ELSE FALSE END`;
}

/**
 * One-time flag of `output_cleared` for calls whose stored result is a cleared-output marker,
 * for a database whose ledger lacked the column (`ensureColumns` adds it after diverged migration
 * history). Results live in `narrator_tool_outputs`. Idempotent.
 */
export const TOOL_OUTPUT_CLEARED_BACKFILL_SQL = `UPDATE narrator_tool_calls
	SET output_cleared = TRUE WHERE output_cleared = FALSE AND id IN
	(SELECT tool_call_id FROM narrator_tool_outputs WHERE ${legacyClearedToolOutputSql()})`;

/** New human text after retention keeps the old execution ledger out of replay. */
export function isHistoryProtectedContent(value: unknown): boolean {
	return (
		isHistoryClearedContent(value) ||
		(Array.isArray(value) && value[0]?.historyToolsSuppressed === true)
	);
}

/** Pure redaction used by retention and late body writers. Never retains provider credentials. */
export function redactToolPayloadElement(value: unknown, toolUseIds: ReadonlySet<string>): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const raw = value as Record<string, unknown>;
	const id =
		raw.type === "tool_result" ? (raw.tool_use_id ?? raw.toolUseId) : (raw.id ?? raw.toolUseId);
	if (typeof id !== "string" || !toolUseIds.has(id)) return value;
	if (raw.type === "tool_use") {
		return { type: "tool_use", id, name: raw.name, input: {}, payloadCleared: true };
	}
	if (raw.type === "tool_result") {
		return {
			type: "tool_result",
			tool_use_id: id,
			content: "[Tool details cleared]",
			payloadCleared: true,
		};
	}
	return value;
}
