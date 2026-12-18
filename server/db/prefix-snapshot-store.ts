/**
 * Where the SQLite prefix snapshot store lives, and its one table.
 *
 * Prefix snapshots (`narrator_text_snapshots`: frozen system prompts, tool definitions and
 * their manifests) are content-addressed, immutable and often multi-MiB. They used to live in
 * the main database, written by a background worker on a second connection; every such write
 * held the main database's single write lock and grew its WAL. They now live in their own
 * file next to the main database, so those writes never contend with the main thread.
 *
 * This module imports only `node:path`: the export snapshot subprocess uses it too, and that
 * process must not load application modules.
 */
import { basename, dirname, join } from "node:path";

/** `narrafork.db` → `narrafork-prefix-snapshots.db`, in the same directory. */
export function prefixSnapshotStorePath(mainDbPath: string): string {
	const name = basename(mainDbPath);
	const stem = name.toLowerCase().endsWith(".db") ? name.slice(0, -3) : name;
	return join(dirname(mainDbPath), `${stem}-prefix-snapshots.db`);
}

/** Same columns as the legacy main-database table, so archives and copies stay identical. */
export const PREFIX_SNAPSHOT_STORE_DDL =
	"CREATE TABLE IF NOT EXISTS narrator_text_snapshots (sha256 TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, byte_size INTEGER NOT NULL, created_at TEXT NOT NULL)";
