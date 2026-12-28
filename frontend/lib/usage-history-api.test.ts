import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ApiError } from "./api/client";
import { usageHistoryApi, usageHistoryDateFilters } from "./usage-history-api";

describe("usageHistoryDateFilters", () => {
	test.each([
		["Asia/Shanghai", "2026-11-05", "2026-11-04T16:00:00.000Z", "2026-11-05T15:59:59.999Z"],
		["America/New_York", "2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T03:59:59.999Z"],
		["America/New_York", "2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T04:59:59.999Z"],
		// Chrome reports this when it cannot map the system time zone, then rejects it itself.
		["Etc/Unknown", "2026-12-28", "2026-12-28T00:00:00.000Z", "2026-12-28T23:59:59.999Z"],
	])("uses the full local day in %s on %s", (timeZone, day, startDate, endDate) => {
		const options = new Intl.DateTimeFormat().resolvedOptions();
		const resolvedOptions = spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions");
		resolvedOptions.mockReturnValue({ ...options, timeZone });
		try {
			expect(usageHistoryDateFilters(day, day)).toEqual({ startDate, endDate });
			expect(usageHistoryDateFilters(day, null)).toEqual({ startDate, endDate: undefined });
			expect(usageHistoryDateFilters(null, day)).toEqual({ startDate: undefined, endDate });
		} finally {
			resolvedOptions.mockRestore();
		}
	});
});

describe("usageHistoryApi", () => {
	const g = globalThis as typeof globalThis & {
		localStorage?: Storage;
		fetch: typeof fetch;
	};
	const originalFetch = g.fetch;
	const originalLocalStorage = g.localStorage;

	afterEach(() => {
		Object.defineProperty(g, "fetch", { value: originalFetch, configurable: true });
		if (originalLocalStorage === undefined) {
			Reflect.deleteProperty(g, "localStorage");
		} else {
			Object.defineProperty(g, "localStorage", { value: originalLocalStorage, configurable: true });
		}
	});

	test("statistics requests can be cancelled when the page or its filters change", async () => {
		Object.defineProperty(g, "localStorage", {
			value: { getItem: () => "token-1" },
			configurable: true,
		});
		const signals: unknown[] = [];
		Object.defineProperty(g, "fetch", {
			value: async (_url: string, init?: RequestInit) => {
				signals.push(init?.signal);
				return Response.json({});
			},
			configurable: true,
		});
		const { signal } = new AbortController();
		const options = { dimension: "model", metric: "tokens", signal } as const;
		await usageHistoryApi.getStats({}, signal);
		await usageHistoryApi.getTimeSeries({}, { signal });
		await usageHistoryApi.listProviders(signal);
		await usageHistoryApi.getBreakdown({}, options);
		await usageHistoryApi.getTimeSeriesStacked({}, options);
		expect(signals).toEqual([signal, signal, signal, signal, signal]);
	});

	test("preserves dedicated cache ratios and null values in aggregate API responses", async () => {
		Object.defineProperty(g, "localStorage", {
			value: { getItem: () => "token-1" },
			configurable: true,
		});
		const stats = {
			cacheHitRate: 0.8,
			cacheHitRateReadTokens: 800,
			cacheHitRateInputTokens: 1000,
			totalInputTokens: 999999,
		};
		const responses = [
			stats,
			{ points: [{ cacheHitRate: null }] },
			{ entries: [{ value: null }], total: null },
			{ series: [{ data: [{ value: null }] }] },
		];
		Object.defineProperty(g, "fetch", {
			value: async () => Response.json(responses.shift()),
			configurable: true,
		});
		expect(await usageHistoryApi.getStats({})).toMatchObject(stats);
		expect((await usageHistoryApi.getTimeSeries({})).points[0].cacheHitRate).toBeNull();
		const breakdown = await usageHistoryApi.getBreakdown(
			{},
			{ dimension: "provider", metric: "cacheHitRate" },
		);
		expect(breakdown.total).toBeNull();
		expect(breakdown.entries[0].value).toBeNull();
		expect(
			(
				await usageHistoryApi.getTimeSeriesStacked(
					{},
					{ dimension: "provider", metric: "cacheHitRate" },
				)
			).series[0].data[0].value,
		).toBeNull();
	});

	test("surfaces structured usage history errors", async () => {
		const store = new Map<string, string>([["narrafork_token", "token-1"]]);
		Object.defineProperty(g, "localStorage", {
			value: {
				getItem: (key: string) => store.get(key) ?? null,
				setItem: (key: string, value: string) => {
					store.set(key, value);
				},
				removeItem: (key: string) => {
					store.delete(key);
				},
			},
			configurable: true,
		});
		Object.defineProperty(g, "fetch", {
			value: async () =>
				new Response(
					JSON.stringify({
						code: "USAGE_HISTORY_RECORD_NOT_FOUND",
						reason: "Usage history record not found",
					}),
					{
						status: 404,
						statusText: "Not Found",
						headers: { "content-type": "application/json" },
					},
				),
			configurable: true,
		});

		try {
			await usageHistoryApi.getRecord("missing-record");
			throw new Error("expected usage history request to fail");
		} catch (err) {
			expect(err).toBeInstanceOf(ApiError);
			expect((err as ApiError).status).toBe(404);
			expect((err as Error).message).toBe("Usage history record not found");
			expect((err as ApiError).data?.code).toBe("USAGE_HISTORY_RECORD_NOT_FOUND");
		}
	});

	test("sends explicit cursor pagination and filters", async () => {
		const store = new Map<string, string>([["narrafork_token", "token-1"]]);
		Object.defineProperty(g, "localStorage", {
			value: {
				getItem: (key: string) => store.get(key) ?? null,
				setItem: (key: string, value: string) => store.set(key, value),
				removeItem: (key: string) => store.delete(key),
			},
			configurable: true,
		});

		let requestedUrl = "";
		let requestedSignal: AbortSignal | null | undefined;
		Object.defineProperty(g, "fetch", {
			value: async (input: RequestInfo | URL, init?: RequestInit) => {
				requestedUrl = String(input);
				requestedSignal = init?.signal;
				return new Response(
					JSON.stringify({ records: [], hasMore: false, nextCursor: null, limit: 50 }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
			configurable: true,
		});

		const controller = new AbortController();
		await usageHistoryApi.listCursor(
			{
				userId: "user-1",
				provider: "openai",
				kind: "narrator",
				startDate: "2026-07-01T00:00:00.000Z",
			},
			{ cursor: "cursor-1", limit: 50, signal: controller.signal },
		);

		const params = new URL(requestedUrl, "http://localhost").searchParams;
		expect(params.get("pagination")).toBe("cursor");
		expect(params.get("cursor")).toBe("cursor-1");
		expect(params.get("limit")).toBe("50");
		expect(params.get("provider")).toBe("openai");
		expect(params.get("userId")).toBe("user-1");
		expect(params.get("kind")).toBe("narrator");
		expect(params.get("startDate")).toBe("2026-07-01T00:00:00.000Z");
		expect(requestedSignal).toBe(controller.signal);
	});

	test("passes unattributed user filters to lists, stats, and every chart", async () => {
		Object.defineProperty(g, "localStorage", {
			value: { getItem: () => "token-1" },
			configurable: true,
		});
		const urls: URL[] = [];
		Object.defineProperty(g, "fetch", {
			value: async (input: RequestInfo | URL) => {
				urls.push(new URL(String(input), "http://localhost"));
				return Response.json({});
			},
			configurable: true,
		});
		const filters = { userId: "__unattributed__", provider: "openai" };
		await usageHistoryApi.list(filters);
		await usageHistoryApi.listCursor(filters);
		await usageHistoryApi.getStats(filters);
		await usageHistoryApi.getTimeSeries(filters);
		await usageHistoryApi.getBreakdown(filters, { dimension: "user", metric: "requests" });
		await usageHistoryApi.getTimeSeriesStacked(filters, { dimension: "user", metric: "cost" });
		expect(urls).toHaveLength(6);
		for (const url of urls) {
			expect(url.searchParams.get("userId")).toBe("__unattributed__");
			expect(url.searchParams.get("provider")).toBe("openai");
		}
		expect(urls[4].searchParams.get("dimension")).toBe("user");
		expect(urls[5].searchParams.get("dimension")).toBe("user");
	});

	test("fetches bounded durable totals with a user cursor and cancellation, without history filters", async () => {
		Object.defineProperty(g, "localStorage", {
			value: { getItem: () => "token-1" },
			configurable: true,
		});
		const requests: { url: URL; signal: AbortSignal | null | undefined }[] = [];
		const response = { records: [], hasMore: false, nextCursor: null, limit: 50 };
		Object.defineProperty(g, "fetch", {
			value: async (input: RequestInfo | URL, init?: RequestInit) => {
				requests.push({ url: new URL(String(input), "http://localhost"), signal: init?.signal });
				return Response.json(response);
			},
			configurable: true,
		});
		expect(await usageHistoryApi.getUserTotals()).toEqual(response);
		const controller = new AbortController();
		await usageHistoryApi.getUserTotals({
			cursor: "deleted-user+id",
			limit: 25,
			signal: controller.signal,
		});
		expect(requests[0].url.pathname).toBe("/api/usage-history/user-totals");
		expect([...requests[0].url.searchParams]).toEqual([["limit", "50"]]);
		expect([...requests[1].url.searchParams]).toEqual([
			["limit", "25"],
			["cursor", "deleted-user+id"],
		]);
		expect(requests[1].signal).toBe(controller.signal);
	});
});
