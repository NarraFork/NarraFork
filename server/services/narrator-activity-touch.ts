/**
 * Rate-limited activity marks on `narrators.updated_at`.
 *
 * Every streamed block, tool result, recipient ref change and delivery receipt used to
 * stamp `updated_at` on the wide `narrators` row, one full row rewrite (and a list index
 * update) per event, next to a message-version bump that already lives on the narrow
 * `narrator_runtime` row. Readers only use `updated_at` as a coarse activity time: list
 * and search order, cursors with an id tiebreak, and "recent days" filters. So an activity
 * touch only writes when the stored value is older than `NARRATOR_ACTIVITY_TOUCH_WINDOW_MS`;
 * inside the window it is a no-op that rewrites nothing.
 *
 * Writes that change the narrator itself (status, title, model, settings, context state)
 * keep stamping `updated_at` exactly. A touch never moves the value backwards: it only
 * writes when the stored value is older than the window, so a later stored time stays.
 */
import { and, inArray, type SQL } from "drizzle-orm";
import type { db } from "../db";
import { narrators } from "../db/schema";
import { narratorActivityStaleSql, narratorActivityStamp } from "./narrator-activity-stamp";

export { NARRATOR_ACTIVITY_TOUCH_WINDOW_MS } from "./narrator-activity-stamp";

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type SqliteWriter = DbTx | typeof db;

/** Touch the narrators `target` matches (ids, or an SQL over `narrators`), at most once a window. */
export function touchNarratorActivitySync(
	tx: SqliteWriter,
	target: readonly string[] | SQL | undefined,
	nowMs = Date.now(),
): void {
	if (!target) return;
	let where: SQL;
	if (Array.isArray(target)) {
		if (target.length === 0) return;
		where = inArray(narrators.id, [...target]);
	} else {
		where = target as SQL;
	}
	const stamp = narratorActivityStamp(nowMs);
	(tx as DbTx)
		.update(narrators)
		.set({ updatedAt: stamp.at })
		.where(and(where, narratorActivityStaleSql(narrators.updatedAt, stamp.staleBefore)))
		.run();
}
