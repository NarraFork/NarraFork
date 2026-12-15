/**
 * Write transactions on the main database default to BEGIN IMMEDIATE.
 *
 * WHY
 * ---
 * `bun:sqlite` and Drizzle's bun-sqlite session both default to a DEFERRED BEGIN. A deferred
 * transaction that reads first and writes later takes the write lock only at its first write. If
 * another connection to `narrafork.db` (a worker thread, a CLI, an overlapping process during an
 * update handoff) committed between that first read and the first write, SQLite fails the write at
 * once with `SQLITE_BUSY_SNAPSHOT` ("database is locked"). The busy handler is never consulted for
 * that case, so `busy_timeout` cannot help, and most call sites have no retry around them.
 *
 * BEGIN IMMEDIATE takes the write lock up front. Contention then surfaces at BEGIN, where SQLite
 * DOES run the busy handler, and a transaction that got its lock can no longer fail on a stale
 * snapshot. Every main-thread transaction is synchronous on one connection, so they never contend
 * with each other; the only cost is that a read-only transaction now briefly holds the write lock,
 * which matters only to other connections and only for the length of a synchronous section.
 *
 * WHAT CHANGES
 * ------------
 *   - Native: `conn.transaction(fn)(...)` runs IMMEDIATE. `.deferred`, `.immediate` and `.exclusive`
 *     keep their meaning, so a read-only transaction that wants a plain snapshot can still call
 *     `.deferred(...)` explicitly.
 *   - Drizzle: `db.transaction(fn)` runs with `{ behavior: "immediate" }`; an explicit
 *     `{ behavior: "deferred" }` still wins.
 *   - Nested calls are unaffected: SQLite and Drizzle both turn a transaction inside a transaction
 *     into a SAVEPOINT regardless of the requested behaviour.
 *   - A lock error thrown by a default (`conn.transaction(fn)(...)` / `db.transaction(fn)`)
 *     transaction outside any `withDbRetry` attempt is counted and logged with its call site
 *     (`lib/db-busy.ts`), then rethrown unchanged.
 *
 * Installed once, at the two chokepoints: `openDatabase()` for every writable main-DB connection
 * and `createMainDb()` for the Drizzle handle. Read-only worker connections never go through
 * `openDatabase()` and are untouched (IMMEDIATE would fail on a read-only connection).
 */
import type { Database } from "bun:sqlite";
import { recordDbLockError } from "../lib/db-busy";

type AnyFn = (...args: never[]) => unknown;
type NativeTransaction = AnyFn & {
	deferred: AnyFn;
	immediate: AnyFn;
	exclusive: AnyFn;
};

const INSTALLED = Symbol.for("narrafork.immediateTransactions");

/**
 * Run one transaction and count a lock failure that no retry loop handles
 * (`lib/db-busy.ts` `recordDbLockError`: code, wait and call site, rate-limited). The error is
 * rethrown unchanged; nothing here retries. Both installers below go through this, so every
 * main-database transaction is covered without touching its call site.
 */
function observingLockErrors<T>(run: () => T): T {
	const started = performance.now();
	try {
		return run();
	} catch (error) {
		recordDbLockError(error, { source: "transaction", waitMs: performance.now() - started });
		throw error;
	}
}

/** Make `conn.transaction(fn)(...)` run as BEGIN IMMEDIATE. Idempotent. */
export function installImmediateTransactionDefault<T extends Database>(conn: T): T {
	const target = conn as unknown as Record<PropertyKey, unknown>;
	if (target[INSTALLED]) return conn;
	const native = (conn.transaction as unknown as (fn: AnyFn) => NativeTransaction).bind(conn);
	target.transaction = (fn: AnyFn) => {
		const tx = native(fn);
		const immediate = tx.immediate;
		return Object.assign((...args: never[]) => observingLockErrors(() => immediate(...args)), {
			deferred: tx.deferred,
			immediate,
			exclusive: tx.exclusive,
		});
	};
	target[INSTALLED] = true;
	return conn;
}

type TransactionConfig = { behavior?: "deferred" | "immediate" | "exclusive" };
type HasTransaction = {
	transaction: (fn: never, config?: TransactionConfig) => unknown;
};

/** Make a Drizzle database's `transaction(fn)` default to `{ behavior: "immediate" }`. Idempotent. */
export function withImmediateDrizzleTransactions<D extends HasTransaction>(db: D): D {
	const target = db as unknown as Record<PropertyKey, unknown>;
	if (target[INSTALLED]) return db;
	const original = db.transaction.bind(db) as (fn: never, config?: TransactionConfig) => unknown;
	target.transaction = (fn: never, config?: TransactionConfig) =>
		observingLockErrors(() =>
			original(fn, { ...config, behavior: config?.behavior ?? "immediate" }),
		);
	target[INSTALLED] = true;
	return db;
}
