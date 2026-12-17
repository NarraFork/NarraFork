/**
 * The migration that drops `narrators.next_seq`, `message_version` and `message_count` first
 * copies them into `narrator_runtime`: a side value that is already set wins (it is newer), a NULL
 * or missing side value takes the legacy one. The later migration that drops
 * `narrators.model_history_revision` (contract v7) does the same for the revision. Each test
 * replays the real journal up to its migration.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPendingMigrationsByHash } from "../run-migrations";

type JournalEntry = { tag: string; when: number };
const MIGRATIONS_SOURCE = new URL("../../../drizzle/", import.meta.url);
const databases: Database[] = [];
const tempFolders: string[] = [];

afterEach(() => {
	for (const database of databases.splice(0)) database.close();
	for (const folder of tempFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function readJournal() {
	return JSON.parse(readFileSync(new URL("meta/_journal.json", MIGRATIONS_SOURCE), "utf8")) as {
		entries: JournalEntry[];
	};
}

function migrationIndex(entries: JournalEntry[], pattern: RegExp): number {
	return entries.findIndex((entry) =>
		pattern.test(readFileSync(new URL(`${entry.tag}.sql`, MIGRATIONS_SOURCE), "utf8")),
	);
}

function migrationsFolder(entries: JournalEntry[], journal: object): string {
	const folder = mkdtempSync(join(tmpdir(), "narrafork-counter-retirement-"));
	tempFolders.push(folder);
	mkdirSync(join(folder, "meta"));
	writeFileSync(join(folder, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
	for (const entry of entries) {
		writeFileSync(
			join(folder, `${entry.tag}.sql`),
			readFileSync(new URL(`${entry.tag}.sql`, MIGRATIONS_SOURCE)),
		);
	}
	return folder;
}

test("legacy counters move into narrator_runtime before the columns are dropped", () => {
	const journal = readJournal();
	const target = migrationIndex(journal.entries, /ALTER TABLE `narrators` DROP COLUMN `next_seq`/);
	expect(target).toBeGreaterThan(0);
	const database = new Database(":memory:");
	databases.push(database);
	applyPendingMigrationsByHash(
		database,
		migrationsFolder(journal.entries.slice(0, target), journal),
	);

	const narrator = (id: string, seq: number, ver: number, cnt: number | null, rev = 0): void => {
		database.run(
			`INSERT INTO narrators (id, next_seq, message_version, message_count,
			 model_history_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'now', 'now')`,
			[id, seq, ver, cnt, rev],
		);
	};
	// Only legacy values: the backfill creates the row, revision from the legacy column.
	narrator("legacy-only", 5, 3, 4, 2);
	// A side row that only carries the revision: the NULL counters fill from narrators.
	narrator("revision-only", 9, 7, 6);
	database.run(
		"INSERT INTO narrator_runtime (narrator_id, model_history_revision) VALUES ('revision-only', 11)",
	);
	// A side row already written by the counter-aware code: its values are newer and stay.
	narrator("side-current", 1, 1, 1);
	database.run(
		`INSERT INTO narrator_runtime (narrator_id, model_history_revision, next_seq, message_version,
		 message_count) VALUES ('side-current', 4, 20, 30, 40)`,
	);
	// One side counter set, the others NULL: each column is decided on its own.
	narrator("mixed", 8, 8, 8);
	database.run("INSERT INTO narrator_runtime (narrator_id, message_version) VALUES ('mixed', 12)");
	// A NULL legacy count reads as 0, like it always did.
	narrator("null-count", 0, 0, null);

	applyPendingMigrationsByHash(
		database,
		migrationsFolder(journal.entries.slice(0, target + 1), journal),
	);

	const columns = database
		.query<{ name: string }, []>("PRAGMA table_info(narrators)")
		.all()
		.map((row) => row.name);
	for (const retired of ["next_seq", "message_version", "message_count"])
		expect(columns).not.toContain(retired);
	expect(columns).toContain("model_history_revision");

	expect(
		database
			.query(
				`SELECT narrator_id AS id, model_history_revision AS rev, next_seq AS seq,
				 message_version AS ver, message_count AS cnt FROM narrator_runtime ORDER BY narrator_id`,
			)
			.all(),
	).toEqual([
		{ id: "legacy-only", rev: 2, seq: 5, ver: 3, cnt: 4 },
		{ id: "mixed", rev: 0, seq: 8, ver: 12, cnt: 8 },
		{ id: "null-count", rev: 0, seq: 0, ver: 0, cnt: 0 },
		{ id: "revision-only", rev: 11, seq: 9, ver: 7, cnt: 6 },
		{ id: "side-current", rev: 4, seq: 20, ver: 30, cnt: 40 },
	]);
});

test("the legacy model-history revision moves into narrator_runtime before its column is dropped", () => {
	const journal = readJournal();
	const target = migrationIndex(
		journal.entries,
		/ALTER TABLE `narrators` DROP COLUMN `model_history_revision`/,
	);
	expect(target).toBeGreaterThan(0);
	const database = new Database(":memory:");
	databases.push(database);
	applyPendingMigrationsByHash(
		database,
		migrationsFolder(journal.entries.slice(0, target), journal),
	);

	const narrator = (id: string, rev: number): void => {
		database.run(
			`INSERT INTO narrators (id, model_history_revision, created_at, updated_at)
			 VALUES (?, ?, 'now', 'now')`,
			[id, rev],
		);
	};
	// Only the legacy value: the backfill creates the row with it.
	narrator("legacy-only", 5);
	// A side row the v6 triggers already wrote is the current value and stays.
	narrator("side-current", 3);
	database.run(
		"INSERT INTO narrator_runtime (narrator_id, model_history_revision) VALUES ('side-current', 7)",
	);
	// A zero legacy value needs no row: a missing row reads 0.
	narrator("zero", 0);

	applyPendingMigrationsByHash(database, migrationsFolder(journal.entries, journal));

	expect(
		database
			.query<{ name: string }, []>("PRAGMA table_info(narrators)")
			.all()
			.map((row) => row.name),
	).not.toContain("model_history_revision");
	expect(
		database
			.query(
				"SELECT narrator_id AS id, model_history_revision AS rev FROM narrator_runtime ORDER BY narrator_id",
			)
			.all(),
	).toEqual([
		{ id: "legacy-only", rev: 5 },
		{ id: "side-current", rev: 7 },
	]);
	// The v7 triggers are live: a rename creates the missing row, starting from 0.
	database.run("UPDATE narrators SET title = 'renamed' WHERE id = 'zero'");
	expect(
		database
			.query(
				"SELECT model_history_revision AS rev FROM narrator_runtime WHERE narrator_id = 'zero'",
			)
			.get(),
	).toEqual({ rev: 1 });
	expect(
		database.query("SELECT installed_version AS v FROM model_history_revision_contracts").all(),
	).toEqual([{ v: "model-history-v7" }]);
});
