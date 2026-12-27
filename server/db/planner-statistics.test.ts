import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./connection";
import { refreshPlannerStatistics } from "./planner-statistics";

let root = "";
let path = "";
let main: Database;
let background: Database;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "nf-planner-statistics-"));
	path = join(root, "main.db");
	main = openDatabase(path);
	main.run(`CREATE TABLE messages(id TEXT PRIMARY KEY, owner TEXT, author TEXT, kind INTEGER);
		CREATE INDEX messages_owner ON messages(owner);
		CREATE INDEX messages_author ON messages(author) WHERE author IS NOT NULL;
		CREATE INDEX messages_pending ON messages(kind) WHERE kind = 9;
		CREATE TABLE "odd ""name"""(id INTEGER PRIMARY KEY, x TEXT);
		CREATE INDEX "odd index" ON "odd ""name"""(x);
		CREATE TABLE never_filled(id TEXT PRIMARY KEY, x TEXT);
		CREATE VIRTUAL TABLE words USING fts5(body);
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
			INSERT INTO messages SELECT 'm' || i, 'o' || (i % 30), iif(i % 3, NULL, 'a' || (i % 300)), i % 5 FROM n;
		INSERT INTO "odd ""name"""(x) VALUES ('a'), ('b');
		INSERT INTO words(body) VALUES ('hello');`);
	background = openDatabase(path);
	background.run("PRAGMA busy_timeout = 0");
});
afterEach(() => {
	background.close();
	main.close();
	rmSync(root, { recursive: true, force: true });
});

const fast = { source: "test", pauseMs: 0, lockRetryMs: 5 };
const statistics = () =>
	Object.fromEntries(
		main
			.query<{ idx: string; stat: string }, []>("SELECT idx, stat FROM sqlite_stat1")
			.all()
			.map(({ idx, stat }) => [idx, stat]),
	);
/** Every ANALYZE the connection runs from here on. */
function analyzed(db: Database): string[] {
	const statements: string[] = [];
	const run = db.run.bind(db);
	spyOn(db, "run").mockImplementation(((sql: string, ...rest: never[]) => {
		if (/ANALYZE|optimize/i.test(sql)) statements.push(sql);
		return run(sql, ...rest);
	}) as never);
	return statements;
}

test("stores what ANALYZE stores, one index to a write, and then finds nothing left to do", async () => {
	const statements = analyzed(background);
	const outcome = await refreshPlannerStatistics(background, fast);
	expect(outcome).toMatchObject({ ok: true, source: "test" });
	expect(outcome.analyzed).toBe(statements.length);
	expect(statements).toContain('ANALYZE "main"."messages_owner"');
	expect(statements).toContain('ANALYZE "main"."odd index"');
	// Full-text search keeps tables of its own, some without rowids.
	expect(statements.some((sql) => sql.includes("words_"))).toBe(true);
	// Never a whole indexed table in one write.
	expect(statements).not.toContain('ANALYZE "main"."messages"');

	const stored = statistics();
	expect(stored.messages_owner).toStartWith("3000 ");
	expect(stored.messages_author).toStartWith("1000 ");
	expect(stored.messages_pending).toBe("0 0");

	// A fresh connection: nothing is remembered but what is in the database.
	const later = openDatabase(path);
	try {
		expect(await refreshPlannerStatistics(later, fast)).toMatchObject({ ok: true, analyzed: 0 });
	} finally {
		later.close();
	}

	main.run("DELETE FROM sqlite_stat1");
	main.run("PRAGMA analysis_limit = 1000");
	main.run("ANALYZE messages");
	const reference = statistics();
	for (const [index, stat] of Object.entries(reference)) expect(stored[index]).toBe(stat);
});

test("a new index gets its own statistics; a table ten times the size gets all of them again", async () => {
	await refreshPlannerStatistics(background, fast);
	main.run("CREATE INDEX messages_kind ON messages(kind)");
	const statements = analyzed(background);
	await refreshPlannerStatistics(background, fast);
	expect(statements).toEqual(['ANALYZE "main"."messages_kind"']);

	main.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40000)
		INSERT INTO messages SELECT 'x' || i, 'o' || (i % 30), NULL, 0 FROM n`);
	statements.length = 0;
	await refreshPlannerStatistics(background, fast);
	expect(statements.toSorted()).toEqual([
		'ANALYZE "main"."messages_author"',
		'ANALYZE "main"."messages_kind"',
		'ANALYZE "main"."messages_owner"',
		'ANALYZE "main"."messages_pending"',
		'ANALYZE "main"."sqlite_autoindex_messages_1"',
	]);
	expect(statistics().messages_owner).toStartWith("43000 ");
});

test("reads each index before it takes the write lock", async () => {
	const order: string[] = [];
	const run = background.run.bind(background);
	const prepare = background.prepare.bind(background);
	spyOn(background, "run").mockImplementation(((sql: string) => {
		order.push(sql);
		return run(sql);
	}) as never);
	spyOn(background, "prepare").mockImplementation(((sql: string) => {
		// The lock is free while the disk is read: another connection can take it.
		if (sql.includes("INDEXED BY")) {
			main.run("PRAGMA busy_timeout = 0");
			main.run("BEGIN IMMEDIATE");
			main.run("ROLLBACK");
			order.push(`read ${/INDEXED BY ("(?:[^"]|"")+")/.exec(sql)?.[1]}`);
		}
		return prepare(sql);
	}) as never);
	expect(await refreshPlannerStatistics(background, fast)).toMatchObject({ ok: true });
	const at = order.indexOf('ANALYZE "main"."messages_author"');
	expect(order.slice(at - 2, at + 2)).toEqual([
		'read "messages_author"',
		"BEGIN IMMEDIATE",
		'ANALYZE "main"."messages_author"',
		"COMMIT",
	]);
});

test("waits for a writer without blocking it, and gives up in time while one stays", async () => {
	main.run("BEGIN IMMEDIATE");
	const waiting = refreshPlannerStatistics(background, fast);
	await Bun.sleep(40);
	// Its turn has not come: this connection still writes.
	main.run("INSERT INTO never_filled VALUES ('a', 'b')");
	main.run("COMMIT");
	expect(await waiting).toMatchObject({ ok: true });

	main.run("DELETE FROM sqlite_stat1");
	main.run("BEGIN IMMEDIATE");
	const fresh = openDatabase(path);
	try {
		fresh.run("PRAGMA busy_timeout = 0");
		expect(await refreshPlannerStatistics(fresh, { ...fast, lockAttempts: 3 })).toMatchObject({
			ok: false,
			analyzed: 0,
			error: expect.stringContaining("locked"),
		});
		expect(fresh.inTransaction).toBe(false);
	} finally {
		main.run("ROLLBACK");
		fresh.close();
	}
});
