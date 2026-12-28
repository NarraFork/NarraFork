import { Cron } from "croner";

/** Largest value of each cron field: second, minute, hour, day, month, weekday. */
const FIELD_MAX = [59, 59, 23, 31, 12, 7];

/**
 * Croner 10 accepted a stepped range whose upper bound is past the field's maximum as long as
 * no step landed there (`0 1-24/2 * * *`); croner 11 rejects the range itself. Such tasks are
 * already saved, so lower the bound to the maximum, which selects the same values. A range
 * that does step past the maximum was always invalid and is left for croner to reject.
 */
function clampSteppedRanges(cronExpr: string): string {
	const fields = cronExpr.trim().split(/\s+/);
	if (fields.length < 5) return cronExpr;
	const firstField = fields.length === 5 ? 1 : 0;
	return fields
		.map((field, index) => {
			const max = FIELD_MAX[index + firstField];
			if (max === undefined) return field;
			return field
				.split(",")
				.map((part) => {
					const match = /^(\d+)-(\d+)\/(\d+)$/.exec(part);
					if (!match) return part;
					const [from = 0, to = 0, step = 0] = match.slice(1).map(Number);
					if (from > max || to <= max || step === 0) return part;
					const last = from + Math.floor((to - from) / step) * step;
					return last > max ? part : `${from}-${max}/${step}`;
				})
				.join(",");
		})
		.join(" ");
}

function parseCron(cronExpr: string, timezone?: string | null): Cron {
	return new Cron(clampSteppedRanges(cronExpr), timezone ? { timezone } : undefined);
}

/**
 * Compute the next fire time (ISO string) strictly after `from` for a cron
 * expression. Returns null if the pattern never fires again or is invalid.
 */
export function nextCronRun(
	cronExpr: string,
	timezone?: string | null,
	from: Date = new Date(),
): string | null {
	try {
		const cron = parseCron(cronExpr, timezone);
		const next = cron.nextRun(from);
		return next ? next.toISOString() : null;
	} catch {
		return null;
	}
}

/**
 * Validate a cron expression (and optional timezone). croner validates the
 * timezone lazily (on the first nextRun() call, not at construction), so we
 * force an evaluation here to catch invalid IANA timezone names.
 */
export function isValidCron(cronExpr: string, timezone?: string | null): boolean {
	try {
		const cron = parseCron(cronExpr, timezone);
		// croner treats syntactically-valid-but-never-firing patterns (e.g. "0 0 30 2 *"
		// — Feb 30th) as parseable, returning null from nextRun() instead of throwing.
		// Reject those here so the Zod refine catches them up front, keeping validation
		// in one layer instead of leaking to the service-level nextRunAt guard.
		return cron.nextRun() !== null;
	} catch {
		return false;
	}
}

/** Why the expression cannot be scheduled at all, or null if it parses (even if it never fires again). */
export function cronParseError(cronExpr: string, timezone?: string | null): string | null {
	try {
		parseCron(cronExpr, timezone).nextRun();
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** What decides when a task comes due next. */
export interface ScheduledTaskTiming {
	cronExpr: string;
	timezone: string | null;
	runsLeft: number | null;
	/** `YYYY-MM-DD` in `timezone`, the day included. */
	endsOn: string | null;
}

/** The calendar day of an instant in a time zone; without one, in this server's. */
function localDay(iso: string, timezone: string | null): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone ?? undefined,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(iso));
}

/** `nextCronRun` within the task's limits: null as well when it has no run left before its end. */
export function nextScheduledRun(
	task: ScheduledTaskTiming,
	from: Date = new Date(),
): string | null {
	if (task.runsLeft !== null && task.runsLeft <= 0) return null;
	const next = nextCronRun(task.cronExpr, task.timezone, from);
	if (next === null || task.endsOn === null) return next;
	return localDay(next, task.timezone) <= task.endsOn ? next : null;
}

/** A due time has come: it uses up one run, and without a next one the task has ended. */
export function afterDueTime(
	task: ScheduledTaskTiming,
	from: Date = new Date(),
): { nextRunAt: string | null; runsLeft: number | null; enabled: boolean } {
	const runsLeft = task.runsLeft === null ? null : Math.max(0, task.runsLeft - 1);
	const nextRunAt = nextScheduledRun({ ...task, runsLeft }, from);
	return nextRunAt === null
		? { nextRunAt, runsLeft: 0, enabled: false }
		: { nextRunAt, runsLeft, enabled: true };
}
