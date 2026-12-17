/**
 * tool-call-output.ts — the only module that knows where a tool call's result is stored.
 *
 * Results are most of `narrator_tool_calls`' bytes (file reads, grep and shell output) and sat
 * early in the row, so every status, revision or metadata read of a large call walked past the
 * result to reach its later columns, and SQLite rewrote it with the rest of the row. They are
 * moving to `narrator_tool_outputs`, one row per call, keyed by the ledger id:
 *
 * - A call's result is the side row's `output_json` when one exists, otherwise the legacy
 *   ledger column (`narrator_tool_calls.output_json`, `legacyOutputJson` in TypeScript).
 * - Whoever writes a side row nulls the legacy column in the same transaction, so at most one
 *   home holds a value and COALESCE(side, legacy) is that value. A call with no result has
 *   NULL in both.
 *
 * Readers take the result through `toolOutputJson` (Drizzle) or `toolOutputSql()` (raw SQL,
 * SQLite and PostgreSQL alike, in server/lib/tool-output-sql.ts for worker readers); the lookup
 * is a primary-key probe of the side table.
 */

import { legacyClearedToolOutputSql } from "@shared/narrator-blocks/retention";
import { type AnyColumn, getTableColumns, type SQL, sql } from "drizzle-orm";
import * as pg from "../db/postgres-schema";
import { narratorToolCalls, narratorToolOutputs } from "../db/schema";
import { TOOL_OUTPUT_SIDE_ALIAS, toolOutputBytesSql, toolOutputSql } from "../lib/tool-output-sql";

const SIDE = TOOL_OUTPUT_SIDE_ALIAS;

export { toolOutputBytesSql, toolOutputSql };

/** The effective result of a `narrator_tool_calls` row, decoded like the JSON column it was. */
export const toolOutputJson: SQL<unknown> =
	sql<unknown>`COALESCE((SELECT ${narratorToolOutputs.outputJson} FROM ${narratorToolOutputs} WHERE ${narratorToolOutputs.toolCallId} = ${narratorToolCalls.id}), ${narratorToolCalls.legacyOutputJson})`.mapWith(
		narratorToolCalls.legacyOutputJson,
	);

/** Stored bytes of the effective result, read without loading it (see `toolOutputBytesSql`). */
export const toolOutputBytes: SQL<number | null> = sql<
	number | null
>`COALESCE((SELECT octet_length(${narratorToolOutputs.outputJson}) FROM ${narratorToolOutputs} WHERE ${narratorToolOutputs.toolCallId} = ${narratorToolCalls.id}), octet_length(${narratorToolCalls.legacyOutputJson}))`;

/** `toolOutputJson` for queries built on the PostgreSQL schema objects. */
export const pgToolOutputJson: SQL<unknown> =
	sql<unknown>`COALESCE((SELECT ${pg.narratorToolOutputs.outputJson} FROM ${pg.narratorToolOutputs} WHERE ${pg.narratorToolOutputs.toolCallId} = ${pg.narratorToolCalls.id}), ${pg.narratorToolCalls.legacyOutputJson})`.mapWith(
		pg.narratorToolCalls.legacyOutputJson,
	);

/**
 * Bytes a call's side-table result occupies (0 without a side row), for byte budgets that sum a
 * ledger row's columns: the legacy column is NULL wherever this is not.
 */
export const toolOutputSideBytes: SQL<number> = sql<number>`coalesce((SELECT octet_length(${narratorToolOutputs.outputJson}) FROM ${narratorToolOutputs} WHERE ${narratorToolOutputs.toolCallId} = ${narratorToolCalls.id}), 0)`;

const { legacyOutputJson: _legacy, ...ledgerColumns } = getTableColumns(narratorToolCalls);

/**
 * Every ledger column plus the effective result under its historical name: what a whole-row
 * `select()` used to return. Prefer naming the columns a read needs.
 */
export const toolCallRowColumns = { ...ledgerColumns, outputJson: toolOutputJson };

type LedgerRow = typeof narratorToolCalls.$inferSelect;

/** A tool call as readers see it: the ledger row with its effective result. */
export type NarratorToolCallRow = Omit<LedgerRow, "legacyOutputJson"> & { outputJson: unknown };

/** The columns a relational `extras` callback sees for a `narrator_tool_calls` row. */
type ToolCallIdColumns = { id: AnyColumn; legacyOutputJson: AnyColumn };

/** Marks a row read with {@link toolCallRowQueryOptions} whose result is still stored text. */
const UNDECODED = "ntoUndecoded";

/**
 * Relational-query options for a full tool call row (`db.query.narratorToolCalls…`, or a
 * `with: { toolCalls: … }` under a message): every ledger column but the legacy result, plus
 * the effective result as `outputJson`. Drizzle drops an extra's `mapWith` decoder in a
 * relational query, so the result comes back as its stored JSON text, flagged by a marker
 * extra: pass the rows through {@link decodeRelationalToolOutputs} (`fillBodies` does it for a
 * message's `toolCalls`).
 */
export function toolCallRowQueryOptions() {
	return {
		columns: { legacyOutputJson: false },
		extras: (t: ToolCallIdColumns) => ({
			outputJson:
				sql<unknown>`COALESCE((SELECT ${sql.raw(SIDE)}.output_json FROM narrator_tool_outputs ${sql.raw(SIDE)} WHERE ${sql.raw(SIDE)}.tool_call_id = ${t.id}), ${t.legacyOutputJson})`.as(
					"nto_output_json",
				),
			[UNDECODED]: sql<number>`1`.as("nto_undecoded"),
		}),
	} as const;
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

/** A ledger row as a {@link NarratorToolCallRow}: its legacy column is its result. */
export function ledgerRowWithOutput<R extends { legacyOutputJson: unknown }>(
	row: R,
): Omit<R, "legacyOutputJson"> & { outputJson: unknown } {
	const { legacyOutputJson, ...rest } = row;
	return { ...rest, outputJson: legacyOutputJson };
}

/** Anything that runs a Drizzle SQL statement synchronously (a SQLite handle or transaction). */
type SyncRunner = { run(query: SQL): unknown };

/**
 * The statement that makes `output` a call's result: its side row holds the JSON (the same
 * encoding Drizzle gives a JSON text column), and a NULL result has no side row. The caller
 * clears the ledger's legacy column in the same transaction, so the side row is the only copy.
 */
function toolOutputWrite(toolCallId: string, output: unknown): SQL {
	return output === null || output === undefined
		? sql`DELETE FROM narrator_tool_outputs WHERE tool_call_id = ${toolCallId}`
		: sql`INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES (${toolCallId}, ${JSON.stringify(output)})
			ON CONFLICT (tool_call_id) DO UPDATE SET output_json = excluded.output_json`;
}

/**
 * Writes a call's result where it now lives, in the caller's SQLite transaction. Use it with
 * the ledger update that sets `legacyOutputJson: null` (and only for the rows that update
 * matched), so a reader never sees two results.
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
 * Gives each copied tool call (`to`) its result in a side row, in the caller's transaction, as a
 * writer would: the source's (`from`) side row when it has one, otherwise the legacy result the
 * copy carried over by spreading the source's ledger columns. The copy's legacy column is then
 * nulled, with `output_cleared` set when it held a cleared-output marker (readers probe only the
 * legacy column for one), so no call written after contract v8 holds a legacy result and the
 * background move (`tool-outputs-backfill.ts`), which stops at the rowid it saw when it started,
 * misses none. The side row holds what readers already saw, so no revision moves. A copy with no
 * result gets no side row.
 */
export function copyToolOutputsSync(
	runner: SyncRunner,
	pairs: Iterable<{ from: string; to: string }>,
): void {
	for (const { from, to } of pairs) {
		runner.run(
			sql`INSERT INTO narrator_tool_outputs (tool_call_id, output_json)
				SELECT id, result FROM (
					SELECT c.id, COALESCE(
						(SELECT o.output_json FROM narrator_tool_outputs o WHERE o.tool_call_id = ${from}),
						c.output_json) AS result
					FROM narrator_tool_calls c WHERE c.id = ${to}) AS copied
				WHERE result IS NOT NULL`,
		);
		runner.run(
			sql`UPDATE narrator_tool_calls
				SET output_cleared = (output_cleared OR ${sql.raw(legacyClearedToolOutputSql())}), output_json = NULL
				WHERE id = ${to} AND output_json IS NOT NULL`,
		);
	}
}
