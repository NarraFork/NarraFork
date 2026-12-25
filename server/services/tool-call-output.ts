/**
 * tool-call-output.ts — the only module that knows where a tool call's result is stored.
 *
 * Results are most of a tool call's bytes (file reads, grep and shell output), so they live in
 * `narrator_tool_outputs`, one row per call that has a result, keyed by the ledger id, and
 * `narrator_tool_calls` holds only the small columns that status, revision and metadata reads
 * walk. A call with no result has no side row.
 *
 * Readers take the result through `toolOutputJson` (Drizzle) or `toolOutputSql()` (raw SQL,
 * SQLite and PostgreSQL alike, in server/lib/tool-output-sql.ts for worker readers); the lookup
 * is a primary-key probe of the side table.
 */

import { type AnyColumn, eq, getTableColumns, type SQL, sql } from "drizzle-orm";
import * as pg from "../db/postgres-schema";
import { narratorToolCalls, narratorToolOutputs } from "../db/schema";
import { TOOL_OUTPUT_SIDE_ALIAS, toolOutputBytesSql, toolOutputSql } from "../lib/tool-output-sql";

const SIDE = TOOL_OUTPUT_SIDE_ALIAS;

export { toolOutputBytesSql, toolOutputSql };

/** The result of a `narrator_tool_calls` row, decoded like the JSON column it was. */
export const toolOutputJson: SQL<unknown> =
	sql<unknown>`(SELECT ${narratorToolOutputs.outputJson} FROM ${narratorToolOutputs} WHERE ${narratorToolOutputs.toolCallId} = ${narratorToolCalls.id})`.mapWith(
		narratorToolOutputs.outputJson,
	);

/** Stored bytes of the result, read without loading it (see `toolOutputBytesSql`). */
export const toolOutputBytes: SQL<number | null> = sql<
	number | null
>`(SELECT octet_length(${narratorToolOutputs.outputJson}) FROM ${narratorToolOutputs} WHERE ${narratorToolOutputs.toolCallId} = ${narratorToolCalls.id})`;

/** `toolOutputJson` for queries built on the PostgreSQL schema objects. */
export const pgToolOutputJson: SQL<unknown> =
	sql<unknown>`(SELECT ${pg.narratorToolOutputs.outputJson} FROM ${pg.narratorToolOutputs} WHERE ${pg.narratorToolOutputs.toolCallId} = ${pg.narratorToolCalls.id})`.mapWith(
		pg.narratorToolOutputs.outputJson,
	);

/**
 * Bytes a call's result occupies (0 without one), for byte budgets that sum a ledger row's
 * columns and its result.
 */
export const toolOutputSideBytes: SQL<number> = sql<number>`coalesce((SELECT octet_length(${narratorToolOutputs.outputJson}) FROM ${narratorToolOutputs} WHERE ${narratorToolOutputs.toolCallId} = ${narratorToolCalls.id}), 0)`;

const ledgerColumns = getTableColumns(narratorToolCalls);

/**
 * Every ledger column plus the result under its historical name: what a whole-row `select()`
 * used to return. Prefer naming the columns a read needs.
 */
export const toolCallRowColumns = { ...ledgerColumns, outputJson: toolOutputJson };

type LedgerRow = typeof narratorToolCalls.$inferSelect;

/** A tool call as readers see it: the ledger row with its result. */
export type NarratorToolCallRow = LedgerRow & { outputJson: unknown };

/** The columns a relational `extras` callback sees for a `narrator_tool_calls` row. */
type ToolCallIdColumns = { id: AnyColumn };

/** Marks a row read with {@link toolCallRowQueryOptions} whose result is still stored text. */
const UNDECODED = "ntoUndecoded";

/**
 * Relational-query options for a full tool call row (`db.query.narratorToolCalls…`, or a
 * `with: { toolCalls: … }` under a message): every ledger column plus the result as
 * `outputJson`. Drizzle drops an extra's `mapWith` decoder in a
 * relational query, so the result comes back as its stored JSON text, flagged by a marker
 * extra: pass the rows through {@link decodeRelationalToolOutputs} (`fillBodies` does it for a
 * message's `toolCalls`).
 */
export function toolCallRowQueryOptions() {
	return {
		extras: (t: ToolCallIdColumns) => ({
			outputJson:
				sql<unknown>`(SELECT ${sql.raw(SIDE)}.output_json FROM narrator_tool_outputs ${sql.raw(SIDE)} WHERE ${sql.raw(SIDE)}.tool_call_id = ${t.id})`.as(
					"nto_output_json",
				),
			[UNDECODED]: sql<number>`1`.as("nto_undecoded"),
		}),
	} as const;
}

/**
 * {@link toolCallRowQueryOptions} for the calls of a message: the ones the conversation shows,
 * without those a script made inside it (`is_internal`, shared/nested-tool-call.ts).
 */
export function messageToolCallsQueryOptions() {
	return { ...toolCallRowQueryOptions(), where: eq(narratorToolCalls.isInternal, false) } as const;
}

/**
 * Decodes the `outputJson` of tool call rows read with {@link toolCallRowQueryOptions} (a row,
 * an array of rows, or nullish), once: only a row still carrying the marker is parsed, and the
 * marker is removed. Mutates and returns what it is given.
 */
export function decodeRelationalToolOutputs<T>(rows: T): DecodedToolOutputs<T> {
	if (Array.isArray(rows)) {
		for (const row of rows) decodeRelationalToolOutputs(row);
		return rows as DecodedToolOutputs<T>;
	}
	if (rows && typeof rows === "object" && Object.hasOwn(rows, UNDECODED)) {
		const row = rows as Record<string, unknown>;
		delete row[UNDECODED];
		if (typeof row.outputJson === "string") row.outputJson = JSON.parse(row.outputJson);
	}
	return rows as DecodedToolOutputs<T>;
}

/** Rows after {@link decodeRelationalToolOutputs}: the marker extra is gone. */
export type DecodedToolOutputs<T> = T extends readonly (infer R)[]
	? DecodedToolOutputs<R>[]
	: T extends object
		? Omit<T, typeof UNDECODED>
		: T;

/** Anything that runs a Drizzle SQL statement synchronously (a SQLite handle or transaction). */
type SyncRunner = { run(query: SQL): unknown };

/**
 * The statement that makes `output` a call's result: its side row holds the JSON (the same
 * encoding Drizzle gives a JSON text column), and a NULL result has no side row.
 */
function toolOutputWrite(toolCallId: string, output: unknown): SQL {
	return output === null || output === undefined
		? sql`DELETE FROM narrator_tool_outputs WHERE tool_call_id = ${toolCallId}`
		: sql`INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES (${toolCallId}, ${JSON.stringify(output)})
			ON CONFLICT (tool_call_id) DO UPDATE SET output_json = excluded.output_json`;
}

/**
 * Writes a call's result, in the caller's SQLite transaction, alongside the ledger update that
 * settles the call (and only for the rows that update matched).
 */
export function writeToolOutputSync(runner: SyncRunner, toolCallId: string, output: unknown): void {
	runner.run(toolOutputWrite(toolCallId, output));
}

/** {@link writeToolOutputSync} in a PostgreSQL transaction. */
export async function writeToolOutput(
	runner: { execute(query: SQL): Promise<unknown> },
	toolCallId: string,
	output: unknown,
): Promise<void> {
	await runner.execute(toolOutputWrite(toolCallId, output));
}

/**
 * Gives each copied tool call (`to`) the result of its source (`from`), in the caller's
 * transaction. A source with no result gives the copy none.
 */
export function copyToolOutputsSync(
	runner: SyncRunner,
	pairs: Iterable<{ from: string; to: string }>,
): void {
	for (const { from, to } of pairs) {
		runner.run(
			sql`INSERT INTO narrator_tool_outputs (tool_call_id, output_json)
				SELECT ${to}, output_json FROM narrator_tool_outputs WHERE tool_call_id = ${from}`,
		);
	}
}
