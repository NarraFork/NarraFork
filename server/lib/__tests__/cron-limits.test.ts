import { expect, test } from "bun:test";
import { afterDueTime, nextScheduledRun } from "../cron";

const SHANGHAI = "Asia/Shanghai";
const weekly = { cronExpr: "0 7 * * 1", timezone: SHANGHAI, runsLeft: null, endsOn: null };
/** Monday 2027-01-04, 07:00 in Shanghai. */
const monday = new Date("2027-01-03T23:00:00.000Z");

test("a count is used up by due times, and the last one ends the task", () => {
	expect(afterDueTime({ ...weekly, runsLeft: 3 }, monday)).toEqual({
		nextRunAt: "2027-01-10T23:00:00.000Z",
		runsLeft: 2,
		enabled: true,
	});
	expect(afterDueTime({ ...weekly, runsLeft: 1 }, monday)).toEqual({
		nextRunAt: null,
		runsLeft: 0,
		enabled: false,
	});
	expect(nextScheduledRun({ ...weekly, runsLeft: 0 }, monday)).toBeNull();
	expect(afterDueTime(weekly, monday)).toMatchObject({ runsLeft: null, enabled: true });
});

test("the last day counts in the task's time zone, the day included", () => {
	// 07:00 on Monday 11 January in Shanghai is still Sunday the 10th in UTC.
	const next = "2027-01-10T23:00:00.000Z";
	expect(nextScheduledRun({ ...weekly, endsOn: "2027-01-11" }, monday)).toBe(next);
	expect(nextScheduledRun({ ...weekly, endsOn: "2027-01-10" }, monday)).toBeNull();
	expect(afterDueTime({ ...weekly, endsOn: "2027-01-10" }, monday)).toEqual({
		nextRunAt: null,
		runsLeft: 0,
		enabled: false,
	});
});

test("a date and time comes due once, read in the task's time zone", () => {
	const once = { ...weekly, cronExpr: "2027-01-04T07:00:00", runsLeft: 1 };
	expect(nextScheduledRun(once, new Date("2027-01-01T00:00:00.000Z"))).toBe(monday.toISOString());
	expect(afterDueTime(once, monday)).toMatchObject({ nextRunAt: null, enabled: false });
});
