/**
 * search-index-attach.ts — reading the search index file (`server/db/search-index-store.ts`) from
 * a read worker's connection to the main database.
 */

import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";

/** The schema name under which a read connection attaches the index file. */
export const SEARCH_INDEX_SCHEMA = "search_index";

/** The file each connection has attached. */
const attached = new WeakMap<Database, string>();

/**
 * Attach the index file to a read connection, unless it is. A file that had to be started over is
 * a new one under the same name: the old one is let go of. Throws when there is none.
 */
export function attachSearchIndex(sqlite: Database, path: string): void {
	const { dev, ino, birthtimeMs } = statSync(path);
	const file = `${path}:${dev}:${ino}:${birthtimeMs}`;
	if (attached.get(sqlite) === file) return;
	if (attached.delete(sqlite)) sqlite.run(`DETACH DATABASE ${SEARCH_INDEX_SCHEMA}`);
	sqlite.query(`ATTACH DATABASE ? AS ${SEARCH_INDEX_SCHEMA}`).run(path);
	attached.set(sqlite, file);
	try {
		sqlite.run(`PRAGMA ${SEARCH_INDEX_SCHEMA}.cache_size = -4000`);
		sqlite.run(`PRAGMA ${SEARCH_INDEX_SCHEMA}.mmap_size = 268435456`);
	} catch {
		// Tuning is best-effort.
	}
}
