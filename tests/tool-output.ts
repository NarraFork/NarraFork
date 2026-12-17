/**
 * tool-output.ts — tests read a tool call's result the way readers do: its
 * `narrator_tool_outputs` row when it has one, the legacy `narrator_tool_calls.output_json`
 * column otherwise (writers now leave the legacy column NULL).
 */
import type { Database } from "bun:sqlite";
import { toolOutputSql } from "../server/lib/tool-output-sql";

/** The stored result text of a call: side row first, legacy column otherwise (undefined: no call). */
export function storedToolOutputText(
	sqlite: Database,
	toolCallId: string | null | undefined,
): string | null | undefined {
	if (!toolCallId) return undefined;
	const row = sqlite
		.query(`SELECT ${toolOutputSql()} AS o FROM narrator_tool_calls WHERE id = ?`)
		.get(toolCallId) as { o: string | null } | null;
	return row ? row.o : undefined;
}

/** {@link storedToolOutputText} decoded as Drizzle decodes the JSON column. */
export function storedToolOutput(sqlite: Database, toolCallId: string | null | undefined): unknown {
	const text = storedToolOutputText(sqlite, toolCallId);
	return typeof text === "string" ? JSON.parse(text) : text;
}

/** Replaces a call's effective result in place, as a writer would (side row, legacy NULL). */
export function setStoredToolOutput(
	sqlite: Database,
	toolCallId: string,
	outputJson: string | null,
): void {
	sqlite.run("UPDATE narrator_tool_calls SET output_json = NULL WHERE id = ?", [toolCallId]);
	if (outputJson === null)
		sqlite.run("DELETE FROM narrator_tool_outputs WHERE tool_call_id = ?", [toolCallId]);
	else
		sqlite.run(
			"INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES (?, ?) ON CONFLICT (tool_call_id) DO UPDATE SET output_json = excluded.output_json",
			[toolCallId, outputJson],
		);
}
