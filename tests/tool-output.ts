/**
 * tool-output.ts — tests read and write a tool call's result the way the app does: in its
 * `narrator_tool_outputs` row (a call without a result has none).
 */
import type { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { narratorToolCalls, narratorToolOutputs } from "../server/db/schema";
import { toolOutputSql } from "../server/lib/tool-output-sql";

/** The stored result text of a call (null: no result, undefined: no call). */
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

/** Replaces a call's result in place, as a writer would. */
export function setStoredToolOutput(
	sqlite: Database,
	toolCallId: string,
	outputJson: string | null,
): void {
	if (outputJson === null)
		sqlite.run("DELETE FROM narrator_tool_outputs WHERE tool_call_id = ?", [toolCallId]);
	else
		sqlite.run(
			"INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES (?, ?) ON CONFLICT (tool_call_id) DO UPDATE SET output_json = excluded.output_json",
			[toolCallId, outputJson],
		);
}

/** A ledger row to seed, with the result that goes to its side row. */
export type ToolCallSeed = typeof narratorToolCalls.$inferInsert & { outputJson?: unknown };

// biome-ignore lint/suspicious/noExplicitAny: any Drizzle SQLite schema
type SqliteDatabase = BaseSQLiteDatabase<"sync", any, any>;

/**
 * Inserts tool calls with their results, as writers store them: the ledger rows, then a side
 * row for each call whose `outputJson` is not null or undefined.
 */
export function insertToolCalls(
	database: SqliteDatabase,
	rows: ToolCallSeed | ToolCallSeed[],
): void {
	const list = Array.isArray(rows) ? rows : [rows];
	if (list.length === 0) return;
	database
		.insert(narratorToolCalls)
		.values(list.map(({ outputJson: _output, ...row }) => row))
		.run();
	const outputs = list.flatMap((row) =>
		row.outputJson === null || row.outputJson === undefined
			? []
			: [{ toolCallId: row.id as string, outputJson: row.outputJson }],
	);
	if (outputs.length > 0) database.insert(narratorToolOutputs).values(outputs).run();
}

/** Replaces a call's result through Drizzle (a null or undefined result removes it). */
export function setToolOutput(
	database: SqliteDatabase,
	toolCallId: string,
	outputJson: unknown,
): void {
	if (outputJson === null || outputJson === undefined)
		database
			.delete(narratorToolOutputs)
			.where(eq(narratorToolOutputs.toolCallId, toolCallId))
			.run();
	else
		database
			.insert(narratorToolOutputs)
			.values({ toolCallId, outputJson })
			.onConflictDoUpdate({ target: narratorToolOutputs.toolCallId, set: { outputJson } })
			.run();
}
