import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { logger } from "../lib/logger";
import { readSqliteModelHistorySignature } from "../services/agent-runtime/model-history-revision";
import {
	renderModelHistoryReinstallSqlV3,
	renderModelHistoryRevisionSql,
	renderModelHistoryRevisionSqlV1,
	renderModelHistoryRevisionSqlV3,
} from "../services/agent-runtime/model-history-revision-sql";
import {
	clearLegacyRequestDumpBatch,
	completeDeferredLegacyRequestRetirement,
} from "./legacy-request-storage";
import {
	applyPendingMigrationsByHash,
	repairMissingSpecTables,
	runMigrations,
	SpecSchemaDriftError,
} from "./run-migrations";

let sqlite: Database | undefined;

/**
 * The model-history revision a reader sees: the legacy `narrators` column before migration 0282
 * dropped it (v6 and older), the runtime row after (v7, no row reads 0).
 */
function revisionAsSeen(database: Database): string {
	const legacy = database
		.prepare("SELECT 1 FROM pragma_table_info('narrators') WHERE name = 'model_history_revision'")
		.get();
	const runtime = database
		.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'narrator_runtime'")
		.get();
	const side =
		"(SELECT model_history_revision FROM narrator_runtime WHERE narrator_id = narrators.id)";
	if (legacy && runtime)
		return `COALESCE(${side}, narrators.model_history_revision) AS model_history_revision`;
	if (legacy) return "narrators.model_history_revision AS model_history_revision";
	return `COALESCE(${side}, 0) AS model_history_revision`;
}

afterEach(() => {
	sqlite?.close();
	sqlite = undefined;
});

let migratedBytes: Uint8Array | undefined;

/**
 * A database with the complete real journal applied. The cold replay costs about a second, so
 * it runs once per file and each caller deserializes its own private copy. Tests that assert on
 * the cold replay itself (log budget, ledger line endings) still replay from an empty database.
 */
async function migratedDatabase(): Promise<Database> {
	if (!migratedBytes) {
		const template = new Database(":memory:");
		await runMigrations(template);
		migratedBytes = template.serialize();
		template.close();
	}
	return Database.deserialize(migratedBytes);
}

/**
 * A database that already advanced past migration 0058 (so Drizzle will not re-run it)
 * but is missing the Living Work Spec tables. Includes the parent tables the Spec
 * foreign keys reference so structurally-complete Spec tables can be created.
 */
function createPostMigrationLegacyDatabase(): Database {
	const database = new Database(":memory:");
	database.run("PRAGMA foreign_keys = ON");
	database.run("CREATE TABLE narrators (id text PRIMARY KEY NOT NULL)");
	database.run("CREATE TABLE narrator_messages (id text PRIMARY KEY NOT NULL)");
	database.run(`
		CREATE TABLE __drizzle_migrations (
			id integer PRIMARY KEY,
			hash text NOT NULL,
			created_at numeric
		)
	`);
	// This timestamp is newer than migration 0058, reproducing an installation
	// where Drizzle skips that historical migration even though its Spec tables are absent.
	database.run(
		"INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('legacy', 1783303131388)",
	);
	return database;
}

/**
 * Structurally-complete `spec_namespaces` matching migration 0058 exactly (columns,
 * primary key, and both foreign keys with their ON DELETE actions). Used to model a
 * database whose Spec schema was only partially created — this table is valid but the
 * other three tables are still missing.
 */
function createCompleteSpecNamespaces(database: Database): void {
	database.run(`
		CREATE TABLE spec_namespaces (
			id text PRIMARY KEY NOT NULL,
			narrator_id text NOT NULL,
			forked_from_namespace_id text,
			created_at text NOT NULL,
			updated_at text NOT NULL,
			FOREIGN KEY (narrator_id) REFERENCES narrators(id) ON DELETE cascade,
			FOREIGN KEY (forked_from_namespace_id) REFERENCES spec_namespaces(id) ON DELETE set null
		)
	`);
	database.run("CREATE UNIQUE INDEX idx_spec_namespaces_narrator ON spec_namespaces (narrator_id)");
	database.run(
		"CREATE INDEX idx_spec_namespaces_forked_from ON spec_namespaces (forked_from_namespace_id)",
	);
}

function indexExists(database: Database, name: string): boolean {
	return (
		database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !==
		null
	);
}

describe("Living Work Spec migration repair", () => {
	test("creates the missing Spec table group after migration history already advanced", () => {
		sqlite = createPostMigrationLegacyDatabase();

		expect(repairMissingSpecTables(sqlite)).toBe(true);

		const tables = sqlite
			.prepare(
				`SELECT name FROM sqlite_master
				 WHERE type = 'table' AND name LIKE 'spec_%'
				 ORDER BY name`,
			)
			.all() as Array<{ name: string }>;
		expect(tables.map((row) => row.name)).toEqual([
			"spec_file_revisions",
			"spec_namespace_files",
			"spec_namespaces",
			"spec_protected_tasks",
		]);

		sqlite.run("INSERT INTO narrators (id) VALUES ('narrator-1')");
		sqlite.run(
			`INSERT INTO spec_namespaces (id, narrator_id, created_at, updated_at)
			 VALUES ('namespace-1', 'narrator-1', 'now', 'now')`,
		);
		sqlite.run(
			`INSERT INTO spec_file_revisions
			 (id, namespace_id, path, content, content_hash, created_at)
			 VALUES ('revision-1', 'namespace-1', 'tasks.json', '{}', 'hash', 'now')`,
		);
		sqlite.run(
			`INSERT INTO spec_namespace_files
			 (id, namespace_id, path, revision_id, updated_at)
			 VALUES ('file-1', 'namespace-1', 'tasks.json', 'revision-1', 'now')`,
		);

		expect(repairMissingSpecTables(sqlite)).toBe(false);
		expect(
			(
				sqlite.prepare("SELECT COUNT(*) AS count FROM spec_namespace_files").get() as {
					count: number;
				}
			).count,
		).toBe(1);
	});

	test("completes a partially-created Spec schema without deleting existing rows", () => {
		sqlite = createPostMigrationLegacyDatabase();
		createCompleteSpecNamespaces(sqlite);
		sqlite.run("INSERT INTO narrators (id) VALUES ('narrator-1')");
		sqlite.run(
			`INSERT INTO spec_namespaces (id, narrator_id, created_at, updated_at)
			 VALUES ('namespace-1', 'narrator-1', 'now', 'now')`,
		);

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		expect(
			(
				sqlite.prepare("SELECT COUNT(*) AS count FROM spec_namespaces").get() as {
					count: number;
				}
			).count,
		).toBe(1);
		expect(
			sqlite
				.prepare(
					"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'spec_protected_tasks'",
				)
				.get(),
		).toBeTruthy();
	});

	test("re-creates missing indexes even when all four Spec table names exist", () => {
		sqlite = createPostMigrationLegacyDatabase();
		expect(repairMissingSpecTables(sqlite)).toBe(true);

		// Simulate a database whose tables exist but lost an index (e.g. created by an
		// older repair that only built tables). The repair must NOT short-circuit just
		// because the four table names are present.
		sqlite.run("DROP INDEX idx_spec_file_revisions_parent");
		sqlite.run("DROP INDEX idx_spec_protected_tasks_namespace_status");
		expect(indexExists(sqlite, "idx_spec_file_revisions_parent")).toBe(false);

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		expect(indexExists(sqlite, "idx_spec_file_revisions_parent")).toBe(true);
		expect(indexExists(sqlite, "idx_spec_protected_tasks_namespace_status")).toBe(true);

		// Fully complete again — nothing left to repair.
		expect(repairMissingSpecTables(sqlite)).toBe(false);
	});

	test("refuses to silently accept an extra unique index that changes write semantics", () => {
		sqlite = createPostMigrationLegacyDatabase();
		expect(repairMissingSpecTables(sqlite)).toBe(true);

		// All four expected indexes are present and correct, but an extra unique index
		// was added out of band. This must not be treated as "fully repaired" (false):
		// it silently narrows valid writes (e.g. rejecting distinct namespaces reusing a path).
		sqlite.run("CREATE UNIQUE INDEX legacy_unique_path ON spec_namespace_files (path)");

		expect(() => repairMissingSpecTables(sqlite as Database)).toThrow(/unexpected indexes/);
		expect(indexExists(sqlite, "legacy_unique_path")).toBe(true);
	});

	test("refuses to drop a same-named index owned by an unrelated table", () => {
		sqlite = createPostMigrationLegacyDatabase();
		expect(repairMissingSpecTables(sqlite)).toBe(true);
		sqlite.run("DROP INDEX idx_spec_file_revisions_parent");
		sqlite.run("CREATE TABLE unrelated_records (parent_revision_id text)");
		sqlite.run(
			"CREATE INDEX idx_spec_file_revisions_parent ON unrelated_records (parent_revision_id)",
		);

		expect(() => repairMissingSpecTables(sqlite as Database)).toThrow(/unrelated table/);
		const owner = sqlite
			.prepare(
				"SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'idx_spec_file_revisions_parent'",
			)
			.get() as { tbl_name: string };
		expect(owner.tbl_name).toBe("unrelated_records");
	});

	test("returns false and is a no-op when the whole Spec schema is already valid", () => {
		sqlite = createPostMigrationLegacyDatabase();
		expect(repairMissingSpecTables(sqlite)).toBe(true);
		expect(repairMissingSpecTables(sqlite)).toBe(false);
		expect(repairMissingSpecTables(sqlite)).toBe(false);
	});
});

describe("Living Work Spec schema drift repair", () => {
	test("rebuilds an empty table with the expected column types", () => {
		sqlite = createPostMigrationLegacyDatabase();
		// narrator_id declared as integer instead of text.
		sqlite.run(`
			CREATE TABLE spec_namespaces (
				id text PRIMARY KEY NOT NULL,
				narrator_id integer NOT NULL,
				forked_from_namespace_id text,
				created_at text NOT NULL,
				updated_at text NOT NULL,
				FOREIGN KEY (narrator_id) REFERENCES narrators(id) ON DELETE cascade,
				FOREIGN KEY (forked_from_namespace_id) REFERENCES spec_namespaces(id) ON DELETE set null
			)
		`);

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		const columns = sqlite.prepare("PRAGMA table_info(spec_namespaces)").all() as Array<{
			name: string;
			type: string;
		}>;
		expect(columns.find((column) => column.name === "narrator_id")?.type.toLowerCase()).toBe(
			"text",
		);
		expect(repairMissingSpecTables(sqlite)).toBe(false);
	});

	test("adds a missing required column when the drifted table is empty", () => {
		sqlite = createPostMigrationLegacyDatabase();
		// content_hash column omitted.
		sqlite.run(`
			CREATE TABLE spec_namespaces (
				id text PRIMARY KEY NOT NULL,
				narrator_id text NOT NULL,
				forked_from_namespace_id text,
				created_at text NOT NULL,
				updated_at text NOT NULL,
				FOREIGN KEY (narrator_id) REFERENCES narrators(id) ON DELETE cascade,
				FOREIGN KEY (forked_from_namespace_id) REFERENCES spec_namespaces(id) ON DELETE set null
			)
		`);
		sqlite.run(`
			CREATE TABLE spec_file_revisions (
				id text PRIMARY KEY NOT NULL,
				namespace_id text NOT NULL,
				path text NOT NULL,
				content text NOT NULL,
				parent_revision_id text,
				source_tool_use_id text,
				source_message_id text,
				created_by text DEFAULT 'assistant' NOT NULL,
				created_at text NOT NULL,
				FOREIGN KEY (namespace_id) REFERENCES spec_namespaces(id) ON DELETE cascade,
				FOREIGN KEY (parent_revision_id) REFERENCES spec_file_revisions(id) ON DELETE set null,
				FOREIGN KEY (source_message_id) REFERENCES narrator_messages(id) ON DELETE set null
			)
		`);

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		const columns = sqlite.prepare("PRAGMA table_info(spec_file_revisions)").all() as Array<{
			name: string;
		}>;
		expect(columns.some((column) => column.name === "content_hash")).toBe(true);
	});

	test("restores a drifted foreign-key action", () => {
		sqlite = createPostMigrationLegacyDatabase();
		// narrator_id foreign key without ON DELETE cascade (defaults to NO ACTION).
		sqlite.run(`
			CREATE TABLE spec_namespaces (
				id text PRIMARY KEY NOT NULL,
				narrator_id text NOT NULL,
				forked_from_namespace_id text,
				created_at text NOT NULL,
				updated_at text NOT NULL,
				FOREIGN KEY (narrator_id) REFERENCES narrators(id),
				FOREIGN KEY (forked_from_namespace_id) REFERENCES spec_namespaces(id) ON DELETE set null
			)
		`);

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		const foreignKeys = sqlite.prepare("PRAGMA foreign_key_list(spec_namespaces)").all() as Array<{
			from: string;
			on_delete: string;
		}>;
		expect(foreignKeys.find((foreignKey) => foreignKey.from === "narrator_id")?.on_delete).toBe(
			"CASCADE",
		);
	});

	test("rebuilds an index whose uniqueness drifted", () => {
		sqlite = createPostMigrationLegacyDatabase();
		createCompleteSpecNamespaces(sqlite);
		// Replace the unique narrator index with a non-unique one.
		sqlite.run("DROP INDEX idx_spec_namespaces_narrator");
		sqlite.run("CREATE INDEX idx_spec_namespaces_narrator ON spec_namespaces (narrator_id)");

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		const indexes = sqlite.prepare("PRAGMA index_list(spec_namespaces)").all() as Array<{
			name: string;
			unique: number;
		}>;
		expect(indexes.find((index) => index.name === "idx_spec_namespaces_narrator")?.unique).toBe(1);
	});

	test("repairs a drifted column default", () => {
		sqlite = createPostMigrationLegacyDatabase();
		createCompleteSpecNamespaces(sqlite);
		sqlite.run(`
			CREATE TABLE spec_file_revisions (
				id text PRIMARY KEY NOT NULL,
				namespace_id text NOT NULL,
				path text NOT NULL,
				content text NOT NULL,
				content_hash text NOT NULL,
				parent_revision_id text,
				source_tool_use_id text,
				source_message_id text,
				created_by text DEFAULT 'system' NOT NULL,
				created_at text NOT NULL,
				FOREIGN KEY (namespace_id) REFERENCES spec_namespaces(id) ON DELETE cascade,
				FOREIGN KEY (parent_revision_id) REFERENCES spec_file_revisions(id) ON DELETE set null,
				FOREIGN KEY (source_message_id) REFERENCES narrator_messages(id) ON DELETE set null
			)
		`);

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		const createdBy = (
			sqlite.prepare("PRAGMA table_info(spec_file_revisions)").all() as Array<{
				name: string;
				dflt_value: string | null;
			}>
		).find((column) => column.name === "created_by");
		expect(createdBy?.dflt_value).toBe("'assistant'");
	});

	test("repairs an extra foreign key instead of accepting a partial match", () => {
		sqlite = createPostMigrationLegacyDatabase();
		sqlite.run(`
			CREATE TABLE spec_namespaces (
				id text PRIMARY KEY NOT NULL,
				narrator_id text NOT NULL,
				forked_from_namespace_id text,
				created_at text NOT NULL,
				updated_at text NOT NULL,
				FOREIGN KEY (narrator_id) REFERENCES narrators(id) ON DELETE cascade,
				FOREIGN KEY (forked_from_namespace_id) REFERENCES spec_namespaces(id) ON DELETE set null,
				FOREIGN KEY (created_at) REFERENCES narrators(id)
			)
		`);

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		const foreignKeys = sqlite.prepare("PRAGMA foreign_key_list(spec_namespaces)").all();
		expect(foreignKeys).toHaveLength(2);
	});

	test("rebuilds a partial index into the required full-table unique index", () => {
		sqlite = createPostMigrationLegacyDatabase();
		expect(repairMissingSpecTables(sqlite)).toBe(true);
		sqlite.run("DROP INDEX idx_spec_namespace_files_namespace_path");
		sqlite.run(`
			CREATE UNIQUE INDEX idx_spec_namespace_files_namespace_path
			ON spec_namespace_files(namespace_id, path)
			WHERE deleted = 0
		`);

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		const index = (
			sqlite.prepare("PRAGMA index_list(spec_namespace_files)").all() as Array<{
				name: string;
				partial: number;
			}>
		).find((row) => row.name === "idx_spec_namespace_files_namespace_path");
		expect(index?.partial).toBe(0);
	});

	test("refuses to discard populated unknown columns during a rebuild", () => {
		sqlite = createPostMigrationLegacyDatabase();
		sqlite.run(`
			CREATE TABLE spec_namespaces (
				id text PRIMARY KEY NOT NULL,
				narrator_id integer NOT NULL,
				forked_from_namespace_id text,
				created_at text NOT NULL,
				updated_at text NOT NULL,
				legacy_payload text NOT NULL,
				FOREIGN KEY (narrator_id) REFERENCES narrators(id) ON DELETE cascade,
				FOREIGN KEY (forked_from_namespace_id) REFERENCES spec_namespaces(id) ON DELETE set null
			)
		`);
		sqlite.run("INSERT INTO narrators (id) VALUES ('narrator-1')");
		sqlite.run(
			`INSERT INTO spec_namespaces
			 (id, narrator_id, created_at, updated_at, legacy_payload)
			 VALUES ('namespace-1', 'narrator-1', 'now', 'now', 'keep-me')`,
		);

		expect(() => repairMissingSpecTables(sqlite as Database)).toThrow(/populated unknown columns/);
		const row = sqlite
			.prepare("SELECT legacy_payload FROM spec_namespaces WHERE id = 'namespace-1'")
			.get() as { legacy_payload: string };
		expect(row.legacy_payload).toBe("keep-me");
	});

	test("repairs a drifted empty table without mutating valid table data", () => {
		sqlite = createPostMigrationLegacyDatabase();
		createCompleteSpecNamespaces(sqlite);
		sqlite.run("INSERT INTO narrators (id) VALUES ('narrator-1')");
		sqlite.run(
			`INSERT INTO spec_namespaces (id, narrator_id, created_at, updated_at)
			 VALUES ('namespace-1', 'narrator-1', 'now', 'now')`,
		);
		sqlite.run(`
			CREATE TABLE spec_file_revisions (
				id integer PRIMARY KEY NOT NULL,
				namespace_id text NOT NULL,
				created_at text NOT NULL
			)
		`);

		expect(repairMissingSpecTables(sqlite)).toBe(true);
		expect(
			(
				sqlite.prepare("SELECT COUNT(*) AS count FROM spec_namespaces").get() as {
					count: number;
				}
			).count,
		).toBe(1);
		expect(
			sqlite
				.prepare(
					"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'spec_protected_tasks'",
				)
				.get(),
		).toBeTruthy();
	});

	test("rolls back when populated rows lack a required column with no safe fallback", () => {
		sqlite = createPostMigrationLegacyDatabase();
		createCompleteSpecNamespaces(sqlite);
		sqlite.run("INSERT INTO narrators (id) VALUES ('narrator-1')");
		sqlite.run(
			`INSERT INTO spec_namespaces (id, narrator_id, created_at, updated_at)
			 VALUES ('namespace-1', 'narrator-1', 'now', 'now')`,
		);
		sqlite.run(`
			CREATE TABLE spec_file_revisions (
				id text PRIMARY KEY NOT NULL,
				namespace_id text NOT NULL,
				path text NOT NULL,
				content text NOT NULL,
				parent_revision_id text,
				source_tool_use_id text,
				source_message_id text,
				created_by text DEFAULT 'assistant' NOT NULL,
				created_at text NOT NULL,
				FOREIGN KEY (namespace_id) REFERENCES spec_namespaces(id) ON DELETE cascade,
				FOREIGN KEY (parent_revision_id) REFERENCES spec_file_revisions(id) ON DELETE set null,
				FOREIGN KEY (source_message_id) REFERENCES narrator_messages(id) ON DELETE set null
			)
		`);
		sqlite.run(
			`INSERT INTO spec_file_revisions (id, namespace_id, path, content, created_at)
			 VALUES ('revision-1', 'namespace-1', 'tasks.json', '{}', 'now')`,
		);

		expect(() => repairMissingSpecTables(sqlite as Database)).toThrow(SpecSchemaDriftError);
		expect(
			(
				sqlite.prepare("SELECT COUNT(*) AS count FROM spec_file_revisions").get() as {
					count: number;
				}
			).count,
		).toBe(1);
		const columns = sqlite.prepare("PRAGMA table_info(spec_file_revisions)").all() as Array<{
			name: string;
		}>;
		expect(columns.some((column) => column.name === "content_hash")).toBe(false);
	});
});

describe("terminal_view_state cascade deletes (real migration replay)", () => {
	/**
	 * Replays every committed Drizzle migration against a throwaway in-memory database
	 * and seeds one parent row per referenced table plus one terminal_view_state row for
	 * each foreign key. Exercises the real 0091 migration, not a hand-written schema.
	 */
	async function migratedDatabaseWithViewStateRows(): Promise<Database> {
		const database = await migratedDatabase();
		database.run("PRAGMA foreign_keys = ON");

		database.run(
			"INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)",
			["user-1", "alice", "hash", "now"],
		);
		database.run("INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", [
			"project-1",
			"Project",
			"now",
			"now",
		]);
		database.run("INSERT INTO narrators (id, created_at, updated_at) VALUES (?, ?, ?)", [
			"narrator-1",
			"now",
			"now",
		]);

		database.run(
			"INSERT INTO terminal_view_state (id, user_id, narrator_id, updated_at) VALUES (?, ?, ?, ?)",
			["view-narrator", "user-1", "narrator-1", "now"],
		);
		database.run("INSERT INTO terminal_view_state (id, user_id, updated_at) VALUES (?, ?, ?)", [
			"view-user",
			"user-1",
			"now",
		]);
		return database;
	}

	function viewStateExists(database: Database, id: string): boolean {
		return database.prepare("SELECT 1 FROM terminal_view_state WHERE id = ?").get(id) !== null;
	}

	test("the migrated foreign keys all declare ON DELETE cascade", async () => {
		sqlite = await migratedDatabaseWithViewStateRows();
		const foreignKeys = sqlite
			.prepare("PRAGMA foreign_key_list(terminal_view_state)")
			.all() as Array<{ table: string; from: string; on_delete: string }>;

		const byColumn = new Map(foreignKeys.map((fk) => [fk.from, fk]));
		expect(byColumn.get("user_id")?.on_delete).toBe("CASCADE");
		expect(byColumn.get("narrator_id")?.on_delete).toBe("CASCADE");
		expect(byColumn.has("chapter_id")).toBe(false);
	});

	test("the migrated view-state indexes are preserved after the table rebuild", async () => {
		sqlite = await migratedDatabaseWithViewStateRows();
		const indexes = (
			sqlite
				.prepare(
					`SELECT name FROM sqlite_master
					 WHERE type = 'index' AND tbl_name = 'terminal_view_state'
					   AND name NOT LIKE 'sqlite_%'
					 ORDER BY name`,
				)
				.all() as Array<{ name: string }>
		).map((row) => row.name);
		// User-leading unique indexes cannot cover FK enforcement or cleanup keyed only on
		// narrator/resource. The chapter pair went with the chapter column.
		expect(indexes).toEqual([
			"idx_view_state_narrator",
			"idx_view_state_resource",
			"idx_view_state_user_narrator",
			"idx_view_state_user_resource",
		]);
		const definitions = sqlite.prepare("PRAGMA index_list(terminal_view_state)").all() as Array<{
			name: string;
			unique: number;
		}>;
		const byName = new Map(definitions.map((definition) => [definition.name, definition]));
		for (const [name, columns, unique] of [
			["idx_view_state_narrator", ["narrator_id"], 0],
			["idx_view_state_resource", ["worktree_resource_id"], 0],
			["idx_view_state_user_narrator", ["user_id", "narrator_id"], 1],
			["idx_view_state_user_resource", ["user_id", "worktree_resource_id"], 1],
		] as const) {
			const fields = sqlite.prepare(`PRAGMA index_info(${name})`).all() as Array<{
				seqno: number;
				name: string;
			}>;
			expect(
				fields.sort((left, right) => left.seqno - right.seqno).map((field) => field.name),
			).toEqual([...columns]);
			expect(byName.get(name)?.unique).toBe(unique);
		}
	});

	test("deleting a narrator cascades to its terminal_view_state rows", async () => {
		sqlite = await migratedDatabaseWithViewStateRows();
		sqlite.run("DELETE FROM narrators WHERE id = ?", ["narrator-1"]);
		expect(viewStateExists(sqlite, "view-narrator")).toBe(false);
		expect(viewStateExists(sqlite, "view-user")).toBe(true);
	});

	test("deleting a user cascades to all of that user's terminal_view_state rows", async () => {
		sqlite = await migratedDatabaseWithViewStateRows();
		sqlite.run("DELETE FROM users WHERE id = ?", ["user-1"]);
		expect(viewStateExists(sqlite, "view-user")).toBe(false);
		expect(viewStateExists(sqlite, "view-narrator")).toBe(false);
	});
});

/**
 * Hash-based migration execution that repairs a database whose `__drizzle_migrations`
 * high-water mark was polluted by a branch/version carrying larger migration timestamps.
 * Reproduces the real production incident: a fully-migrated database that "loses" a table
 * because Drizzle's built-in migrate() would skip re-applying the migration that creates it.
 */
describe("hash-based migration self-heal", () => {
	function tableExists(database: Database, name: string): boolean {
		return (
			database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !=
			null
		);
	}

	function hashCount(database: Database): number {
		return (
			database.prepare("SELECT COUNT(*) AS count FROM __drizzle_migrations").get() as {
				count: number;
			}
		).count;
	}

	function migrationHashByWhen(database: Database, folderMillis: number): string | undefined {
		return (
			database
				.prepare("SELECT hash FROM __drizzle_migrations WHERE created_at = ?")
				.get(folderMillis) as { hash: string } | undefined
		)?.hash;
	}

	// folderMillis of the migration that creates narrator_tool_continuations (0090) — a
	// pure additive migration — and of a destructive rebuild migration (0028 benchmark_runs).
	const TOOL_CONTINUATIONS_WHEN = 1784524348158; // 0090_public_nextwave
	const BENCHMARK_RUNS_WHEN = 1777102252438; // 0028_pale_silhouette (DROP+RENAME rebuild)

	function crlfMigrationsFolder(): string {
		const folder = mkdtempSync(join(tmpdir(), "nf-crlf-migrations-"));
		mkdirSync(join(folder, "meta"));
		const journal = readFileSync(join(import.meta.dir, "../../drizzle/meta/_journal.json"), "utf8");
		writeFileSync(join(folder, "meta", "_journal.json"), journal);
		for (const { tag } of JSON.parse(journal).entries as Array<{ tag: string }>) {
			const sql = readFileSync(join(import.meta.dir, `../../drizzle/${tag}.sql`), "utf8");
			writeFileSync(join(folder, `${tag}.sql`), sql.replace(/\r?\n/g, "\r\n"));
		}
		return folder;
	}

	test.each(["CRLF to LF", "LF to CRLF"] as const)(
		"recognizes migration ledger line endings: %s (Windows checkout)",
		async (direction) => {
			// Each direction replays the complete real history on a fresh DB. Keeping
			// them independent gives each real migration its normal test budget rather
			// than charging two cold, growing-history replays to one five-second case.
			const folder = crlfMigrationsFolder();
			try {
				sqlite = new Database(":memory:");
				if (direction === "CRLF to LF") applyPendingMigrationsByHash(sqlite, folder);
				else await runMigrations(sqlite);
				const before = hashCount(sqlite);
				expect(before).toBe(readMigrationFiles({ migrationsFolder: folder }).length);

				// A differently-ended build must recognize the ledger, not replay its
				// model-history contract inserts or stamp a second copy of each hash.
				if (direction === "CRLF to LF") await runMigrations(sqlite);
				else applyPendingMigrationsByHash(sqlite, folder);
				expect(hashCount(sqlite)).toBe(before);
			} finally {
				rmSync(folder, { recursive: true, force: true });
			}
		},
	);

	test("recreates a missing table after the watermark was polluted (the real incident)", async () => {
		sqlite = await migratedDatabase();
		expect(tableExists(sqlite, "narrator_tool_continuations")).toBe(true);

		// Simulate the dirty database: the table and its migration hash are gone, but later
		// migrations stay applied, and a poisoned row lifts the MAX(created_at) watermark far
		// past every journal entry — exactly what makes Drizzle's migrate() skip the gap.
		const removedHash = migrationHashByWhen(sqlite, TOOL_CONTINUATIONS_WHEN);
		expect(removedHash).toBeDefined();
		sqlite.run("DROP TABLE narrator_tool_continuations");
		sqlite.run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [TOOL_CONTINUATIONS_WHEN]);
		sqlite.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [
			"forked-branch-marker",
			9999999999999,
		]);
		expect(tableExists(sqlite, "narrator_tool_continuations")).toBe(false);

		// Re-running migrations must rebuild the missing table and re-stamp its hash.
		await runMigrations(sqlite);
		expect(tableExists(sqlite, "narrator_tool_continuations")).toBe(true);
		expect(migrationHashByWhen(sqlite, TOOL_CONTINUATIONS_WHEN)).toBe(removedHash);

		// Column / index / foreign-key shape matches the committed migration.
		const columns = (
			sqlite.prepare("PRAGMA table_info(narrator_tool_continuations)").all() as Array<{
				name: string;
			}>
		).map((row) => row.name);
		expect(columns).toContain("tool_call_id");
		expect(columns).toContain("update_epoch");
		const indexes = (
			sqlite
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='narrator_tool_continuations' AND name NOT LIKE 'sqlite_%' ORDER BY name",
				)
				.all() as Array<{ name: string }>
		).map((row) => row.name);
		expect(indexes).toEqual([
			"idx_tool_continuations_epoch_state",
			"idx_tool_continuations_narrator_state",
			"idx_tool_continuations_tool_call",
		]);
	});

	test("keeps complete cold-migration default logs within the startup output budget", async () => {
		sqlite = new Database(":memory:");
		const info = spyOn(logger, "info");
		const warn = spyOn(logger, "warn");
		const error = spyOn(logger, "error");
		const debug = spyOn(logger, "debug");
		try {
			await runMigrations(sqlite);
			const migrations = readMigrationFiles({
				migrationsFolder: join(import.meta.dir, "../../drizzle"),
			});
			// Replay the real complete journal, not a short fixture or an already-seeded schema.
			expect(migrations.length).toBeGreaterThan(200);
			expect(sqlite.prepare("SELECT hash FROM __drizzle_migrations ORDER BY rowid").all()).toEqual(
				migrations.map(({ hash }) => ({ hash })),
			);

			// Account for every default-visible call with the logger's JSON envelope, plus
			// conservative per-line headroom. Do not relax subprocess caps or mute log levels.
			let defaultLogBytes = 0;
			for (const [level, calls] of [
				["info", info.mock.calls],
				["warn", warn.mock.calls],
				["error", error.mock.calls],
			] as const) {
				for (const [message, data] of calls) {
					const line = JSON.stringify({
						ts: "2099-12-31T23:59:59.999+00:00",
						level,
						msg: message,
						...data,
					});
					defaultLogBytes += Buffer.byteLength(`${line}\n`, "utf8") + 128;
				}
			}
			expect(defaultLogBytes).toBeGreaterThan(0);
			expect(defaultLogBytes).toBeLessThan(8 * 1024);
			expect(error).not.toHaveBeenCalled();
			const visibleStarts = info.mock.calls.filter(
				([message]) => message === "Starting SQLite migration",
			);
			// Empty installs need no physical-cleanup warning; every DDL start stays at debug.
			expect(visibleStarts).toHaveLength(0);
			expect(
				debug.mock.calls.filter(([message]) => message === "Starting SQLite migration"),
			).toHaveLength(migrations.length);
			expect(
				debug.mock.calls.filter(
					([message]) => message === "SQLite migration executed; awaiting batch commit",
				),
			).toHaveLength(migrations.length);
			expect(
				info.mock.calls.some(
					([message]) => message === "SQLite migration executed; awaiting batch commit",
				),
			).toBe(false);
			expect(info).toHaveBeenCalledWith("Applied pending migrations by hash", {
				applied: migrations.length,
				stampedWithoutRun: 0,
			});
		} finally {
			debug.mockRestore();
			error.mockRestore();
			warn.mockRestore();
			info.mockRestore();
		}
	});

	test("is idempotent — a second run applies nothing", async () => {
		sqlite = await migratedDatabase();
		const before = hashCount(sqlite);
		await runMigrations(sqlite);
		expect(hashCount(sqlite)).toBe(before);
	});

	test("does NOT re-run a destructive migration whose target table already exists (dirty hole)", async () => {
		sqlite = await migratedDatabase();
		sqlite.run("PRAGMA foreign_keys = ON");

		// Seed a benchmark_runs row (the destructive 0028 migration rebuilds this table).
		sqlite.run("INSERT INTO benchmark_suites (id, name, created_at) VALUES (?, ?, ?)", [
			"suite-1",
			"Suite",
			"now",
		]);
		sqlite.run(
			"INSERT INTO benchmark_runs (id, suite_id, name, model, created_at) VALUES (?, ?, ?, ?, ?)",
			["run-1", "suite-1", "Run", "model-x", "now"],
		);

		// Make 0028's hash a "hole": remove it while every later migration stays applied.
		// benchmark_runs keeps its final structure and its row.
		const removedHash = migrationHashByWhen(sqlite, BENCHMARK_RUNS_WHEN);
		expect(removedHash).toBeDefined();
		sqlite.run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [BENCHMARK_RUNS_WHEN]);

		// Re-running must NOT drop/rebuild benchmark_runs (that would delete the row). It only
		// re-stamps the hash because the table already holds the migration's final shape.
		await runMigrations(sqlite);
		expect(
			(sqlite.prepare("SELECT COUNT(*) AS count FROM benchmark_runs").get() as { count: number })
				.count,
		).toBe(1);
		expect(migrationHashByWhen(sqlite, BENCHMARK_RUNS_WHEN)).toBe(removedHash);
	});
});

/**
 * Statement-level scoping of the "no such table" tolerance. A destructive migration used to
 * have that error forgiven for every one of its statements, so a failed
 * `INSERT INTO __new_x SELECT ... FROM <missing>` was skipped while the following
 * `DROP TABLE x` + RENAME still ran — the migration reported success and the rows were gone.
 */
describe("destructive migration statement-level error tolerance", () => {
	const tempFolders: string[] = [];

	afterEach(() => {
		for (const folder of tempFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
	});

	/** A throwaway migrations folder holding one migration, in the layout Drizzle expects. */
	function migrationsFolderWith(tag: string, sql: string): string {
		const root = mkdtempSync(join(tmpdir(), "narrafork-migration-scope-"));
		tempFolders.push(root);
		const folder = join(root, "drizzle");
		mkdirSync(join(folder, "meta"), { recursive: true });
		writeFileSync(
			join(folder, "meta", "_journal.json"),
			JSON.stringify({
				version: "7",
				dialect: "sqlite",
				entries: [{ idx: 0, version: "6", when: 1_700_000_000_000, tag, breakpoints: true }],
			}),
		);
		writeFileSync(join(folder, `${tag}.sql`), sql);
		return folder;
	}

	function rowCount(database: Database, table: string): number {
		return (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number })
			.count;
	}

	function stampedHashes(database: Database): number {
		return rowCount(database, "__drizzle_migrations");
	}

	test("canvas identity migration preserves published versions, fixed shares and legacy questions", () => {
		sqlite = new Database(":memory:");
		sqlite.exec(`PRAGMA foreign_keys=ON;
			CREATE TABLE narrators (id text primary key);
			CREATE TABLE users (id text primary key);
			CREATE TABLE narrator_questions (id text primary key, status text);`);
		const migrate = (tag: string) =>
			applyPendingMigrationsByHash(
				sqlite as Database,
				migrationsFolderWith(
					tag,
					readFileSync(join(import.meta.dir, "../../drizzle", `${tag}.sql`), "utf8"),
				),
			);
		migrate("0288_canvas_artifacts");
		sqlite.exec(`INSERT INTO artifacts (id,resource_key,owner_user_id,creator_id,title,description,usage,format,revision,source_hash,created_at,updated_at) VALUES ('resource','key','owner','creator','title','','long_term','canvas','latest','hash','t','t');
			INSERT INTO artifact_shares (id,artifact_id,token_hash,created_by,revision,created_at) VALUES ('fixed','resource','token','owner','pinned','t');
			INSERT INTO artifact_chunks VALUES ('resource','pinned','content',0,'bytes','t');
			INSERT INTO narrator_questions VALUES ('q0','open','old-display');`);
		migrate("0289_canvas_resource_identity");
		expect(sqlite.query("pragma foreign_keys").get()).toEqual({ foreign_keys: 1 });
		expect(sqlite.query("pragma foreign_key_check").all()).toEqual([]);
		expect(
			sqlite
				.query(
					`select a.id, a.revision, a.owner_user_id, c.data from artifacts a join artifact_shares s on s.artifact_id=a.id join artifact_chunks c on c.artifact_id=s.artifact_id and c.revision=s.revision where s.id='fixed'`,
				)
				.get(),
		).toEqual({ id: "resource", revision: "latest", owner_user_id: "owner", data: "bytes" });
		expect(
			sqlite
				.query("select canvas_id, canvas_tool_call_id from narrator_questions where id='q0'")
				.get(),
		).toEqual({ canvas_id: null, canvas_tool_call_id: "old-display" });
		sqlite.exec(`INSERT INTO users VALUES ('survivor');
			INSERT INTO artifacts (id,resource_key,owner_user_id,creator_id,title,description,usage,format,revision,created_at,updated_at) VALUES
			('attached','another','survivor','creator','title','','temporary','canvas','live','t','t'),
			('unowned','third',NULL,'creator','title','','temporary','canvas','live','t','t');
			INSERT INTO artifact_shares (id,artifact_id,recipient_id,created_by,created_at) VALUES ('internal','resource','survivor','owner','t');
			INSERT INTO artifact_shares (id,artifact_id,token_hash,created_by,created_at) VALUES ('public','attached','public-token','survivor','t');`);
		migrate("0290_artifact_owner_kit");
		expect(sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
		expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(
			sqlite.query("SELECT id, owner_user_id, kit_hash FROM artifacts ORDER BY id").all(),
		).toEqual([
			{ id: "attached", owner_user_id: "survivor", kit_hash: null },
			{ id: "resource", owner_user_id: null, kit_hash: null },
			{ id: "unowned", owner_user_id: null, kit_hash: null },
		]);
		expect(rowCount(sqlite, "artifact_shares")).toBe(3);
		expect(sqlite.query("SELECT data FROM artifact_chunks WHERE revision='pinned'").get()).toEqual({
			data: "bytes",
		});
		sqlite.run("DELETE FROM users WHERE id='survivor'");
		expect(sqlite.query("SELECT owner_user_id FROM artifacts WHERE id='attached'").get()).toEqual({
			owner_user_id: null,
		});
		expect(sqlite.query("SELECT id, revision FROM artifact_shares ORDER BY id").all()).toEqual([
			{ id: "fixed", revision: "pinned" },
			{ id: "public", revision: null },
		]);
		expect(() => sqlite?.run("UPDATE artifacts SET owner_user_id='deleted'")).toThrow(
			"FOREIGN KEY",
		);
		sqlite.run("update narrator_questions set canvas_id='resource' where id='q0'");
		const add = sqlite.prepare(
			"insert into narrator_questions values ('q1', 'open', 'new-display', 'resource')",
		);
		expect(() => add.run()).toThrow("UNIQUE constraint failed");
		sqlite.run("update narrator_questions set status='answered' where id='q0'");
		add.run();
		expect(rowCount(sqlite, "narrator_questions")).toBe(2);
	});

	test("aborts a table rebuild when a non-DROP statement hits a missing table", () => {
		sqlite = new Database(":memory:");
		sqlite.run("CREATE TABLE x (id text PRIMARY KEY NOT NULL, payload text)");
		sqlite.run("INSERT INTO x (id, payload) VALUES ('row-1', 'keep-me')");

		// Drizzle's rebuild shape, but the INSERT reads from a view/table that does not exist
		// on this database. Everything after it must not run.
		const folder = migrationsFolderWith(
			"0000_broken_rebuild",
			[
				"CREATE TABLE `__new_x` (`id` text PRIMARY KEY NOT NULL, `payload` text);",
				"INSERT INTO `__new_x`(`id`, `payload`) SELECT `id`, `payload` FROM `missing_view`;",
				"DROP TABLE `x`;",
				"ALTER TABLE `__new_x` RENAME TO `x`;",
			].join("\n--> statement-breakpoint\n"),
		);

		expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
			/no such table/i,
		);

		// The original table and its row survive, and the migration is not stamped as applied.
		expect(rowCount(sqlite, "x")).toBe(1);
		expect(
			(sqlite.prepare("SELECT payload FROM x WHERE id = 'row-1'").get() as { payload: string })
				.payload,
		).toBe("keep-me");
		expect(stampedHashes(sqlite)).toBe(0);
	});

	test("still tolerates dropping a table this database never created", () => {
		sqlite = new Database(":memory:");
		const folder = migrationsFolderWith(
			"0000_drop_absent_table",
			["DROP TABLE `never_created`;", "CREATE TABLE `kept` (`id` text PRIMARY KEY NOT NULL);"].join(
				"\n--> statement-breakpoint\n",
			),
		);

		applyPendingMigrationsByHash(sqlite, folder);

		expect(
			sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kept'").get(),
		).toBeTruthy();
		expect(stampedHashes(sqlite)).toBe(1);
	});

	test("recognizes a schema-qualified drop target as the reported missing table", () => {
		sqlite = new Database(":memory:");
		const folder = migrationsFolderWith(
			"0000_drop_qualified",
			[
				'DROP TABLE main."never_created";',
				"CREATE TABLE `kept` (`id` text PRIMARY KEY NOT NULL);",
			].join("\n--> statement-breakpoint\n"),
		);

		applyPendingMigrationsByHash(sqlite, folder);

		expect(stampedHashes(sqlite)).toBe(1);
	});

	test("does not forgive a missing table for a DROP of a different table", () => {
		sqlite = new Database(":memory:");
		sqlite.run("CREATE TABLE x (id text PRIMARY KEY NOT NULL)");
		// An index creation against an absent table must not be swallowed just because this
		// migration also drops `x`: the migration's assumptions about the schema are wrong.
		const folder = migrationsFolderWith(
			"0000_unrelated_missing",
			["CREATE INDEX `idx_absent` ON `absent_table` (`id`);", "DROP TABLE `x`;"].join(
				"\n--> statement-breakpoint\n",
			),
		);

		expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow();
		expect(
			sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='x'").get(),
		).toBeTruthy();
		expect(stampedHashes(sqlite)).toBe(0);
	});
});

describe("fast_mode_override backfill (real migration replay)", () => {
	// folderMillis of 0104_lame_alice, the migration that adds narrators.fast_mode_override.
	const FAST_MODE_OVERRIDE_WHEN = 1785722772073;

	function overrideOf(database: Database, narratorId: string): string {
		return (
			database
				.prepare("SELECT fast_mode_override AS v FROM narrators WHERE id = ?")
				.get(narratorId) as {
				v: string;
			}
		).v;
	}

	/**
	 * A database migrated to just before 0104: every earlier migration applied, the
	 * new column absent, and legacy narrator rows carrying only the old boolean.
	 */
	async function databaseBeforeFastModeOverride(): Promise<Database> {
		const database = await migratedDatabase();
		database.run("ALTER TABLE narrators DROP COLUMN fast_mode_override");
		database.run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [
			FAST_MODE_OVERRIDE_WHEN,
		]);
		for (const [id, fastMode] of [
			["narrator-fast", 1],
			["narrator-slow", 0],
		] as const) {
			database.run(
				"INSERT INTO narrators (id, fast_mode, created_at, updated_at) VALUES (?, ?, ?, ?)",
				[id, fastMode, "now", "now"],
			);
		}
		return database;
	}

	test("pins narrators that had fast mode ON so the new default cannot silently disable them", async () => {
		sqlite = await databaseBeforeFastModeOverride();

		await runMigrations(sqlite);

		expect(overrideOf(sqlite, "narrator-fast")).toBe("on");
	});

	test("leaves narrators that had fast mode OFF on inherit so they follow the user default", async () => {
		sqlite = await databaseBeforeFastModeOverride();

		await runMigrations(sqlite);

		expect(overrideOf(sqlite, "narrator-slow")).toBe("inherit");
	});

	test("does not re-pin a narrator that later chose inherit while its legacy mirror stayed on", async () => {
		// The deprecated fast_mode column is only a mirror; once the column exists the
		// backfill must never run again, or a user's explicit "follow default" choice
		// would be reverted on every startup.
		sqlite = await databaseBeforeFastModeOverride();
		await runMigrations(sqlite);
		sqlite.run("UPDATE narrators SET fast_mode_override = 'inherit', fast_mode = 1 WHERE id = ?", [
			"narrator-fast",
		]);

		await runMigrations(sqlite);

		expect(overrideOf(sqlite, "narrator-fast")).toBe("inherit");
	});
});

describe("narrator visibility backfill (real migration replay)", () => {
	// folderMillis of 0125_salty_iron_fist, the migration that adds narrators.visibility.
	const NARRATOR_VISIBILITY_WHEN = 1786791964480;

	function visibilityOf(database: Database, narratorId: string): string {
		return (
			database.prepare("SELECT visibility AS v FROM narrators WHERE id = ?").get(narratorId) as {
				v: string;
			}
		).v;
	}

	/**
	 * A database migrated to just before 0125: the access-control columns absent and
	 * legacy narrator rows that nobody owns, exactly as they exist on every install
	 * that predates narrator ACLs.
	 */
	let preAclBytes: Uint8Array | undefined;

	function preAclTemplate(): Uint8Array {
		if (preAclBytes) return preAclBytes;
		const database = new Database(":memory:");
		// Replay the actual prefix, not a latest-schema database with columns removed.
		// Later table rebuilds add real FKs on owner_user_id; stripping that column
		// from today's schema is neither valid SQLite nor the pre-ACL upgrade state.
		const source = new URL("../../drizzle/", import.meta.url);
		const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", source), "utf8")) as {
			version: string;
			dialect: string;
			entries: Array<{ tag: string; when: number }>;
		};
		const targetIndex = journal.entries.findIndex(
			(entry) => entry.when === NARRATOR_VISIBILITY_WHEN,
		);
		expect(targetIndex).toBeGreaterThan(0);
		const prefix = journal.entries.slice(0, targetIndex);
		const folder = mkdtempSync(join(tmpdir(), "narrafork-pre-acl-"));
		try {
			mkdirSync(join(folder, "meta"));
			writeFileSync(
				join(folder, "meta", "_journal.json"),
				JSON.stringify({ ...journal, entries: prefix }),
			);
			for (const entry of prefix) {
				writeFileSync(
					join(folder, `${entry.tag}.sql`),
					readFileSync(new URL(`${entry.tag}.sql`, source)),
				);
			}
			applyPendingMigrationsByHash(database, folder);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
		preAclBytes = database.serialize();
		database.close();
		return preAclBytes;
	}

	async function databaseBeforeNarratorVisibility(): Promise<Database> {
		const database = Database.deserialize(preAclTemplate());
		database.run("INSERT INTO narrators (id, created_at, updated_at) VALUES (?, ?, ?)", [
			"narrator-legacy",
			"now",
			"now",
		]);
		return database;
	}

	let upgradedBytes: Uint8Array | undefined;

	/** The pre-ACL database after the one upgrade run, replayed once and copied per test. */
	async function databaseUpgradedFromPreAcl(): Promise<Database> {
		if (!upgradedBytes) {
			const database = await databaseBeforeNarratorVisibility();
			await runMigrations(database);
			upgradedBytes = database.serialize();
			database.close();
		}
		return Database.deserialize(upgradedBytes);
	}

	test("publishes pre-ACL narrators so an upgrade never hides existing work", async () => {
		sqlite = await databaseUpgradedFromPreAcl();

		expect(visibilityOf(sqlite, "narrator-legacy")).toBe("public");
		expect(
			(
				sqlite.query("PRAGMA foreign_key_list(narrators)").all() as Array<{
					from: string;
					table: string;
					on_delete: string;
				}>
			).some(
				(fk) => fk.from === "owner_user_id" && fk.table === "users" && fk.on_delete === "SET NULL",
			),
		).toBe(true);
	});

	test("leaves the owner null so only admins can re-home a legacy narrator", async () => {
		sqlite = await databaseUpgradedFromPreAcl();

		const row = sqlite
			.prepare("SELECT owner_user_id AS owner FROM narrators WHERE id = ?")
			.get("narrator-legacy") as { owner: string | null };
		expect(row.owner).toBeNull();
	});

	test("does not re-publish a legacy narrator an admin later made private", async () => {
		// The whole reason the backfill is gated on the column's prior absence: a
		// heuristic re-run would keep undoing a deliberate "make this private again".
		sqlite = await databaseUpgradedFromPreAcl();
		sqlite.run("UPDATE narrators SET visibility = 'private' WHERE id = ?", ["narrator-legacy"]);

		await runMigrations(sqlite);

		expect(visibilityOf(sqlite, "narrator-legacy")).toBe("private");
	});

	test("leaves narrators created after the upgrade private by default", async () => {
		sqlite = await databaseUpgradedFromPreAcl();
		sqlite.run("INSERT INTO narrators (id, created_at, updated_at) VALUES (?, ?, ?)", [
			"narrator-new",
			"later",
			"later",
		]);

		await runMigrations(sqlite);

		expect(visibilityOf(sqlite, "narrator-new")).toBe("private");
	});
});

/**
 * Splitting sharing into a read axis and a write axis must not WIDEN who can drive an
 * existing session. Upgrading is not consent.
 *
 * These are regression tests against a backfill that was written, shipped into a review,
 * and reverted: it set `write_audience` to the widest value each row's `visibility`
 * permitted, on the premise that read access had already implied write. It had not —
 * `canWriteNarrator` has only ever consulted ownership, admin and explicit write grants.
 * So the "restoration" would have handed every signed-in user the ability to approve tool
 * calls in the pre-ACL sessions `backfillNarratorVisibility` publishes with a null owner,
 * which on an older instance is usually all of them.
 *
 * The assertions are phrased against `visibility`, because that is the column the
 * reverted logic keyed on: if anything ever derives write from read again, the `public`
 * and `project` cases below are what fail.
 */
describe("narrator write audience is never widened by migrating (real migration replay)", () => {
	// folderMillis of 0138_pale_komodo, the migration that adds narrators.write_audience.
	const WRITE_AUDIENCE_WHEN = 1787393037284;

	function writeAudienceOf(database: Database, narratorId: string): string {
		return (
			database
				.prepare("SELECT write_audience AS w FROM narrators WHERE id = ?")
				.get(narratorId) as { w: string }
		).w;
	}

	/**
	 * A database migrated to just before 0138: `write_audience` absent, with one narrator
	 * per read audience already in place.
	 *
	 * `visibility` is set through the same `runMigrations` path production uses, so these
	 * rows carry legal audiences rather than hand-built states.
	 */
	async function databaseBeforeWriteAudience(): Promise<Database> {
		const database = await migratedDatabase();
		database.run("DROP INDEX IF EXISTS idx_narrators_write_audience");
		database.run("ALTER TABLE narrators DROP COLUMN write_audience");
		database.run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [WRITE_AUDIENCE_WHEN]);
		for (const [id, visibility] of [
			["narrator-public", "public"],
			["narrator-project", "project"],
			["narrator-private", "private"],
		]) {
			database.run(
				"INSERT INTO narrators (id, visibility, created_at, updated_at) VALUES (?, ?, ?, ?)",
				[id, visibility, "now", "now"],
			);
		}
		return database;
	}

	test("a publicly READABLE session does not become publicly drivable", async () => {
		sqlite = await databaseBeforeWriteAudience();

		await runMigrations(sqlite);

		// The escalation the reverted backfill produced. `public` write combined with
		// `resolveProjectGate(null)`'s "no gate here" means every signed-in user could
		// drive these sessions — and pre-ACL rows are exactly the `public` ones.
		expect(writeAudienceOf(sqlite, "narrator-public")).toBe("owner");
	});

	test("a project-visible session does not become project-drivable", async () => {
		sqlite = await databaseBeforeWriteAudience();

		await runMigrations(sqlite);

		// Narrower than the `public` case but still a widening nobody asked for: project
		// members who could only watch would gain the ability to run commands.
		expect(writeAudienceOf(sqlite, "narrator-project")).toBe("owner");
	});

	test("a private session stays owner-only", async () => {
		sqlite = await databaseBeforeWriteAudience();

		await runMigrations(sqlite);

		expect(writeAudienceOf(sqlite, "narrator-private")).toBe("owner");
	});

	test("an explicitly widened session is left alone by later migrations", async () => {
		// The other direction: once an owner deliberately opens a session up, replaying
		// migrations must not pull it back. Nothing should be writing this column during a
		// migration at all, and this is what would catch a "corrective" one.
		sqlite = await databaseBeforeWriteAudience();
		await runMigrations(sqlite);
		sqlite.run("UPDATE narrators SET write_audience = 'public' WHERE id = ?", ["narrator-public"]);

		await runMigrations(sqlite);

		expect(writeAudienceOf(sqlite, "narrator-public")).toBe("public");
	});

	test("narrators created after the upgrade default to owner-only", async () => {
		sqlite = await databaseBeforeWriteAudience();
		await runMigrations(sqlite);
		sqlite.run(
			"INSERT INTO narrators (id, visibility, created_at, updated_at) VALUES (?, ?, ?, ?)",
			["narrator-after", "public", "later", "later"],
		);

		await runMigrations(sqlite);

		// A new public session is a choice about who may WATCH. The service layer decides
		// its write audience at creation; migrations never revisit it.
		expect(writeAudienceOf(sqlite, "narrator-after")).toBe("owner");
	});
});

/**
 * The subagent-root backfill must survive a failed attempt.
 *
 * It is the one backfill that is NOT gated on the column having just been added, and this
 * is why. Migrations commit inside a transaction and are stamped; the backfills run after
 * it and only warn on failure. Under a column-absence gate, one failure — a lock, a
 * timeout on a large `narrators` table — would be permanent, and every affected subagent
 * would stay invisible to the people its parent is shared with, with nothing left to retry
 * it. So the gate is "does any subagent still lack a root", which makes the work
 * self-healing on the next startup and costs one indexed COUNT once it is done.
 *
 * Re-running is safe here precisely because this column records a structural fact nobody
 * can edit (which narrator a subagent belongs to), unlike the `visibility` backfills where
 * a re-run would undo a human decision.
 */
describe("subagent acl root backfill is retried until it succeeds", () => {
	function rootOf(database: Database, id: string): string | null {
		const row = database
			.prepare("SELECT acl_root_narrator_id AS r FROM narrators WHERE id = ?")
			.get(id) as { r: string | null } | undefined;
		return row?.r ?? null;
	}

	function insertNarrator(
		database: Database,
		id: string,
		type: string,
		parent: string | null,
	): void {
		database.run(
			"INSERT INTO narrators (id, type, parent_narrator_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
			[id, type, parent, "now", "now"],
		);
	}

	test("a subagent left unfilled by an earlier run is repaired on a later one", async () => {
		sqlite = await migratedDatabase();
		// The state a crashed or lock-failed backfill leaves behind: the column exists and
		// is stamped, but this row never got its pointer. Under the old column-absence gate
		// nothing would ever look at it again.
		insertNarrator(sqlite, "parent-1", "primary", null);
		insertNarrator(sqlite, "sub-1", "subagent", "parent-1");
		expect(rootOf(sqlite, "sub-1")).toBeNull();

		await runMigrations(sqlite);

		expect(rootOf(sqlite, "sub-1")).toBe("parent-1");
	});

	test("a genuinely unresolvable chain stays null instead of being guessed", async () => {
		sqlite = await migratedDatabase();
		// No parent at all: there is no root to delegate to, and inventing one would be a
		// silent access decision. Null means "undeterminable", which the ACL layer denies.
		insertNarrator(sqlite, "orphan", "subagent", null);

		await runMigrations(sqlite);

		expect(rootOf(sqlite, "orphan")).toBeNull();
	});

	test("a primary narrator is never given a pointer, however often this runs", async () => {
		sqlite = await migratedDatabase();
		insertNarrator(sqlite, "primary-1", "primary", null);
		// A fork has a parent but is an independent session; pointing it at its origin
		// would put its sharing permanently under someone else's control.
		insertNarrator(sqlite, "fork-1", "primary", "primary-1");

		await runMigrations(sqlite);
		await runMigrations(sqlite);

		expect(rootOf(sqlite, "primary-1")).toBeNull();
		expect(rootOf(sqlite, "fork-1")).toBeNull();
	});

	test("an already-filled pointer is not rewritten by a later run", async () => {
		sqlite = await migratedDatabase();
		insertNarrator(sqlite, "parent-2", "primary", null);
		insertNarrator(sqlite, "sub-2", "subagent", "parent-2");
		await runMigrations(sqlite);
		expect(rootOf(sqlite, "sub-2")).toBe("parent-2");

		await runMigrations(sqlite);

		expect(rootOf(sqlite, "sub-2")).toBe("parent-2");
	});
});

/**
 * A machine that developed NarraFork from source and then upgraded to a release binary carries
 * a database whose schema already advanced past migrations whose hashes were never recorded
 * (locally generated migrations hash differently from the released SQL files). Replaying such a
 * migration re-runs its `DROP INDEX` / `DROP COLUMN` against a target the earlier local run
 * already removed. That used to abort startup with `no such index: ...`.
 */
describe("already-satisfied drop tolerance (source-built upgrade holes)", () => {
	const tempFolders: string[] = [];

	afterEach(() => {
		for (const folder of tempFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
	});

	/**
	 * The real journal up to, not including, the chapter retirement.
	 *
	 * Replaying historical DDL is only meaningful against a schema of its own era: the
	 * statements before the retirement name chapter tables and columns that no longer
	 * exist after it. A real hole is healed in journal order, before the retirement
	 * migration itself runs, so these cases replay the pre-retirement journal and then
	 * upgrade across the retirement.
	 */
	function preRetirementJournal(): string {
		const source = join(import.meta.dir, "../../drizzle");
		const journal = JSON.parse(readFileSync(join(source, "meta/_journal.json"), "utf8")) as {
			entries: Array<{ tag: string }>;
		};
		const cut = journal.entries.findIndex((entry) => entry.tag === "0218_retire_narrative_line");
		expect(cut).toBeGreaterThan(0);
		const root = mkdtempSync(join(tmpdir(), "narrafork-pre-retirement-"));
		tempFolders.push(root);
		mkdirSync(join(root, "meta"));
		const prefix = journal.entries.slice(0, cut);
		writeFileSync(
			join(root, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries: prefix }),
		);
		for (const entry of prefix)
			writeFileSync(join(root, `${entry.tag}.sql`), readFileSync(join(source, `${entry.tag}.sql`)));
		return root;
	}

	function migrationsFolderWith(
		tag: string,
		statements: readonly string[],
		laterStatements: readonly string[] = [],
		finalStatements: readonly string[] = [],
	): string {
		const root = mkdtempSync(join(tmpdir(), "narrafork-drop-tolerance-"));
		tempFolders.push(root);
		const folder = join(root, "drizzle");
		mkdirSync(join(folder, "meta"), { recursive: true });
		writeFileSync(
			join(folder, "meta", "_journal.json"),
			JSON.stringify({
				version: "7",
				dialect: "sqlite",
				entries: [
					{ idx: 0, version: "6", when: 1_700_000_000_000, tag, breakpoints: true },
					...(laterStatements.length
						? [
								{
									idx: 1,
									version: "6",
									when: 1_700_000_000_001,
									tag: `${tag}_retirement`,
									breakpoints: true,
								},
							]
						: []),
					...(finalStatements.length
						? [
								{
									idx: 2,
									version: "6",
									when: 1_700_000_000_002,
									tag: `${tag}_suffix`,
									breakpoints: true,
								},
							]
						: []),
				],
			}),
		);
		writeFileSync(join(folder, `${tag}.sql`), statements.join("\n--> statement-breakpoint\n"));
		if (laterStatements.length) {
			writeFileSync(
				join(folder, `${tag}_retirement.sql`),
				laterStatements.join("\n--> statement-breakpoint\n"),
			);
		}
		if (finalStatements.length) {
			writeFileSync(
				join(folder, `${tag}_suffix.sql`),
				finalStatements.join("\n--> statement-breakpoint\n"),
			);
		}
		return folder;
	}

	function stampedHashes(database: Database): number {
		return (
			database.prepare("SELECT COUNT(*) AS count FROM __drizzle_migrations").get() as {
				count: number;
			}
		).count;
	}

	function columnNames(database: Database, table: string): string[] {
		return (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
			(row) => row.name,
		);
	}

	describe("0207 legacy request storage retirement", () => {
		const tag = "0207_drop_legacy_request_dumps";
		const officialSql = readFileSync(join(import.meta.dir, `../../drizzle/${tag}.sql`), "utf8");
		const normalize = (statement: string) =>
			statement.replace(/\r\n/g, "\n").trim().replace(/;$/, "").trimEnd();
		const officialStatements = officialSql.split("--> statement-breakpoint").map(normalize);
		const receipt = `narrafork:0207-logical-retirement:v1:${createHash("sha256")
			.update(officialStatements.join("\n"))
			.digest("hex")}`;
		const retainedRows = [
			{ id: "request-1", narrator_id: "narrator-1", model: "model-a", input_tokens: 11 },
			{ id: "request-2", narrator_id: "narrator-1", model: "model-b", input_tokens: 22 },
		];

		function createLegacyRequestDatabase(populated = true): Database {
			const database = new Database(":memory:");
			database.run("PRAGMA foreign_keys=ON");
			database.run("CREATE TABLE narrators (id text PRIMARY KEY)");
			database.run("INSERT INTO narrators VALUES ('narrator-1')");
			database.run(`CREATE TABLE api_requests (
				id text PRIMARY KEY, narrator_id text REFERENCES narrators(id), model text,
				input_tokens integer, token_accounting_version integer,
				token_accounting_review_version integer, raw_dump_json text
			)`);
			database.run("CREATE INDEX idx_api_requests_narrator ON api_requests(narrator_id)");
			database.run(`CREATE INDEX idx_api_requests_token_repair_pending
				ON api_requests(token_accounting_version)`);
			database.run(`CREATE INDEX idx_api_requests_token_repair_reviewed
				ON api_requests(token_accounting_review_version)`);
			database.run("CREATE TABLE usage_token_repair_jobs (id text PRIMARY KEY)");
			database.run("CREATE TABLE usage_token_repair_candidates (id text PRIMARY KEY)");
			database.run(`CREATE TABLE request_links (
				id text PRIMARY KEY, request_id text REFERENCES api_requests(id), metadata text
			)`);
			if (populated) {
				database.run("INSERT INTO usage_token_repair_jobs VALUES ('job-1')");
				database.run("INSERT INTO usage_token_repair_candidates VALUES ('candidate-1')");
				for (const row of retainedRows) {
					database.run("INSERT INTO api_requests VALUES (?, ?, ?, ?, ?, ?, ?)", [
						row.id,
						row.narrator_id,
						row.model,
						row.input_tokens,
						3,
						4,
						JSON.stringify({ request: row.id, payload: "private retained fixture" }),
					]);
				}
				database.run("INSERT INTO request_links VALUES ('link-1', 'request-1', 'keep-link')");
			}
			return database;
		}

		function expectRetainedData(database: Database): void {
			expect(
				database
					.prepare("SELECT id, narrator_id, model, input_tokens FROM api_requests ORDER BY id")
					.all(),
			).toEqual(retainedRows);
			expect(database.prepare("SELECT * FROM narrators").all()).toEqual([{ id: "narrator-1" }]);
			expect(database.prepare("SELECT * FROM request_links").all()).toEqual([
				{ id: "link-1", request_id: "request-1", metadata: "keep-link" },
			]);
			expect(indexExists(database, "idx_api_requests_narrator")).toBe(true);
			expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
			expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
		}

		function expectLegacyColumnsRemoved(database: Database): void {
			expect(columnNames(database, "api_requests")).toEqual([
				"id",
				"narrator_id",
				"model",
				"input_tokens",
			]);
			expect(indexExists(database, "idx_api_requests_token_repair_pending")).toBe(false);
			expect(indexExists(database, "idx_api_requests_token_repair_reviewed")).toBe(false);
		}

		function migrationCalls(calls: [string, ...unknown[]][]): string[] {
			return calls
				.map(([statement]) => normalize(statement))
				.filter((statement) => /^(?:DROP |ALTER TABLE |PRAGMA foreign_keys=)/.test(statement));
		}

		for (const [variant, sql] of [
			["LF", officialSql.replace(/\r\n/g, "\n")],
			["CRLF", officialSql.replace(/\r?\n/g, "\r\n")],
			[
				"whitespace and optional semicolons",
				officialStatements
					.map((statement) => ` \n${statement}\n `)
					.join("--> statement-breakpoint"),
			],
		]) {
			test(`retains dumps with a distinct ${variant} compatibility receipt`, () => {
				sqlite = createLegacyRequestDatabase();
				const folder = migrationsFolderWith(tag, [sql]);
				const originalRows = sqlite.prepare("SELECT * FROM api_requests ORDER BY id").all();
				const originalSchema = sqlite
					.prepare("SELECT name, sql FROM sqlite_master ORDER BY name")
					.all()
					.filter(
						(row) =>
							!/^(?:sqlite_autoindex_)?(?:usage_token_repair_|idx_api_requests_token_repair_)/.test(
								(row as { name: string }).name,
							),
					);
				const run = spyOn(sqlite, "run");
				try {
					applyPendingMigrationsByHash(sqlite, folder);
					// The cheap table/index drops run now; only the column rewrites wait.
					expect(migrationCalls(run.mock.calls)).toEqual(officialStatements.slice(1, 5));
					expect(sqlite.prepare("SELECT * FROM api_requests ORDER BY id").all()).toEqual(
						originalRows,
					);
					expect(
						sqlite
							.prepare(
								"SELECT name, sql FROM sqlite_master WHERE tbl_name != '__drizzle_migrations' ORDER BY name",
							)
							.all(),
					).toEqual(originalSchema);
					expect(sqlite.prepare("SELECT hash, created_at FROM __drizzle_migrations").all()).toEqual(
						[{ hash: receipt, created_at: 1_700_000_000_000 }],
					);
					expectRetainedData(sqlite);
					// A different line-ending build recognizes the same receipt without probing rows.
					writeFileSync(join(folder, `${tag}.sql`), officialSql.replace(/\r?\n/g, "\r\n"));
					run.mockClear();
					const prepare = spyOn(sqlite, "prepare");
					try {
						applyPendingMigrationsByHash(sqlite, folder);
						expect(migrationCalls(run.mock.calls)).toEqual([]);
						expect(
							prepare.mock.calls.some(([statement]) =>
								/FROM "(?:api_requests|usage_token_repair_)/.test(statement),
							),
						).toBe(false);
						expect(stampedHashes(sqlite)).toBe(1);
					} finally {
						prepare.mockRestore();
					}
				} finally {
					run.mockRestore();
				}
			});
		}

		test("empty tables run the original physical migration and record only its original hash", () => {
			sqlite = createLegacyRequestDatabase(false);
			const folder = migrationsFolderWith(tag, [officialSql]);
			const run = spyOn(sqlite, "run");
			try {
				applyPendingMigrationsByHash(sqlite, folder);
				expect(migrationCalls(run.mock.calls)).toEqual(officialStatements);
				expectLegacyColumnsRemoved(sqlite);
				expect(sqlite.prepare("SELECT hash FROM __drizzle_migrations").all()).toEqual([
					{ hash: createHash("sha256").update(officialSql).digest("hex") },
				]);
				applyPendingMigrationsByHash(sqlite, folder);
				expect(stampedHashes(sqlite)).toBe(1);
			} finally {
				run.mockRestore();
			}
		});

		for (const table of [
			"api_requests",
			"usage_token_repair_jobs",
			"usage_token_repair_candidates",
		]) {
			test(`runs the full migration when only ${table} has a row without a dump`, () => {
				sqlite = createLegacyRequestDatabase(false);
				sqlite.run(`INSERT INTO ${table} (id) VALUES ('retained')`);
				applyPendingMigrationsByHash(sqlite, migrationsFolderWith(tag, [officialSql]));
				expectLegacyColumnsRemoved(sqlite);
				expect(sqlite.prepare("SELECT hash FROM __drizzle_migrations").get()).toEqual({
					hash: createHash("sha256").update(officialSql).digest("hex"),
				});
			});
		}

		test("defers only the column drops while a dump is retained", () => {
			sqlite = createLegacyRequestDatabase(false);
			sqlite.run("INSERT INTO api_requests (id, raw_dump_json) VALUES ('retained', 'dump')");
			applyPendingMigrationsByHash(sqlite, migrationsFolderWith(tag, [officialSql]));
			expect(columnNames(sqlite, "api_requests")).toContain("raw_dump_json");
			expect(indexExists(sqlite, "idx_api_requests_token_repair_pending")).toBe(false);
			expect(indexExists(sqlite, "idx_api_requests_token_repair_reviewed")).toBe(false);
			expect(
				sqlite
					.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'usage_token_repair_*'")
					.all(),
			).toEqual([]);
			expect(sqlite.prepare("SELECT hash FROM __drizzle_migrations").get()).toEqual({
				hash: receipt,
			});
		});

		test("a later startup finishes the deferred column drops once dumps are cleared", () => {
			sqlite = createLegacyRequestDatabase();
			const folder = migrationsFolderWith(tag, [officialSql]);
			applyPendingMigrationsByHash(sqlite, folder);
			// Still retained: nothing to finish, and nothing is rewritten.
			expect(completeDeferredLegacyRequestRetirement(sqlite)).toBe(false);
			expect(columnNames(sqlite, "api_requests")).toContain("raw_dump_json");
			let cursor = 0;
			for (;;) {
				const batch = clearLegacyRequestDumpBatch(sqlite, cursor, 1);
				if (!batch) break;
				expect(batch.cleared).toBe(1);
				cursor = batch.lastRowid;
			}
			expect(completeDeferredLegacyRequestRetirement(sqlite)).toBe(true);
			expectLegacyColumnsRemoved(sqlite);
			expectRetainedData(sqlite);
			// Idempotent: nothing left to do on the next start, and the receipt still counts.
			expect(completeDeferredLegacyRequestRetirement(sqlite)).toBe(false);
			applyPendingMigrationsByHash(sqlite, folder);
			expect(stampedHashes(sqlite)).toBe(1);
		});

		test("rolls back the compatibility receipt when a later migration fails", () => {
			sqlite = createLegacyRequestDatabase();
			sqlite.run("CREATE TABLE __drizzle_migrations (hash text NOT NULL, created_at numeric)");
			sqlite.run("INSERT INTO __drizzle_migrations VALUES ('previous-hash', 1)");
			const originalRows = sqlite.prepare("SELECT * FROM api_requests ORDER BY id").all();
			const folder = migrationsFolderWith(
				tag,
				[officialSql],
				["INSERT INTO missing_after_0207 VALUES ('fail');"],
			);
			expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
				/no such table.*missing_after_0207/i,
			);
			expect(sqlite.prepare("SELECT * FROM api_requests ORDER BY id").all()).toEqual(originalRows);
			expect(sqlite.prepare("SELECT hash FROM __drizzle_migrations").all()).toEqual([
				{ hash: "previous-hash" },
			]);
			expectRetainedData(sqlite);
		});

		for (const [variant, sql] of [
			["an added statement", `${officialSql}\n--> statement-breakpoint\nSELECT 1;`],
			[
				"a changed statement",
				officialSql.replace(
					"DROP TABLE `usage_token_repair_jobs`",
					"DROP TABLE IF EXISTS `usage_token_repair_jobs`",
				),
			],
		]) {
			test(`does not defer a same-name program with ${variant}, even with a known receipt`, () => {
				sqlite = createLegacyRequestDatabase();
				sqlite.run("CREATE TABLE __drizzle_migrations (hash text NOT NULL, created_at numeric)");
				sqlite.run("INSERT INTO __drizzle_migrations VALUES (?, 0)", [receipt]);
				applyPendingMigrationsByHash(sqlite, migrationsFolderWith(tag, [sql]));
				expectLegacyColumnsRemoved(sqlite);
				expectRetainedData(sqlite);
				expect(stampedHashes(sqlite)).toBe(2);
			});
		}

		test("does not treat an unknown receipt version as installed", () => {
			sqlite = createLegacyRequestDatabase();
			sqlite.run("CREATE TABLE __drizzle_migrations (hash text NOT NULL, created_at numeric)");
			sqlite.run("INSERT INTO __drizzle_migrations VALUES (?, 0)", [
				receipt.replace(":v1:", ":v2:"),
			]);
			applyPendingMigrationsByHash(sqlite, migrationsFolderWith(tag, [officialSql]));
			expect(stampedHashes(sqlite)).toBe(2);
			expect(
				sqlite.prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?").get(receipt),
			).toEqual({ hash: receipt });
		});

		test("already physically migrated databases remain unchanged", () => {
			sqlite = createLegacyRequestDatabase(false);
			const folder = migrationsFolderWith(tag, [officialSql]);
			applyPendingMigrationsByHash(sqlite, folder);
			sqlite.run("INSERT INTO api_requests (id, model) VALUES ('new', 'new-model')");
			applyPendingMigrationsByHash(sqlite, folder);
			expectLegacyColumnsRemoved(sqlite);
			expect(sqlite.prepare("SELECT id, model FROM api_requests").all()).toEqual([
				{ id: "new", model: "new-model" },
			]);
			expect(stampedHashes(sqlite)).toBe(1);
		});

		test("a logical receipt participates in the high-water mark without rerunning earlier rebuilds", () => {
			sqlite = createLegacyRequestDatabase();
			const folder = migrationsFolderWith(
				"earlier",
				["DROP TABLE api_requests;", "CREATE TABLE api_requests (id text);"],
				[officialSql],
			);
			sqlite.run("CREATE TABLE __drizzle_migrations (hash text NOT NULL, created_at numeric)");
			sqlite.run("INSERT INTO __drizzle_migrations VALUES (?, 1700000000001)", [receipt]);
			applyPendingMigrationsByHash(sqlite, folder);
			expectRetainedData(sqlite);
			expect(stampedHashes(sqlite)).toBe(2);
		});

		test("historical holes record logical retirement instead of falsely stamping physical drops", () => {
			sqlite = createLegacyRequestDatabase();
			const folder = migrationsFolderWith(tag, [officialSql], ["SELECT 1;"]);
			const later = readMigrationFiles({ migrationsFolder: folder })[1];
			sqlite.run("CREATE TABLE __drizzle_migrations (hash text NOT NULL, created_at numeric)");
			sqlite.run("INSERT INTO __drizzle_migrations VALUES (?, ?)", [
				later.hash,
				later.folderMillis,
			]);
			applyPendingMigrationsByHash(sqlite, folder);
			expect(
				sqlite.prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?").get(receipt),
			).toEqual({ hash: receipt });
			expectRetainedData(sqlite);
		});

		test("an empty historical hole runs physical drops instead of falsely stamping them", () => {
			sqlite = createLegacyRequestDatabase(false);
			const folder = migrationsFolderWith(tag, [officialSql], ["SELECT 1;"]);
			const [official, later] = readMigrationFiles({ migrationsFolder: folder });
			sqlite.run("CREATE TABLE __drizzle_migrations (hash text NOT NULL, created_at numeric)");
			sqlite.run("INSERT INTO __drizzle_migrations VALUES (?, ?)", [
				later.hash,
				later.folderMillis,
			]);
			applyPendingMigrationsByHash(sqlite, folder);
			expectLegacyColumnsRemoved(sqlite);
			expect(
				sqlite
					.prepare(
						"SELECT name FROM sqlite_master WHERE name IN ('usage_token_repair_jobs', 'usage_token_repair_candidates')",
					)
					.all(),
			).toEqual([]);
			expect(
				sqlite.prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?").get(official.hash),
			).toEqual({ hash: official.hash });
			expect(
				sqlite.prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?").get(receipt),
			).toBeNull();
		});

		test("runs the physical migration when raw_dump_json was already removed", () => {
			sqlite = createLegacyRequestDatabase();
			sqlite.run("ALTER TABLE api_requests DROP COLUMN raw_dump_json");
			applyPendingMigrationsByHash(sqlite, migrationsFolderWith(tag, [officialSql]));
			expectLegacyColumnsRemoved(sqlite);
			expectRetainedData(sqlite);
			expect(sqlite.prepare("SELECT hash FROM __drizzle_migrations").get()).toEqual({
				hash: createHash("sha256").update(officialSql).digest("hex"),
			});
		});

		test("logs data retention and pending commit without payloads or SQL", () => {
			sqlite = createLegacyRequestDatabase();
			const folder = migrationsFolderWith(
				tag,
				[officialSql],
				["INSERT INTO missing_after_0207 VALUES ('private-literal');"],
			);
			const info = spyOn(logger, "info").mockImplementation(() => {});
			const debug = spyOn(logger, "debug").mockImplementation(() => {});
			const error = spyOn(logger, "error").mockImplementation(() => {});
			try {
				expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
					/no such table.*missing_after_0207/i,
				);
				expect(info).toHaveBeenCalledWith(
					"Legacy request storage logically retired; physical cleanup deferred",
					{
						folderMillis: 1_700_000_000_000,
						receiptVersion: 1,
						dataRetained: true,
						awaitingBatchCommit: true,
					},
				);
				expect(error).toHaveBeenCalledWith("SQLite migration batch failed; rolled back", {
					migrationIndex: 1,
					folderMillis: 1_700_000_000_001,
					executionStatementIndex: 0,
				});
				const logs = JSON.stringify([...info.mock.calls, ...debug.mock.calls, ...error.mock.calls]);
				for (const secret of [
					"private-literal",
					"private retained fixture",
					"ALTER TABLE",
					"INSERT INTO",
				])
					expect(logs).not.toContain(secret);
				expect(
					info.mock.calls.some(([message]) => message === "Applied pending migrations by hash"),
				).toBe(false);
				expect(stampedHashes(sqlite)).toBe(0);
			} finally {
				error.mockRestore();
				debug.mockRestore();
				info.mockRestore();
			}
		});
	});

	const officialModelHistoryStatements = readFileSync(
		join(import.meta.dir, "../../drizzle/0196_narrator_model_history_revision.sql"),
		"utf8",
	).split("--> statement-breakpoint");
	const proofProbeStatements = [
		"INSERT INTO missing_model_history_replay_table (id) VALUES ('must-not-run');",
		"DROP TABLE model_history_probe;",
	];
	function normalizedTriggerSql(database: Database): Array<{ name: string; sql: string }> {
		return (
			database
				.prepare(
					"SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name GLOB 'model_history_v1_*' ORDER BY name LIMIT 12",
				)
				.all() as Array<{ name: string; sql: string }>
		).map(({ name, sql }) => ({ name, sql: sql.trim().replace(/;$/, "").trimEnd() }));
	}
	/** Every model-history trigger, any contract version (a fully migrated database is v3). */
	function installedTriggerSql(database: Database): Array<{ name: string; sql: string }> {
		return (
			database
				.prepare(
					"SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name GLOB 'model_history_v*' ORDER BY name LIMIT 32",
				)
				.all() as Array<{ name: string; sql: string }>
		).map(({ name, sql }) => ({ name, sql: sql.trim().replace(/;$/, "").trimEnd() }));
	}
	const contractCanonicalTriggers = (rendered: string) =>
		rendered
			.split("--> statement-breakpoint")
			.filter((statement) => statement.trim().startsWith("CREATE TRIGGER"))
			.map((statement) => {
				const match = /^CREATE TRIGGER (\w+)/.exec(statement.trim());
				if (!match) throw new Error("Invalid canonical SQLite trigger in migration fixture");
				return { name: match[1], sql: statement.trim().replace(/;$/, "").trimEnd() };
			})
			.sort((a, b) => a.name.localeCompare(b.name));
	const currentCanonicalTriggers = contractCanonicalTriggers(
		renderModelHistoryRevisionSql("sqlite"),
	);
	/** What a database held between the state-write (v3) and tombstone (v4) migrations. */
	const v3CanonicalTriggers = contractCanonicalTriggers(renderModelHistoryRevisionSqlV3("sqlite"));
	const canonicalTriggers = renderModelHistoryRevisionSqlV1("sqlite")
		.split("--> statement-breakpoint")
		.filter((statement) => statement.trim().startsWith("CREATE TRIGGER"))
		.map((statement) => {
			const match = /^CREATE TRIGGER (\w+)/.exec(statement.trim());
			if (!match) throw new Error("Invalid canonical SQLite trigger in migration fixture");
			return {
				name: match[1],
				sql: statement.trim().replace(/;$/, "").trimEnd(),
			};
		})
		.sort((a, b) => a.name.localeCompare(b.name));

	function createInstalledModelHistoryDatabase(
		statements: readonly string[] = officialModelHistoryStatements,
	): Database {
		const database = new Database(":memory:");
		database.run("PRAGMA foreign_keys=ON");
		database.run("CREATE TABLE narrators (id text PRIMARY KEY, title text, context_summary text)");
		database.run("CREATE TABLE users (id text PRIMARY KEY, username text)");
		database.run(`CREATE TABLE narrator_messages (id text PRIMARY KEY, narrator_id text,
		 sdk_message_uuid text, parent_tool_use_id text, role text, content_json text, content_text text,
		 created_by text, origin text, origin_label text)`);
		database.run(`CREATE TABLE narrator_tool_calls (id text PRIMARY KEY, message_id text,
		 narrator_id text, tool_use_id text, tool_name text, input_json text, output_json text, status text,
		 execution_attempt integer, created_at text)`);
		database.run(`CREATE TABLE narrator_message_refs (id text PRIMARY KEY, narrator_id text,
		 message_id text, seq integer, is_compact integer, segment_compact_id text)`);
		for (const statement of statements) database.run(statement);
		database.run("CREATE TABLE model_history_probe (id text PRIMARY KEY, payload text)");
		database.run("INSERT INTO model_history_probe VALUES ('kept', 'original')");
		return database;
	}

	// folderMillis of 0103_redundant_valkyrie — the migration from the reported incident: it
	// drops idx_blacklist_cmds_narrator_pattern and replaces it with two partial indexes.
	const BLACKLIST_PARTIAL_INDEX_WHEN = 1785508212529;

	test("heals the reported incident: replaying 0103 when its dropped index is already gone", async () => {
		sqlite = await migratedDatabase();

		// The dev machine's state: schema fully advanced, but 0103's hash absent.
		sqlite.run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [
			BLACKLIST_PARTIAL_INDEX_WHEN,
		]);

		await runMigrations(sqlite);

		// The replacement partial indexes survive; the legacy index stays gone.
		const indexes = (
			sqlite
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='narrator_blacklist_cmds' AND name NOT LIKE 'sqlite_%' ORDER BY name",
				)
				.all() as Array<{ name: string }>
		).map((row) => row.name);
		expect(indexes).toEqual([
			"idx_blacklist_cmds_narrator",
			"idx_blacklist_cmds_narrator_pattern_scoped",
			"idx_blacklist_cmds_narrator_pattern_unscoped",
		]);
	});

	test("replays the entire journal against an already-final schema without failing", async () => {
		const folder = preRetirementJournal();
		sqlite = new Database(":memory:");
		// Apple's SQLite defaults this to ON; assert the replay restores it, not a platform default.
		const legacyAlterTableBefore = sqlite.prepare("PRAGMA legacy_alter_table").get();
		applyPendingMigrationsByHash(sqlite, folder);
		sqlite.run("PRAGMA foreign_keys=ON");

		sqlite.run(
			"INSERT INTO narrators (id,title,created_at,updated_at) VALUES ('preserved','keep-title','now','now'),('holder','fork','now','now')",
		);
		sqlite.run(
			`INSERT INTO narrator_messages (id,narrator_id,sdk_message_uuid,role,content_json,content_text,created_at)
			 VALUES ('kept-message','preserved','kept-uuid','assistant','[{"type":"text","text":"body"}]','body','now')`,
		);
		sqlite.run(
			`INSERT INTO narrator_tool_calls (id,narrator_id,message_id,tool_use_id,tool_name,input_json,output_json,status,execution_attempt,created_at)
			 VALUES ('kept-tool','preserved','kept-message','kept-use','Read','{}','"tool-result"','success',2,'now')`,
		);
		sqlite.run(
			`INSERT INTO narrator_message_refs (id,narrator_id,message_id,seq)
			 VALUES ('kept-owner-ref','preserved','kept-message',0),('kept-holder-ref','holder','kept-message',0)`,
		);
		// 0003 can resurrect an unrelated retired nullable tool column, and a later migration
		// may add a message column. Compare every pre-existing field, not a stronger claim
		// that old replay or the upgrade adds no columns.
		const db = sqlite;
		const projection = (table: string) =>
			columnNames(db, table)
				.map((column) => `"${column}"`)
				.join(", ");
		// A call's result, wherever the schema at hand keeps it: the ledger column before it
		// moved, the side table after the upgrade that drops the column.
		const toolColumns = columnNames(db, "narrator_tool_calls").filter(
			(column) => column !== "output_json",
		);
		const toolProjection = () => {
			const legacy = columnNames(db, "narrator_tool_calls").includes("output_json");
			const side = db
				.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='narrator_tool_outputs'")
				.get();
			const sideResult =
				"(SELECT o.output_json FROM narrator_tool_outputs o WHERE o.tool_call_id = narrator_tool_calls.id)";
			const result =
				legacy && side
					? `COALESCE(${sideResult}, output_json)`
					: legacy
						? "output_json"
						: sideResult;
			return [...toolColumns.map((column) => `"${column}"`), `${result} AS output_json`].join(", ");
		};
		const messageProjection = projection("narrator_messages");
		const stableHistory = () => ({
			narrators: sqlite
				?.prepare(`SELECT id, title, ${revisionAsSeen(db)} FROM narrators ORDER BY id`)
				.all(),
			messages: sqlite
				?.prepare(`SELECT ${messageProjection} FROM narrator_messages ORDER BY id`)
				.all(),
			tools: sqlite
				?.prepare(`SELECT ${toolProjection()} FROM narrator_tool_calls ORDER BY id`)
				.all(),
			refs: sqlite?.prepare("SELECT * FROM narrator_message_refs ORDER BY id").all(),
		});
		const historyBefore = stableHistory();
		for (const [table, revision] of [
			["narrators", "model_history_revision"],
			["narrator_messages", "body_revision"],
			["narrator_tool_calls", "model_revision"],
		]) {
			expect(
				sqlite.prepare(`SELECT 1 FROM ${table} WHERE ${revision} > 0 LIMIT 1`).get(),
			).toBeTruthy();
		}
		const foreignKeys = (table: string) =>
			sqlite
				?.prepare(
					'SELECT "table", "from", "to", on_update, on_delete, match, seq FROM pragma_foreign_key_list(?)',
				)
				.all(table) ?? [];
		const foreignKeysBefore = new Map(
			["narrators", "narrator_messages", "narrator_tool_calls", "narrator_message_refs"].map(
				(table) => [table, foreignKeys(table)],
			),
		);
		expect(installedTriggerSql(sqlite)).toEqual(v3CanonicalTriggers);
		// Worst case for a source-built machine: not a single recorded hash matches the
		// released files, so every migration is replayed against its own end state.
		sqlite.run("DELETE FROM __drizzle_migrations");

		applyPendingMigrationsByHash(sqlite, folder);

		const realHashes = readMigrationFiles({ migrationsFolder: folder }).map(({ hash }) => ({
			hash,
		}));
		expect(sqlite.prepare("SELECT hash FROM __drizzle_migrations ORDER BY rowid").all()).toEqual(
			realHashes,
		);
		expect(stableHistory()).toEqual(historyBefore);
		expect(installedTriggerSql(sqlite)).toEqual(v3CanonicalTriggers);
		for (const [table, constraints] of foreignKeysBefore) {
			expect(foreignKeys(table)).toEqual(expect.arrayContaining(constraints));
		}
		expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(sqlite.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
		expect(sqlite.prepare("PRAGMA legacy_alter_table").get()).toEqual(legacyAlterTableBefore);
		const changesBefore = sqlite.prepare("SELECT total_changes() AS changes").get();
		applyPendingMigrationsByHash(sqlite, folder);
		expect(sqlite.prepare("SELECT total_changes() AS changes").get()).toEqual(changesBefore);
		expect(sqlite.prepare("SELECT hash FROM __drizzle_migrations ORDER BY rowid").all()).toEqual(
			realHashes,
		);
		expect(stableHistory()).toEqual(historyBefore);
		expect(columnNames(sqlite, "narrators")).not.toContain("prune_boundary_message_id");
		expect(
			sqlite
				.prepare("SELECT name FROM sqlite_master WHERE name='idx_narrators_prune_boundary_message'")
				.get(),
		).toBeNull();
		expect(
			sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='narrators'").get(),
		).toBeTruthy();

		// Then the upgrade across the retirement leaves the healed history untouched.
		applyPendingMigrationsByHash(sqlite, join(import.meta.dir, "../../drizzle"));
		expect(stableHistory()).toEqual(historyBefore);
		expect(installedTriggerSql(sqlite)).toEqual(currentCanonicalTriggers);
		expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	test("an upgrade through a rebuilt trigger table keeps the installed contract provable", () => {
		// Replay the real journal up to the first versioned reinstall (a rebuild of `narrators`),
		// as a released database would hold it, then upgrade across it.
		const source = join(import.meta.dir, "../../drizzle");
		const journal = JSON.parse(readFileSync(join(source, "meta/_journal.json"), "utf8")) as {
			entries: Array<{ tag: string }>;
		};
		const reinstall = `${renderModelHistoryReinstallSqlV3("sqlite").before}\n--> statement-breakpoint\n`;
		const rebuildIndex = journal.entries.findIndex((entry) =>
			readFileSync(join(source, `${entry.tag}.sql`), "utf8").startsWith(reinstall),
		);
		expect(rebuildIndex).toBeGreaterThan(0);
		const root = mkdtempSync(join(tmpdir(), "narrafork-pre-reinstall-"));
		tempFolders.push(root);
		mkdirSync(join(root, "meta"));
		const prefix = journal.entries.slice(0, rebuildIndex);
		writeFileSync(
			join(root, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries: prefix }),
		);
		for (const entry of prefix)
			writeFileSync(join(root, `${entry.tag}.sql`), readFileSync(join(source, `${entry.tag}.sql`)));
		sqlite = new Database(":memory:");
		applyPendingMigrationsByHash(sqlite, root);
		sqlite.run("PRAGMA foreign_keys=ON");
		sqlite.run(
			"INSERT INTO narrators (id,title,created_at,updated_at) VALUES ('owner','kept','now','now'),('holder','fork','now','now')",
		);
		sqlite.run(
			`INSERT INTO narrator_messages (id,narrator_id,role,content_json,content_text,created_at)
			 VALUES ('message','owner','assistant','[{"type":"text","text":"body"}]','body','now')`,
		);
		sqlite.run(
			`INSERT INTO narrator_tool_calls (id,narrator_id,message_id,tool_use_id,tool_name,input_json,output_json,status,created_at)
			 VALUES ('tool','owner','message','use','Read','{}','"result"','success','now')`,
		);
		sqlite.run(
			`INSERT INTO narrator_message_refs (id,narrator_id,message_id,seq)
			 VALUES ('own','owner','message',0),('held','holder','message',0)`,
		);
		const history = () => ({
			narrators: sqlite
				?.prepare(
					`SELECT id, title, ${revisionAsSeen(sqlite as Database)} FROM narrators ORDER BY id`,
				)
				.all(),
			messages: sqlite?.prepare("SELECT id, body_revision FROM narrator_messages").all(),
			tools: sqlite?.prepare("SELECT id, model_revision FROM narrator_tool_calls").all(),
			refs: sqlite?.prepare("SELECT id, narrator_id, message_id FROM narrator_message_refs").all(),
		});
		const before = history();
		expect(installedTriggerSql(sqlite)).toEqual(v3CanonicalTriggers);

		applyPendingMigrationsByHash(sqlite, source);

		// No FK action, cascade or revision bump touched history across the rebuild.
		expect(history()).toEqual(before);
		expect(installedTriggerSql(sqlite)).toEqual(currentCanonicalTriggers);
		expect(readSqliteModelHistorySignature(sqlite, "owner").trusted).toBe(true);
		expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		// The migrator's catalog proof still recognizes the installed contract: the private
		// official migration is stamped, so the preceding probe migration never runs.
		sqlite.run("CREATE TABLE model_history_probe (id text PRIMARY KEY, payload text)");
		sqlite.run("INSERT INTO model_history_probe VALUES ('kept', 'original')");
		const hashes = stampedHashes(sqlite);
		applyPendingMigrationsByHash(
			sqlite,
			migrationsFolderWith(
				"0000_private_model_history_proof",
				proofProbeStatements,
				officialModelHistoryStatements.map(
					(statement) => `\n${statement.trim().replace(/;$/, "")}\n`,
				),
			),
		);
		expect(stampedHashes(sqlite)).toBe(hashes + 2);
		expect(sqlite.prepare("SELECT * FROM model_history_probe").all()).toEqual([
			{ id: "kept", payload: "original" },
		]);
		expect(installedTriggerSql(sqlite)).toEqual(currentCanonicalTriggers);
	});

	test("proves canonical SQL under a private journal tag and leaves unrelated triggers alone", () => {
		sqlite = createInstalledModelHistoryDatabase();
		sqlite.run(
			"CREATE TRIGGER unrelated_business_trigger AFTER UPDATE ON users BEGIN SELECT 1; END;",
		);
		const folder = migrationsFolderWith(
			"0000_private_model_history_proof",
			proofProbeStatements,
			officialModelHistoryStatements.map(
				(statement) => `\n${statement.trim().replace(/;$/, "")}\n`,
			),
		);
		applyPendingMigrationsByHash(sqlite, folder);
		expect(stampedHashes(sqlite)).toBe(2);
		expect(sqlite.prepare("SELECT * FROM model_history_probe").all()).toEqual([
			{ id: "kept", payload: "original" },
		]);
		expect(normalizedTriggerSql(sqlite)).toEqual(canonicalTriggers);
		expect(
			sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='unrelated_business_trigger'").get(),
		).toBeTruthy();
		expect(sqlite.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
	});

	const installedContractDrifts: Array<{ name: string; statements: string[] }> = [
		{
			name: "same-name fake trigger with the same count",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 6
					? "CREATE TRIGGER model_history_v1_message_insert AFTER INSERT ON narrator_messages BEGIN SELECT 1; END;"
					: sql,
			),
		},
		{
			name: "same-name altered trigger body",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 6 ? sql.replace("NEW.body_revision + 1", "NEW.body_revision + 7") : sql,
			),
		},
		{
			name: "same-name trigger on the wrong table",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 6 ? sql.replace("ON narrator_messages", "ON users") : sql,
			),
		},
		{
			name: "oversized same-name trigger SQL",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 6
					? `CREATE TRIGGER model_history_v1_message_insert AFTER INSERT ON narrator_messages BEGIN SELECT '${"x".repeat(16 * 1024)}'; END;`
					: sql,
			),
		},
		{
			name: "missing trigger",
			statements: officialModelHistoryStatements.filter((_, index) => index !== 6),
		},
		{
			name: "extra v1-contract trigger",
			statements: [
				...officialModelHistoryStatements,
				"CREATE TRIGGER model_history_v1_unknown AFTER UPDATE ON users BEGIN SELECT 1; END;",
			],
		},
		{
			name: "missing marker",
			statements: officialModelHistoryStatements.slice(0, -1),
		},
		{
			name: "wrong marker id",
			statements: officialModelHistoryStatements.map((sql) =>
				sql.replace("('model-history',", "('wrong-history',"),
			),
		},
		{
			name: "wrong installed version",
			statements: officialModelHistoryStatements.map((sql) =>
				sql.replace("'model-history-v1'", "'model-history-v2'"),
			),
		},
		{
			name: "missing contract table",
			statements: officialModelHistoryStatements.filter(
				(_, index) => index !== 1 && index !== officialModelHistoryStatements.length - 1,
			),
		},
		{
			name: "contract id is not a primary key",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 1 ? sql.replace(" PRIMARY KEY", "") : sql,
			),
		},
		{
			name: "contract id has the wrong type",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 1 ? sql.replace("`id` text", "`id` blob") : sql,
			),
		},
		{
			name: "contract version is nullable",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 1
					? sql.replace("`installed_version` text NOT NULL", "`installed_version` text")
					: sql,
			),
		},
		{
			name: "contract version has an unexpected default",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 1
					? sql.replace(
							"`installed_version` text",
							"`installed_version` text DEFAULT 'model-history-v1'",
						)
					: sql,
			),
		},
	];
	for (const [index, column] of [
		[2, "body_revision"],
		[3, "model_revision"],
		[4, "model_history_revision"],
	] as const) {
		for (const [name, replace] of [
			["wrong type", (sql: string) => sql.replace(" integer ", " text ")],
			["nullable", (sql: string) => sql.replace(" NOT NULL", "")],
			["wrong default", (sql: string) => sql.replace("DEFAULT 0", "DEFAULT 1")],
		] as const) {
			installedContractDrifts.push({
				name: `${column}: ${name}`,
				statements: officialModelHistoryStatements.map((sql, position) =>
					position === index ? replace(sql) : sql,
				),
			});
		}
		installedContractDrifts.push({
			name: `${column}: missing column`,
			statements: officialModelHistoryStatements.filter((_, position) => position !== index),
		});
	}
	for (const { name, statements } of installedContractDrifts) {
		test(`does not prove an installed model-history milestone with ${name}`, () => {
			sqlite = createInstalledModelHistoryDatabase(statements);
			const triggersBefore = normalizedTriggerSql(sqlite);
			const folder = migrationsFolderWith(
				"0000_unproven_model_history",
				proofProbeStatements,
				officialModelHistoryStatements,
			);
			expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
				/no such table: missing_model_history_replay_table/,
			);
			expect(stampedHashes(sqlite)).toBe(0);
			expect(normalizedTriggerSql(sqlite)).toEqual(triggersBefore);
			expect(sqlite.prepare("SELECT * FROM model_history_probe").all()).toEqual([
				{ id: "kept", payload: "original" },
			]);
		});
	}

	const unrecognizedCandidateSql = [
		{
			name: "an added unknown statement",
			statements: [
				...officialModelHistoryStatements,
				"INSERT INTO unknown_migration_target (id) VALUES ('not-approved');",
			],
		},
		{
			name: "an unknown statement within a canonical statement chunk",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 0 ? `${sql}\nDELETE FROM model_history_probe;` : sql,
			),
		},
		{
			name: "a changed trigger body",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 6 ? sql.replace("NEW.body_revision + 1", "NEW.body_revision + 2") : sql,
			),
		},
		{
			name: "a different contract version literal",
			statements: officialModelHistoryStatements.map((sql) =>
				sql.replace("'model-history-v1'", "'model-history-v2'"),
			),
		},
		{
			name: "a different contract table shape",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 1 ? sql.replace(" PRIMARY KEY", "") : sql,
			),
		},
		{
			name: "a different revision default",
			statements: officialModelHistoryStatements.map((sql, index) =>
				index === 2 ? sql.replace("DEFAULT 0", "DEFAULT 1") : sql,
			),
		},
		{
			name: "a reordered canonical statement sequence",
			statements: [
				...officialModelHistoryStatements.slice(0, 6),
				officialModelHistoryStatements[7],
				officialModelHistoryStatements[6],
				...officialModelHistoryStatements.slice(8),
			],
		},
	];
	for (const { name, statements } of unrecognizedCandidateSql) {
		test(`does not prove a journal candidate with ${name}`, () => {
			sqlite = createInstalledModelHistoryDatabase();
			const folder = migrationsFolderWith(
				"0196_narrator_model_history_revision",
				proofProbeStatements,
				statements,
			);
			expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
				/no such table: missing_model_history_replay_table/,
			);
			expect(stampedHashes(sqlite)).toBe(0);
			expect(normalizedTriggerSql(sqlite)).toEqual(canonicalTriggers);
		});
	}

	test("rolls back all milestone hashes, DDL and data when a later pending migration fails", () => {
		sqlite = createInstalledModelHistoryDatabase();
		const folder = migrationsFolderWith(
			"0000_model_history_rollback",
			proofProbeStatements,
			officialModelHistoryStatements,
			[
				"CREATE TABLE model_history_suffix_scratch (id text);",
				"UPDATE model_history_probe SET payload='must-rollback';",
				"INSERT INTO missing_model_history_suffix (id) VALUES ('fail');",
			],
		);
		expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
			/no such table: missing_model_history_suffix/,
		);
		expect(stampedHashes(sqlite)).toBe(0);
		expect(sqlite.prepare("SELECT * FROM model_history_probe").all()).toEqual([
			{ id: "kept", payload: "original" },
		]);
		expect(
			sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='model_history_suffix_scratch'").get(),
		).toBeNull();
		expect(normalizedTriggerSql(sqlite)).toEqual(canonicalTriggers);
		expect(sqlite.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
	});

	test("rechecks the installed proof before stamping and rolls back earlier proof-invalidating SQL", () => {
		sqlite = createInstalledModelHistoryDatabase();
		const folder = migrationsFolderWith(
			"0000_model_history_invalidated",
			["UPDATE model_history_revision_contracts SET installed_version='wrong-version';"],
			officialModelHistoryStatements,
		);
		expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
			/Installed model-history migration proof changed during replay/,
		);
		expect(stampedHashes(sqlite)).toBe(0);
		expect(
			sqlite.prepare("SELECT installed_version FROM model_history_revision_contracts").get(),
		).toEqual({
			installed_version: "model-history-v1",
		});
		expect(normalizedTriggerSql(sqlite)).toEqual(canonicalTriggers);
		expect(sqlite.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
	});

	const retiredIndexSql =
		"CREATE INDEX `idx_narrators_prune_boundary_message` ON `narrators` (`prune_boundary_message_id`);";
	const retirementSql = [
		"CREATE TABLE `__new_narrators` (`id` text PRIMARY KEY, `title` text);",
		"INSERT INTO `__new_narrators` (`id`, `title`) SELECT `id`, `title` FROM `narrators`;",
		"DROP TABLE `narrators`;",
		"ALTER TABLE `__new_narrators` RENAME TO `narrators`;",
	];

	test("heals a real 0093 hash hole after 0170 without restoring the retired column", async () => {
		const folder = preRetirementJournal();
		sqlite = new Database(":memory:");
		applyPendingMigrationsByHash(sqlite, folder);
		sqlite.run(
			"INSERT INTO narrators (id,title,created_at,updated_at) VALUES ('kept','preserved','now','now')",
		);
		sqlite.run("DELETE FROM __drizzle_migrations WHERE created_at = ?", [1785085127123]);
		const before = stampedHashes(sqlite);
		applyPendingMigrationsByHash(sqlite, folder);
		expect(stampedHashes(sqlite)).toBe(before + 1);
		expect(sqlite.query("SELECT title FROM narrators WHERE id='kept'").get()).toEqual({
			title: "preserved",
		});
		expect(columnNames(sqlite, "narrators")).not.toContain("prune_boundary_message_id");
	});

	test("skips only the retired index when the journal proves its later retirement", () => {
		sqlite = new Database(":memory:");
		sqlite.run("CREATE TABLE narrators (id text PRIMARY KEY, title text)");
		sqlite.run("INSERT INTO narrators VALUES ('kept','preserved')");
		const folder = migrationsFolderWith("0000_retired_index", [retiredIndexSql], retirementSql);
		applyPendingMigrationsByHash(sqlite, folder);
		expect(sqlite.prepare("SELECT * FROM narrators").all()).toEqual([
			{ id: "kept", title: "preserved" },
		]);
		expect(stampedHashes(sqlite)).toBe(2);
	});

	test("does not skip even the known retired index without a later retirement migration", () => {
		sqlite = new Database(":memory:");
		sqlite.run("CREATE TABLE narrators (id text PRIMARY KEY, title text)");
		const folder = migrationsFolderWith("0000_retired_without_proof", [retiredIndexSql]);
		expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
			/no such column/i,
		);
		expect(stampedHashes(sqlite)).toBe(0);
	});

	for (const indexSql of [
		retiredIndexSql.replace("CREATE INDEX", "CREATE UNIQUE INDEX"),
		retiredIndexSql.replace("idx_narrators_prune_boundary_message", "idx_required"),
		retiredIndexSql.replace(
			"(`prune_boundary_message_id`)",
			"(`prune_boundary_message_id`, `title`)",
		),
		retiredIndexSql.replace("ON `narrators`", "ON `unrelated`"),
	]) {
		test(`does not forgive different index semantics: ${indexSql}`, () => {
			sqlite = new Database(":memory:");
			sqlite.run("CREATE TABLE narrators (id text PRIMARY KEY, title text)");
			sqlite.run("CREATE TABLE unrelated (id text PRIMARY KEY, title text)");
			const folder = migrationsFolderWith("0000_required_index", [indexSql], retirementSql);
			expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
				/no such column/i,
			);
			expect(stampedHashes(sqlite)).toBe(0);
		});
	}

	test("skips a DROP INDEX whose index is already absent and keeps going", () => {
		sqlite = new Database(":memory:");
		sqlite.run("CREATE TABLE t (id text PRIMARY KEY NOT NULL, payload text)");
		const folder = migrationsFolderWith("0000_drop_absent_index", [
			"DROP INDEX `idx_already_gone`;",
			"CREATE INDEX `idx_t_payload` ON `t` (`payload`);",
		]);

		applyPendingMigrationsByHash(sqlite, folder);

		expect(
			sqlite
				.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?")
				.get("idx_t_payload"),
		).toBeTruthy();
		expect(stampedHashes(sqlite)).toBe(1);
	});

	test("skips a DROP COLUMN whose column is already absent, preserving rows", () => {
		sqlite = new Database(":memory:");
		sqlite.run("CREATE TABLE t (id text PRIMARY KEY NOT NULL, keep text)");
		sqlite.run("INSERT INTO t (id, keep) VALUES ('row-1', 'keep-me')");
		const folder = migrationsFolderWith("0000_drop_absent_column", [
			"ALTER TABLE `t` DROP COLUMN `already_gone`;",
			"ALTER TABLE `t` ADD `added` text;",
		]);

		applyPendingMigrationsByHash(sqlite, folder);

		expect(columnNames(sqlite, "t")).toEqual(["id", "keep", "added"]);
		expect(
			(sqlite.prepare("SELECT keep FROM t WHERE id = 'row-1'").get() as { keep: string }).keep,
		).toBe("keep-me");
		expect(stampedHashes(sqlite)).toBe(1);
	});

	test("does not forgive a missing column for a statement that is not a column drop", () => {
		sqlite = new Database(":memory:");
		sqlite.run("CREATE TABLE t (id text PRIMARY KEY NOT NULL)");
		// `CREATE INDEX` on an absent column also reports "no such column"; tolerating it
		// would leave the database silently missing an index the migration promised.
		const folder = migrationsFolderWith("0000_index_on_absent_column", [
			"CREATE INDEX `idx_absent_col` ON `t` (`gone`);",
		]);

		expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
			/no such column/i,
		);
		expect(stampedHashes(sqlite)).toBe(0);
	});

	test("does not forgive a DROP COLUMN whose table is missing entirely", () => {
		sqlite = new Database(":memory:");
		const folder = migrationsFolderWith("0000_drop_column_absent_table", [
			"ALTER TABLE `never_created` DROP COLUMN `whatever`;",
		]);

		expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow();
		expect(stampedHashes(sqlite)).toBe(0);
	});

	test("does not forgive a DROP COLUMN when the reported column is a different one", () => {
		sqlite = new Database(":memory:");
		sqlite.run("CREATE TABLE t (id text PRIMARY KEY NOT NULL, present text)");
		// SQLite refuses to drop the last remaining PK-bearing column etc.; more importantly a
		// mismatch between the reported name and the statement's target must stay fatal.
		const folder = migrationsFolderWith("0000_drop_column_mismatch", [
			"CREATE TRIGGER `tr` AFTER INSERT ON `t` BEGIN SELECT `absent_col` FROM `t`; END;",
			"ALTER TABLE `t` DROP COLUMN `present`;",
		]);

		expect(() => applyPendingMigrationsByHash(sqlite as Database, folder)).toThrow(
			/no such column/i,
		);
		expect(columnNames(sqlite, "t")).toEqual(["id", "present"]);
		expect(stampedHashes(sqlite)).toBe(0);
	});

	test("still drops an index that really exists", () => {
		sqlite = new Database(":memory:");
		sqlite.run("CREATE TABLE t (id text PRIMARY KEY NOT NULL, payload text)");
		sqlite.run("CREATE INDEX `idx_t_payload` ON `t` (`payload`)");
		const folder = migrationsFolderWith("0000_drop_present_index", ["DROP INDEX `idx_t_payload`;"]);

		applyPendingMigrationsByHash(sqlite, folder);

		expect(
			sqlite
				.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?")
				.get("idx_t_payload"),
		).toBeNull();
	});
});
