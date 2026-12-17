/**
 * The dialect-neutral part of the rate-limited `narrators.updated_at` activity touch
 * (see `narrator-activity-touch.ts`). No schema or database import, so the PostgreSQL
 * runtime modules can share it.
 */
import { type SQL, sql } from "drizzle-orm";

/** How stale `updated_at` must be before an activity event rewrites it. */
export const NARRATOR_ACTIVITY_TOUCH_WINDOW_MS = 30_000;

/** The stamp an activity touch writes, and the bound below which the stored value is stale. */
export function narratorActivityStamp(nowMs = Date.now()): { at: string; staleBefore: string } {
	return {
		at: new Date(nowMs).toISOString(),
		staleBefore: new Date(nowMs - NARRATOR_ACTIVITY_TOUCH_WINDOW_MS).toISOString(),
	};
}

/**
 * The stale condition over an `updated_at` column (either dialect's table). Values written
 * as `datetime('now')` ("YYYY-MM-DD HH:MM:SS") sort below the ISO stamp of the same second,
 * so they count as stale and get one touch: the safe side.
 */
export function narratorActivityStaleSql(updatedAt: unknown, staleBefore: string): SQL {
	return sql`(${updatedAt} IS NULL OR ${updatedAt} < ${staleBefore})`;
}
