/**
 * The narrow per-narrator counters (`narrator_runtime`), kept off the wide `narrators` row.
 * Dialect-neutral SQL (SQLite and PostgreSQL), so raw callers on either backend share it.
 *
 * The model-history revision moved here with contract v6: its triggers write the side row,
 * created on the first bump and seeded from the legacy `narrators.model_history_revision`.
 * Until a narrator's first bump the legacy value is the current one.
 *
 * The hot message counters followed (`next_seq`, `message_version`, `message_count`). Their side
 * columns are nullable: NULL means the counter has not moved yet and the legacy `narrators`
 * column is still current. Every write here is one upsert that creates the side row when it is
 * missing (seeding the revision too) and seeds a NULL counter from its legacy value, so no
 * backfill is needed and the legacy columns are never written again.
 *
 * Locking (PostgreSQL): every write takes the narrators row `FOR NO KEY UPDATE` before it
 * touches the side row, the order the v6 trigger bumps use. So a side row is only ever locked
 * under its narrator's lock (no lock cycle), and the claim keeps serializing appends per
 * narrator as the old `UPDATE narrators SET next_seq = …` did, without rewriting that row.
 */
import { type SQL, sql } from "drizzle-orm";

export type RuntimeCounterDialect = "sqlite" | "postgres";
export type RuntimeCounterColumn = "next_seq" | "message_version" | "message_count";

/** The legacy seed of each counter, as an expression over the `narrators` row. */
const LEGACY: Record<RuntimeCounterColumn, string> = {
	next_seq: "next_seq",
	message_version: "message_version",
	message_count: "COALESCE(message_count, 0)",
};

/** The revision a reader sees for `narrators` row `alias` (side row, else the legacy seed). */
export function modelHistoryRevisionSql(alias: string): string {
	return `COALESCE((SELECT model_history_revision FROM narrator_runtime WHERE narrator_id = ${alias}.id), ${alias}.model_history_revision)`;
}

/** One bump for narrator `?`, as the v6 triggers write it (a tombstoned narrator included). */
export const BUMP_MODEL_HISTORY_REVISION_SQL = `INSERT INTO narrator_runtime (narrator_id, model_history_revision)
	SELECT id, model_history_revision + 1 FROM narrators WHERE id = ?
	ON CONFLICT (narrator_id) DO UPDATE SET model_history_revision = narrator_runtime.model_history_revision + 1`;

/** A counter as a reader sees it for `narrators` row `alias` (raw SQL). */
export function runtimeCounterSql(alias: string, column: RuntimeCounterColumn): string {
	const legacy =
		column === "message_count" ? `COALESCE(${alias}.message_count, 0)` : `${alias}.${column}`;
	return `COALESCE((SELECT nrt.${column} FROM narrator_runtime nrt WHERE nrt.narrator_id = ${alias}.id), ${legacy})`;
}

export const messageVersionSql = (alias: string) => runtimeCounterSql(alias, "message_version");
export const messageCountSql = (alias: string) => runtimeCounterSql(alias, "message_count");
export const nextSeqSql = (alias: string) => runtimeCounterSql(alias, "next_seq");

/** The narrators columns a Drizzle reader needs (either dialect's table, or an alias of it). */
interface NarratorCounterColumns {
	id: unknown;
	legacyNextSeq: unknown;
	legacyMessageVersion: unknown;
	legacyMessageCount: unknown;
}

function counterOf(id: unknown, column: RuntimeCounterColumn, legacy: SQL): SQL<number> {
	return sql<number>`COALESCE((SELECT nrt.${sql.raw(column)} FROM narrator_runtime nrt WHERE nrt.narrator_id = ${id}), ${legacy})`.mapWith(
		Number,
	);
}

/** The message sync token of `table`'s row, for a Drizzle select, where or order by. */
export function messageVersionOf(table: NarratorCounterColumns): SQL<number> {
	return counterOf(table.id, "message_version", sql`${table.legacyMessageVersion}`);
}

/** The stored message count (an insert-count upper bound) of `table`'s row. */
export function messageCountOf(table: NarratorCounterColumns): SQL<number> {
	return counterOf(table.id, "message_count", sql`COALESCE(${table.legacyMessageCount}, 0)`);
}

/** The next claimable ref seq of `table`'s row. */
export function nextSeqOf(table: NarratorCounterColumns): SQL<number> {
	return counterOf(table.id, "next_seq", sql`${table.legacyNextSeq}`);
}

/** One counter change: `next` is the new value over the current side value `cur`. */
export interface RuntimeCounterWrite {
	column: RuntimeCounterColumn;
	/** New value from the current one, written over the placeholder `cur`. */
	next: string;
}

function assertSafeInteger(value: number, label: string): number {
	if (!Number.isSafeInteger(value)) throw new Error(`Invalid ${label}: ${value}`);
	return value;
}

/** `cur + n` */
export function plus(column: RuntimeCounterColumn, n = 1): RuntimeCounterWrite {
	return { column, next: `cur + ${assertSafeInteger(n, column)}` };
}

/** `max(cur, floor)` — a one-way ratchet. */
export function atLeast(column: RuntimeCounterColumn, floor: number): RuntimeCounterWrite {
	return { column, next: `max(cur, ${assertSafeInteger(floor, column)})` };
}

/** An exact value. */
export function exactly(column: RuntimeCounterColumn, value: number): RuntimeCounterWrite {
	return { column, next: String(assertSafeInteger(value, column)) };
}

function render(dialect: RuntimeCounterDialect, next: string, cur: string): string {
	const out = next.replaceAll("cur", cur);
	return dialect === "postgres" ? out.replaceAll("max(", "greatest(") : out;
}

/**
 * The upsert that applies `writes` to the narrators matched by `where` (an SQL fragment over
 * the `narrators` row, unaliased). Narrators that do not exist are skipped, as the UPDATE it
 * replaces skipped them. `returning` reads the new values back.
 */
export function runtimeCounterUpsert(
	dialect: RuntimeCounterDialect,
	writes: readonly RuntimeCounterWrite[],
	where: SQL,
	returning: readonly RuntimeCounterColumn[] = [],
): SQL {
	if (writes.length === 0) throw new Error("runtimeCounterUpsert needs a write");
	const columns = writes.map((write) => write.column);
	if (new Set(columns).size !== columns.length) throw new Error("duplicate runtime counter write");
	const seeds = writes.map((write) => render(dialect, write.next, LEGACY[write.column]));
	const updates = writes.map(
		(write) =>
			`${write.column} = CASE WHEN narrator_runtime.${write.column} IS NULL THEN excluded.${write.column} ELSE ${render(dialect, write.next, `narrator_runtime.${write.column}`)} END`,
	);
	const lock = dialect === "postgres" ? " FOR NO KEY UPDATE" : "";
	const tail = returning.length ? ` RETURNING narrator_id, ${returning.join(", ")}` : "";
	return sql`INSERT INTO narrator_runtime (narrator_id, model_history_revision, ${sql.raw(columns.join(", "))}) SELECT id, model_history_revision, ${sql.raw(seeds.join(", "))} FROM narrators WHERE ${where}${sql.raw(lock)} ON CONFLICT (narrator_id) DO UPDATE SET ${sql.raw(updates.join(", "))}${sql.raw(tail)}`;
}

/** The upsert for one narrator id. */
export function runtimeCounterUpsertById(
	dialect: RuntimeCounterDialect,
	narratorId: string,
	writes: readonly RuntimeCounterWrite[],
	returning: readonly RuntimeCounterColumn[] = [],
): SQL {
	return runtimeCounterUpsert(dialect, writes, sql`id = ${narratorId}`, returning);
}

/** The upsert for several narrator ids (none is a no-op the caller skips). */
export function runtimeCounterUpsertByIds(
	dialect: RuntimeCounterDialect,
	narratorIds: readonly string[],
	writes: readonly RuntimeCounterWrite[],
): SQL {
	return runtimeCounterUpsert(
		dialect,
		writes,
		sql`id IN (${sql.join(
			narratorIds.map((id) => sql`${id}`),
			sql`, `,
		)})`,
	);
}

/** Raw text of the single-narrator upsert with one `?` for the id (native SQLite callers). */
export function runtimeCounterUpsertText(writes: readonly RuntimeCounterWrite[]): string {
	const columns = writes.map((write) => write.column);
	const seeds = writes.map((write) => render("sqlite", write.next, LEGACY[write.column]));
	const updates = writes.map(
		(write) =>
			`${write.column} = CASE WHEN narrator_runtime.${write.column} IS NULL THEN excluded.${write.column} ELSE ${render("sqlite", write.next, `narrator_runtime.${write.column}`)} END`,
	);
	return `INSERT INTO narrator_runtime (narrator_id, model_history_revision, ${columns.join(", ")}) SELECT id, model_history_revision, ${seeds.join(", ")} FROM narrators WHERE id = ? ON CONFLICT (narrator_id) DO UPDATE SET ${updates.join(", ")}`;
}

/** The message-version bump most writers make, as native SQLite text (`?` = narrator id). */
export const BUMP_MESSAGE_VERSION_SQL = runtimeCounterUpsertText([plus("message_version")]);

// ── SQLite (synchronous Drizzle transactions) ─────────────────────────────

interface SyncRunner {
	run(query: SQL): unknown;
	get<T>(query: SQL): T | undefined;
}

/**
 * Run the single-narrator upsert and read its RETURNING row. Drizzle's raw `get` on Bun SQLite
 * yields the row as an array of values (`narrator_id` first), so the columns are named here.
 */
function upsertReturningSync<C extends RuntimeCounterColumn>(
	tx: SyncRunner,
	narratorId: string,
	writes: readonly RuntimeCounterWrite[],
	returning: readonly C[],
): Record<C, number> | undefined {
	const row = tx.get<unknown[] | Record<string, unknown>>(
		runtimeCounterUpsertById("sqlite", narratorId, writes, returning),
	);
	if (!row) return undefined;
	const out = {} as Record<C, number>;
	returning.forEach((column, index) => {
		const value = Array.isArray(row) ? row[index + 1] : row[column];
		out[column] = Number(value);
	});
	return out;
}

/** Bump the message version of one narrator; returns the new version (undefined: no narrator). */
export function bumpMessageVersionSync(tx: SyncRunner, narratorId: string): number | undefined {
	return upsertReturningSync(tx, narratorId, [plus("message_version")], ["message_version"])
		?.message_version;
}

/** Bump the message version of several narrators. */
export function bumpMessageVersionsSync(tx: SyncRunner, narratorIds: readonly string[]): void {
	if (narratorIds.length === 0) return;
	tx.run(runtimeCounterUpsertByIds("sqlite", narratorIds, [plus("message_version")]));
}

/** Bump the message version of the narrators `where` matches (an SQL over `narrators`). */
export function bumpMessageVersionsWhereSync(tx: SyncRunner, where: SQL | undefined): void {
	if (!where) return;
	tx.run(runtimeCounterUpsert("sqlite", [plus("message_version")], where));
}

/** Apply counter writes to one narrator, returning the requested values. */
export function writeRuntimeCountersSync<C extends RuntimeCounterColumn>(
	tx: SyncRunner,
	narratorId: string,
	writes: readonly RuntimeCounterWrite[],
	returning: readonly C[] = [],
): Record<C, number> | undefined {
	if (returning.length === 0) {
		tx.run(runtimeCounterUpsertById("sqlite", narratorId, writes));
		return undefined;
	}
	return upsertReturningSync(tx, narratorId, writes, returning);
}

// ── PostgreSQL (Drizzle over Bun SQL) ──────────────────────────────────────

interface AsyncExecutor {
	execute(query: SQL): Promise<unknown>;
}

/** Bump the message version of one narrator; returns the new version (undefined: no narrator). */
export async function bumpMessageVersionPg(
	tx: AsyncExecutor,
	narratorId: string,
): Promise<number | undefined> {
	const rows = (await tx.execute(
		runtimeCounterUpsertById(
			"postgres",
			narratorId,
			[plus("message_version")],
			["message_version"],
		),
	)) as { message_version: number }[];
	return rows[0] === undefined ? undefined : Number(rows[0].message_version);
}

/** Bump the message version of several narrators. */
export async function bumpMessageVersionsPg(
	tx: AsyncExecutor,
	narratorIds: readonly string[],
): Promise<void> {
	if (narratorIds.length === 0) return;
	await tx.execute(runtimeCounterUpsertByIds("postgres", narratorIds, [plus("message_version")]));
}

/** Apply counter writes to one narrator, returning the requested values. */
export async function writeRuntimeCountersPg<C extends RuntimeCounterColumn>(
	tx: AsyncExecutor,
	narratorId: string,
	writes: readonly RuntimeCounterWrite[],
	returning: readonly C[] = [],
): Promise<Record<C, number> | undefined> {
	const rows = (await tx.execute(
		runtimeCounterUpsertById("postgres", narratorId, writes, returning),
	)) as Record<C, number>[];
	const row = rows[0];
	if (row === undefined || returning.length === 0) return undefined;
	return Object.fromEntries(returning.map((column) => [column, Number(row[column])])) as Record<
		C,
		number
	>;
}
