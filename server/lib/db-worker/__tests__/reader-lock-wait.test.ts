/**
 * A reader worker that opens its connection while the whole file is locked. In WAL an ordinary
 * write never does that, so these files use a rollback journal, where a commit locks readers out.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDbLockErrorStats, resetDbLockErrorStatsForTests } from "../../db-busy";
import { runShortReadTask, shutdownDbWorkerPool } from "../pool";

const roots: string[] = [];
afterEach(async () => {
	await shutdownDbWorkerPool();
	resetDbLockErrorStatsForTests();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function lockedFile() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "nf-reader-lock-")));
	roots.push(root);
	const path = join(root, "test.db");
	const db = new Database(path);
	db.run("PRAGMA journal_mode = DELETE");
	db.run("CREATE TABLE t (v INTEGER)");
	db.run("INSERT INTO t VALUES (1)");
	return { path, db };
}

const read = (path: string) =>
	runShortReadTask(
		path,
		{ kind: "selectRows", sql: "SELECT v FROM t", params: [], maxRows: 1 },
		{ timeoutMs: 5_000, diagnosticSource: "auth.session" },
	);

test("a lock met while opening does not leave a reader that never waits again", async () => {
	const { path, db } = lockedFile();
	db.run("BEGIN EXCLUSIVE");
	await expect(read(path)).rejects.toMatchObject({ code: "SQLITE_BUSY" });
	expect(getDbLockErrorStats()).toMatchObject([
		{ source: "read", site: "auth.session", code: "SQLITE_BUSY", count: 1 },
	]);
	// The same worker and connection: this lock ends within its 250 ms wait.
	const started = performance.now();
	const pending = read(path);
	await Bun.sleep(80);
	db.run("ROLLBACK");
	expect(await pending).toMatchObject({ rows: [[1]] });
	expect(performance.now() - started).toBeGreaterThan(70);
	db.close();
});
