/**
 * When a scheduled task stops by itself.
 *
 * - `runsLeft`: how many more times it comes due. Every due time uses one up, also one that is
 *   skipped; "Run now" does not. Null has no limit, and 0 means that the task has ended.
 * - `endsOn`: the last day it may come due, `YYYY-MM-DD` in the task's own time zone.
 * - A task that runs once has a date and time instead of a cron pattern, and `runsLeft` 1.
 */
export const SCHEDULED_RUNS_LEFT_MAX = 10_000;

const ONCE = /^\d{4}-\d{2}-\d{2}T/;
/** `2027-01-03T07:00:00`, read in the task's time zone like a cron pattern. */
export function isOnceSchedule(cronExpr: string): boolean {
	return ONCE.test(cronExpr.trim());
}

export function hasScheduledTaskEnded(task: { runsLeft: number | null }): boolean {
	return task.runsLeft === 0;
}
