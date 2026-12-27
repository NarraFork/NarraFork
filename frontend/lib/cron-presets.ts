import { isOnceSchedule } from "@shared/scheduled-task-limits";

/**
 * Friendly cron preset helpers. The backend always stores a raw cron expression;
 * these helpers let the UI offer beginner-friendly presets that compile to cron,
 * and reverse-parse a stored cron back into a preset when possible.
 */

export type CronPresetKind = "once" | "everyNMinutes" | "hourly" | "daily" | "weekly" | "custom";

export interface CronPresetState {
	kind: CronPresetKind;
	/** once: `YYYY-MM-DD HH:mm:ss` in the task's time zone; empty until picked */
	onceAt: string;
	/** everyNMinutes */
	minutes: number;
	/** hourly: minute of the hour (0-59) */
	hourlyMinute: number;
	/** daily / weekly: hour (0-23) + minute (0-59) */
	hour: number;
	minute: number;
	/** weekly: days of week 0-6 (0 = Sunday). Multiple days allowed. */
	weekdays: number[];
	/** custom raw expression */
	custom: string;
}

export const DEFAULT_CRON_PRESET: CronPresetState = {
	kind: "daily",
	onceAt: "",
	minutes: 30,
	hourlyMinute: 0,
	hour: 9,
	minute: 0,
	weekdays: [1],
	custom: "0 9 * * *",
};

/** Compile a preset state into a 5-field cron expression. */
export function presetToCron(state: CronPresetState): string {
	switch (state.kind) {
		case "once":
			return state.onceAt.replace(" ", "T");
		case "everyNMinutes": {
			const n = Math.min(Math.max(Math.round(state.minutes), 1), 59);
			return `*/${n} * * * *`;
		}
		case "hourly":
			return `${clamp(state.hourlyMinute, 0, 59)} * * * *`;
		case "daily":
			return `${clamp(state.minute, 0, 59)} ${clamp(state.hour, 0, 23)} * * *`;
		case "weekly": {
			// Dedupe, clamp to 0-6, sort ascending; fall back to Monday if empty.
			const days = Array.from(new Set(state.weekdays.map((d) => clamp(d, 0, 6)))).sort(
				(a, b) => a - b,
			);
			const dow = days.length > 0 ? days.join(",") : "1";
			return `${clamp(state.minute, 0, 59)} ${clamp(state.hour, 0, 23)} * * ${dow}`;
		}
		default:
			return state.custom.trim();
	}
}

function clamp(n: number, min: number, max: number): number {
	if (Number.isNaN(n)) return min;
	return Math.min(Math.max(Math.round(n), min), max);
}

/**
 * Best-effort reverse parse of a stored cron into a preset state. Falls back to
 * "custom" for anything that doesn't match a known preset shape.
 */
export function cronToPreset(cron: string): CronPresetState {
	const base = { ...DEFAULT_CRON_PRESET, custom: cron };
	if (isOnceSchedule(cron)) return { ...base, kind: "once", onceAt: cron.trim().replace("T", " ") };
	const parts = cron.trim().split(/\s+/);
	if (parts.length !== 5) return { ...base, kind: "custom" };
	const [min, hr, dom, mon, dow] = parts;

	// every N minutes: "*/N * * * *"
	const everyN = /^\*\/(\d+)$/.exec(min);
	if (everyN && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
		return { ...base, kind: "everyNMinutes", minutes: Number(everyN[1]) };
	}
	// hourly: "M * * * *"
	if (/^\d+$/.test(min) && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
		return { ...base, kind: "hourly", hourlyMinute: Number(min) };
	}
	// daily: "M H * * *"
	if (/^\d+$/.test(min) && /^\d+$/.test(hr) && dom === "*" && mon === "*" && dow === "*") {
		return { ...base, kind: "daily", hour: Number(hr), minute: Number(min) };
	}
	// weekly: "M H * * D" or "M H * * D1,D2,..." (comma-separated day list)
	if (
		/^\d+$/.test(min) &&
		/^\d+$/.test(hr) &&
		dom === "*" &&
		mon === "*" &&
		/^\d+(,\d+)*$/.test(dow)
	) {
		const weekdays = Array.from(
			new Set(
				dow
					.split(",")
					.map((d) => Number(d))
					.filter((d) => d >= 0 && d <= 6),
			),
		).sort((a, b) => a - b);
		return {
			...base,
			kind: "weekly",
			hour: Number(hr),
			minute: Number(min),
			weekdays: weekdays.length > 0 ? weekdays : [1],
		};
	}
	return { ...base, kind: "custom" };
}
