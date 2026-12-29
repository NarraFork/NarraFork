/**
 * Drizzle on the main connection reuses compiled statements.
 *
 * Drizzle's bun-sqlite session calls `client.prepare(sql)` for every query it runs, so SQLite
 * parses and plans the same text again each time, about a tenth of the main thread's busy time
 * under load. `client.query(sql)` keeps the compiled statement, by SQL text, and only binds new
 * parameters. Rows are never cached.
 *
 * Safe to share: Drizzle reads every result to the end before it returns (`all`, `values`, `run`),
 * never through `iterate()`, the one call a second run of the same statement would invalidate.
 * Statements kept this way do not hold a connection open: `close()` finalizes them, unlike the
 * ones from `prepare()`.
 */
import { Database } from "bun:sqlite";

/**
 * How many statements each connection of this thread keeps (Bun's default is 20, fewer than one
 * agent turn uses). The least recently used go first.
 */
export const STATEMENT_CACHE_SIZE = 400;

type PrepareQuery = (...args: never[]) => unknown;
interface BunSqliteSession {
	client: Database;
	prepareQuery: PrepareQuery;
}

const INSTALLED = Symbol.for("narrafork.statementReuse");

/**
 * Make a Drizzle database compile its queries through `client.query()`. Idempotent.
 *
 * Only the session's `prepareQuery` sees the substitute client: `session.client` and `$client`
 * stay the real connection, which the read bridge (`worker-read.ts`) identifies databases by.
 */
export function withStatementReuse<D extends object>(db: D): D {
	Database.MAX_QUERY_CACHE_SIZE = STATEMENT_CACHE_SIZE;
	const { session } = db as unknown as { session: BunSqliteSession & Record<symbol, unknown> };
	if (session[INSTALLED]) return db;
	const { client } = session;
	const reusing = Object.create(session, {
		// Looked up on each call, so SQL tracing installed later still applies.
		client: { value: { prepare: (sql: string) => client.query(sql) } },
	});
	const prepareQuery = session.prepareQuery;
	session.prepareQuery = (...args) => prepareQuery.apply(reusing, args);
	session[INSTALLED] = true;
	return db;
}
