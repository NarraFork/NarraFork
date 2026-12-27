/**
 * The migration that drops `narrators.next_seq`, `message_version` and `message_count` first
 * copies them into `narrator_runtime`: a side value that is already set wins (it is newer), a NULL
 * or missing side value takes the legacy one. The later migration that drops
 * `narrators.model_history_revision` (contract v7) does the same for the revision, and the one
 * that drops `narrator_tool_calls.output_json` (contract v9) moves every result still there to
 * `narrator_tool_outputs`. Each test replays the real journal and ends on the current contract.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_HISTORY_REVISION_CONTRACT } from "../../services/agent-runtime/model-history-revision-sql";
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

/** A narrator, a message and one tool call per `[id, legacy result]` on the v8 schema. */
function seedToolCalls(database: Database, calls: ReadonlyArray<readonly [string, string | null]>) {
	database.run(
		"INSERT OR IGNORE INTO narrators (id, title, created_at, updated_at) VALUES ('n', 'a', 'now', 'now')",
	);
	database.run(
		`INSERT OR IGNORE INTO narrator_messages (id, narrator_id, role, content_json, created_at)
		 VALUES ('m', 'n', 'assistant', '[]', 'now')`,
	);
	for (const [id, output] of calls) {
		database.run(
			`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, output_json, created_at)
			 VALUES (?, 'n', 'm', ?, 'Bash', ?, 'now')`,
			[id, `use-${id}`, output],
		);
	}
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
	// The current triggers are live: a summary creates the missing row, starting from 0.
	database.run("UPDATE narrators SET context_summary = 'summary' WHERE id = 'zero'");
	expect(
		database
			.query(
				"SELECT model_history_revision AS rev FROM narrator_runtime WHERE narrator_id = 'zero'",
			)
			.get(),
	).toEqual({ rev: 1 });
	expect(
		database.query("SELECT installed_version AS v FROM model_history_revision_contracts").all(),
	).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT }]);
});

/**
 * Hash holes: a source-built database already ran equivalent local migrations, so a release
 * build finds some of these hashes missing and replays them on a current-contract database. The
 * retirement backfills find their source column gone (the values already moved), and the v6, v7
 * and v8 installs would put back older triggers (v6's and v8's name dropped columns); the runner
 * skips the one and restores the current contract after the others. 0285 alone would put v9 back, and 0292 alone v10.
 */
for (const holes of [
	["0282"],
	["0281"],
	["0279"],
	["0284"],
	["0279", "0281", "0282"],
	["0282", "0283", "0284"],
	["0285"],
	["0284", "0285"],
	["0285", "0292"],
	["0292"],
	["0292", "0298"],
	["0298"],
] as const) {
	test(`a current-contract database replays a hash hole at ${holes.join(", ")} and keeps working`, () => {
		const journal = readJournal();
		const database = new Database(":memory:");
		databases.push(database);
		const folder = migrationsFolder(journal.entries, journal);
		applyPendingMigrationsByHash(database, folder);
		database.run(
			"INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('kept', 'a', 'now', 'now')",
		);
		database.run("UPDATE narrators SET context_summary = 'b' WHERE id = 'kept'");
		const revision = () =>
			database
				.query(
					"SELECT model_history_revision AS rev FROM narrator_runtime WHERE narrator_id = 'kept'",
				)
				.get() as { rev: number };
		expect(revision()).toEqual({ rev: 1 });
		const triggers = () =>
			database
				.query<{ name: string }, []>(
					"SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'model_history_%' ORDER BY name",
				)
				.all()
				.map((row) => row.name);
		const installed = triggers();
		for (const prefix of holes) {
			const entry = journal.entries.find((candidate) => candidate.tag.startsWith(`${prefix}_`));
			if (!entry) throw new Error(`No migration ${prefix}`);
			database.run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [entry.when]);
		}

		applyPendingMigrationsByHash(database, folder);

		expect(triggers()).toEqual(installed);
		expect(triggers().every((name) => name.startsWith("model_history_v11_"))).toBe(true);
		expect(
			database.query("SELECT installed_version AS v FROM model_history_revision_contracts").all(),
		).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT }]);
		expect(revision()).toEqual({ rev: 1 });
		// The triggers still work: a summary bumps the runtime row.
		database.run("UPDATE narrators SET context_summary = 'c' WHERE id = 'kept'");
		expect(revision()).toEqual({ rev: 2 });
		expect(
			(database.query("SELECT COUNT(*) AS n FROM __drizzle_migrations").get() as { n: number }).n,
		).toBe(journal.entries.length);
	});
}

/**
 * A hash hole on a database that has not reached contract v9 yet: the release replays an older
 * install (v6 from 0279, v7 from 0282) before the migration that drops
 * `narrator_tool_calls.output_json`. Those triggers name the column too, so that migration has to
 * drop every superseded trigger in front of the drop, or SQLite refuses it and the server cannot
 * start.
 */
for (const holes of [["0282"], ["0279"], ["0279", "0281", "0282"]] as const) {
	test(`a v8 database with a hash hole at ${holes.join(", ")} still drops the legacy tool results`, () => {
		const journal = readJournal();
		const drop = migrationIndex(
			journal.entries,
			/ALTER TABLE `narrator_tool_calls` DROP COLUMN `output_json`/,
		);
		expect(drop).toBeGreaterThan(0);
		const database = new Database(":memory:");
		databases.push(database);
		applyPendingMigrationsByHash(
			database,
			migrationsFolder(journal.entries.slice(0, drop), journal),
		);
		for (const prefix of holes) {
			const entry = journal.entries.find((candidate) => candidate.tag.startsWith(`${prefix}_`));
			if (!entry) throw new Error(`No migration ${prefix}`);
			database.run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [entry.when]);
		}
		seedToolCalls(database, [["legacy", '"old result"']]);
		const modelHistoryTriggers = () =>
			database
				.query<{ name: string }, []>(
					"SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'model_history_%'",
				)
				.all()
				.map((row) => row.name);

		// Startup's backfills write narrators through these triggers: v8 is back before they run.
		let hookTriggers: string[] = [];
		applyPendingMigrationsByHash(database, migrationsFolder(journal.entries, journal), () => {
			hookTriggers = modelHistoryTriggers();
			database.run("UPDATE narrators SET title = 'backfilled' WHERE id = 'n'");
		});
		expect(hookTriggers.length).toBeGreaterThan(0);
		expect(hookTriggers.every((name) => name.startsWith("model_history_v8_"))).toBe(true);

		// The replayed older triggers name columns the batched move changes: v8 comes back first.
		expect(database.query("SELECT output_json AS o FROM narrator_tool_outputs").all()).toEqual([
			{ o: '"old result"' },
		]);

		expect(
			database
				.query<{ name: string }, []>("PRAGMA table_info(narrator_tool_calls)")
				.all()
				.map((row) => row.name),
		).not.toContain("output_json");
		const triggers = modelHistoryTriggers();
		expect(triggers.length).toBeGreaterThan(0);
		expect(triggers.every((name) => name.startsWith("model_history_v11_"))).toBe(true);
		expect(
			database.query("SELECT installed_version AS v FROM model_history_revision_contracts").all(),
		).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT }]);
	});
}

/**
 * A source-built database whose local migration retired `narrators.model_history_revision`
 * before the counters. The release's counter backfill also reads the revision (to seed new side
 * rows), so it fails on the missing column; the runner copies the counters with 0 as the seed
 * instead of skipping them, then the drops go ahead without losing a value.
 */
test("a local revision retirement ahead of the counters keeps every counter on replay", () => {
	const journal = readJournal();
	const counters = migrationIndex(
		journal.entries,
		/ALTER TABLE `narrators` DROP COLUMN `next_seq`/,
	);
	const revision = migrationIndex(
		journal.entries,
		/ALTER TABLE `narrators` DROP COLUMN `model_history_revision`/,
	);
	expect(counters).toBeGreaterThan(0);
	expect(revision).toBeGreaterThan(counters);
	const database = new Database(":memory:");
	databases.push(database);
	applyPendingMigrationsByHash(
		database,
		migrationsFolder(journal.entries.slice(0, counters), journal),
	);
	const narrator = (id: string, seq: number, ver: number, cnt: number, rev: number): void => {
		database.run(
			`INSERT INTO narrators (id, next_seq, message_version, message_count,
			 model_history_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'now', 'now')`,
			[id, seq, ver, cnt, rev],
		);
	};
	narrator("legacy", 100, 8, 17, 12);
	narrator("side", 5, 5, 5, 3);
	database.run(
		"INSERT INTO narrator_runtime (narrator_id, model_history_revision, next_seq) VALUES ('side', 9, 40)",
	);
	narrator("zero", 2, 2, 2, 0);

	// The local migration: the release's revision retirement, run while the counters remain.
	const local = readFileSync(
		new URL(`${journal.entries[revision]?.tag}.sql`, MIGRATIONS_SOURCE),
		"utf8",
	);
	for (const statement of local.split("--> statement-breakpoint")) {
		if (statement.trim()) database.run(statement.trim());
	}
	database.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('local', 1)");
	const columns = () =>
		database
			.query<{ name: string }, []>("PRAGMA table_info(narrators)")
			.all()
			.map((row) => row.name);
	expect(columns()).toContain("next_seq");
	expect(columns()).not.toContain("model_history_revision");

	applyPendingMigrationsByHash(database, migrationsFolder(journal.entries, journal));

	for (const retired of ["next_seq", "message_version", "message_count", "model_history_revision"])
		expect(columns()).not.toContain(retired);
	expect(
		database
			.query(
				`SELECT narrator_id AS id, model_history_revision AS rev, next_seq AS seq,
				 message_version AS ver, message_count AS cnt FROM narrator_runtime ORDER BY narrator_id`,
			)
			.all(),
	).toEqual([
		{ id: "legacy", rev: 12, seq: 100, ver: 8, cnt: 17 },
		{ id: "side", rev: 9, seq: 40, ver: 5, cnt: 5 },
		{ id: "zero", rev: 0, seq: 2, ver: 2, cnt: 2 },
	]);
	expect(
		database.query("SELECT installed_version AS v FROM model_history_revision_contracts").all(),
	).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT }]);
});

test("legacy tool results move into narrator_tool_outputs before the column is dropped", () => {
	const journal = readJournal();
	const drop = migrationIndex(
		journal.entries,
		/ALTER TABLE `narrator_tool_calls` DROP COLUMN `output_json`/,
	);
	expect(drop).toBeGreaterThan(0);
	const database = new Database(":memory:");
	databases.push(database);
	applyPendingMigrationsByHash(database, migrationsFolder(journal.entries.slice(0, drop), journal));
	database.run(
		"INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n', 'a', 'now', 'now')",
	);
	database.run(
		`INSERT INTO narrator_messages (id, narrator_id, role, content_json, created_at)
		 VALUES ('m', 'n', 'assistant', '[]', 'now')`,
	);
	const cleared =
		'{"_text":"[Tool details cleared]","_payloadClearedAt":"2026-01-01T00:00:00.000Z"}';
	const tool = (id: string, output: string | null) =>
		database.run(
			`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, output_json, created_at)
			 VALUES (?, 'n', 'm', ?, 'Bash', ?, 'now')`,
			[id, `use-${id}`, output],
		);
	// Not moved yet; moved (the side row wins over a stale legacy copy); cleared; none.
	tool("legacy", '"old result"');
	tool("moved", '"stale"');
	database.run(
		"INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES ('moved', '\"current\"')",
	);
	tool("cleared", cleared);
	tool("none", null);

	applyPendingMigrationsByHash(database, migrationsFolder(journal.entries, journal));

	expect(
		database
			.query<{ name: string }, []>("PRAGMA table_info(narrator_tool_calls)")
			.all()
			.map((row) => row.name),
	).not.toContain("output_json");
	expect(
		database
			.query(
				"SELECT tool_call_id AS id, output_json AS output FROM narrator_tool_outputs ORDER BY tool_call_id",
			)
			.all(),
	).toEqual([
		{ id: "cleared", output: cleared },
		{ id: "legacy", output: '"old result"' },
		{ id: "moved", output: '"current"' },
	]);
	expect(
		database
			.query("SELECT id, output_cleared AS cleared FROM narrator_tool_calls ORDER BY id")
			.all(),
	).toEqual([
		{ id: "cleared", cleared: 1 },
		{ id: "legacy", cleared: 0 },
		{ id: "moved", cleared: 0 },
		{ id: "none", cleared: 0 },
	]);
	expect(
		database.query("SELECT installed_version AS v FROM model_history_revision_contracts").all(),
	).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT }]);
	// The current triggers count a result on its side row.
	const revision = () =>
		(
			database
				.query("SELECT model_revision AS r FROM narrator_tool_calls WHERE id = 'legacy'")
				.get() as {
				r: number;
			}
		).r;
	const before = revision();
	database.run(
		"UPDATE narrator_tool_outputs SET output_json = '\"new\"' WHERE tool_call_id = 'legacy'",
	);
	expect(revision()).toBe(before + 1);
});

/** A JSON string result of about `megabytes` MB, distinct per `seed`. */
function bigResult(seed: string, megabytes: number): string {
	return JSON.stringify(`${seed}:${"x".repeat(megabytes * 1024 * 1024)}`);
}

function pageCount(database: Database): number {
	return (database.query("PRAGMA page_count").get() as { page_count: number }).page_count;
}

/**
 * A database whose results never moved off the legacy column needs free space for all of them
 * if the drop migration copies them in one transaction. The runner moves them in committed
 * batches first, so about one batch of headroom is enough.
 */
test("a fresh database applies every migration in one batch without the move", () => {
	const journal = readJournal();
	const database = new Database(":memory:");
	databases.push(database);
	let hookRuns = 0;
	applyPendingMigrationsByHash(database, migrationsFolder(journal.entries, journal), () => {
		hookRuns++;
	});
	expect(hookRuns).toBe(0);
	expect(
		(database.query("SELECT count(*) AS c FROM __drizzle_migrations").get() as { c: number }).c,
	).toBe(journal.entries.length);
});

test("leftover legacy results move in committed batches with headroom for one batch", () => {
	const journal = readJournal();
	const drop = migrationIndex(
		journal.entries,
		/ALTER TABLE `narrator_tool_calls` DROP COLUMN `output_json`/,
	);
	const database = new Database(":memory:");
	databases.push(database);
	applyPendingMigrationsByHash(database, migrationsFolder(journal.entries.slice(0, drop), journal));
	const calls = Array.from({ length: 24 }, (_, i) => [`call-${i}`, bigResult(`r${i}`, 1)] as const);
	seedToolCalls(database, calls);
	// Free pages left by earlier writes would add to the headroom (how many depends on the SQLite
	// version), so the limit below counts only pages added from here on.
	database.run("VACUUM");
	const pageSize = (database.query("PRAGMA page_size").get() as { page_size: number }).page_size;
	// About 12 MB of room: more than one batch (8 MB), far less than the 24 MB of results.
	database.run(`PRAGMA max_page_count = ${pageCount(database) + (12 * 1024 * 1024) / pageSize}`);
	// The one-transaction copy of the drop migration would not fit.
	database.run("BEGIN");
	expect(() =>
		database.run(
			"INSERT INTO narrator_tool_outputs (tool_call_id, output_json) SELECT id, output_json FROM narrator_tool_calls WHERE output_json IS NOT NULL",
		),
	).toThrow(/full/);
	database.run("ROLLBACK");

	applyPendingMigrationsByHash(database, migrationsFolder(journal.entries, journal));

	expect(
		database
			.query<{ name: string }, []>("PRAGMA table_info(narrator_tool_calls)")
			.all()
			.map((row) => row.name),
	).not.toContain("output_json");
	const outputs = database
		.query<{ id: string; o: string }, []>(
			"SELECT tool_call_id AS id, output_json AS o FROM narrator_tool_outputs",
		)
		.all();
	expect(outputs.length).toBe(calls.length);
	for (const [id, output] of calls) {
		expect(outputs.find((row) => row.id === id)?.o === output).toBe(true);
	}
	expect(
		database.query("SELECT installed_version AS v FROM model_history_revision_contracts").all(),
	).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT }]);
});

/**
 * Every batch commits on its own, and so do the migrations before the drop: a move that stops
 * part-way keeps what it moved, and the next start finishes it.
 */
test("an interrupted move keeps its committed batches and finishes on the next start", () => {
	const journal = readJournal();
	const drop = migrationIndex(
		journal.entries,
		/ALTER TABLE `narrator_tool_calls` DROP COLUMN `output_json`/,
	);
	const database = new Database(":memory:");
	databases.push(database);
	// Stop one migration earlier, so the first run also has a migration to commit before the move.
	applyPendingMigrationsByHash(
		database,
		migrationsFolder(journal.entries.slice(0, drop - 1), journal),
	);
	const small = Array.from(
		{ length: 12 },
		(_, i) => [`small-${i}`, bigResult(`s${i}`, 1)] as const,
	);
	const huge = ["huge", bigResult("h", 20)] as const;
	seedToolCalls(database, [...small, huge]);
	// Free pages left by earlier writes would add to the headroom (how many depends on the SQLite
	// version), so the limit below counts only pages added from here on.
	database.run("VACUUM");
	const pageSize = (database.query("PRAGMA page_size").get() as { page_size: number }).page_size;
	const limit = pageCount(database) + (12 * 1024 * 1024) / pageSize;
	// The 20 MB result alone does not fit, but every batch before it does.
	database.run(`PRAGMA max_page_count = ${limit}`);
	const all = migrationsFolder(journal.entries, journal);
	const recorded = () =>
		(database.query("SELECT count(*) AS c FROM __drizzle_migrations").get() as { c: number }).c;
	const legacyLeft = () =>
		(
			database
				.query("SELECT count(*) AS c FROM narrator_tool_calls WHERE output_json IS NOT NULL")
				.get() as { c: number }
		).c;
	// Startup's one-time backfills run here: after the earlier migrations committed, before the
	// move, so a move that fails cannot leave them skipped on the next start.
	const hookSaw: Array<{ recorded: number; legacyLeft: number }> = [];
	expect(() =>
		applyPendingMigrationsByHash(database, all, () =>
			hookSaw.push({ recorded: recorded(), legacyLeft: legacyLeft() }),
		),
	).toThrow(/full/);
	expect(hookSaw).toEqual([{ recorded: drop, legacyLeft: small.length + 1 }]);
	expect(recorded()).toBe(drop);
	expect(
		database.query("SELECT id FROM narrator_tool_calls WHERE output_json IS NOT NULL").all(),
	).toEqual([{ id: "huge" }]);
	expect(
		(database.query("SELECT count(*) AS c FROM narrator_tool_outputs").get() as { c: number }).c,
	).toBe(small.length);

	database.run(`PRAGMA max_page_count = ${limit + (24 * 1024 * 1024) / pageSize}`);
	applyPendingMigrationsByHash(database, all, () => hookSaw.push({ recorded: -1, legacyLeft: -1 }));
	expect(hookSaw.length).toBe(2);

	expect(recorded()).toBe(journal.entries.length);
	expect(
		database
			.query<{ name: string }, []>("PRAGMA table_info(narrator_tool_calls)")
			.all()
			.map((row) => row.name),
	).not.toContain("output_json");
	const outputs = database
		.query<{ id: string; o: string }, []>(
			"SELECT tool_call_id AS id, output_json AS o FROM narrator_tool_outputs",
		)
		.all();
	expect(outputs.length).toBe(small.length + 1);
	for (const [id, output] of [...small, huge]) {
		expect(outputs.find((row) => row.id === id)?.o === output).toBe(true);
	}
});
