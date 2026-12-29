/**
 * sqlite-dialect-inventory.guard.test.ts — Phase 0 inventory guard for the dual-database work.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every SQLite-specific thing in the codebase is a place the second dialect will have to
 * diverge. The problem is that these dependencies are INVISIBLE to every other check in the
 * pipeline: `PRAGMA busy_timeout`, `json_extract(...)`, `narrator_messages_fts MATCH ?` and
 * `INSERT OR REPLACE` are all just strings inside `sql\`\`` templates. They pass type checking
 * (they are opaque template text), Bun fmt formats them, and the tests pass — because the tests
 * run against SQLite. So a new `json_each(...)` added six months into the migration lands with
 * no signal at all, and the divergence surface silently grows while everyone believes it is
 * being tracked.
 *
 * This guard makes the surface a LEDGER. `DIALECT_INVENTORY` records, per file, exactly which
 * SQLite-only capabilities it uses today. Adding an unregistered one fails the test with the
 * file, the line and the capability, so the choice ("port this, or register it as SQLite-only")
 * is made deliberately at authoring time rather than discovered during the port.
 *
 * WHAT IT IS NOT
 * --------------
 * Not a ban. Every entry below is legitimate SQLite usage in a SQLite-only product, and this
 * guard changes no runtime behavior whatsoever. Phase 0 is inventory, not migration. The test
 * asserts the inventory is COMPLETE and CURRENT — not that it is empty.
 *
 * HOW IT WORKS
 * ------------
 * Scan `server/` + `shared/` + `frontend/` for the patterns in `CAPABILITIES`. Compare the
 * result to `DIALECT_INVENTORY` in both directions (`diffAgainstLedger`):
 *
 *   - an unregistered hit  → a new dialect dependency appeared; register or port it.
 *   - a registered miss    → the dependency is gone; drop the stale entry so the ledger does
 *                            not overstate the remaining work.
 *
 * Both directions matter. A one-way check that only catches additions decays into a list of
 * files that used to matter, and a ledger nobody trusts is a ledger nobody reads.
 *
 * THE SCAN IS NOT A PROOF OF COMPLETENESS (read this before trusting it)
 * ---------------------------------------------------------------------
 * It is a lexical scan over comment-stripped source. It reliably catches SQL and imports
 * written literally, which is how essentially all of this repository's SQLite usage is
 * written. It CANNOT catch SQL that never exists as source text:
 *
 *   - fragments composed at runtime. `services/file-change-retention-inventory.ts` builds its
 *     `GLOB` filter inside `schemaName()`, and `services/revert-history-commit.ts` interpolates
 *     `INDEXED BY ${index}`. Both files happen to be registered because other literal text in
 *     them matches — but a NEW file that assembles its whole statement from variables
 *     (`sql.raw(\`... \${fn} ...\`)`) would not be seen at all.
 *   - capability names reached through a value: `sqlite[method](...)`, a helper that takes a
 *     PRAGMA name as an argument, a table name read from configuration.
 *   - anything in a file the walk skips (see `isExempt`).
 *
 * That gap is accepted rather than papered over: broadening the patterns enough to guess at
 * composed SQL produces false positives on ordinary TypeScript, and a guard that cries wolf
 * gets deleted, which costs more than the gap. The ledger is therefore a floor on the known
 * surface, not a ceiling on the real one. Two things narrow it: the `handle` /
 * `nativeClient` patterns catch the ACCESS PATH to the raw connection (composed SQL still has
 * to be executed through one of them), and `sqlite` is exported from exactly one module, which
 * the last test in this file pins.
 *
 * EXEMPTIONS (see `isExempt`)
 * ---------------------------
 * Three categories are out of scope by construction, and each is excluded by PATH so the
 * exclusion cannot quietly widen:
 *
 *   - tests + fixtures — they construct SQLite databases on purpose. Requiring registration
 *     for every `new Database(":memory:")` in a test would produce hundreds of entries that
 *     say nothing about production's portability, i.e. exactly the noise that gets a guard
 *     deleted.
 *   - operator scripts (`server/scripts/`, `scripts/`) — CLI tools run by a human against a
 *     local file. They are not part of the served application and need not follow it across
 *     dialects.
 *   - generated code (`server/generated/`) — build output. `embedded-changelog.ts` embeds
 *     release notes that literally quote "bun:sqlite" in prose, which is a pure false positive.
 *
 * Modules that stay SQLite permanently are exempt by a different mechanism: they are
 * registered like any other and additionally listed in `SQLITE_ONLY_MODULES`. That is a
 * claim the guard checks rather than a hole in the scan.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

/** Trees that contain application code. `scripts/` at the root is operator tooling. */
const SCAN_ROOTS = ["server", "shared", "frontend"] as const;

const SCAN_EXTENSIONS = [".ts", ".tsx"] as const;

/** Skipped anywhere by name: third-party, build output, VCS. */
const SKIP_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", "dist", "build", ".git"]);

// ─────────────────────────────────────────────────────────────────────────────
// Capabilities
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A SQLite-specific capability, and how to spot it in source text.
 *
 * `pattern` is deliberately conservative: it must match real usage without matching prose.
 * Comments are stripped before matching (`stripComments`), which is not optional here — this
 * repository documents its SQLite reasoning extensively ("bun:sqlite is synchronous, so …"
 * appears in a dozen headers), and matching those would bury the real hits.
 *
 * Case sensitivity is a per-capability decision, not a default. SQL keywords get `/i` because
 * `insert or replace` is valid SQL; identifiers that collide with ordinary TypeScript
 * (`rowid` vs `rowId`, `VACUUM` vs a `vacuum…` variable) stay case-sensitive precisely so the
 * camelCase spelling does NOT match.
 */
interface Capability {
	/** Stable key stored in `DIALECT_INVENTORY`. Renaming one is a ledger-wide edit. */
	readonly id: string;
	/** What the failure message tells the author they hit. */
	readonly what: string;
	/** Why it does not survive a dialect change. */
	readonly why: string;
	readonly pattern: RegExp;
}

/**
 * The main database module, in every spelling that resolves to `server/db/index.ts`:
 * a relative path (`../db`, `../../db`), the alias (`@server/db`), and either with the
 * `/index` suffix written out. Used by the `handle` pattern, which is the only capability
 * whose subject is a MODULE rather than a piece of SQL.
 */
const DB_MODULE_PATH = String.raw`(?:(?:\.\.?\/)+db|@server\/db)(?:\/index)?`;

/**
 * Reaching the raw `sqlite` connection, in the four forms that exist in TypeScript.
 *
 * Four branches rather than one, because the earlier single-branch version only understood a
 * static named import and therefore missed `const { sqlite } = await import("../db")` in
 * `services/routine-service.ts` — a real handle user that read as clean.
 */
const HANDLE_PATTERN = new RegExp(
	[
		// 1. `import { db, sqlite } from "../db"` (type-only imports included: the signature is
		//    still tied to this driver's shape).
		String.raw`\bimport\s+(?:type\s+)?\{[^}]*\bsqlite\b[^}]*\}\s*from\s*["']${DB_MODULE_PATH}["']`,
		// 2. `const { sqlite } = await import("../db")`. The bounded `[^}\n]{0,200}` keeps this
		//    linear-time and single-line; every real call site destructures on one line.
		String.raw`\{[^}\n]{0,200}\bsqlite\b[^}\n]{0,200}\}\s*=\s*(?:await\s+)?import\s*\(\s*["']${DB_MODULE_PATH}["']\s*\)`,
		// 3. `(await import("../db")).sqlite` — property access instead of destructuring.
		String.raw`\bimport\s*\(\s*["']${DB_MODULE_PATH}["']\s*\)\s*\)?\s*\.\s*sqlite\b`,
		// 4. `import * as database from "../db"`. Deliberately flagged on the IMPORT, not on a
		//    later `database.sqlite`: the member access can be built from a computed key, so the
		//    import is the only reliable anchor. This over-approximates (a namespace import that
		//    only touches `db` is still flagged) and there are currently no such imports; the
		//    branch exists so that adding one is a registration decision rather than a blind spot.
		String.raw`\bimport\s*\*\s*as\s+\w+\s*from\s*["']${DB_MODULE_PATH}["']`,
	].join("|"),
);

const CAPABILITIES: readonly Capability[] = [
	{
		id: "driver",
		what: "`bun:sqlite` driver import",
		why: "the driver itself: synchronous API, Bun-only, no equivalent in a networked client",
		// Static `from "bun:sqlite"` and dynamic `import("bun:sqlite")`. Type-only imports
		// count: `import type { Database }` still ties the signature to this driver's shape.
		pattern: /(?:\bfrom\s*|\b(?:import|require)\s*\(\s*)["']bun:sqlite["']/,
	},
	{
		id: "handle",
		what: "raw `sqlite` handle from `server/db`",
		why: "bypasses Drizzle entirely — raw `.prepare()`/`.run()`/`.transaction()` on the native connection",
		pattern: HANDLE_PATTERN,
	},
	{
		id: "nativeClient",
		what: "`$client` escape hatch on a Drizzle database",
		why: "Drizzle's own door to the underlying driver: `.inTransaction`, `.query()`, sync `bun:sqlite` semantics",
		// The other way to reach the native connection, and the one the import-based `handle`
		// pattern cannot see: these modules take a `{ $client }` object as a constructor
		// parameter, so nothing in them imports `server/db` at all.
		//
		// `\b` after `client` is what keeps `$clientId` / `$clientVersion` out.
		pattern: /\$client\b/,
	},
	{
		id: "connectionModule",
		what: "`server/db/connection` import (`openDatabase` / `getDbPath`)",
		why: "a file path plus a PRAGMA set — a networked dialect is configured by URL and has no local file",
		// Restricted to `openDatabase`/`getDbPath`. `getDbDir` is deliberately NOT included:
		// it returns the NarraFork home directory (used by `lib/pack-archives.ts` for archive
		// placement) and says nothing about the storage engine.
		pattern:
			/\bimport\s+(?:type\s+)?\{[^}]*\b(?:openDatabase|getDbPath)\b[^}]*\}\s*from\s*["'](?:\.\/connection|(?:\.\.?\/)+db\/connection|@server\/db\/connection)["']/,
	},
	{
		id: "drizzleDialect",
		what: "Drizzle SQLite dialect import (`drizzle-orm/bun-sqlite` or `/sqlite-core`)",
		why: "dialect-bound builder and types; a second backend needs the corresponding dialect module",
		pattern: /(?:\bfrom\s*|\bimport\s*\(\s*)["']drizzle-orm\/(?:bun-sqlite|sqlite-core)/,
	},
	{
		id: "sqliteCli",
		what: "`sqlite3` CLI invocation",
		why: "an external binary and its dot-commands (`.recover`, `.dump`) — a SQLite-only recovery path",
		// Requires whitespace before the quote so `sqlite3 "${path}" ".recover"` matches while
		// the binary-extension list in `shared/markdown-file-path.ts` ("… db sqlite sqlite3")
		// does not.
		pattern: /\bsqlite3\s+["'`]/,
	},
	{
		id: "pragma",
		what: "`PRAGMA` statement",
		why: "SQLite-only configuration/introspection surface with no portable equivalent",
		// `PRAGMA` + whitespace: matches statements, not the bare word in prose (which the
		// comment strip mostly handles) or an identifier like `pragmaFn`.
		pattern: /\bPRAGMA\s+/,
	},
	{
		id: "pragmaFn",
		what: "`pragma_*()` table-valued function",
		why: "SQLite-only introspection (`pragma_table_info`, `pragma_index_list`, …)",
		pattern: /\bpragma_\w+\s*\(/,
	},
	{
		id: "sqliteCatalog",
		what: "`sqlite_master` / `sqlite_schema` catalog table",
		why: "SQLite's schema catalog; other engines expose `information_schema` or pg_catalog",
		// Both spellings: `sqlite_schema` is the modern alias and is what the newer
		// storage/retention/revert code uses, so a `sqlite_master`-only pattern read four such
		// files as clean.
		pattern: /\bsqlite_(?:master|schema)\b/,
	},
	{
		id: "dbstat",
		what: "`dbstat` virtual table",
		why: "SQLite page-level storage introspection, and an optional compile-time extension at that",
		// Anchored to SQL position: `dbstat` also appears as a TypeScript union member
		// (`scanMode: "dbstat" | "approximate"`) and as field names in the worker protocol,
		// neither of which is a dialect dependency.
		pattern: /\b(?:FROM|JOIN)\s+dbstat\b/i,
	},
	{
		id: "rowid",
		what: "implicit `rowid` column",
		why: "SQLite's hidden integer key; it is also the join key every FTS5 external-content table needs",
		// Case-SENSITIVE on purpose. `rowid` is the SQL identifier; `rowId` is this codebase's
		// TypeScript field for an opaque page cursor (`useGit.ts`, `publication-outbox.ts`,
		// `plugin-integration-authority-service.ts`). Matching case-insensitively would flag
		// dozens of files that never touch the SQL column.
		pattern: /\browid\b/,
	},
	{
		id: "indexHint",
		what: "`INDEXED BY` / `NOT INDEXED` query hint",
		why: "SQLite-specific syntax that hard-fails if the named index is absent; other planners use different hints or none",
		pattern: /\b(?:INDEXED\s+BY|NOT\s+INDEXED)\b/,
	},
	{
		id: "json1",
		what: "JSON1 scalar function (`json_extract`, `json_valid`, `json_each`, …)",
		why: "SQLite's JSON1 syntax and semantics differ from other engines' JSON operators",
		pattern:
			/\bjson_(?:valid|extract|type|each|tree|array_length|patch|quote|insert|set|remove|group_array|group_object)\s*\(/,
	},
	{
		id: "fts5",
		what: "FTS5 virtual table (`*_fts`, `MATCH ?`)",
		why: "FTS5 tables, `MATCH` syntax, `snippet()`/`bm25()` and the sync triggers are SQLite-only",
		pattern: /\b\w+_fts\b|\bMATCH\s*\?/,
	},
	{
		id: "insertOr",
		what: "`INSERT OR IGNORE/REPLACE` conflict clause",
		why: "SQLite's OR-clause form; the portable spelling is `ON CONFLICT`",
		pattern: /\bINSERT\s+OR\s+(?:IGNORE|REPLACE|ABORT|FAIL|ROLLBACK)\b/i,
	},
	{
		id: "glob",
		what: "`GLOB` pattern operator",
		why: "SQLite's case-sensitive glob syntax (`*`, `?`, `[…]`); elsewhere it is `LIKE`/`SIMILAR TO`/regex",
		// Requires a following placeholder or quote so the operator is distinguished from the
		// many identifiers that merely start with those letters — `GIT_CONFIG_GLOBAL`,
		// `MAX_GLOBAL_PROMPT_BYTES`, `GLOBAL_SCOPE`, and "the GLOBAL knowledge base" in prompt
		// text. `NOT GLOB '…'` is covered, since the match starts at `GLOB`.
		pattern: /\bGLOB\s+(?:\?|['"])/,
	},
	{
		id: "blobFn",
		what: "`randomblob()` / `zeroblob()`",
		why: "SQLite blob builtins; `lower(hex(randomblob(16)))` is an in-SQL id generator with no portable spelling",
		// Found in the two INSERT…SELECT bulk paths (`narrator-service.ts` fork,
		// `narrator-refs-backfill.ts`) that must generate ids for thousands of rows without
		// round-tripping them through JS. `/i` because SQL is case-insensitive; the required
		// `(` keeps a `randomBlobSize` variable out.
		pattern: /\b(?:randomblob|zeroblob)\s*\(/i,
	},
	{
		id: "timeFn",
		what: "SQLite date/time function (`julianday`, `unixepoch`, `strftime`)",
		why: "SQLite's date model is a Julian-day/text hybrid; interval arithmetic elsewhere is unrelated syntax",
		pattern: /\b(?:julianday|unixepoch|strftime)\s*\(/i,
	},
	{
		id: "sessionFn",
		what: "connection-scoped counter (`changes()`, `total_changes()`, `last_insert_rowid()`)",
		why: "per-connection state; with a pooled/networked client the value belongs to whichever session served the call",
		// The generic name changes() also occurs in ordinary TypeScript helpers. Anchor that
		// branch to the SELECT form used by affected-row queries, rather than matching helpers.
		pattern: /\b(?:total_changes|last_insert_rowid)\s*\(\s*\)|\bSELECT\s+changes\s*\(\s*\)/i,
	},
	{
		id: "errorCode",
		what: "SQLite error identity (`SQLITE_BUSY`, `SQLiteError`, …)",
		why: "retry/conflict logic keyed to this engine's error codes and message text",
		// Anchored to the known code names rather than a bare `SQLITE_` prefix, so an unrelated
		// constant does not match. Note this is what turns "is this row a duplicate?" and "was
		// that lock contention?" into engine-specific string sniffing in eight modules.
		pattern:
			/\bSQLiteError\b|\bSQLITE_(?:BUSY|LOCKED|CONSTRAINT|CORRUPT|READONLY|CANTOPEN|FULL|IOERR|NOTADB|MISUSE|SCHEMA|TOOBIG|PROTOCOL|NOMEM|AUTH|RANGE|INTERNAL|PERM|ABORT|NOTFOUND|INTERRUPT)\w*/,
	},
	{
		id: "collate",
		what: "SQLite collation name (`COLLATE BINARY/NOCASE/RTRIM`)",
		why: "these three names are SQLite's built-ins; other engines name collations differently",
		pattern: /\bCOLLATE\s+(?:BINARY|NOCASE|RTRIM)\b/i,
	},
	{
		id: "vacuum",
		what: "`VACUUM` maintenance operation and its API chain",
		why: "a whole-file rewrite that blocks the process; other engines reclaim space online and expose no such call",
		// Covers the full chain, not just the `sqlite.run("VACUUM")` line: the operation is
		// admin-triggered, so the route, the client method and the button that calls it are all
		// SQLite-shaped surface. The frontend was previously invisible here, which understated
		// the operation as a backend detail when it is in fact user-facing.
		//
		// The two camelCase names exist only for this feature. Case-sensitive so `vacuuming`,
		// `vacuumHint` and lowercase prose do not match; `DatabaseVacuumResult` (a payload type
		// re-exported through `frontend/lib/api/types.ts`) is intentionally not matched — the
		// ledger tracks the call chain, not every alias that mentions it.
		pattern: /\bVACUUM\b|\bvacuum(?:Database|Supported)\b/,
	},
];

const CAPABILITY_IDS: ReadonlySet<string> = new Set(CAPABILITIES.map((c) => c.id));

// ─────────────────────────────────────────────────────────────────────────────
// The ledger
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Modules that stay on SQLite permanently, with the reason.
 *
 * Registration alone does not mean "must be ported" — it means "known". This set marks the
 * subset that is known AND deliberately staying, so a reader can tell the remaining migration
 * work from the intentionally-SQLite floor. Listing a file here is a design claim; the guard
 * only checks that every name resolves to a registered file (a typo would silently exempt
 * nothing while looking like it exempted something).
 *
 * THE TEST FOR MEMBERSHIP: does a second backend REPLACE this file, or never call it at all?
 * ------------------------------------------------------------------------------------------
 Two shapes are registered here, and they are not the same shape as a port adapter:
 *
 *   1. the SQLITE ENGINE ITSELF — the connection, migration replay, column patching, FTS5
 *      setup, WAL/`.recover` repair, and the lifecycle/maintenance adapters that orchestrate
 *      them. A server-managed engine has no local file to `.recover`, no `application_id` to
 *      stamp and no `VACUUM`, so it answers `notApplicable` (see `backend/capability.ts`)
 *      rather than reimplementing any of it.
 *   2. LEGACY SQLITE DATA REPAIR — statements that exist only because SQLite files written by
 *      older builds are still in the field.
 *
 * What is deliberately NOT here: a MAIN-DATABASE adapter behind a port
 * (`services/search/sqlite-store.ts`). Those are registered like any other pending work, because a second backend supplies its own
 * implementation of the same contract and the SQLite one stops being the answer. Marking them
 * as "staying" would say the port has nothing left to do, which is the opposite of true. The
 * last-but-one test in this file pins both directions of that distinction by name.
 */
const SQLITE_ONLY_MODULES: ReadonlyMap<string, string> = new Map([
	[
		"server/db/connection.ts",
		"the SQLite connection chokepoint itself (PRAGMA set + real-database test guard)",
	],
	[
		"server/db/immediate-transactions.ts",
		"makes `bun:sqlite` and Drizzle bun-sqlite transactions BEGIN IMMEDIATE, a SQLite write-lock rule a server-managed engine does not share",
	],
	[
		"server/db/statement-reuse.ts",
		"points Drizzle bun-sqlite at the per-connection statement cache of `bun:sqlite`; other drivers cache prepared statements themselves",
	],
	[
		"server/db/backend/sqlite-lifecycle.ts",
		"the SQLite lifecycle adapter: instance lock over a local file, WAL, `application_id` marker, `sqlite3 .recover` — a second backend reports `notApplicable` instead of reimplementing it",
	],
	[
		"server/db/backend/sqlite-maintenance.ts",
		"the SQLite maintenance adapter: `PRAGMA wal_checkpoint`/`optimize`, freelist pages, `VACUUM`, `SQLITE_BUSY` classification — none of which a server-managed engine exposes",
	],
	["server/db/run-migrations.ts", "applies the SQLite migration SQL in `drizzle/`"],
	[
		"server/db/legacy-request-storage.ts",
		"finishes SQLite migration 0207's deferred column drops and clears its retained dumps",
	],
	[
		"server/db/offline-connection.ts",
		"the writable connection of offline tools (`bun run db:migrate`, repair scripts): the instance lock over a local file, then `openDatabase`",
	],
	["server/db/ensure-columns.ts", "patches columns on SQLite databases from older versions"],
	[
		"server/db/alias-selector-backfill.ts",
		"fills narrators.title_slug and alias_selector with sync bun:sqlite prepares during SQLite startup and snapshot import",
	],
	[
		"server/db/data-backfills.ts",
		"repairs rows in SQLite databases written by older builds (status model, traits, handle fold, draft privacy); wired only into the SQLite lifecycle's backfill hook",
	],
	["server/db/fts.ts", "FTS5 virtual tables and triggers, which Drizzle cannot express"],
	["server/db/migrate-narrator-drafts.ts", "one-time SQLite data migration"],
	["server/db/integrity-probe-worker.ts", "read-only `PRAGMA integrity_check` subprocess"],
	[
		"server/db/integrity-protocol.ts",
		"SQLite integrity probe verdicts and corruption result codes",
	],
	[
		"server/db/planner-statistics.ts",
		"planner-statistics refresh; `ANALYZE`, `sqlite_stat1` and the page cache are SQLite's own",
	],
	[
		"server/db/wal-checkpointer.ts",
		"owns the background WAL checkpointer thread and the main connection's `wal_autocheckpoint`",
	],
	[
		"server/db/wal-checkpointer-worker.ts",
		"the background WAL checkpointer thread: its own main-database connection running `wal_checkpoint(PASSIVE)`",
	],
	[
		"server/db/wal-checkpoint-subprocess.ts",
		"emergency `wal_checkpoint(PASSIVE)` subprocess for when the checkpointer thread is down",
	],
	[
		"server/db/write-lock-probe.ts",
		"samples the SQLite write lock (`busy_timeout` 0, `BEGIN IMMEDIATE`/`ROLLBACK`) after a lock error to report who held it; a server-managed engine reports lock waits its own way",
	],
	[
		"server/db/write-lock-probe-runtime.ts",
		"wires the SQLite write-lock probe to the main connection and the lock-error notices",
	],
	[
		"server/db/retry-attempt-wait.ts",
		"shortens the main SQLite connection's `busy_timeout` for lock-retry attempts after the first; a server-managed engine has no synchronous lock wait on the JS thread",
	],
	[
		"server/db/wal-checkpoint-loop.ts",
		"when to checkpoint the WAL: `PRAGMA data_version` polls and `wal_checkpoint(PASSIVE)`",
	],
	[
		"server/db/snapshot-builder-worker.ts",
		"固定表清单的快照构建子进程：ATTACH 源库后逐表 `INSERT … SELECT` 拷贝，再 `VACUUM` 压实；两者都是 SQLite 专属且 O(数据量) 的同步操作",
	],
	[
		"server/db/integrity-check.ts",
		"orchestrates the SQLite integrity probe and the `sqlite3 .recover` fallback",
	],
	["server/lib/db-resilience.ts", "WAL recovery and `sqlite3 .recover` CLI fallback"],
	["server/lib/db-worker/worker-entry.ts", "read-only SQLite worker connection"],
	["server/lib/sql-trace.ts", "opt-in per-statement timing of `bun:sqlite` connections"],
	["server/lib/db-worker/select-rows.ts", "bounded read-only SQLite SELECT worker execution"],
	["server/db/worker-read.ts", "routes Drizzle SQLite selects to the read-only worker"],
	["server/lib/db-worker/storage-scan-runner.ts", "SQLite storage scan budgets"],
	["server/services/storage-scan-queries.ts", "`dbstat`/page-level SQLite storage accounting"],
	["server/services/database-cleanup-service.ts", "SQLite VACUUM / page accounting maintenance"],
	[
		"server/services/token-recalculation-sqlite.ts",
		"SQLite batch adapter; PostgreSQL uses token-recalculation-postgres.ts instead",
	],
	[
		"server/services/token-recalculation-worker.ts",
		"SQLite-only background writer and short busy timeout; PostgreSQL uses its async client",
	],
	[
		"server/services/file-change-physical-audit-worker.ts",
		"SQLite-side physical audit in a worker",
	],
	[
		"server/services/data-portability.ts",
		"固定表清单的导出与导入：子进程逐表复制后再压实，ATTACH 之后靠 `sqlite_master` 与 `rowid` 按列交集拷贝；PostgreSQL 侧要走 `pg_dump`/`COPY` 的另一套实现",
	],
]);

/**
 * Every production file that depends on a SQLite-only capability, and which ones.
 *
 * Capability lists are stored in `CAPABILITIES` order so the expected/actual comparison is a
 * plain deep-equal and a diff reads cleanly.
 *
 * ⚠️ Regenerate rather than hand-edit when a change is large: this ledger was produced by the
 * same scan the test runs, so `bun test server/db/sqlite-dialect-inventory.guard.test.ts`
 * reports the exact delta to apply.
 */
const DIALECT_INVENTORY: Readonly<Record<string, readonly string[]>> = {
	// The admin VACUUM chain reaches the UI. `usePlatform` gates the button on a backend
	// capability flag, which is why these three are registered but NOT in SQLITE_ONLY_MODULES:
	// they already degrade when the backend says the operation is unsupported.
	"frontend/components/settings/StorageSection.tsx": ["vacuum"],
	"frontend/hooks/usePlatform.ts": ["vacuum"],
	"frontend/lib/api/misc.ts": ["vacuum"],
	// The two backend adapters below hold what used to be inline in `server/db/index.ts`. The
	// capabilities did not move out of the codebase, they moved BEHIND a port.
	"server/db/backend/sqlite-lifecycle.ts": [
		"sqliteCatalog",
		"driver",
		"connectionModule",
		"sqliteCli",
	],
	"server/db/backend/sqlite-maintenance.ts": ["driver", "pragma", "errorCode", "vacuum"],
	"server/db/connection.ts": ["driver", "pragma"],
	"server/db/immediate-transactions.ts": ["driver"],
	"server/db/statement-reuse.ts": ["driver"],
	"server/db/alias-selector-backfill.ts": ["driver"],
	"server/db/data-backfills.ts": ["driver", "sqliteCatalog", "json1"],
	"server/db/ensure-columns.ts": ["driver", "drizzleDialect", "pragma", "sqliteCatalog"],
	"server/db/fts.ts": ["driver", "pragma", "sqliteCatalog", "rowid", "fts5", "insertOr"],
	// The PostgreSQL production wiring (P1) reintroduced two type/lookup-level capabilities
	// into the wiring module: the `bun:sqlite` Database TYPE (the `sqlite` export must carry
	// it even when the PG branch exports a fail-closed proxy instead of a connection) and
	// `getDbPath` (the PG branch acquires the same instance lock at the same path — the lock
	// guards local resources, not the database file). Neither opens a SQLite connection.
	"server/db/index.ts": ["drizzleDialect", "driver", "connectionModule"],
	"server/db/resource-protection-index.ts": ["driver", "sqliteCatalog"],
	"server/services/resource-protection-index.ts": ["driver", "handle"],
	"server/db/integrity-check.ts": ["connectionModule", "sqliteCli"],
	"server/db/integrity-probe-worker.ts": ["driver", "pragma"],
	"server/db/integrity-protocol.ts": ["errorCode"],
	// WAL checkpoints off the main thread: the supervisor, its thread, and the polling policy.
	"server/db/planner-statistics.ts": [
		"driver",
		"pragma",
		"pragmaFn",
		"sqliteCatalog",
		"rowid",
		"indexHint",
	],
	"server/db/wal-checkpointer.ts": ["driver", "pragma"],
	"server/db/wal-checkpointer-worker.ts": ["driver", "connectionModule", "pragma"],
	"server/db/wal-checkpoint-loop.ts": ["driver", "pragma"],
	"server/db/write-lock-probe.ts": ["driver", "pragma"],
	"server/db/write-lock-probe-runtime.ts": ["driver"],
	"server/db/retry-attempt-wait.ts": ["pragma"],
	"server/services/database-lock-diagnostics.ts": ["driver", "handle", "pragma"],
	"server/db/wal-checkpoint-subprocess.ts": ["driver", "pragma"],
	"server/db/migrate-narrator-drafts.ts": ["driver"],
	"server/db/offline-connection.ts": ["connectionModule"],
	// Deferred half of SQLite migration 0207; rowid batches clear dumps in one ordered pass.
	"server/db/legacy-request-storage.ts": ["driver", "pragma", "sqliteCatalog", "rowid"],
	"server/db/run-migrations.ts": [
		"driver",
		"pragma",
		"pragmaFn",
		"sqliteCatalog",
		"insertOr",
		// Bound the migration proof to the published trigger namespace; other triggers remain valid.
		"glob",
		// The `user_git_identities` backfill generates ids inside its INSERT…SELECT, the same
		// way `narrator-service.ts` does for forked transcripts, rather than round-tripping
		// every user row through JS during startup.
		"blobFn",
		// The batched move of legacy tool results before the column drop pages the ledger by rowid.
		"rowid",
	],
	"server/db/schema.ts": ["drizzleDialect", "json1"],
	// Recall dispatches through the search/read ports; dialect-specific access stays there.
	"server/lib/db-worker/recall-conversation-query.ts": ["driver"],
	// Shared Recall authority SQL is compiled per backend; on SQLite the handle is
	// only passed into the worker-required read bridge, never used for inline reads.
	"server/services/search/recall-authority.ts": ["drizzleDialect", "handle"],
	"server/lib/db-resilience.ts": ["driver", "sqliteCli", "pragma", "sqliteCatalog"],
	// Finite diagnostic categories still depend on the engine's error identity, never driver text.
	"server/lib/db-worker/failure.ts": ["errorCode"],
	"server/lib/db-worker/storage-scan-runner.ts": ["driver", "fts5"],
	"server/lib/db-worker/worker-entry.ts": ["driver", "pragma"],
	"server/lib/sql-trace.ts": ["driver"],
	"server/lib/db-worker/select-rows.ts": ["driver"],
	"server/db/worker-read.ts": ["driver", "drizzleDialect"],
	"server/db/worker-read-adapter.ts": ["driver", "nativeClient", "drizzleDialect"],
	"server/lib/db-worker/database-identity.ts": ["driver"],
	"server/lib/db-worker/domain-task-registry.ts": ["driver"],
	"server/lib/db-worker/file-read-snapshots.ts": ["driver"],
	"server/services/tool-edit-preview-reader.ts": ["json1"],
	"server/lib/db-worker/integration-authority-read-task.ts": ["driver"],
	"server/lib/db-worker/select-digest-batch.ts": ["driver"],
	"server/lib/db-worker/select-extended.ts": ["driver"],
	"server/services/search/sqlite-worker-runner.ts": ["connectionModule"],
	// These dual-backend readers dispatch the SQLite branch through the bounded Worker only.
	"server/services/narrator-communication/reader.ts": ["connectionModule", "json1"],
	"server/services/search/communication-candidates.ts": ["connectionModule", "rowid", "fts5"],
	"server/services/agent-runtime/mailbox.ts": ["json1"],
	"server/lib/db-worker/recall-tool-call-query.ts": ["driver"],
	"server/lib/db-worker/recall-tool-page.ts": ["driver"],
	"server/lib/runtime-source.ts": ["json1"],
	"server/routes/storage.ts": ["vacuum"],
	// 固定表清单的导入/导出走的是 SQLite 专属路径：快照由 snapshot-builder-worker 子进程生成
	// （复制后压实），ATTACH + 按列交集拷贝回库，`INSERT OR IGNORE` 跳过已存在的行，
	// `SQLITE_BUSY` 之类的错误码决定重试；源库与目标库都按文件路径打开。
	"server/services/data-portability.ts": [
		"connectionModule",
		"driver",
		"handle",
		"pragma",
		"sqliteCatalog",
		"rowid",
		"insertOr",
		"errorCode",
		"collate",
		// Session model remap filters the imported ids with json_each over a JSON parameter.
		"json1",
	],
	// The per-narrator Spec projection and atomic patch use JSON1 to avoid loading
	// the whole historical layout map. A PG port needs JSON operators, not a full-map read.
	"server/routes/user-preferences.ts": ["handle", "json1"],
	"server/services/agent-runtime/inbox.ts": ["json1"],
	// History/display ports also have PG implementations. Register the SQLite branches
	// and Database types without claiming these main-database modules are SQLite-only.
	"server/services/agent-runtime/model-history-revision.ts": ["driver", "sqliteCatalog"],
	// The trigger renderer emits both dialects; these are its SQLite branch (tool-block phase
	// and sync-queue triggers). The PG branch spells them `::jsonb` and `ON CONFLICT`.
	"server/services/agent-runtime/model-history-revision-sql.ts": ["json1", "insertOr"],
	"server/services/agent-runtime/model-history-source.ts": ["driver"],
	"server/services/agent-runtime/model-history-query.ts": ["driver"],
	"server/services/agent-runtime/model-history-worker.ts": ["driver", "pragma"],
	// Dual-backend snapshot worker: these capabilities belong to its SQLite branch. The catalog
	// probe finds the main database's old snapshot table while it drains into the separate store.
	"server/services/narrator-prefix-snapshots-worker.ts": [
		"driver",
		"connectionModule",
		"pragma",
		"errorCode",
		"sqliteCatalog",
	],
	// 固定表清单的构建同样放在独立进程：`INSERT … SELECT` 与 `VACUUM` 都是 O(数据量) 的同步操作。
	// 目录查询用来确认独立的前缀快照文件里有这张表。
	// The import verifier orders binary identifiers in TEMP and writes an independent
	// allowlist of verified rowids so it never sorts or duplicates the payload bytes.
	"server/db/snapshot-builder-worker.ts": [
		"driver",
		"pragma",
		"collate",
		"vacuum",
		"sqliteCatalog",
		"json1",
		"rowid",
	],
	"server/db/snapshot-protocol.ts": ["json1", "collate"],
	"server/services/narrator-display-page-reader.ts": ["driver"],
	"server/lib/db-worker/display-page-query.ts": ["driver"],
	"server/lib/db-worker/compact-summary-query.ts": ["driver"],
	"server/services/agent-runtime/publication-outbox.ts": ["nativeClient", "rowid"],
	"server/services/agent-runtime/publication.ts": ["json1", "nativeClient"],
	"server/services/agent-runtime/publication-reader.ts": ["driver"],
	// A bounded legacy request probe and a write fence around historical canvas lookups.
	"server/services/artifacts-retention.ts": ["indexHint", "sessionFn"],
	// The injected occupancy source currently uses the SQLite builder; the maintained
	// graph is backend-neutral, so this is not a permanently SQLite-only module.
	"server/services/background-occupancy-store.ts": ["drizzleDialect"],
	"server/services/benchmark-read.ts": ["driver"],
	"server/services/benchmark-service.ts": ["handle", "timeFn"],
	"server/services/chat-service.ts": ["drizzleDialect"],
	// `pragma` and `errorCode` left this file for `backend/sqlite-maintenance.ts`. `vacuum` stays
	// because the admin operation is still exposed from here (through the port), and the chain-
	// end test below depends on that remaining true.
	"server/services/database-cleanup-service.ts": ["handle", "connectionModule", "vacuum", "rowid"],
	"server/lib/db-worker/storage-cleanup-plan-query.ts": ["driver"],
	"server/lib/db-worker/file-revert-selection-body-query.ts": ["driver"],
	"server/services/execution-log-service.ts": ["json1"],
	"server/lib/db-worker/execution-policy-query.ts": ["driver", "json1"],
	"server/services/execution-policy/repository.ts": ["handle"],
	"server/services/external-resource-service.ts": ["json1", "errorCode"],
	"server/services/file-change-blob-catalog.ts": ["drizzleDialect", "pragma"],
	"server/services/file-change-evidence.ts": ["driver", "nativeClient", "drizzleDialect"],
	"server/services/file-change-history-diagnostics.ts": ["errorCode"],
	"server/services/file-change-physical-audit-worker.ts": [
		"driver",
		"pragma",
		"pragmaFn",
		"sqliteCatalog",
		"indexHint",
		"errorCode",
	],
	"server/services/file-change-retention-inventory.ts": [
		"driver",
		"pragma",
		"pragmaFn",
		"sqliteCatalog",
		"rowid",
		"indexHint",
		"json1",
		"glob",
		"collate",
	],
	"server/services/git-changelist-store.ts": ["driver", "pragma", "sqliteCatalog", "errorCode"],
	"server/services/git-current-diff-view.ts": ["rowid"],
	"server/services/git-staging-kernel.ts": ["json1"],
	"server/services/git-staging-worker.ts": ["driver", "pragma"],
	"server/services/integration-authority-service.ts": ["errorCode", "handle"],
	"server/services/narrator-history-detail.ts": ["indexHint", "json1"],
	"server/services/narrator-messages.ts": ["handle", "glob", "indexHint", "drizzleDialect"],
	"server/services/narrator-panel-state.ts": ["json1"],
	// The dashboard's grouped approval count aliases the tool-call table as getPendingPermissions
	// does (narrator-messages.ts), with the SQLite builder's `alias`.
	"server/services/pending-permission-count.ts": ["drizzleDialect"],
	"server/services/subagent-nested.ts": ["json1"],
	"server/services/narrator-persistence.ts": ["handle", "rowid", "indexHint"],
	// Visible translation reads format-2 block history; PG envelopes are still legacy-format.
	"server/services/reasoning-translation-runtime.ts": ["handle", "glob"],
	// Block storage is SQLite-only in P1 (PG envelopes stay legacy-format).
	// The broken-call flag of a tool result is read in SQL so the result itself is not.
	"server/services/narrator-block-sync.ts": [
		"handle",
		"sqliteCatalog",
		"insertOr",
		"rowid",
		"json1",
	],
	// The block index job is SQLite-only like block storage: worker reads, rowid writes.
	"server/services/narrator-block-index.ts": [
		"handle",
		"connectionModule",
		"sqliteCatalog",
		"rowid",
	],
	"server/services/narrator-epochs.ts": ["handle", "json1"],
	// The startup migrations run on both backends: SQLite column types and the synchronous
	// Drizzle handle are used only in the SQLite branch; PostgreSQL goes through BunSQLDatabase.
	"server/services/migration-db.ts": ["drizzleDialect"],
	// Same two-backend shape as migration-db.ts: dialect-bound column types in the plan phase.
	"server/services/aggregation-migration-service.ts": ["drizzleDialect"],
	"server/services/provider-prefix-migration-service.ts": ["drizzleDialect"],
	// The usage ledger is fed from the api_requests rowid cursor after an import; the SQLite
	// driver type is the function's parameter type.
	"server/services/usage-daily.ts": ["driver", "rowid", "blobFn"],
	// The block backfill is SQLite-only like block storage: rowid cursor, worker reads.
	"server/services/narrator-block-backfill.ts": [
		"handle",
		"connectionModule",
		"sqliteCatalog",
		"rowid",
		"insertOr",
		"indexHint",
	],
	// Its reindex reads which blocks the block index already has, by rowid.
	"server/lib/db-worker/block-backfill-query.ts": ["driver", "rowid"],
	// Operations addressed by block id resolve to element ranges from block rows.
	"server/services/narrator-block-targets.ts": ["handle", "json1"],
	// Message protocol v2 (§8): a page's envelopes read their block rows' layouts.
	"server/services/narrator-block-page.ts": ["handle", "json1"],
	// Scans that find envelopes through block rows (SQLite-only, like block storage).
	"server/services/narrator-block-scans.ts": ["handle", "indexHint"],
	// Main-thread Drizzle readers' bodies from block rows (SQLite-only, like block storage).
	"server/services/narrator-body-reads.ts": ["handle", "json1"],
	// Retention fences consult the SQLite body projection before accepting late writes.
	"server/services/narrator-body-writes.ts": ["handle"],
	"server/services/narrator-composer-document.ts": ["handle"],
	"server/lib/db-worker/composer-document-query.ts": ["driver"],
	// The central body reader: selects block-format bodies and assembles them from rows.
	"server/lib/narrator-bodies.ts": ["driver", "pragmaFn", "sqliteCatalog"],
	// Readers that assemble block-format bodies from their rows (SQLite-only, like block
	// storage): exports, the session interchange, and the body length they measure in SQL.
	"server/lib/narrator-body-length.ts": ["json1"],
	"server/services/narrator-export.ts": ["handle", "json1"],
	"server/services/gen-ui/receipt.ts": ["json1"],
	"server/services/gen-ui/input-request.ts": ["json1"],
	"server/services/public-narrator-share-gen-ui.ts": ["json1"],
	"server/services/session-interchange/export.ts": ["handle"],
	"server/services/narrator-turns.ts": ["handle", "sqliteCatalog"],
	// The deleted-session purge shards its deletes on the native connection (SQLite-only).
	"server/services/narrator-purge.ts": ["handle", "rowid", "indexHint"],
	// Lazy refs must reject an ambient native transaction before any async page preparation.
	"server/services/narrator-refs-backfill.ts": ["nativeClient", "blobFn"],
	"server/services/narrator-service.ts": ["blobFn"],
	"server/services/narrator-session.ts": ["handle", "rowid"],
	// The dependent scan reads a narrator's committed directory out of the JSON context column.
	"server/services/narrator-worktree-retirement.ts": ["json1"],
	"server/services/notification-center-maintenance.ts": ["sessionFn"],
	"server/services/oauth-grant-service.ts": ["errorCode"],
	// The SQLite side of `outline/store/read-port.ts`: FTS5 search, and cached raw statements for
	// the reads on every page read's path. The PostgreSQL store answers the same port (search
	// from its pg_trgm shadow table).
	"server/services/outline/store/sqlite-read.ts": ["handle", "rowid", "fts5"],
	// The open-task read names the partial index's own predicate (`json_extract` of the task
	// status) so SQLite uses it; the PostgreSQL store spells the same predicate with `#>>`.
	"server/services/outline/store/sqlite-store.ts": ["json1"],
	// SQLite-gated project indexing uses connection change counters only to invalidate
	// per-pass caches; a PostgreSQL implementation must provide its own revision signal.
	"server/services/project-index.ts": ["handle", "sessionFn"],
	"server/services/revert-history-commit.ts": [
		"driver",
		"nativeClient",
		"drizzleDialect",
		"pragma",
		"pragmaFn",
		"rowid",
		"indexHint",
		"sessionFn",
	],
	"server/services/revert-mutation-journal.ts": ["driver", "nativeClient", "drizzleDialect"],
	"server/services/revert-plan-service.ts": [
		"driver",
		"nativeClient",
		"drizzleDialect",
		"pragma",
		"json1",
	],
	"server/services/revert-selection-service.ts": [
		"driver",
		"nativeClient",
		"rowid",
		"indexHint",
		"json1",
	],
	"server/services/routine-service.ts": ["handle"],
	// The whole search surface, in one file behind `services/search/port.ts`. NOT SQLite-only: a
	// second backend implements the same `SearchStore` contract and this file stops being the
	// answer. `search-service.ts`, `knowledge-service.ts` and the Recall tool used to carry these
	// four capabilities between them; they no longer do.
	"server/services/search/sqlite-store.ts": ["rowid", "timeFn", "fts5"],
	"server/services/snapshot-capture-receipts.ts": ["nativeClient", "pragma"],
	"server/services/storage-scan-queries.ts": [
		"driver",
		"pragma",
		"sqliteCatalog",
		"dbstat",
		"json1",
		"fts5",
		"errorCode",
	],
	// Extract only the dispatch snapshot; PostgreSQL validates and projects the same JSON key.
	"server/services/model-routing-history.ts": ["json1"],
	"server/services/narrator-timeline.ts": ["json1"],
	"server/services/subagent-activity.ts": ["json1"],
	// Only the SQLite branch pins the operation-id seek; PostgreSQL still uses Drizzle's table.
	"server/services/subagent-file-changes.ts": ["drizzleDialect", "indexHint"],
	// Retention runs only on SQLite; `alias` (self-join for child segments) is from sqlite-core.
	"server/services/table-retention-maintenance.ts": ["drizzleDialect"],
	// One-time sharded rowid walk that moves legacy narrator blobs to their side table
	// (SQLite-only; PostgreSQL moves them in its migration).
	"server/services/narrator-context-blobs-backfill.ts": ["driver", "handle", "rowid"],
	// One-time sharded rowid walk that stores old execution targets in the compact form
	// (SQLite-only; PostgreSQL rows keep their full values).
	"server/services/execution-plan-compaction.ts": ["driver", "handle", "rowid"],
	// The search index file, on the index worker's own connections: FTS5 commands and their
	// total_changes() check, rowid writes, PRAGMA synchronous.
	"server/services/block-index-core.ts": [
		"driver",
		"connectionModule",
		"pragma",
		"insertOr",
		"sessionFn",
		"rowid",
		"errorCode",
	],
	"server/services/block-index-worker.ts": ["driver", "connectionModule", "pragma"],
	// The file's FTS5 table and its pairing with the main database (SQLite-only, like search in it).
	"server/db/search-index-store.ts": ["driver", "sqliteCatalog", "fts5", "glob"],
	"server/lib/db-worker/search-index-attach.ts": ["driver", "pragma"],
	// Side-table helpers: the `*Sync`/`*Native` executors are SQLite; `*Query` is portable.
	"server/services/narrator-context-blobs.ts": ["driver", "drizzleDialect"],
	"server/services/token-recalculation-sqlite.ts": ["driver"],
	"server/lib/db-worker/knowledge-entry-query.ts": ["driver"],
	"server/lib/db-worker/knowledge-entry-reader.ts": ["driver"],
	"server/lib/db-worker/recall-reader.ts": ["driver", "json1"],
	"server/services/knowledge/sqlite-read-store.ts": ["handle", "json1"],
	"server/services/search/recall-store.ts": ["handle"],
	"server/services/token-recalculation-worker.ts": ["connectionModule", "pragma"],
	"server/services/tool-continuation-service.ts": ["json1"],
	"server/services/tool-edit-preview.ts": ["handle"],
	"server/lib/db-worker/tool-edit-preview-query.ts": ["driver"],
	"server/services/workspace-modification-view.ts": ["json1", "rowid"],
	// New main-database read/write surfaces remain migration inventory, NOT permanent
	// SQLite-only exemptions.
	"server/lib/disk-safety.ts": ["driver", "errorCode"],
	"server/services/context-composition-history.ts": ["driver"],
	"server/services/file-change-diagnostics.ts": ["errorCode"],
	"server/services/narrator-context-composition.ts": ["driver", "handle"],
	"server/services/narrator-permission.ts": ["json1"],
	"server/services/narrator-question-history.ts": [
		"driver",
		"drizzleDialect",
		"rowid",
		"indexHint",
	],
	"server/services/human-attention-service.ts": ["json1"],
	"server/services/narrator-question-service.ts": ["rowid", "json1"],
	"server/services/tool-input-stream-source.ts": ["handle"],
	"server/lib/db-worker/tool-detail-query.ts": ["driver"],
	"server/services/narrator-tool-detail.ts": ["handle"],
	// The trusted read-only eval program now belongs to the worker adapter, not the source owner.
	"server/services/tool-input-stream-source-worker.ts": ["driver", "pragma"],
	// 用量分桶：SQLite 用 strftime + 按 DST 分段应用的偏移，PostgreSQL 用 date_trunc/AT TIME ZONE。
	// 两个分支都在 usage-bucket-sql.ts 里，PG 分支有真实库测试。
	"server/services/usage-bucket-sql.ts": ["timeFn"],
	"server/services/worktree-resource-metadata-store.ts": ["drizzleDialect"],
	// History retention has an explicit SQLite capability boundary; a PG implementation
	// needs its own async candidate/read/write adapter, rather than opening a second DB.
	"server/lib/db-worker/storage-history-query.ts": ["driver", "rowid", "json1", "timeFn"],
	"server/lib/db-worker/subagent-activity-query.ts": ["driver"],
	"server/services/storage-history-runtime.ts": ["connectionModule"],
	"server/services/storage-history-mutations.ts": [
		"handle",
		"connectionModule",
		"pragma",
		"sessionFn",
	],
	"server/services/storage-history-service.ts": ["rowid"],
	// Exact upload-reference check; the PostgreSQL branch is written out beside it.
	"server/services/storage/upload-reference-predicate.ts": ["json1"],
	"shared/storage-retention.ts": ["rowid"],
	"shared/subagent-tool-summary.ts": ["json1"],
};

// ─────────────────────────────────────────────────────────────────────────────
// Scanning
// ─────────────────────────────────────────────────────────────────────────────

/** Repo-relative path with forward slashes, so the ledger keys are platform-independent. */
function toPosixRelative(absolute: string): string {
	return relative(REPO_ROOT, absolute).split(sep).join("/");
}

/**
 * Whether `posixPath` is out of scope. Every rule is anchored to a path PREFIX or a filename
 * shape — never a bare directory name matched at any depth, which is how an exemption meant
 * for one build directory silently spreads to hand-written code elsewhere in the tree.
 */
function isExempt(posixPath: string): boolean {
	// Tests and their fixtures construct SQLite databases on purpose.
	const fileName = posixPath.slice(posixPath.lastIndexOf("/") + 1);
	if (fileName.includes(".test.") || fileName.includes(".spec.")) return true;
	if (posixPath.includes("/__tests__/")) return true;
	if (posixPath.startsWith("tests/")) return true;

	// Operator CLI tools, run by a human against a local file — not part of the served app.
	if (posixPath.startsWith("server/scripts/")) return true;
	if (posixPath.startsWith("scripts/")) return true;

	// Build output. `server/generated/embedded-changelog.ts` quotes "bun:sqlite" in release
	// notes prose, which is a pure false positive.
	if (posixPath.startsWith("server/generated/")) return true;
	if (posixPath.startsWith("frontend/generated/")) return true;

	// This guard necessarily NAMES every capability it detects.
	if (posixPath === "server/db/sqlite-dialect-inventory.guard.test.ts") return true;

	return false;
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		// Hidden entries hold no production code, and other tests create and delete
		// dot-prefixed probes (compiled-worker tests) while this scan runs.
		if (entry.startsWith(".")) continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) {
			if (SKIP_DIR_NAMES.has(entry)) continue;
			collectSourceFiles(full, out);
			continue;
		}
		if (SCAN_EXTENSIONS.some((ext) => entry.endsWith(ext))) out.push(full);
	}
	return out;
}

/**
 * Blank out line and block comments, preserving byte offsets so reported line numbers still
 * point at the real file. Without this the guard is dominated by its own documentation: the
 * modules below explain their SQLite reasoning at length in JSDoc.
 */
function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
		.replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

interface Finding {
	readonly capability: Capability;
	readonly line: number;
	readonly snippet: string;
}

/** Capabilities used by `source`, in `CAPABILITIES` order, with the first hit's location. */
function scanSource(source: string): Finding[] {
	const code = stripComments(source);
	const findings: Finding[] = [];
	for (const capability of CAPABILITIES) {
		const match = new RegExp(capability.pattern.source, capability.pattern.flags).exec(code);
		if (!match) continue;
		const line = code.slice(0, match.index).split("\n").length;
		findings.push({
			capability,
			line,
			snippet: (source.split("\n")[line - 1] ?? match[0]).trim().slice(0, 120),
		});
	}
	return findings;
}

/**
 * The live inventory: repo-relative path → findings, for all in-scope files.
 *
 * Memoized: the walk reads ~1500 files and several tests below need it. Recomputing per test
 * turned a sub-second guard into a multi-second one, and a slow guard is one people skip.
 */
let scanCache: Map<string, Finding[]> | undefined;

function scanRepository(): Map<string, Finding[]> {
	if (scanCache) return scanCache;
	const result = new Map<string, Finding[]>();
	for (const root of SCAN_ROOTS) {
		for (const absolute of collectSourceFiles(join(REPO_ROOT, root))) {
			const posixPath = toPosixRelative(absolute);
			if (isExempt(posixPath)) continue;
			const findings = scanSource(readFileSync(absolute, "utf8"));
			if (findings.length > 0) result.set(posixPath, findings);
		}
	}
	scanCache = result;
	return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Comparison
// ─────────────────────────────────────────────────────────────────────────────

interface LedgerDiff {
	/** Live capability uses with no matching ledger entry. */
	readonly unregistered: { file: string; finding: Finding }[];
	/** Ledger entries for files the scan no longer finds any usage in. */
	readonly vanishedFiles: string[];
	/** Ledger entries whose specific capability is no longer used by that file. */
	readonly vanishedCapabilities: { file: string; id: string }[];
}

/**
 * Both directions of the comparison, as a pure function of its inputs.
 *
 * Pure so the comparison logic itself is testable on synthetic input: a guard whose only
 * evidence is "it passes against the current repository" cannot distinguish working from
 * vacuously true, which is exactly the failure mode this file exists to prevent elsewhere.
 */
function diffAgainstLedger(
	live: ReadonlyMap<string, readonly Finding[]>,
	ledger: Readonly<Record<string, readonly string[]>>,
): LedgerDiff {
	const unregistered: { file: string; finding: Finding }[] = [];
	for (const [file, findings] of live) {
		const registered = new Set(ledger[file] ?? []);
		for (const finding of findings) {
			if (registered.has(finding.capability.id)) continue;
			unregistered.push({ file, finding });
		}
	}

	const vanishedFiles: string[] = [];
	const vanishedCapabilities: { file: string; id: string }[] = [];
	for (const [file, expected] of Object.entries(ledger)) {
		const findings = live.get(file);
		if (!findings) {
			vanishedFiles.push(file);
			continue;
		}
		const actual = new Set(findings.map((f) => f.capability.id));
		for (const id of expected) {
			if (!actual.has(id)) vanishedCapabilities.push({ file, id });
		}
	}

	return { unregistered, vanishedFiles, vanishedCapabilities };
}

/** Build a synthetic live-inventory map from source strings, for testing the comparison. */
function liveFromSources(sources: Readonly<Record<string, string>>): Map<string, Finding[]> {
	const live = new Map<string, Finding[]>();
	for (const [file, source] of Object.entries(sources)) {
		const findings = scanSource(source);
		if (findings.length > 0) live.set(file, findings);
	}
	return live;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

describe("SQLite dialect inventory guard", () => {
	it("scan surface is non-empty and reaches every root", () => {
		// The comparisons below are only meaningful if the walk actually found files. A failed
		// readdir or an over-broad skip rule would otherwise make every assertion pass on an
		// empty set — the classic way a guard becomes decorative.
		const scanned = SCAN_ROOTS.flatMap((root) =>
			collectSourceFiles(join(REPO_ROOT, root)).map(toPosixRelative),
		);
		expect(scanned.length).toBeGreaterThan(500);
		for (const root of SCAN_ROOTS) {
			expect(scanned.some((p) => p.startsWith(`${root}/`))).toBe(true);
		}
		// Anchors: the connection chokepoint and a known JSON1 user in shared/.
		expect(scanned).toContain("server/db/connection.ts");
		expect(scanned).toContain("shared/subagent-tool-summary.ts");
	});

	it("registers every SQLite-only dependency in production code", () => {
		const { unregistered } = diffAgainstLedger(scanRepository(), DIALECT_INVENTORY);

		if (unregistered.length > 0) {
			const report = unregistered.map(
				({ file, finding }) =>
					`  ${file}:${finding.line}\n` +
					`    capability: ${finding.capability.id} — ${finding.capability.what}\n` +
					`    why it matters: ${finding.capability.why}\n` +
					`    ${finding.snippet}`,
			);
			throw new Error(
				"Unregistered SQLite-only dependencies found in production code.\n\n" +
					"Phase 0 of the dual-database work tracks this surface deliberately: nothing else in " +
					"the pipeline can see it, because SQL templates are opaque to the type checker and " +
					"the tests run on SQLite.\n\n" +
					"Either use a portable construct, or add the capability to DIALECT_INVENTORY in " +
					"server/db/sqlite-dialect-inventory.guard.test.ts (and to SQLITE_ONLY_MODULES if the " +
					"module is deliberately staying on SQLite).\n\n" +
					`${report.join("\n")}\n`,
			);
		}
		expect(unregistered).toHaveLength(0);
	});

	it("has no stale inventory entries", () => {
		const { vanishedFiles, vanishedCapabilities } = diffAgainstLedger(
			scanRepository(),
			DIALECT_INVENTORY,
		);
		const stale = [
			...vanishedFiles.map(
				(file) => `  ${file} — registered, but no SQLite-only usage found (moved, or removed?)`,
			),
			...vanishedCapabilities.map(
				({ file, id }) => `  ${file} — registered capability "${id}" is no longer used`,
			),
		];

		if (stale.length > 0) {
			throw new Error(
				"Stale entries in DIALECT_INVENTORY. A ledger that overstates the remaining work is a " +
					"ledger nobody trusts — drop the entries below.\n\n" +
					`${stale.join("\n")}\n`,
			);
		}
		expect(stale).toHaveLength(0);
	});

	it("self-check: the comparison reports both directions on synthetic input", () => {
		// Without this, "the ledger matches the repo" could equally mean "the comparison is
		// broken and reports nothing". Synthetic sources only — no files are touched.
		const live = liveFromSources({
			"fake/registered.ts": 'import { Database } from "bun:sqlite";',
			"fake/unregistered.ts": 'sqlite.run("VACUUM");',
			"fake/partial.ts": 'import { Database } from "bun:sqlite";',
		});

		const diff = diffAgainstLedger(live, {
			"fake/registered.ts": ["driver"],
			"fake/partial.ts": ["driver", "fts5"],
			"fake/deleted.ts": ["json1"],
		});

		// An unregistered file's usage is reported, with the capability that caused it.
		expect(diff.unregistered.map((u) => [u.file, u.finding.capability.id])).toEqual([
			["fake/unregistered.ts", "vacuum"],
		]);
		// A ledger entry whose file no longer uses anything is reported.
		expect(diff.vanishedFiles).toEqual(["fake/deleted.ts"]);
		// A ledger entry that over-claims one capability is reported for that capability only.
		expect(diff.vanishedCapabilities).toEqual([{ file: "fake/partial.ts", id: "fts5" }]);
		// A correct entry produces nothing in any direction.
		expect(diff.unregistered.some((u) => u.file === "fake/registered.ts")).toBe(false);
		expect(diff.vanishedFiles).not.toContain("fake/registered.ts");
	});

	it("inventory is internally consistent", () => {
		for (const [file, ids] of Object.entries(DIALECT_INVENTORY)) {
			expect(ids.length, `${file} has an empty capability list`).toBeGreaterThan(0);
			expect(new Set(ids).size, `${file} lists a capability twice`).toBe(ids.length);
			for (const id of ids) {
				expect(CAPABILITY_IDS.has(id), `${file} references unknown capability "${id}"`).toBe(true);
			}
			// A registered file that the scan would never visit can never be validated, so the
			// entry would be permanently unfalsifiable.
			expect(isExempt(file), `${file} is registered but exempt from the scan`).toBe(false);
		}

		// Every SQLite-only claim must attach to a registered file: a typo here would look like
		// a documented decision while describing nothing.
		for (const [file, reason] of SQLITE_ONLY_MODULES) {
			expect(
				DIALECT_INVENTORY[file],
				`${file} is marked SQLite-only but not registered`,
			).toBeDefined();
			expect(reason.length, `${file} needs a reason for staying on SQLite`).toBeGreaterThan(0);
		}
	});

	it("capability definitions are unique and documented", () => {
		expect(CAPABILITY_IDS.size).toBe(CAPABILITIES.length);
		for (const capability of CAPABILITIES) {
			expect(capability.what.length, `${capability.id} needs a description`).toBeGreaterThan(0);
			expect(capability.why.length, `${capability.id} needs a rationale`).toBeGreaterThan(0);
			// Global flags would make `exec` stateful across calls and skip every other match.
			expect(capability.pattern.flags, `${capability.id} must not use the /g flag`).not.toContain(
				"g",
			);
		}
	});

	it("self-check: every capability detects source usage and rejects a near miss", () => {
		// A detector must remain effective after its last production caller is removed. Pin
		// both directions with fixtures instead of forcing the application to retain usage.
		// Exact key coverage makes adding a capability without a detector test fail explicitly.
		const fixtures: Readonly<Record<string, readonly [usage: string, nearMiss: string]>> = {
			driver: [
				'import { Database } from "bun:sqlite";',
				'import { DatabaseSync } from "node:sqlite";',
			],
			handle: ['import { sqlite } from "../db";', 'import { db } from "../db";'],
			nativeClient: ["db.$client.query(sql);", "const id = db.$clientId;"],
			connectionModule: [
				'import { openDatabase } from "../db/connection";',
				'import { getDbDir } from "../db/connection";',
			],
			drizzleDialect: [
				'import { drizzle } from "drizzle-orm/bun-sqlite";',
				'import { drizzle } from "drizzle-orm/bun-sql";',
			],
			sqliteCli: ['const cmd = `sqlite3 "db" ".recover"`;', 'const extension = "sqlite3";'],
			pragma: ['q("PRAGMA busy_timeout");', "const pragmaTimeout = 250;"],
			pragmaFn: ['q("SELECT * FROM pragma_table_info(?)");', "pragmaTableInfo();"],
			sqliteCatalog: ['q("SELECT name FROM sqlite_schema");', "const sqliteSchema = {};"],
			dbstat: ['q("SELECT pgsize FROM dbstat");', 'const scanMode = "dbstat";'],
			rowid: ['q("SELECT rowid FROM records");', "const rowId = record.id;"],
			indexHint: ['q("SELECT id FROM records INDEXED BY records_id");', "const INDEXED_BY = true;"],
			json1: ['q("SELECT json_valid(?)");', "const value = JSON.parse(raw);"],
			fts5: [
				'q("SELECT * FROM messages_fts WHERE messages_fts MATCH ?");',
				"const messageFts = [];",
			],
			insertOr: [
				'q("INSERT OR IGNORE INTO records (id) VALUES (?)");',
				'q("INSERT INTO records (id) VALUES (?) ON CONFLICT DO NOTHING");',
			],
			glob: ['q("SELECT id FROM records WHERE name GLOB ?");', "const GLOBAL_SCOPE = {};"],
			blobFn: ['q("SELECT randomblob(16)");', "const randomBlobSize = 16;"],
			timeFn: ['q("SELECT unixepoch()");', "const time = unixEpochMillis();"],
			sessionFn: ['q("SELECT total_changes()");', "const count = changes();"],
			errorCode: ['const code = "SQLITE_BUSY";', 'const note = "SQLITE_BACKUP_NOTE";'],
			collate: ['q("SELECT name COLLATE NOCASE FROM records");', "collateResults(rows);"],
			vacuum: ["await vacuumDatabase();", "const vacuuming = false;"],
		};
		expect(Object.keys(fixtures).sort()).toEqual([...CAPABILITY_IDS].sort());
		for (const capability of CAPABILITIES) {
			const [usage, nearMiss] = fixtures[capability.id];
			const detect = (source: string) => scanSource(source).map((finding) => finding.capability.id);
			expect(detect(usage), `${capability.id} must detect its source fixture`).toContain(
				capability.id,
			);
			expect(detect(nearMiss), `${capability.id} must reject a near miss`).not.toContain(
				capability.id,
			);
			expect(detect(`// ${usage}`), `${capability.id} must ignore commented-out usage`).toEqual([]);
		}
	});

	it("self-check: removed session counters still require registration when reintroduced", () => {
		const file = "fake/session-counter.ts";
		const removed = liveFromSources({ [file]: "export const count = 0;" });
		expect(diffAgainstLedger(removed, {})).toEqual({
			unregistered: [],
			vanishedFiles: [],
			vanishedCapabilities: [],
		});
		for (const counter of ["changes()", "total_changes()", "last_insert_rowid()"] as const) {
			const reintroduced = liveFromSources({ [file]: `q("SELECT ${counter}");` });
			const diff = diffAgainstLedger(reintroduced, {});
			expect(diff.unregistered.map(({ finding }) => finding.capability.id)).toEqual(["sessionFn"]);
			expect(diff.unregistered[0]?.file).toBe(file);
			expect(diffAgainstLedger(reintroduced, { [file]: ["sessionFn"] }).unregistered).toEqual([]);
		}
		expect(diffAgainstLedger(removed, { [file]: ["sessionFn"] }).vanishedFiles).toEqual([file]);
	});

	it("self-check: detects each capability in live code and ignores prose", () => {
		const detect = (source: string) => scanSource(source).map((f) => f.capability.id);

		expect(detect('import { Database } from "bun:sqlite";')).toContain("driver");
		expect(detect('import type { Database } from "bun:sqlite";')).toContain("driver");
		expect(detect('const m = await import("bun:sqlite");')).toContain("driver");
		expect(detect('import { db, sqlite } from "../db";')).toContain("handle");
		expect(detect('import { sqlite } from "@server/db";')).toContain("handle");
		expect(detect('import { drizzle } from "drizzle-orm/bun-sqlite";')).toContain("drizzleDialect");
		expect(detect('import { alias } from "drizzle-orm/sqlite-core";')).toContain("drizzleDialect");
		expect(detect("db.get(sql`PRAGMA busy_timeout`);")).toContain("pragma");
		expect(detect('sqlite.prepare("SELECT * FROM pragma_table_info(?)");')).toContain("pragmaFn");
		expect(detect('sqlite.prepare("SELECT name FROM sqlite_master");')).toContain("sqliteCatalog");
		expect(detect("q(\"SELECT SUM(pgsize) FROM dbstat WHERE schema = 'main'\");")).toContain(
			"dbstat",
		);
		// The placeholder below is fixture text on purpose: real call sites interpolate a column
		// into a `sql``` template, and the scan must still see `json_valid(` through it.
		// intentional fixture, not a template
		expect(detect("sql`AND json_valid(${col})`")).toContain("json1");
		expect(detect("sql`WHERE json_extract(content_json, '$[0].type') = 'compact'`")).toContain(
			"json1",
		);
		expect(detect("`WHERE narrator_messages_fts MATCH ?`")).toContain("fts5");
		expect(detect('"INSERT OR REPLACE INTO projects (id) VALUES (?)"')).toContain("insertOr");

		// Prose is not usage. These exact sentences appear across the repo's JSDoc.
		expect(detect("// bun:sqlite is synchronous, so a busy wait freezes the server")).toEqual([]);
		expect(
			detect("/**\n * `PRAGMA quick_check` reads every page, and json_valid() guards it.\n */"),
		).toEqual([]);
		expect(detect("/* FTS5 tables like narrator_messages_fts are rebuilt here. */")).toEqual([]);

		// Type-level lookalikes are not SQL. Both are real shapes in this codebase and both
		// were false positives in an earlier revision of this guard.
		expect(detect('scanMode: "dbstat" | "approximate";')).toEqual([]);
		expect(detect("interface Report { dbstatSupported: boolean; }")).toEqual([]);
	});

	it("self-check: detects the handle in every import form", () => {
		const detect = (source: string) => scanSource(source).map((f) => f.capability.id);

		// The form that a static-import-only pattern missed: `services/routine-service.ts`
		// reaches the raw connection through a lazy import and read as clean for it.
		expect(detect('const { sqlite } = await import("../db");')).toContain("handle");
		expect(detect('const { db, sqlite } = await import("../../db");')).toContain("handle");
		expect(detect('const { sqlite } = await import("@server/db/index");')).toContain("handle");
		expect(detect('const h = (await import("../db")).sqlite;')).toContain("handle");
		expect(detect('import * as database from "../db";')).toContain("handle");
		expect(detect('import * as database from "@server/db";')).toContain("handle");

		// Not the main database module, so not this capability. `db/schema` and `db/connection`
		// carry their own capabilities (`drizzleDialect`, `connectionModule`) and must not be
		// folded into `handle`, which specifically means "holds the native connection".
		expect(detect('import { narrators } from "../db/schema";')).toEqual([]);
		expect(detect('const { sqliteTable } = await import("../db/schema");')).toEqual([]);
		// A same-named export from an unrelated module is not the shared handle.
		expect(detect('import { sqlite } from "./local-sqlite-helper";')).toEqual([]);
	});

	it("self-check: detects the `$client` escape hatch without matching similar names", () => {
		const detect = (source: string) => scanSource(source).map((f) => f.capability.id);

		// These modules take the native connection as a parameter, so no import reveals them.
		expect(detect("if (this.db.$client.inTransaction) return;")).toContain("nativeClient");
		expect(detect("readonly $client: Database;")).toContain("nativeClient");
		expect(detect('type Root = Pick<typeof db, "transaction" | "$client">;')).toContain(
			"nativeClient",
		);
		expect(detect("legacyBoundaries.get(db.$client);")).toContain("nativeClient");

		// The trailing `\b` is what keeps these out.
		expect(detect("const id = payload.$clientId;")).toEqual([]);
		expect(detect("interface Meta { $clientVersion: string }")).toEqual([]);
	});

	it("self-check: detects the SQLite connection module without the directory helper", () => {
		const detect = (source: string) => scanSource(source).map((f) => f.capability.id);

		expect(detect('import { openDatabase } from "./connection";')).toContain("connectionModule");
		expect(detect('import { getDbPath, openDatabase } from "./connection";')).toContain(
			"connectionModule",
		);
		expect(detect('import { getDbPath } from "@server/db/connection";')).toContain(
			"connectionModule",
		);
		expect(detect('import { getDbPath } from "../db/connection";')).toContain("connectionModule");

		// `getDbDir` is the NarraFork home directory, not a database artifact:
		// `lib/pack-archives.ts` uses it to place archives. Flagging it would register a file
		// with no storage-engine dependency at all.
		expect(detect('import { getDbDir } from "../db/connection";')).toEqual([]);
		// A different module that happens to be called `connection`.
		expect(detect('import { openSocket } from "./connection";')).toEqual([]);
	});

	it("self-check: detects catalog, rowid and index hints without camelCase collisions", () => {
		const detect = (source: string) => scanSource(source).map((f) => f.capability.id);

		// `sqlite_schema` is the spelling the newer storage/retention/revert code uses; a
		// `sqlite_master`-only pattern read four such files as clean.
		expect(detect("q(\"SELECT sql FROM sqlite_schema WHERE type='trigger'\");")).toContain(
			"sqliteCatalog",
		);
		expect(detect('q("SELECT type FROM main.sqlite_schema WHERE name = ?");')).toContain(
			"sqliteCatalog",
		);

		expect(detect("`JOIN narrator_messages m ON m.rowid = narrator_messages_fts.rowid`")).toContain(
			"rowid",
		);
		expect(detect('q("SELECT max(rowid) FROM background_tasks");')).toContain("rowid");
		// `rowId` is this codebase's TypeScript name for an opaque page cursor. Matching it
		// would flag frontend hooks and services that never touch the SQL column.
		expect(detect("nextCursor?: { changedAt: string; rowId: string } | null;")).toEqual([]);
		expect(detect("function pluginGrantRowId(id: string): string { return id; }")).toEqual([]);
		expect(detect("const rowIdx = rows.indexOf(row);")).toEqual([]);

		expect(
			detect('q("SELECT id FROM narrator_message_refs INDEXED BY idx_narrator_refs_seq");'),
		).toContain("indexHint");
		expect(detect('q("SELECT digest FROM t NOT INDEXED WHERE digest > ?");')).toContain(
			"indexHint",
		);
		expect(detect("const indexedByName = new Map();")).toEqual([]);
		expect(detect("const isIndexed = true;")).toEqual([]);
	});

	it("self-check: detects SQLite builtins without matching similar identifiers", () => {
		const detect = (source: string) => scanSource(source).map((f) => f.capability.id);

		// In-SQL id generation for bulk INSERT…SELECT (fork, refs backfill).
		// intentional fixture, not a template
		expect(detect("sql`SELECT lower(hex(randomblob(16))), ${id}`")).toContain("blobFn");
		expect(detect('q("SELECT zeroblob(32)");')).toContain("blobFn");
		expect(detect("const randomBlobSize = 16;")).toEqual([]);

		expect(
			detect('q("SET d = CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER)");'),
		).toContain("timeFn");
		expect(detect("q(\"SELECT strftime('%s', 'now')\");")).toContain("timeFn");
		expect(detect("const julian = calendarDay(1);")).toEqual([]);

		expect(detect('q("SELECT changes() AS value");')).toContain("sessionFn");
		expect(detect('q("SELECT total_changes() AS value");')).toContain("sessionFn");
		expect(detect('q("SELECT last_insert_rowid()");')).toContain("sessionFn");
		expect(detect("const n = countTotalChanges();")).toEqual([]);
		expect(detect("const n = changes();")).toEqual([]);
		expect(detect("const n = state.changes();")).toEqual([]);

		// intentional fixture, not a template
		expect(detect("`WHERE ${column} COLLATE BINARY = ?`")).toContain("collate");
		expect(detect('q("ORDER BY name COLLATE NOCASE");')).toContain("collate");
		expect(detect("const collated = collateResults(rows);")).toEqual([]);
	});

	it("self-check: detects GLOB without matching GLOBAL identifiers", () => {
		const detect = (source: string) => scanSource(source).map((f) => f.capability.id);

		// intentional fixture, not a template
		expect(detect("sql`${narrators.variant} GLOB 'subagent:*'`")).toContain("glob");
		// intentional fixture, not a template
		expect(detect("`CASE WHEN ${column} NOT GLOB '*[^a-zA-Z_0-9]*' THEN ${column} END`")).toContain(
			"glob",
		);
		expect(detect('q("SELECT 1 FROM t WHERE name GLOB ?");')).toContain("glob");

		// All four shapes below are real occurrences in this repository, and every one of them
		// matched an earlier `\bGLOB\b`-style pattern.
		expect(detect('env.GIT_CONFIG_GLOBAL = "/dev/null";')).toEqual([]);
		expect(detect("const MAX_GLOBAL_PROMPT_BYTES = 200_000;")).toEqual([]);
		expect(detect('export const GLOBAL_SCOPE: AclScope = { type: "global", id: null };')).toEqual(
			[],
		);
		expect(detect('const line = "- The GLOBAL knowledge base is the source of truth.";')).toEqual(
			[],
		);
	});

	it("self-check: detects SQLite error identity without matching unrelated constants", () => {
		const detect = (source: string) => scanSource(source).map((f) => f.capability.id);

		expect(detect("/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(message);")).toContain(
			"errorCode",
		);
		expect(detect("return /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(msg);")).toContain(
			"errorCode",
		);
		expect(detect("/unique constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(String(error));")).toContain(
			"errorCode",
		);
		expect(detect("if (error instanceof SQLiteError) throw error;")).toContain("errorCode");

		// Anchored to the known code names, so a prefix lookalike does not match.
		expect(detect('const label = "SQLITEISH";')).toEqual([]);
		expect(detect("const SQLITE_LIKE_MODE = 1;")).toEqual([]);
	});

	it("self-check: detects the VACUUM chain without matching prose or variables", () => {
		const detect = (source: string) => scanSource(source).map((f) => f.capability.id);

		expect(detect('sqlite.run("VACUUM");')).toContain("vacuum");
		expect(detect("async vacuumDatabase(): Promise<DatabaseVacuumResult> {")).toContain("vacuum");
		expect(detect("const result = await api.vacuumDatabase();")).toContain("vacuum");
		expect(detect("vacuumSupported: boolean;")).toContain("vacuum");

		// Case-sensitive, so lowercase prose and unrelated variables stay out.
		expect(detect("const message = 'vacuum the database during a maintenance window';")).toEqual(
			[],
		);
		expect(detect("const vacuumHint = t('storageDatabaseVacuumDisabled');")).toEqual([]);
		expect(detect("setDatabaseVacuuming(true);")).toEqual([]);
	});

	it("self-check: exemptions are prefix-anchored, not name-matched at any depth", () => {
		expect(isExempt("server/db/fts.test.ts")).toBe(true);
		expect(isExempt("server/services/__tests__/knowledge-smoke.ts")).toBe(true);
		expect(isExempt("tests/fixtures/knowledge-grants.ts")).toBe(true);
		expect(isExempt("server/scripts/approve-all.ts")).toBe(true);
		expect(isExempt("scripts/purge-test-pollution.ts")).toBe(true);
		expect(isExempt("server/generated/embedded-changelog.ts")).toBe(true);

		// Production code is never exempt — including files whose names merely resemble the
		// exempt shapes. `services/` is not `server/scripts/`, and a module named after tests
		// still ships.
		expect(isExempt("server/db/connection.ts")).toBe(false);
		expect(isExempt("server/services/search-service.ts")).toBe(false);
		expect(isExempt("server/services/benchmark-service.ts")).toBe(false);
		expect(isExempt("shared/subagent-tool-summary.ts")).toBe(false);
		expect(isExempt("server/lib/scripts-helper.ts")).toBe(false);
		expect(isExempt("server/services/generated-image-service.ts")).toBe(false);
		expect(isExempt("frontend/components/settings/StorageSection.tsx")).toBe(false);
	});

	it("SQLite-only modules are the intentional floor, not the whole ledger", () => {
		// The point of the distinction: most registered files are candidates for the port, a
		// minority is staying. If these two ever coincide, the ledger has stopped tracking
		// migration work and become a list of things nobody plans to change.
		const registered = Object.keys(DIALECT_INVENTORY);
		expect(SQLITE_ONLY_MODULES.size).toBeLessThan(registered.length);
		for (const file of SQLITE_ONLY_MODULES.keys()) {
			expect(registered).toContain(file);
		}

		// The SQLite engine adapters behind `server/db/backend/`. A server-managed engine has no
		// local file to `.recover` and no `VACUUM`; it answers `notApplicable` rather than
		// inheriting a stub, so these are the floor and not migration work.
		expect(SQLITE_ONLY_MODULES.has("server/db/backend/sqlite-lifecycle.ts")).toBe(true);
		expect(SQLITE_ONLY_MODULES.has("server/db/backend/sqlite-maintenance.ts")).toBe(true);
	});

	it("main-database port adapters are pending work, not the SQLite floor", () => {
		// The other half of the distinction above, and the one that decays silently. These
		// files are SQLite implementations of a port whose whole purpose is that a second backend
		// supplies a DIFFERENT implementation of the same contract. Marking them SQLite-only
		// would read as "the port has nothing left to do", which is exactly backwards.
		//
		// The test is on the SQLITE_ONLY_MODULES membership rather than on the capability lists,
		// because the capabilities will legitimately change as the port matures while the
		// classification must not.
		for (const file of ["server/services/search/sqlite-store.ts"]) {
			expect(DIALECT_INVENTORY[file], `${file} must be registered`).toBeDefined();
			expect(
				SQLITE_ONLY_MODULES.has(file),
				`${file} implements a main-database port and is replaced by a second backend, so it is not the SQLite floor`,
			).toBe(false);
		}
	});

	it("the admin VACUUM chain is registered end to end", () => {
		// The reason this is pinned by name: the frontend was previously outside the scan's
		// reach, so the ledger described VACUUM as a backend-only concern while a button in
		// settings called it. A capability whose chain is registered in the middle but not at
		// the ends understates the work and misleads whoever reads the ledger first.
		//
		// `backend/sqlite-maintenance.ts` is now the end that actually runs the statement — the
		// cleanup service asks the maintenance port. Both are listed: dropping either would let
		// the chain be registered at the UI and at the service while the engine call itself went
		// unregistered, which is the same understatement in a new place.
		for (const file of [
			"frontend/components/settings/StorageSection.tsx",
			"frontend/lib/api/misc.ts",
			"server/routes/storage.ts",
			"server/services/database-cleanup-service.ts",
			"server/db/backend/sqlite-maintenance.ts",
		]) {
			expect(DIALECT_INVENTORY[file], `${file} must register the VACUUM chain`).toContain("vacuum");
		}
	});

	it("the `sqlite` handle is exported from exactly one module", () => {
		// `handle` findings are only meaningful while `server/db/index.ts` is the single source
		// of the native connection. A second export site would make the import pattern above
		// miss real usage while still passing.
		const source = readFileSync(join(REPO_ROOT, "server", "db", "index.ts"), "utf8");
		expect(source).toContain("export { sqlite }");

		const otherExporters = SCAN_ROOTS.flatMap((root) =>
			collectSourceFiles(join(REPO_ROOT, root)),
		).filter((absolute) => {
			const posixPath = toPosixRelative(absolute);
			if (posixPath === "server/db/index.ts" || isExempt(posixPath)) return false;
			const code = stripComments(readFileSync(absolute, "utf8"));
			return /\bexport\s*\{[^}]*\bsqlite\b[^}]*\}\s*;/.test(code);
		});
		expect(otherExporters.map(toPosixRelative)).toEqual([]);
	});
});
