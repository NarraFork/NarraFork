/**
 * narrator-context-blobs.ts — the only reader/writer of a narrator's large context values.
 *
 * `system_prompt`, `context_usage_snapshot_json`, `context_char_cache_json` and `context_summary`
 * (moved later, with model-history contract v5) used to live on
 * the wide `narrators` row, so every per-turn counter/status UPDATE there rewrote them too
 * (SQLite rewrites the whole record). They now live in `narrator_context_blobs`, one row per
 * narrator. The old `narrators` columns stay (dropping them would rebuild the table); their
 * TypeScript names are `legacy*`, and nothing outside this module and its backfill
 * (`narrator-context-blobs-backfill.ts`) touches them.
 *
 * READ: the side row wins when it exists — even where it holds NULL, a legitimate value — and
 * the legacy columns answer only for a narrator that has no side row yet (an un-backfilled row,
 * or one imported from an older archive). That is a CASE on side-row presence, never COALESCE.
 * The exception is `context_summary`, which moved after side rows already existed: the column
 * arrived NULL on them and a generated SQLite migration cannot copy data, so it reads
 * COALESCE(side, legacy). That is the same answer once a narrator is written, because every
 * write nulls all the legacy columns; model-history contract v5 bumps on the same rule.
 *
 * WRITE (inside the caller's transaction): (a) make sure the side row exists, copying the legacy
 * values into it; (b) update just the given fields on it; (c) null the legacy columns on the
 * narrator when any is still set. (a) and (c) are no-ops once a narrator has been split, so a
 * steady-state write touches only the small side row.
 *
 * Three executors share the same statements: a synchronous Drizzle SQLite handle or transaction
 * (`*Sync`), a raw `bun:sqlite` connection (`*Native`), and the dialect-neutral `ContextQuery`
 * (`*Query`) that also runs on PostgreSQL.
 */

import type { Database } from "bun:sqlite";
import type { ContextCharCache } from "@shared/context-composition";
import type { ContextUsageSnapshot } from "@shared/context-usage";
import { type AnyColumn, and, eq, inArray, isNotNull, or, type SQL, sql } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { narratorContextBlobs, narrators } from "../db/schema";
import type { ContextQuery } from "./context-composition-history";
import { messageCountOf, messageVersionOf, nextSeqOf } from "./narrator-runtime-counters";

export interface NarratorContextBlobs {
	systemPrompt: string | null;
	contextUsageSnapshotJson: ContextUsageSnapshot | null;
	contextCharCacheJson: ContextCharCache | null;
	contextSummary: string | null;
}

export type NarratorContextBlobPatch = Partial<NarratorContextBlobs>;

export type NarratorContextBlobField = keyof NarratorContextBlobs;

export const NARRATOR_CONTEXT_BLOB_FIELDS = [
	"systemPrompt",
	"contextUsageSnapshotJson",
	"contextCharCacheJson",
	"contextSummary",
] as const satisfies readonly NarratorContextBlobField[];

/** The values a narrator without any stored blob reads as. */
export const EMPTY_NARRATOR_CONTEXT_BLOBS: Readonly<NarratorContextBlobs> = Object.freeze({
	systemPrompt: null,
	contextUsageSnapshotJson: null,
	contextCharCacheJson: null,
	contextSummary: null,
});

/** The `narrators` properties that are legacy copies of the blobs. */
export type LegacyNarratorBlobKey =
	| "legacySystemPrompt"
	| "legacyContextUsageSnapshotJson"
	| "legacyContextCharCacheJson"
	| "legacyContextSummary";

/**
 * The hot message counters, which live on `narrator_runtime` (narrator-runtime-counters.ts).
 * A record carries their current values under the historical names.
 */
export interface NarratorCounters {
	nextSeq: number;
	messageVersion: number;
	messageCount: number | null;
}

export const NARRATOR_COUNTER_FIELDS = [
	"nextSeq",
	"messageVersion",
	"messageCount",
] as const satisfies readonly (keyof NarratorCounters)[];

/** The `narrators` properties that are legacy seeds of the counters. */
export type LegacyNarratorCounterKey =
	| "legacyNextSeq"
	| "legacyMessageVersion"
	| "legacyMessageCount";

/**
 * A narrator as services and routes hand it on: the row without its legacy blob and counter
 * columns, with the blobs and counters under their historical names. The shape the API has
 * always returned.
 */
export type NarratorRecord = Omit<
	typeof narrators.$inferSelect,
	LegacyNarratorBlobKey | LegacyNarratorCounterKey
> &
	NarratorContextBlobs &
	NarratorCounters;

/**
 * Relational-query `columns:` that leaves the legacy blob columns out (exclusion mode). Spread
 * other `false` entries next to it; pair it with {@link narratorContextBlobExtras}.
 */
export const WITHOUT_LEGACY_BLOB_COLUMNS = {
	legacySystemPrompt: false,
	legacyContextUsageSnapshotJson: false,
	legacyContextCharCacheJson: false,
	legacyContextSummary: false,
	legacyNextSeq: false,
	legacyMessageVersion: false,
	legacyMessageCount: false,
} as const;

const SQL_COLUMN: Record<NarratorContextBlobField, string> = {
	systemPrompt: "system_prompt",
	contextUsageSnapshotJson: "context_usage_snapshot_json",
	contextCharCacheJson: "context_char_cache_json",
	contextSummary: "context_summary",
};

/** The one field whose side value falls back to the legacy column when NULL (see READ above). */
const COALESCED_FIELD: NarratorContextBlobField = "contextSummary";

const JSON_FIELDS = new Set<NarratorContextBlobField>([
	"contextUsageSnapshotJson",
	"contextCharCacheJson",
]);

type NarratorIdColumns = {
	id: AnyColumn;
	legacySystemPrompt: AnyColumn;
	legacyContextUsageSnapshotJson: AnyColumn;
	legacyContextCharCacheJson: AnyColumn;
	legacyContextSummary: AnyColumn;
	legacyNextSeq: AnyColumn;
	legacyMessageVersion: AnyColumn;
	legacyMessageCount: AnyColumn;
};

function blobValueSql(n: NarratorIdColumns, field: NarratorContextBlobField): SQL {
	const legacy = {
		systemPrompt: n.legacySystemPrompt,
		contextUsageSnapshotJson: n.legacyContextUsageSnapshotJson,
		contextCharCacheJson: n.legacyContextCharCacheJson,
		contextSummary: n.legacyContextSummary,
	}[field];
	const column = sql.raw(`ncb.${SQL_COLUMN[field]}`);
	if (field === COALESCED_FIELD)
		return sql`COALESCE((SELECT ${column} FROM narrator_context_blobs ncb WHERE ncb.narrator_id = ${n.id}), ${legacy})`;
	// Two primary-key probes; the EXISTS keeps a NULL in the side row from falling through.
	return sql`(CASE WHEN EXISTS (SELECT 1 FROM narrator_context_blobs ncb WHERE ncb.narrator_id = ${n.id}) THEN (SELECT ${column} FROM narrator_context_blobs ncb WHERE ncb.narrator_id = ${n.id}) ELSE ${legacy} END)`;
}

/**
 * The blobs as correlated expressions over a `narrators` row, for relational `extras`
 * (pass the callback's table) or a core `select({...})` (pass `narrators`). JSON values decode
 * as the columns do in a core select; a relational query needs {@link decodeNarratorBlobJson}.
 * Use with {@link WITHOUT_LEGACY_BLOB_COLUMNS}.
 */
export function narratorContextBlobExtras(n: NarratorIdColumns = narrators) {
	return {
		systemPrompt: blobValueSql(n, "systemPrompt")
			.mapWith(narratorContextBlobs.systemPrompt)
			.as("ncb_system_prompt") as SQL.Aliased<string | null>,
		contextUsageSnapshotJson: blobValueSql(n, "contextUsageSnapshotJson")
			.mapWith(narratorContextBlobs.contextUsageSnapshotJson)
			.as("ncb_context_usage_snapshot_json") as SQL.Aliased<ContextUsageSnapshot | null>,
		contextCharCacheJson: blobValueSql(n, "contextCharCacheJson")
			.mapWith(narratorContextBlobs.contextCharCacheJson)
			.as("ncb_context_char_cache_json") as SQL.Aliased<ContextCharCache | null>,
		contextSummary: blobValueSql(n, "contextSummary")
			.mapWith(narratorContextBlobs.contextSummary)
			.as("ncb_context_summary") as SQL.Aliased<string | null>,
		...narratorCounterExtras(n),
	};
}

/** The counters as correlated expressions over a `narrators` row (see the blob extras). */
export function narratorCounterExtras(n: NarratorIdColumns = narrators) {
	return {
		nextSeq: nextSeqOf(n).as("nrt_next_seq") as SQL.Aliased<number>,
		messageVersion: messageVersionOf(n).as("nrt_message_version") as SQL.Aliased<number>,
		messageCount: messageCountOf(n).as("nrt_message_count") as SQL.Aliased<number | null>,
	};
}

/** Relational extras for `fields`, a mix of blob and counter names (others are skipped). */
export function narratorExtrasFor(n: NarratorIdColumns, fields: readonly string[]) {
	const all: Record<string, SQL.Aliased> = narratorContextBlobExtras(n);
	return Object.fromEntries(
		fields.filter((field) => field in all).map((field) => [field, all[field]]),
	);
}

/**
 * Decodes the JSON blob fields of a row read with {@link narratorContextBlobExtras} through a
 * RELATIONAL query (`db.query.narrators…`, worker reads included). Drizzle drops an extra's
 * `mapWith` decoder when it re-aliases the extra to the query's table alias
 * (`mapColumnsInAliasedSQLToAlias` rebuilds the SQL with `sql.join`), so those two fields come
 * back as stored text there; a core `select()` keeps the decoder and needs no call. Mutates and
 * returns the row; values already decoded, and nullish rows, pass through.
 */
export function decodeNarratorBlobJson<T>(row: T): T {
	if (!row || typeof row !== "object") return row;
	const record = row as Record<string, unknown>;
	for (const field of ["contextUsageSnapshotJson", "contextCharCacheJson"] as const) {
		const value = record[field];
		if (typeof value === "string") record[field] = JSON.parse(value);
	}
	return row;
}

/** Relational-query options for a full narrator row as a {@link NarratorRecord}. */
export function narratorRecordQueryOptions() {
	return {
		columns: WITHOUT_LEGACY_BLOB_COLUMNS,
		extras: (n: NarratorIdColumns) => narratorContextBlobExtras(n),
	};
}

/**
 * A narrator row read with every column, as a {@link NarratorRecord}: the legacy columns become
 * the blob fields of a narrator that has no side row, and are dropped otherwise.
 */
export function narratorRecordFromRow<
	R extends Record<LegacyNarratorBlobKey | LegacyNarratorCounterKey, unknown>,
>(
	row: R,
	blobs?: NarratorContextBlobs,
	counters?: NarratorCounters,
): Omit<R, LegacyNarratorBlobKey | LegacyNarratorCounterKey> &
	NarratorContextBlobs &
	NarratorCounters {
	const {
		legacySystemPrompt,
		legacyContextUsageSnapshotJson,
		legacyContextCharCacheJson,
		legacyContextSummary,
		legacyNextSeq,
		legacyMessageVersion,
		legacyMessageCount,
		...rest
	} = row;
	return {
		...rest,
		// The legacy seeds are current only for a narrator whose counters never moved (one just
		// created); any other caller passes the side values.
		...(counters ?? {
			nextSeq: legacyNextSeq as number,
			messageVersion: legacyMessageVersion as number,
			messageCount: (legacyMessageCount as number | null) ?? null,
		}),
		...(blobs ?? {
			systemPrompt: (legacySystemPrompt as string | null) ?? null,
			contextUsageSnapshotJson: (legacyContextUsageSnapshotJson as ContextUsageSnapshot) ?? null,
			contextCharCacheJson: (legacyContextCharCacheJson as ContextCharCache) ?? null,
			contextSummary: (legacyContextSummary as string | null) ?? null,
		}),
	};
}

// ── Reads ──────────────────────────────────────────────────────────────────

type SqliteExecutor = Pick<
	// biome-ignore lint/suspicious/noExplicitAny: any Drizzle SQLite schema
	BaseSQLiteDatabase<"sync", any, any>,
	"select" | "update" | "insert" | "run"
>;

/** Blobs of the given narrators, in the caller's synchronous SQLite handle or transaction. */
export function readNarratorContextBlobsSync(
	executor: Pick<SqliteExecutor, "select">,
	narratorIds: readonly string[],
): Map<string, NarratorContextBlobs> {
	const result = new Map<string, NarratorContextBlobs>();
	if (narratorIds.length === 0) return result;
	const present = sql<number>`${narratorContextBlobs.narratorId} IS NOT NULL`;
	const pick = (side: AnyColumn, legacy: AnyColumn) =>
		sql`CASE WHEN ${present} THEN ${side} ELSE ${legacy} END`;
	const ids = [...new Set(narratorIds)];
	for (let offset = 0; offset < ids.length; offset += 500) {
		const rows = executor
			.select({
				id: narrators.id,
				systemPrompt: pick(narratorContextBlobs.systemPrompt, narrators.legacySystemPrompt).mapWith(
					narratorContextBlobs.systemPrompt,
				),
				contextUsageSnapshotJson: pick(
					narratorContextBlobs.contextUsageSnapshotJson,
					narrators.legacyContextUsageSnapshotJson,
				).mapWith(narratorContextBlobs.contextUsageSnapshotJson),
				contextCharCacheJson: pick(
					narratorContextBlobs.contextCharCacheJson,
					narrators.legacyContextCharCacheJson,
				).mapWith(narratorContextBlobs.contextCharCacheJson),
				contextSummary:
					sql`COALESCE(${narratorContextBlobs.contextSummary}, ${narrators.legacyContextSummary})`.mapWith(
						narratorContextBlobs.contextSummary,
					),
			})
			.from(narrators)
			.leftJoin(narratorContextBlobs, eq(narratorContextBlobs.narratorId, narrators.id))
			.where(inArray(narrators.id, ids.slice(offset, offset + 500)))
			.all();
		for (const row of rows) {
			result.set(row.id, {
				systemPrompt: (row.systemPrompt as string | null) ?? null,
				contextUsageSnapshotJson: (row.contextUsageSnapshotJson as ContextUsageSnapshot) ?? null,
				contextCharCacheJson: (row.contextCharCacheJson as ContextCharCache) ?? null,
				contextSummary: (row.contextSummary as string | null) ?? null,
			});
		}
	}
	return result;
}

/** Counters of the given narrators, in the caller's synchronous SQLite handle or transaction. */
export function readNarratorCountersSync(
	executor: Pick<SqliteExecutor, "select">,
	narratorIds: readonly string[],
): Map<string, NarratorCounters> {
	const result = new Map<string, NarratorCounters>();
	const ids = [...new Set(narratorIds)];
	for (let offset = 0; offset < ids.length; offset += 500) {
		const rows = executor
			.select({ id: narrators.id, ...narratorCounterExtras() })
			.from(narrators)
			.where(inArray(narrators.id, ids.slice(offset, offset + 500)))
			.all();
		for (const { id, ...counters } of rows) result.set(id, counters);
	}
	return result;
}

/** One narrator's blobs, or null when the narrator does not exist. */
export function readNarratorContextBlobSync(
	executor: Pick<SqliteExecutor, "select">,
	narratorId: string,
): NarratorContextBlobs | null {
	return readNarratorContextBlobsSync(executor, [narratorId]).get(narratorId) ?? null;
}

/**
 * Dialect-neutral SELECT list and join for raw SQL over `narrators` aliased `n`. The columns
 * come back as stored text (JSON undecoded) under the field names.
 */
export function narratorContextBlobSelectSql(
	fields: readonly NarratorContextBlobField[] = NARRATOR_CONTEXT_BLOB_FIELDS,
	narratorAlias = "n",
): { columns: string; join: string } {
	return {
		columns: fields
			.map((field) =>
				field === COALESCED_FIELD
					? `COALESCE(ncb.${SQL_COLUMN[field]}, ${narratorAlias}.${SQL_COLUMN[field]}) AS "${field}"`
					: `CASE WHEN ncb.narrator_id IS NULL THEN ${narratorAlias}.${SQL_COLUMN[field]} ` +
						`ELSE ncb.${SQL_COLUMN[field]} END AS "${field}"`,
			)
			.join(", "),
		join: `LEFT JOIN narrator_context_blobs ncb ON ncb.narrator_id = ${narratorAlias}.id`,
	};
}

// ── Writes ─────────────────────────────────────────────────────────────────

const ENSURE_SQL = `INSERT INTO narrator_context_blobs
	(narrator_id, system_prompt, context_usage_snapshot_json, context_char_cache_json, context_summary)
	SELECT id, system_prompt, context_usage_snapshot_json, context_char_cache_json, context_summary
	FROM narrators
	WHERE id = ? AND NOT EXISTS (SELECT 1 FROM narrator_context_blobs WHERE narrator_id = ?)
	ON CONFLICT (narrator_id) DO NOTHING`;

/**
 * A side row made by an older build has no `context_summary` column value; the summary still
 * sits in `narrators`. Move it over before the legacy column is cleared, so a write that does
 * not touch the summary keeps it. The visible value (COALESCE) is the same before and after.
 */
const ADOPT_LEGACY_SUMMARY_SQL = `UPDATE narrator_context_blobs
	SET context_summary = (SELECT context_summary FROM narrators WHERE id = ?)
	WHERE narrator_id = ? AND context_summary IS NULL
		AND EXISTS (SELECT 1 FROM narrators WHERE id = narrator_context_blobs.narrator_id
			AND context_summary IS NOT NULL)`;

const NULL_LEGACY_SQL = `UPDATE narrators SET system_prompt = NULL, context_usage_snapshot_json = NULL,
	context_char_cache_json = NULL, context_summary = NULL
	WHERE id = ? AND (system_prompt IS NOT NULL OR context_usage_snapshot_json IS NOT NULL
		OR context_char_cache_json IS NOT NULL OR context_summary IS NOT NULL)`;

function patchEntries(patch: NarratorContextBlobPatch): Array<[NarratorContextBlobField, unknown]> {
	return NARRATOR_CONTEXT_BLOB_FIELDS.filter((field) => patch[field] !== undefined).map((field) => [
		field,
		patch[field],
	]);
}

/** The bound value a raw statement stores for a field (JSON fields as text, like Drizzle). */
function storedValue(field: NarratorContextBlobField, value: unknown): string | null {
	if (value === null || value === undefined) return null;
	return JSON_FIELDS.has(field) ? JSON.stringify(value) : String(value);
}

function updateSideStatement(patch: NarratorContextBlobPatch, narratorId: string) {
	const entries = patchEntries(patch);
	if (entries.length === 0) return null;
	return {
		sql: `UPDATE narrator_context_blobs SET ${entries
			.map(([field]) => `${SQL_COLUMN[field]} = ?`)
			.join(", ")} WHERE narrator_id = ?`,
		bindings: [...entries.map(([field, value]) => storedValue(field, value)), narratorId],
	};
}

/**
 * Write blobs inside the caller's synchronous SQLite handle or transaction (or let a bare
 * handle autocommit each statement). Fields left `undefined` keep their value; `null` clears.
 * A narrator that does not exist is left alone. An empty patch still splits the narrator.
 */
export function writeNarratorContextBlobsSync(
	executor: SqliteExecutor,
	narratorId: string,
	patch: NarratorContextBlobPatch,
): void {
	executor.run(
		sql`INSERT INTO narrator_context_blobs
			(narrator_id, system_prompt, context_usage_snapshot_json, context_char_cache_json,
				context_summary)
			SELECT id, system_prompt, context_usage_snapshot_json, context_char_cache_json,
				context_summary FROM narrators
			WHERE id = ${narratorId}
				AND NOT EXISTS (SELECT 1 FROM narrator_context_blobs WHERE narrator_id = ${narratorId})
			ON CONFLICT (narrator_id) DO NOTHING`,
	);
	executor.run(
		sql`UPDATE narrator_context_blobs
			SET context_summary = (SELECT context_summary FROM narrators WHERE id = ${narratorId})
			WHERE narrator_id = ${narratorId} AND context_summary IS NULL
				AND EXISTS (SELECT 1 FROM narrators WHERE id = ${narratorId}
					AND context_summary IS NOT NULL)`,
	);
	const set: Partial<typeof narratorContextBlobs.$inferInsert> = {};
	for (const [field, value] of patchEntries(patch)) Object.assign(set, { [field]: value });
	if (Object.keys(set).length > 0) {
		executor
			.update(narratorContextBlobs)
			.set(set)
			.where(eq(narratorContextBlobs.narratorId, narratorId))
			.run();
	}
	executor
		.update(narrators)
		.set({
			legacySystemPrompt: null,
			legacyContextUsageSnapshotJson: null,
			legacyContextCharCacheJson: null,
			legacyContextSummary: null,
		})
		.where(
			and(
				eq(narrators.id, narratorId),
				or(
					isNotNull(narrators.legacySystemPrompt),
					isNotNull(narrators.legacyContextUsageSnapshotJson),
					isNotNull(narrators.legacyContextCharCacheJson),
					isNotNull(narrators.legacyContextSummary),
				),
			),
		)
		.run();
}

/** {@link writeNarratorContextBlobsSync} for several narrators with the same patch. */
export function writeNarratorContextBlobsManySync(
	executor: SqliteExecutor,
	narratorIds: readonly string[],
	patch: NarratorContextBlobPatch,
): void {
	for (const id of new Set(narratorIds)) writeNarratorContextBlobsSync(executor, id, patch);
}

/**
 * The side row of a narrator inserted in this same transaction: its legacy columns were never
 * written, so this is a plain insert (an existing row is overwritten with the given values).
 */
export function insertNarratorContextBlobsSync(
	executor: Pick<SqliteExecutor, "insert">,
	narratorId: string,
	values: NarratorContextBlobPatch,
): NarratorContextBlobs {
	const blobs: NarratorContextBlobs = {
		systemPrompt: values.systemPrompt ?? null,
		contextUsageSnapshotJson: values.contextUsageSnapshotJson ?? null,
		contextCharCacheJson: values.contextCharCacheJson ?? null,
		contextSummary: values.contextSummary ?? null,
	};
	executor
		.insert(narratorContextBlobs)
		.values({ narratorId, ...blobs })
		.onConflictDoUpdate({ target: narratorContextBlobs.narratorId, set: blobs })
		.run();
	return blobs;
}

/**
 * {@link writeNarratorContextBlobsSync} on a raw `bun:sqlite` connection. Runs in the caller's
 * transaction when one is open on it, else each statement autocommits.
 */
export function writeNarratorContextBlobsNative(
	database: Database,
	narratorId: string,
	patch: NarratorContextBlobPatch,
): void {
	database.query(ENSURE_SQL).run(narratorId, narratorId);
	database.query(ADOPT_LEGACY_SUMMARY_SQL).run(narratorId, narratorId);
	const update = updateSideStatement(patch, narratorId);
	if (update) database.query(update.sql).run(...update.bindings);
	database.query(NULL_LEGACY_SQL).run(narratorId);
}

/**
 * {@link writeNarratorContextBlobsSync} through a dialect-neutral {@link ContextQuery} (SQLite or
 * PostgreSQL). Pass a transaction's query to join it; a bare query runs its own transaction.
 */
export async function writeNarratorContextBlobsQuery(
	query: ContextQuery,
	narratorId: string,
	patch: NarratorContextBlobPatch,
	options: { inTransaction?: boolean } = {},
): Promise<void> {
	const update = updateSideStatement(patch, narratorId);
	// Not an `async` callback: bun:sqlite commits when the callback returns. The SQLite query
	// queues the statements and replays them in one transaction; PostgreSQL awaits the
	// returned chain (same shape as the pin publish in `narrator-context-composition.ts`).
	const statements = (tx: ContextQuery): Promise<void> =>
		tx
			.run(ENSURE_SQL, [narratorId, narratorId])
			.then(() => tx.run(ADOPT_LEGACY_SUMMARY_SQL, [narratorId, narratorId]))
			.then(() => (update ? tx.run(update.sql, update.bindings) : undefined))
			.then(() => tx.run(NULL_LEGACY_SQL, [narratorId]));
	if (options.inTransaction) await statements(query);
	else await query.transaction(statements);
}

/** Read one narrator's blobs through a dialect-neutral {@link ContextQuery}. */
export async function readNarratorContextBlobsQuery(
	query: ContextQuery,
	narratorId: string,
): Promise<NarratorContextBlobs | null> {
	const { columns, join } = narratorContextBlobSelectSql();
	const row = await query.get<Record<NarratorContextBlobField, string | null>>(
		`SELECT ${columns} FROM narrators n ${join} WHERE n.id = ?`,
		[narratorId],
	);
	if (!row) return null;
	return {
		systemPrompt: row.systemPrompt ?? null,
		contextUsageSnapshotJson: row.contextUsageSnapshotJson
			? (JSON.parse(row.contextUsageSnapshotJson) as ContextUsageSnapshot)
			: null,
		contextCharCacheJson: row.contextCharCacheJson
			? (JSON.parse(row.contextCharCacheJson) as ContextCharCache)
			: null,
		contextSummary: row.contextSummary ?? null,
	};
}
