/**
 * search-index-store.ts — where the block search index lives, and how it is paired with the main
 * database.
 *
 * `narrator_blocks_fts` (docs/BLOCK_STORAGE-DESIGN.md §4.6) used to sit in the main database. An
 * FTS5 commit also merges older segments, a cost that has nothing to do with how much was
 * written: a 26-character entry held the main database's only write lock for 2.7 s on a real
 * install. The index now has a file of its own, written only by the index worker
 * (`services/block-index-worker.ts`), so its commits and merges lock nobody else out.
 *
 * Two files share no transaction, so each records what it knows of the other:
 *   - `epoch`, drawn when the file is created, must be the same in both;
 *   - `seq` counts the batches of changes taken over. The file commits (synced) before the main
 *     database does, so it is normally equal, or one ahead after a crash in between.
 * A file that is missing, foreign or behind is rebuilt in the background; a main database that
 * lost its last commits (power loss, a restored backup) has the changes since then repeated.
 *
 * SQLite only. The read workers and the index worker import this: nothing here may reach
 * `server/db/index.ts`.
 */

import type { Database } from "bun:sqlite";
import { basename, dirname, join } from "node:path";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";

/** `narrafork.db` → `narrafork-search-index.db`, in the same directory. */
export function searchIndexStorePath(mainDbPath: string): string {
	const name = basename(mainDbPath);
	const stem = name.toLowerCase().endsWith(".db") ? name.slice(0, -3) : name;
	return join(dirname(mainDbPath), `${stem}-search-index.db`);
}

/**
 * Create the block index table: trigram, keyed by the block row's rowid, contentless — its text
 * is a function of the block and its adopted ledger result, so no copy is stored. Rows are
 * removed by rowid, which needs `contentless_delete` (SQLite 3.43+); an older system SQLite gets
 * an ordinary FTS5 table instead, which supports the same statements.
 */
export function createBlockIndexTable(sqlite: Database): void {
	try {
		sqlite.run(`
			CREATE VIRTUAL TABLE narrator_blocks_fts USING fts5(
				text, content='', contentless_delete=1, tokenize='trigram'
			)
		`);
	} catch (error) {
		logger.info("SQLite lacks contentless_delete; the block index stores its text", {
			error: String(error),
		});
		sqlite.run("CREATE VIRTUAL TABLE narrator_blocks_fts USING fts5(text, tokenize='trigram')");
	}
}

// ─── The main database's side of the pairing ─────────────────────────────────

/** `maintenance_jobs` rows: `cursor` holds the number, `complete` whether search reads the file. */
const LINK_JOB = "block_index_file";
const EPOCH_JOB = "block_index_file_epoch";

export interface SearchIndexLink {
	epoch: number;
	/** The last batch of changes the main database knows the file has. */
	seq: number;
	/** Search reads the file; the main database has no block index any more. */
	inFile: boolean;
}

function hasTable(sqlite: Database, name: string): boolean {
	return !!sqlite.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** Null when no index file was ever created for this database. */
export function readSearchIndexLink(sqlite: Database): SearchIndexLink | null {
	if (!hasTable(sqlite, "maintenance_jobs")) return null;
	const job = sqlite.query<{ cursor: number; complete: number }, [string]>(
		"SELECT cursor, complete FROM maintenance_jobs WHERE job = ?",
	);
	const link = job.get(LINK_JOB);
	if (!link) return null;
	return { epoch: job.get(EPOCH_JOB)?.cursor ?? 0, seq: link.cursor, inFile: !!link.complete };
}

export function writeSearchIndexLink(sqlite: Database, link: SearchIndexLink): void {
	const write = sqlite.query(
		`INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(job) DO UPDATE SET cursor = excluded.cursor, complete = excluded.complete,
			updated_at = excluded.updated_at`,
	);
	const now = new Date().toISOString();
	write.run(EPOCH_JOB, link.epoch, 1, now);
	write.run(LINK_JOB, link.seq, link.inFile ? 1 : 0, now);
}

export function writeSearchIndexSeq(sqlite: Database, seq: number): void {
	sqlite
		.query("UPDATE maintenance_jobs SET cursor = ?, updated_at = ? WHERE job = ?")
		.run(seq, new Date().toISOString(), LINK_JOB);
}

/**
 * The file's entries no longer match the block rows (their rowids may have moved): no file has
 * epoch 0, so the worker rebuilds it when it next opens.
 */
export function disownSearchIndex(sqlite: Database): void {
	sqlite.query("UPDATE maintenance_jobs SET cursor = 0 WHERE job = ?").run(EPOCH_JOB);
}

// ─── The index left behind in the main database ──────────────────────────────

const RETIRED_PREFIX = "narrator_blocks_fts_old";
const RETIRED_TABLE = /^narrator_blocks_fts_old\d*$/;

/** Block indexes the main database no longer uses, renamed until they are cleared. */
export function retiredBlockIndexes(sqlite: Database): string[] {
	return (
		sqlite
			.query(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'narrator_blocks_fts_old*'",
			)
			.all() as Array<{ name: string }>
	)
		.map((row) => row.name)
		.filter((name) => RETIRED_TABLE.test(name));
}

/**
 * Take the main database's block index out of use. Dropping it frees every page in one
 * transaction (seconds for a large one), so it is only renamed here, which is quick; the index
 * worker clears it a little at a time. An older version that opens the database meanwhile finds
 * no `narrator_blocks_fts` and starts one of its own, rather than one half cleared.
 */
export function retireMainBlockIndex(sqlite: Database): void {
	sqlite.run("DROP TRIGGER IF EXISTS narrator_blocks_fts_delete");
	if (!hasTable(sqlite, "narrator_blocks_fts")) return;
	const taken = new Set(retiredBlockIndexes(sqlite));
	let name = RETIRED_PREFIX;
	for (let n = 2; taken.has(name); n++) name = `${RETIRED_PREFIX}${n}`;
	sqlite.run(`ALTER TABLE narrator_blocks_fts RENAME TO ${name}`);
}

/** Drop what the worker has not cleared yet; only inside a maintenance window (VACUUM). */
export function dropRetiredBlockIndexes(sqlite: Database): void {
	for (const name of retiredBlockIndexes(sqlite)) sqlite.run(`DROP TABLE ${name}`);
}

// ─── Which index search reads, in this process ───────────────────────────────

const location = hotSafe("search-index-store:location", () => ({
	inFile: false,
	/** Settles once the worker has checked the file (or failed to): until then it may be replaced. */
	checked: Promise.resolve() as Promise<void>,
}));

/** Whether search reads the index file rather than the main database's block index. */
export function isBlockIndexInFile(): boolean {
	return location.inFile;
}

export function setBlockIndexInFile(inFile: boolean): void {
	location.inFile = inFile;
}

/** Hold queries on the file back until `checked` settles. */
export function setSearchIndexChecked(checked: Promise<void>): void {
	location.checked = checked;
}

export function searchIndexChecked(): Promise<void> {
	return location.checked;
}
