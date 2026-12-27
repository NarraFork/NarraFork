/**
 * How one run of a scheduled task stands. A run is a dispatch the schedule gives to a session, so
 * only the session's receipt says that it is done:
 *
 * - `running`: dispatched, no receipt yet;
 * - `delivered`: the session sent its receipt (`result`), which may also say what blocked it;
 * - `undelivered`: the session stopped without one;
 * - `failed`: it could not be dispatched, or its session ended with an error;
 * - `skipped`: not dispatched, `error` says why.
 *
 * `success` is what runs from before receipts have: the prompt was sent, and no more is known.
 */
export const SCHEDULED_RUN_STATUSES = [
	"running",
	"delivered",
	"undelivered",
	"failed",
	"skipped",
	"success",
] as const;
export type ScheduledRunStatus = (typeof SCHEDULED_RUN_STATUSES)[number];

export const SCHEDULED_RUN_RESULT_MAX = 4000;
