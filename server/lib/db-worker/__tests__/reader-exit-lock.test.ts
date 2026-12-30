/**
 * A reader thread that ends must leave the main database's write lock alone, although its
 * connection is read-only: see lib/worker-runtime/close-connection.ts.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runShortReadTask, shutdownDbWorkerPool } from "../pool";

const roots: string[] = [];
afterEach(async () => {
	await shutdownDbWorkerPool();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("a retiring reader closes its connection instead of checkpointing under the write lock", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "nf-reader-exit-")));
	roots.push(root);
	const path = join(root, "test.db");
	const db = new Database(path);
	db.run("PRAGMA journal_mode = WAL");
	db.run("CREATE TABLE t (v INTEGER)");
	db.run("INSERT INTO t VALUES (1)");
	const read = () =>
		runShortReadTask(
			path,
			{ kind: "selectRows", sql: "SELECT v FROM t", params: [], maxRows: 1 },
			{ timeoutMs: 5_000 },
		);
	expect(await read()).toMatchObject({ rows: [[1]] });
	// With every page copied back, a TRUNCATE checkpoint has nothing to write, so it empties the
	// WAL even from a read-only connection: the trace it leaves of having held the write lock.
	db.run("PRAGMA wal_checkpoint(PASSIVE)");
	const wal = statSync(`${path}-wal`).size;
	expect(wal).toBeGreaterThan(0);
	await shutdownDbWorkerPool();
	expect(statSync(`${path}-wal`).size).toBe(wal);
	db.close();
}, 30_000);
