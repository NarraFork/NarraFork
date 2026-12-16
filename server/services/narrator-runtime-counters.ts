/**
 * The narrow per-narrator counters (`narrator_runtime`), kept off the wide `narrators` row.
 * Dialect-neutral SQL (SQLite and PostgreSQL), so raw callers on either backend share it.
 *
 * The model-history revision moved here with contract v6: its triggers write the side row,
 * created on the first bump and seeded from the legacy `narrators.model_history_revision`.
 * Until a narrator's first bump the legacy value is the current one.
 */

/** The revision a reader sees for `narrators` row `alias` (side row, else the legacy seed). */
export function modelHistoryRevisionSql(alias: string): string {
	return `COALESCE((SELECT model_history_revision FROM narrator_runtime WHERE narrator_id = ${alias}.id), ${alias}.model_history_revision)`;
}

/** One bump for narrator `?`, as the v6 triggers write it (a tombstoned narrator included). */
export const BUMP_MODEL_HISTORY_REVISION_SQL = `INSERT INTO narrator_runtime (narrator_id, model_history_revision)
	SELECT id, model_history_revision + 1 FROM narrators WHERE id = ?
	ON CONFLICT (narrator_id) DO UPDATE SET model_history_revision = narrator_runtime.model_history_revision + 1`;
