import { isHistoryClearedContent } from "../storage-retention";

/**
 * Whether a tool call's output was cleared by retention: the explicit
 * `narrator_tool_calls.output_cleared` flag. Every writer that stores the
 * `clearedToolOutput()` marker sets it in the same statement, and every writer that
 * stores any other output resets it, so readers never open `output_json` to find out.
 * `table` qualifies the column (a table name or alias) when a query joins.
 * The result is a boolean expression on both SQLite (0/1) and PostgreSQL (boolean).
 */
export function clearedToolOutputSql(table?: string): string {
	return `(${table ? `${table}.` : ""}output_cleared)`;
}

/**
 * The pre-column probe for the compact JSON emitted by clearedToolOutput(). Only for data
 * that predates `output_cleared`: the one-time migration backfill and imports of older
 * snapshots. The byte-length guard comes first so neither engine loads a large payload:
 * SQLite answers `octet_length` from the record header, PostgreSQL from the TOAST header.
 */
export function legacyClearedToolOutputSql(column = "output_json"): string {
	const prefix = `substr(CAST(${column} AS TEXT), 1, 512)`;
	return `coalesce((octet_length(${column}) <= 512 AND (${prefix} LIKE '{"!_text":"[Tool details cleared]","!_payloadClearedAt":"%' ESCAPE '!'
		OR ${prefix} LIKE '{"!_payloadClearedAt":"%","!_text":"[Tool details cleared]"}' ESCAPE '!')), FALSE)`;
}

/**
 * One-time backfill of `output_cleared` for rows cleared before the column existed, as one
 * statement. Used when `ensureColumns` adds the column, and as the custom PostgreSQL migration.
 * On SQLite the normal path is the sharded background job (`tool-output-cleared-backfill.ts`).
 * Idempotent.
 */
export const TOOL_OUTPUT_CLEARED_BACKFILL_SQL = `UPDATE narrator_tool_calls
	SET output_cleared = TRUE WHERE output_cleared = FALSE AND output_json IS NOT NULL AND ${legacyClearedToolOutputSql()}`;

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
