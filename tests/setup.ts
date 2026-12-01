/**
 * Test setup: in-memory SQLite database with full schema.
 *
 * Instead of maintaining a hand-written DDL (which drifts from the real schema),
 * we read the latest Drizzle migration SQL files and replay them against an
 * in-memory database. This guarantees the test DB always matches production.
 *
 * Usage:
 *   import { getTestDb, cleanDb } from "../setup";
 *   const { db, sqlite } = getTestDb();
 *   afterEach(() => cleanDb(sqlite));
 */

import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { ensureColumns } from "../server/db/ensure-columns";
import * as relations from "../server/db/relations";
import {
	initializeAbsentReceiptProtectionSource,
	installResourceProtectionTriggers,
} from "../server/db/resource-protection-index";
import { rewriteQualifiedNewTableChecks } from "../server/db/run-migrations";
import * as schema from "../server/db/schema";
import { getNarraforkPath } from "../server/lib/narrafork-home";
import { bodySql, hasBlockStorage, readBodies } from "../server/lib/narrator-bodies";

const DRIZZLE_DIR = join(import.meta.dir, "..", "drizzle");

/** Read and sort all migration SQL files from drizzle/ directory. */
function getMigrationFiles(): string[] {
	return readdirSync(DRIZZLE_DIR)
		.filter((f) => f.endsWith(".sql"))
		.sort(); // lexicographic sort matches Drizzle's migration order
}

interface MigrationStatement {
	file: string;
	sql: string;
}

function getMigrationStatements(): MigrationStatement[] {
	return getMigrationFiles().flatMap((file) =>
		readFileSync(join(DRIZZLE_DIR, file), "utf-8")
			.split("--> statement-breakpoint")
			.map((statement) => statement.trim())
			.filter(Boolean)
			.map((sql) => ({ file, sql })),
	);
}

const MIGRATION_STATEMENTS = getMigrationStatements();

function isKnownAlreadyAppliedMigrationError(statement: MigrationStatement, err: unknown): boolean {
	const message = String(err);
	if (!message.includes("already exists")) return false;
	if (statement.file !== "0021_goofy_master_mold.sql") return false;
	return [
		"CREATE TABLE `gateway_session_mappings`",
		"CREATE UNIQUE INDEX `idx_gsm_platform_chat_user`",
		"CREATE INDEX `idx_gsm_narrator`",
	].some((prefix) => statement.sql.startsWith(prefix));
}

/**
 * Replay like the production runner (`applyPendingMigrationsByHash`): foreign keys off and
 * every statement in one transaction, where a migration's own `PRAGMA foreign_keys` is a no-op.
 * Outside a transaction a mid-file `PRAGMA foreign_keys=ON` would take effect, and a later
 * table rebuild's `DROP TABLE` would run FK actions/checks against already dropped tables.
 *
 * Replay with the production runner's own statement rewrite. Each platform's SQLite has its own
 * defaults (Apple's `legacy_alter_table` is ON, stock SQLite's is OFF), so the harness must not
 * depend on them — it must apply the same protection production does.
 * Exported so `tests/setup-migrations.test.ts` can replay under Apple's default.
 */
export function applyMigrations(sqlite: Database): void {
	sqlite.transaction(() => {
		for (const statement of MIGRATION_STATEMENTS) {
			try {
				sqlite.run(rewriteQualifiedNewTableChecks(statement.sql));
			} catch (err) {
				if (isKnownAlreadyAppliedMigrationError(statement, err)) continue;
				throw err;
			}
		}
	})();
}

/**
 * Schema-only template (migrations + ensureColumns + fixture tables), built once per process and
 * cloned by byte copy: replaying hundreds of migration statements dominated per-test setup time.
 * Environment-dependent steps (protection triggers, receipt source) still run per database.
 */
let schemaTemplate: Uint8Array | undefined;

function buildSchemaTemplate(): Uint8Array {
	const sqlite = new Database(":memory:");
	try {
		sqlite.run("PRAGMA foreign_keys = OFF");
		applyMigrations(sqlite);
		ensureColumns(sqlite);
		addFixtureTables(sqlite);
		return new Uint8Array(sqlite.serialize());
	} finally {
		sqlite.close();
	}
}

export function getTestDb(filename = ":memory:") {
	schemaTemplate ??= buildSchemaTemplate();
	let sqlite: Database;
	if (filename === ":memory:") {
		sqlite = Database.deserialize(schemaTemplate);
	} else {
		writeFileSync(filename, schemaTemplate);
		sqlite = new Database(filename);
	}
	sqlite.run("PRAGMA foreign_keys = ON");
	// Match runtime tracking even when a filesystem/service test replaces ../server/db.
	installResourceProtectionTriggers(sqlite);
	initializeAbsentReceiptProtectionSource(sqlite, getNarraforkPath("worktree-requests"));
	const db = drizzle({ client: sqlite, schema: { ...schema, ...relations } });
	return { db, sqlite };
}

function addFixtureTables(sqlite: Database) {
	// PR6's identity tables have no generated migration yet. Only add in-memory
	// fixtures here; production databases and migration files are never changed.
	sqlite.run(`
		CREATE TABLE IF NOT EXISTS user_git_identities (
			id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			name TEXT NOT NULL, email TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_user_git_identities_user ON user_git_identities(user_id, created_at);
		CREATE TABLE IF NOT EXISTS narrator_git_identity_bindings (
			id TEXT PRIMARY KEY, narrator_id TEXT NOT NULL REFERENCES narrators(id) ON DELETE CASCADE,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			identity_id TEXT NOT NULL REFERENCES user_git_identities(id) ON DELETE CASCADE,
			updated_at TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_narrator_git_identity_unique ON narrator_git_identity_bindings(narrator_id, user_id);
		CREATE INDEX IF NOT EXISTS idx_narrator_git_identity_user ON narrator_git_identity_bindings(user_id);
	`);
}

export function getFileTestDb() {
	const directory = mkdtempSync(join(tmpdir(), "narrafork-fixture-db-"));
	const fixture = getTestDb(join(directory, "fixture.sqlite"));
	fixture.sqlite.run("PRAGMA journal_mode = WAL");
	return {
		...fixture,
		dispose() {
			fixture.sqlite.close();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

/** Read the logical SDK body, not the optional content_json storage projection. */
export function readTestMessageContent<T = Record<string, unknown>>(
	sqlite: Database,
	messageId: string,
): T[] {
	const row = sqlite
		.query<{ id: string; body: string | null }, [string]>(
			`SELECT m.id, ${bodySql("m", hasBlockStorage(sqlite))} AS body
			 FROM narrator_messages m WHERE m.id = ?`,
		)
		.get(messageId);
	return row ? (readBodies(sqlite, [row]).get(row.id) as T[]) : [];
}

/**
 * Delete all rows from every ordinary table (FK enforcement is off for the duration).
 *
 * Virtual tables and the shadow tables backing them are skipped. SQLite refuses
 * direct writes to an FTS5 shadow table (`<name>_data`, `_idx`, `_content`, …),
 * so a test that mirrors production by calling `ensureFts` would otherwise fail
 * here. Deleting the base-table rows is enough: the FTS sync triggers keep the
 * index in step.
 */
export function cleanDb(sqlite: Database) {
	sqlite.run("PRAGMA foreign_keys = OFF");
	const allTables = (
		sqlite
			.prepare(
				"SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
			)
			.all() as Array<{ name: string; sql: string | null }>
	).map((row) => ({
		name: row.name,
		isVirtual: /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql ?? ""),
	}));

	const virtualNames = allTables.filter((t) => t.isVirtual).map((t) => t.name);
	const isShadowTable = (name: string) =>
		virtualNames.some((virtualName) => name.startsWith(`${virtualName}_`));

	// One transaction: a commit per table made every reset cost one WAL write per table.
	sqlite.transaction(() => {
		for (const { name, isVirtual } of allTables) {
			if (isVirtual || isShadowTable(name)) continue;
			sqlite.run(`DELETE FROM "${name}"`);
		}
	})();
	sqlite.run("PRAGMA foreign_keys = ON");
	installResourceProtectionTriggers(sqlite);
	initializeAbsentReceiptProtectionSource(sqlite, getNarraforkPath("worktree-requests"));
}
