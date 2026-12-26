import { describe, expect, test } from "bun:test";
import {
	isKimiCustomApiProvider,
	parseKimiUsagesResponse,
} from "../../../server/lib/kimi-usage-cache";

describe("parseKimiUsagesResponse", () => {
	test("prefers exact named ratios and reset times over the legacy counters", () => {
		const parsed = parseKimiUsagesResponse({
			usage: { limit: "100", remaining: "100", resetTime: "2026-12-31T03:00:00Z" },
			limits: [
				{
					window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
					detail: { used: "16", limit: "100" },
				},
			],
			usages: {
				limit_5h: { used_ratio: 0.1634, reset_time: "2026-12-25T09:00:00Z" },
				limit_month_total: { used_ratio: 0.3456, reset_time: "2027-01-06T03:00:00Z" },
				limit_month_code: { used_ratio: 0.3412, reset_time: "2027-01-06T03:00:00Z" },
			},
		});
		expect(Object.keys(parsed)).toEqual(["fiveHour", "monthly"]);
		expect(parsed.fiveHour).toMatchObject({ usedRatio: 0.1634, resetTime: "2026-12-25T09:00:00Z" });
		expect(parsed.monthly).toMatchObject({ usedRatio: 0.3456, resetTime: "2027-01-06T03:00:00Z" });
	});

	test("keeps zero distinct from missing and falls back to Code when total is absent", () => {
		const parsed = parseKimiUsagesResponse({
			usages: { limit_5h: { used_ratio: 0 }, limit_month_code: { used_ratio: "0.42" } },
		});
		expect(parsed.fiveHour?.usedRatio).toBe(0);
		expect(parsed.monthly?.usedRatio).toBe(0.42);
		expect(
			parseKimiUsagesResponse({ usages: { limit_month_total: { used_ratio: "bad" } } }).monthly,
		).toBeNull();
	});

	test("only explicit 5h and month windows survive legacy responses", () => {
		const parsed = parseKimiUsagesResponse({
			usage: { used: 100, limit: 100 },
			limits: [
				{
					window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
					detail: { used: "71", remaining: "29", limit: "100" },
				},
				{ window: { duration: 7, timeUnit: "TIME_UNIT_DAY" }, detail: { used: 100, limit: 100 } },
				{ window: { duration: 4, timeUnit: "TIME_UNIT_WEEK" }, detail: { limit: 5 } },
			],
		});
		expect(parsed.fiveHour).toMatchObject({ used: 71, limit: 100, remaining: 29 });
		expect(parsed.monthly).toBeNull();
		expect(parsed).not.toHaveProperty("weekly");
		expect(parsed).not.toHaveProperty("extraWindows");
	});

	test("accepts explicit months in days", () => {
		for (const duration of [28, 29, 30, 31]) {
			const parsed = parseKimiUsagesResponse({
				limits: [{ window: { duration, timeUnit: "TIME_UNIT_DAY" }, detail: { limit: 9 } }],
			});
			expect(parsed.monthly?.limit).toBe(9);
		}
	});

	test("data-list ignores all, weekly and unrelated limits", () => {
		const parsed = parseKimiUsagesResponse({
			data: [
				{ model_name: "all", used: 90 },
				{ model_name: "weekly", used: 70 },
				{ model_name: "burst", used: 10 },
				{ model_name: "5h", used: 2 },
				{ model_name: "monthly", used: 3 },
			],
		});
		expect(parsed.fiveHour?.used).toBe(2);
		expect(parsed.monthly?.used).toBe(3);
		expect(Object.keys(parsed)).toHaveLength(2);
	});

	test("does not manufacture windows for missing or invalid records", () => {
		for (const body of [
			null,
			{},
			"nope",
			{ limits: [null, { window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: {} }] },
			{ usage: { limit: 100 }, data: [{ model_name: "all", used: 20 }] },
		]) {
			expect(parseKimiUsagesResponse(body)).toEqual({ fiveHour: null, monthly: null });
		}
	});
});

describe("isKimiCustomApiProvider", () => {
	test("matches api.kimi.com and api.kimi.ai base URLs", () => {
		expect(isKimiCustomApiProvider({ baseUrl: "https://api.kimi.com/coding/" })).toBe(true);
		expect(isKimiCustomApiProvider({ baseUrl: "https://api.kimi.com/coding/v1" })).toBe(true);
		expect(isKimiCustomApiProvider({ baseUrl: "https://api.kimi.ai/coding/v1" })).toBe(true);
		expect(isKimiCustomApiProvider({ baseUrl: "https://kimi.com" })).toBe(true);
	});

	test("rejects non-kimi hosts, disabled providers and invalid URLs", () => {
		expect(isKimiCustomApiProvider({ baseUrl: "https://api.moonshot.cn/v1" })).toBe(false);
		expect(isKimiCustomApiProvider({ baseUrl: "https://kimi.com.evil.example" })).toBe(false);
		expect(isKimiCustomApiProvider({ baseUrl: "https://api.kimi.com", disabled: true })).toBe(
			false,
		);
		expect(isKimiCustomApiProvider({ baseUrl: "not a url" })).toBe(false);
		expect(isKimiCustomApiProvider({})).toBe(false);
	});
});
