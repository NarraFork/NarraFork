import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiRequests, users } from "@server/db/schema";
import * as workerRead from "@server/db/worker-read";
import {
	getDbWorkerPoolStats,
	resetDbWorkerPoolForTest,
	shutdownDbWorkerPool,
} from "@server/lib/db-worker/pool";
import { logger } from "@server/lib/logger";
import { decodeUsageHistoryCursor } from "@server/lib/usage-history-cursor";
import type { SQLWrapper } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { PgDialect } from "drizzle-orm/pg-core";
import { cleanDb, getTestDb } from "../../tests/setup";
import { UsageHistoryService } from "./usage-history-service";

const { db, sqlite } = getTestDb();
const service = new UsageHistoryService(db);

const createdAt = "2026-07-17T12:00:00.000Z";

afterEach(() => cleanDb(sqlite));

test("reference cost coverage survives detail, totals, series and breakdown without repricing history", async () => {
	db.insert(apiRequests)
		.values([
			{ id: "legacy", createdAt, costUsd: 99, provider: "legacy" },
			{
				id: "partial",
				createdAt,
				costUsd: 0.5,
				costStatus: "partial",
				costMissingFields: ["cacheRead"],
				provider: "fixture",
			},
			{
				id: "unknown",
				createdAt,
				costUsd: null,
				costStatus: "unknown",
				costMissingFields: ["input"],
				provider: "fixture",
			},
			{
				id: "free",
				createdAt,
				costUsd: 0,
				costStatus: "complete",
				costMissingFields: [],
				provider: "free",
			},
		])
		.run();
	expect(await service.getUsageRecord("legacy")).toMatchObject({
		costUsd: 99,
		costStatus: null,
		costMissingFields: null,
	});
	expect(await service.getUsageRecord("partial")).toMatchObject({
		costUsd: 0.5,
		costStatus: "partial",
		costMissingFields: ["cacheRead"],
	});
	expect(await service.getUsageStats({})).toMatchObject({
		totalCost: 99.5,
		costStatus: "partial",
		unpricedRequestCount: 2,
		partialRequestCount: 1,
	});
	expect(await service.getUsageStats({ provider: "free" })).toMatchObject({
		totalCost: 0,
		costStatus: "complete",
	});
	const filters = { startDate: "2026-07-17T00:00:00.000Z", endDate: "2026-07-17T23:59:59.999Z" };
	const series = await service.getUsageTimeSeries(filters);
	expect(series.points[0]).toMatchObject({
		totalCost: 99.5,
		costStatus: "partial",
		partialRequestCount: 1,
	});
	expect(
		await service.getUsageBreakdown(filters, { dimension: "provider", metric: "cost" }),
	).toMatchObject({ costStatus: "partial", partialRequestCount: 1 });
	expect(
		await service.getUsageTimeSeriesStacked(filters, { dimension: "provider", metric: "cost" }),
	).toMatchObject({ costStatus: "partial", partialRequestCount: 1 });
});

test("both history lists and detail distinguish unmeasured uploads from zero ms", async () => {
	const samples = [
		{ id: "measured", createdAt, ttftMs: 2500, uploadMs: 1600, gatewayReceiveMs: 1700 },
		{ id: "buffered", createdAt, ttftMs: 1500, uploadMs: 0, gatewayReceiveMs: 1250 },
		{ id: "remote-only", createdAt, ttftMs: 500, gatewayReceiveMs: 0 },
		{ id: "legacy", createdAt, ttftMs: 800 },
	];
	db.insert(apiRequests).values(samples).run();
	const page = await service.listUsageHistory({});
	const cursor = await service.listUsageHistoryCursor({});
	for (const { id, ttftMs, uploadMs, gatewayReceiveMs } of samples) {
		const expected = {
			id,
			ttftMs,
			uploadMs: uploadMs ?? null,
			gatewayReceiveMs: gatewayReceiveMs ?? null,
		};
		expect(page.records.find((r) => r.id === id)).toMatchObject(expected);
		expect(cursor.records.find((r) => r.id === id)).toMatchObject(expected);
		expect(await service.getUsageRecord(id)).toMatchObject(expected);
	}
});

test("output speed weights tokens over decode time and skips untimed requests", async () => {
	db.insert(apiRequests)
		.values([
			{ id: "fast", createdAt, provider: "speed", outputTokens: 300, decodeMs: 2000 },
			{ id: "slow", createdAt, provider: "speed", outputTokens: 100, decodeMs: 2000 },
			// Legacy row: no decode timing, must not dilute the denominator.
			{ id: "legacy", createdAt, provider: "speed", outputTokens: 5000 },
			// Timed but empty: no output, must not inflate the denominator.
			{ id: "empty", createdAt, provider: "speed", outputTokens: 0, decodeMs: 9000 },
		])
		.run();
	// (300 + 100) / 4s, not the mean of the two per-request speeds.
	expect((await service.getUsageStats({ provider: "speed" })).outputTokensPerSecond).toBe(100);
	expect((await service.getUsageStats({ provider: "none" })).outputTokensPerSecond).toBeNull();
});

test("preserves normalized OpenAI input and cache buckets in history and aggregates", async () => {
	db.insert(apiRequests)
		.values([
			{
				id: "openai-mixed-cache",
				createdAt,
				provider: "openai",
				inputTokens: 200,
				outputTokens: 30,
				cachedInputTokens: 800,
				cacheCreationInputTokens: 600,
				reasoningTokens: 10,
			},
			{
				id: "openai-fully-cached",
				createdAt,
				provider: "openai",
				inputTokens: 0,
				outputTokens: 20,
				cachedInputTokens: 400,
			},
		])
		.run();
	const filters = { provider: "openai" };
	for (const records of [
		(await service.listUsageHistory(filters)).records,
		(await service.listUsageHistoryCursor(filters)).records,
	]) {
		expect(records.find((record) => record.id === "openai-mixed-cache")).toMatchObject({
			inputTokens: 200,
			cachedInputTokens: 800,
			cacheCreationInputTokens: 600,
		});
		expect(records.find((record) => record.id === "openai-fully-cached")).toMatchObject({
			inputTokens: 0,
			cachedInputTokens: 400,
		});
	}
	expect(await service.getUsageRecord("openai-mixed-cache")).toMatchObject({
		inputTokens: 200,
		cachedInputTokens: 800,
	});
	const expectedTotals = {
		totalInputTokens: 200,
		totalOutputTokens: 50,
		totalCacheReadTokens: 1200,
		totalCacheCreationTokens: 600,
		totalReasoningTokens: 10,
		totalTokens: 2050,
	};
	expect(await service.getUsageStats(filters)).toMatchObject(expectedTotals);
	const series = await service.getUsageTimeSeries({
		...filters,
		startDate: "2026-07-17T00:00:00.000Z",
		endDate: "2026-07-17T23:59:59.999Z",
	});
	expect(series.points).toHaveLength(1);
	expect(series.points[0]).toMatchObject(expectedTotals);
});

describe("cache hit rate eligibility", () => {
	const filters = { startDate: "2026-07-17T00:00:00.000Z", endDate: "2026-07-19T23:59:59.999Z" };

	function seedCacheRequests() {
		db.insert(apiRequests)
			.values([
				{
					id: "cache-large",
					createdAt,
					provider: "cached",
					model: "nug:claude-opus-4.6",
					inputTokens: 200,
					cachedInputTokens: 800,
					cacheCreationInputTokens: 600,
					outputTokens: 50,
					costUsd: 1,
				},
				{
					id: "cache-small",
					createdAt,
					provider: "cached",
					model: "claude-opus-4-6-20260514",
					inputTokens: 0,
					cachedInputTokens: 100,
					outputTokens: 50,
					costUsd: 2,
				},
				{
					id: "zero-cache",
					createdAt,
					provider: "cached",
					model: "nug:claude-opus-4.6",
					inputTokens: 10000,
					cachedInputTokens: 0,
					cacheCreationInputTokens: 3000,
					outputTokens: 50,
					costUsd: 3,
				},
				{
					id: "missing-cache",
					createdAt,
					provider: "uncached",
					model: "uncached",
					inputTokens: 20000,
					outputTokens: 50,
					costUsd: 4,
				},
				{
					id: "write-only",
					createdAt: "2026-07-18T12:00:00.000Z",
					provider: "uncached",
					model: "uncached",
					inputTokens: 30000,
					cacheCreationInputTokens: 4000,
					outputTokens: 50,
					costUsd: 5,
				},
			])
			.run();
	}

	test("reported cache counters decide eligibility; zero-cache misses count, unreported rows do not", async () => {
		db.insert(apiRequests)
			.values([
				{
					// OpenAI 系没有写入计数：上报了 cached=0 的未命中必须进分母。
					id: "openai-miss",
					createdAt,
					provider: "openai",
					model: "gpt",
					inputTokens: 5000,
					cachedInputTokens: 0,
					cacheUsageReported: true,
				},
				{
					id: "openai-hit",
					createdAt,
					provider: "openai",
					model: "gpt",
					inputTokens: 2000,
					cachedInputTokens: 3000,
					cacheUsageReported: true,
				},
				{
					// 中转没带缓存字段：0 只是占位，不进分母。
					id: "relay-unreported",
					createdAt,
					provider: "relay",
					model: "gpt",
					inputTokens: 7000,
					cacheUsageReported: false,
				},
				{
					// 旧记录：退回"有缓存读写才算"。
					id: "legacy-write",
					createdAt,
					provider: "legacy",
					model: "claude",
					inputTokens: 100,
					cacheCreationInputTokens: 900,
				},
				{
					id: "legacy-silent",
					createdAt,
					provider: "legacy",
					model: "claude",
					inputTokens: 4000,
				},
			])
			.run();
		const stats = await service.getUsageStats(filters);
		expect(stats).toMatchObject({
			cacheHitRateReadTokens: 3000,
			cacheHitRateInputTokens: 5000 + 5000 + 1000,
		});
		expect(stats.cacheHitRate).toBeCloseTo(3000 / 11000);
		expect(
			(await service.getUsageStats({ ...filters, provider: "openai" })).cacheHitRate,
		).toBeCloseTo(0.3);
		expect(
			(await service.getUsageStats({ ...filters, provider: "relay" })).cacheHitRate,
		).toBeNull();
		expect((await service.getUsageStats({ ...filters, provider: "legacy" })).cacheHitRate).toBe(0);
	});

	test("legacy rows: summary and time buckets include every request with cache activity, ignoring ordinary totals", async () => {
		seedCacheRequests();
		const stats = await service.getUsageStats(filters);
		// 参与分母：cache-large 1600 + cache-small 100 + zero-cache 13000 + write-only 34000。
		// `missing-cache` 读写全为 0（provider 不上报缓存），不进分母。
		expect(stats).toMatchObject({
			totalRequests: 5,
			totalInputTokens: 60200,
			totalOutputTokens: 250,
			totalCacheCreationTokens: 7600,
			totalCacheReadTokens: 900,
			totalTokens: 68950,
			totalCost: 15,
			cacheHitRateReadTokens: 900,
			cacheHitRateInputTokens: 48700,
		});
		expect(stats.cacheHitRate).toBeCloseTo(900 / 48700);
		const points = (await service.getUsageTimeSeries(filters)).points;
		expect(points.map((point) => point.requestCount)).toEqual([4, 1, 0]);
		// 第一天只有前三条有缓存活动；第二天只有 write-only，写了 4000 却一条没读到。
		expect(points[0].cacheHitRate).toBeCloseTo(900 / 14700);
		expect(points[1].cacheHitRate).toBeCloseTo(0);
		expect(points[2].cacheHitRate).toBeNull();
		// 这个 provider 写了缓存但从未命中：命中率是 0，不是"没有数据"。
		expect(
			(await service.getUsageStats({ ...filters, provider: "uncached" })).cacheHitRate,
		).toBeCloseTo(0);
		expect(
			(await service.getUsageStats({ ...filters, provider: "missing" })).cacheHitRate,
		).toBeNull();
	});

	for (const dimension of ["provider", "model", "kind", "user"] as const) {
		test(`keeps ${dimension} breakdown and stacked ratios weighted, zero when cached-but-never-read`, async () => {
			seedCacheRequests();
			const breakdown = await service.getUsageBreakdown(filters, {
				dimension,
				metric: "cacheHitRate",
			});
			expect(breakdown.total).toBeCloseTo(900 / 48700);
			// 每组都含至少一条有缓存活动的请求，所以每组都有值；只写不读的组是 0。
			expect(breakdown.entries.every((entry) => entry.value != null)).toBe(true);
			expect(breakdown.entries.reduce((sum, entry) => sum + entry.count, 0)).toBe(5);
			const stacked = await service.getUsageTimeSeriesStacked(filters, {
				dimension,
				metric: "cacheHitRate",
			});
			expect(stacked.series.some((series) => series.data[0].value != null)).toBe(true);
			// 第三天没有任何请求，所有系列都该是 null。
			for (const series of stacked.series) {
				expect(series.data[2].value).toBeNull();
			}
			// 只写缓存、从未读到的 provider 现在是 0，而不是"没有数据"。
			const empty = await service.getUsageBreakdown(
				{ ...filters, provider: "uncached" },
				{ dimension, metric: "cacheHitRate" },
			);
			expect(empty.total).toBeCloseTo(0);
		});
	}

	for (const options of [
		{ dimension: "provider", cluster: false },
		{ dimension: "model", cluster: false },
		{ dimension: "model", cluster: true },
		{ dimension: "user", cluster: false },
	] as const) {
		test(`${options.dimension} cluster=${options.cluster} keeps eligible groups before LIMIT and compiles PostgreSQL NULLS LAST`, async () => {
			// Exceed both the ordinary top-20 and clustered-model top-200 candidate limits.
			db.insert(apiRequests)
				.values([
					...Array.from({ length: 205 }, (_, index) => ({
						id: `null-rate-${index}`,
						provider: `a-uncached-${index}`,
						model: `a-uncached-${index}`,
						userId: `a-uncached-${index}`,
						createdAt,
						inputTokens: 1000,
						cachedInputTokens: 0,
					})),
					{
						id: "rate-high",
						provider: "z-cached-high",
						model: "z-cached-high",
						userId: "z-cached-high",
						createdAt,
						inputTokens: 10,
						cachedInputTokens: 90,
					},
					{
						id: "rate-low",
						provider: "z-cached-low",
						model: "z-cached-low",
						userId: "z-cached-low",
						createdAt,
						inputTokens: 50,
						cachedInputTokens: 50,
					},
				])
				.run();
			const inspected = new UsageHistoryService(db);
			const dialect = new PgDialect();
			const compiled: ReturnType<PgDialect["sqlToQuery"]>[] = [];
			// Compile the actual generated query through the PG dialect, then execute only
			// against the isolated in-memory SQLite fixture (no PostgreSQL connection).
			const reads = spyOn(
				inspected as unknown as {
					read(query: SQLWrapper & PromiseLike<unknown[]>): Promise<unknown[]>;
				},
				"read",
			).mockImplementation(async (query) => {
				compiled.push(dialect.sqlToQuery(query.getSQL()));
				return await query;
			});
			try {
				const breakdown = await inspected.getUsageBreakdown(filters, {
					...options,
					metric: "cacheHitRate",
				});
				expect(breakdown.entries.slice(0, 2).map(({ label, value }) => ({ label, value }))).toEqual(
					[
						{ label: "z-cached-high", value: 0.9 },
						{ label: "z-cached-low", value: 0.5 },
					],
				);
				expect(breakdown.total).toBe(0.7);
				const stacked = await inspected.getUsageTimeSeriesStacked(filters, {
					...options,
					metric: "cacheHitRate",
					topN: 2,
				});
				expect(stacked.series.map((series) => series.label)).toEqual([
					"z-cached-high",
					"z-cached-low",
					"other",
				]);
				expect(stacked.series[0].data[0].value).toBe(0.9);
				expect(stacked.series[1].data[0].value).toBe(0.5);
				expect(stacked.series[2].data.every((point) => point.value === null)).toBe(true);
				const ranked = compiled.filter((query) => /order by[\s\S]*limit/i.test(query.sql));
				expect(ranked).toHaveLength(2);
				for (const query of ranked) {
					expect(query.sql).toMatch(/order by[\s\S]*DESC NULLS LAST[\s\S]*limit \$\d+/);
					expect(query.params.at(-1)).toBe(
						options.dimension === "model" && options.cluster ? 200 : query === ranked[0] ? 20 : 2,
					);
				}
			} finally {
				reads.mockRestore();
			}
		});
	}

	test("recombines other-series numerators and denominators instead of adding percentages", async () => {
		db.insert(apiRequests)
			.values([
				{ id: "top-a", createdAt, provider: "a", model: "a", cachedInputTokens: 100 },
				{
					id: "top-b",
					createdAt,
					provider: "b",
					model: "b",
					cachedInputTokens: 90,
					inputTokens: 10,
				},
				{
					id: "other-small",
					createdAt,
					provider: "c",
					model: "c",
					cachedInputTokens: 80,
					inputTokens: 20,
				},
				{
					id: "other-large",
					createdAt,
					provider: "d",
					model: "d",
					cachedInputTokens: 200,
					inputTokens: 800,
				},
				{
					id: "other-excluded",
					createdAt,
					provider: "e",
					model: "e",
					cachedInputTokens: 0,
					inputTokens: 999999,
				},
			])
			.run();
		for (const dimension of ["provider", "model"] as const) {
			const stacked = await service.getUsageTimeSeriesStacked(filters, {
				dimension,
				metric: "cacheHitRate",
				topN: 2,
			});
			expect(stacked.series.find((series) => series.label === "other")?.data[0].value).toBeCloseTo(
				280 / 1100,
			);
		}
	});

	test("user breakdown other and overall rates use eligible totals beyond the top 20", async () => {
		db.insert(apiRequests)
			.values([
				...Array.from({ length: 20 }, (_, index) => ({
					id: `cache-top-${index}`,
					userId: `user-${index}`,
					createdAt,
					cachedInputTokens: 1,
				})),
				{
					id: "cache-other-small",
					userId: "other-small",
					createdAt,
					cachedInputTokens: 50,
					inputTokens: 50,
				},
				{
					id: "cache-other-large",
					userId: "other-large",
					createdAt,
					cachedInputTokens: 100,
					inputTokens: 900,
				},
				{
					id: "cache-other-excluded",
					userId: "other-excluded",
					createdAt,
					cachedInputTokens: 0,
					inputTokens: 999999,
				},
			])
			.run();
		const breakdown = await service.getUsageBreakdown(filters, {
			dimension: "user",
			metric: "cacheHitRate",
		});
		expect(breakdown.total).toBeCloseTo(170 / 1120);
		expect(breakdown.entries.find((entry) => entry.label === "other")).toMatchObject({ count: 3 });
		expect(breakdown.entries.find((entry) => entry.label === "other")?.value).toBeCloseTo(
			150 / 1100,
		);
	});
});

function seedUsers() {
	db.insert(users)
		.values([
			{ id: "alice-id", username: "Alice", passwordHash: "test", createdAt },
			{ id: "bob-id", username: "Bob", passwordHash: "test", createdAt },
		])
		.run();
	db.insert(apiRequests)
		.values([
			{
				id: "alice-1",
				userId: "alice-id",
				kind: "narrator",
				provider: "codex",
				inputTokens: 100,
				outputTokens: 10,
				costUsd: 1,
				createdAt,
			},
			{
				id: "alice-2",
				userId: "alice-id",
				kind: "summary",
				provider: "anthropic",
				inputTokens: 200,
				outputTokens: 20,
				costUsd: 2,
				createdAt,
			},
			{ id: "bob-1", userId: "bob-id", kind: "narrator", inputTokens: 400, costUsd: 4, createdAt },
			{
				id: "deleted-1",
				userId: "deleted-id",
				kind: "narrator",
				inputTokens: 800,
				costUsd: 8,
				createdAt,
			},
			{ id: "legacy-1", userId: null, kind: "narrator", inputTokens: 1600, costUsd: 16, createdAt },
		])
		.run();
}

const dateFilters = { startDate: "2026-07-17T00:00:00.000Z", endDate: "2026-07-18T00:00:00.000Z" };

describe("UsageHistoryService user attribution", () => {
	for (const [userId, expectedCount, inputTokens] of [
		["alice-id", 2, 300],
		["bob-id", 1, 400],
		["deleted-id", 1, 800],
		["__unattributed__", 1, 1600],
		["missing", 0, 0],
	] as const) {
		test(`applies ${userId} to both lists and every aggregate`, async () => {
			seedUsers();
			const filters = { ...dateFilters, userId };
			const page = await service.listUsageHistory(filters);
			expect(page.total).toBe(expectedCount);
			expect(page.records).toHaveLength(expectedCount);
			expect((await service.listUsageHistoryCursor(filters)).records).toHaveLength(expectedCount);
			const stats = await service.getUsageStats(filters);
			expect(stats.totalRequests).toBe(expectedCount);
			expect(stats.totalInputTokens).toBe(inputTokens);
			const series = await service.getUsageTimeSeries(filters);
			expect(series.points.reduce((sum, point) => sum + point.requestCount, 0)).toBe(expectedCount);
			const breakdown = await service.getUsageBreakdown(filters, {
				dimension: "user",
				metric: "tokens",
			});
			expect(breakdown.entries.reduce((sum, item) => sum + item.count, 0)).toBe(expectedCount);
			const stacked = await service.getUsageTimeSeriesStacked(filters, {
				dimension: "user",
				metric: "requests",
			});
			expect(
				stacked.series
					.flatMap((item) => item.data)
					.reduce((sum, item) => sum + (item.value ?? 0), 0),
			).toBe(expectedCount);
		});
	}

	test("returns current usernames and preserves deleted IDs on list and detail", async () => {
		seedUsers();
		const records = (await service.listUsageHistoryCursor({})).records;
		for (const [id, userId, username] of [
			["alice-1", "alice-id", "Alice"],
			["deleted-1", "deleted-id", null],
			["legacy-1", null, null],
		] as const) {
			expect(records.find((record) => record.id === id)).toMatchObject({ userId, username });
			expect(await service.getUsageRecord(id)).toMatchObject({ userId, username });
		}
	});

	test("groups multiple users and translates only the NULL sentinel", async () => {
		seedUsers();
		const breakdown = await service.getUsageBreakdown(
			{},
			{ dimension: "user", metric: "requests" },
		);
		expect(breakdown.total).toBe(5);
		expect(breakdown.entries).toContainEqual({
			label: "Alice",
			value: 2,
			count: 2,
			percentage: 40,
		});
		expect(breakdown.entries.map((entry) => entry.label).sort()).toEqual([
			"Alice",
			"Bob",
			"__unattributed__",
			"deleted-id",
		]);
		const stacked = await service.getUsageTimeSeriesStacked(dateFilters, {
			dimension: "user",
			metric: "cost",
			topN: 2,
		});
		expect(stacked.series.map((entry) => entry.label)).toEqual([
			"__unattributed__",
			"deleted-id",
			"other",
		]);
		expect(
			stacked.series.map((entry) => entry.data.reduce((sum, point) => sum + (point.value ?? 0), 0)),
		).toEqual([16, 8, 7]);
	});

	test("includes users beyond the top 20 in percentages and the other category", async () => {
		db.insert(apiRequests)
			.values(
				Array.from({ length: 25 }, (_, index) => ({
					id: `many-request-${index}`,
					userId: `many-user-${index}`,
					kind: "narrator",
					createdAt,
				})),
			)
			.run();
		const breakdown = await service.getUsageBreakdown(
			{},
			{ dimension: "user", metric: "requests" },
		);
		expect(breakdown.total).toBe(25);
		expect(breakdown.entries).toHaveLength(21);
		expect(breakdown.entries[0].percentage).toBe(4);
		expect(breakdown.entries[20]).toEqual({ label: "other", value: 5, count: 5, percentage: 20 });
	});

	test("combines exact user filtering with existing filters", async () => {
		seedUsers();
		expect(
			(await service.getUsageStats({ userId: "alice-id", provider: "codex" })).totalRequests,
		).toBe(1);
		expect((await service.getUsageStats({ userId: "alice" })).totalRequests).toBe(0);
		expect((await service.getUsageStats({ userId: "   " })).totalRequests).toBe(5);
	});

	test("preserves model family clustering and non-top totals", async () => {
		db.insert(apiRequests)
			.values([
				{ id: "a", kind: "narrator", model: "nug:claude-opus-4.6", createdAt },
				{ id: "b", kind: "narrator", model: "claude-opus-4-6-20260514", createdAt },
				{ id: "c", kind: "narrator", model: "gpt-5", createdAt },
				{ id: "d", kind: "narrator", model: "other", createdAt },
			])
			.run();
		const breakdown = await service.getUsageBreakdown(
			{},
			{ dimension: "model", metric: "requests" },
		);
		expect(breakdown.entries).toContainEqual({
			label: "claude-opus-4-6",
			value: 2,
			count: 2,
			percentage: 50,
		});
		const stacked = await service.getUsageTimeSeriesStacked(dateFilters, {
			dimension: "model",
			metric: "requests",
			topN: 2,
		});
		expect(
			stacked.series.flatMap((item) => item.data).reduce((sum, item) => sum + (item.value ?? 0), 0),
		).toBe(4);
		expect(stacked.series.find((item) => item.label === "claude-opus-4-6")?.data[0].value).toBe(2);
	});
});

describe("UsageHistoryService production worker", () => {
	/** A file database with the real schema, so reads go through the worker pool. */
	async function withFileDb(
		run: (service: UsageHistoryService, fileDb: Database) => Promise<void>,
	): Promise<void> {
		const directory = await mkdtemp(join(tmpdir(), "usage-history-worker-"));
		const path = join(directory, "usage.db");
		await writeFile(path, sqlite.serialize());
		const fileDb = new Database(path);
		try {
			await run(new UsageHistoryService(drizzle({ client: fileDb }) as typeof db), fileDb);
		} finally {
			fileDb.close();
			await shutdownDbWorkerPool();
			await rm(directory, { recursive: true, force: true });
		}
	}

	test("the list and one record are read on a worker, never on the main thread", async () => {
		seedUsers();
		await withFileDb(async (workerService, fileDb) => {
			const query = spyOn(fileDb, "query");
			const prepare = spyOn(fileDb, "prepare");
			try {
				const page = await workerService.listUsageHistoryCursor({}, 2);
				expect(page).toEqual(await service.listUsageHistoryCursor({}, 2));
				expect(page.records).toHaveLength(2);
				// One page off the index is an ordinary read; a filter may walk the whole history.
				expect(getDbWorkerPoolStats()).toMatchObject({ workers: 1, scans: null });
				const filtered = { model: "no-such-model" };
				expect((await workerService.listUsageHistoryCursor(filtered)).records).toEqual([]);
				expect((await workerService.listUsageHistory(filtered)).records).toEqual([]);
				expect(getDbWorkerPoolStats()).toMatchObject({ scans: { workers: 1 } });
				expect(await workerService.getUsageRecord("alice-1")).toEqual(
					await service.getUsageRecord("alice-1"),
				);
				expect(query).not.toHaveBeenCalled();
				expect(prepare).not.toHaveBeenCalled();
			} finally {
				query.mockRestore();
				prepare.mockRestore();
			}
		});
	});

	test.each([
		{},
		{ userId: "alice-id" },
		{ userId: "__unattributed__" },
		{ provider: "codex" },
		{ kind: "narrator" },
		{ credentialId: "credential" },
		{ model: "gpt" },
		{ projectId: "project" },
		dateFilters,
	])("statistics filtered by %o read only their covering index", async (filters) => {
		const inspected = new UsageHistoryService(db);
		const plans: string[] = [];
		const reads = spyOn(
			inspected as unknown as {
				read(
					query: { toSQL(): { sql: string; params: string[] } } & PromiseLike<unknown[]>,
				): Promise<unknown[]>;
			},
			"read",
		).mockImplementation(async (query) => {
			const { sql: text, params } = query.toSQL();
			const steps = sqlite.query(`EXPLAIN QUERY PLAN ${text}`).all(...params) as {
				detail: string;
			}[];
			plans.push(...steps.map((step) => step.detail).filter((d) => d.includes("api_requests")));
			return await query;
		});
		try {
			await inspected.getUsageStats(filters);
			await inspected.getUsageTimeSeries(filters);
			for (const dimension of ["provider", "model", "kind", "user"] as const) {
				await inspected.getUsageBreakdown(filters, { dimension, metric: "cacheHitRate" });
				await inspected.getUsageTimeSeriesStacked(filters, { dimension, metric: "tokens" });
			}
			expect(plans).toHaveLength(19);
			for (const plan of plans)
				expect(plan).toMatch(/COVERING INDEX idx_api_requests_usage|INDEX idx_api_requests_failed/);
			expect(plans.filter((plan) => plan.includes("idx_api_requests_failed"))).toHaveLength(1);
		} finally {
			reads.mockRestore();
		}
	});

	test("runs all aggregates against the worker DB with the same field mapping", async () => {
		seedUsers();
		sqlite.run("UPDATE api_requests SET cached_input_tokens = 100 WHERE id = 'alice-1'");
		const directory = await mkdtemp(join(tmpdir(), "usage-history-worker-"));
		const path = join(directory, "usage.db");
		try {
			await writeFile(path, sqlite.serialize());
			const fileDb = new Database(path);
			const workerService = new UsageHistoryService(drizzle({ client: fileDb }) as typeof db);
			const filters = { ...dateFilters, userId: "alice-id" };
			expect(await workerService.getUsageStats(filters)).toEqual(
				await service.getUsageStats(filters),
			);
			expect((await workerService.getUsageTimeSeries(filters)).points).toEqual(
				(await service.getUsageTimeSeries(filters)).points,
			);
			expect(
				await workerService.getUsageBreakdown(dateFilters, { dimension: "user", metric: "cost" }),
			).toEqual(
				await service.getUsageBreakdown(dateFilters, { dimension: "user", metric: "cost" }),
			);
			expect(
				await workerService.getUsageTimeSeriesStacked(dateFilters, {
					dimension: "user",
					metric: "cost",
					topN: 2,
				}),
			).toEqual(
				await service.getUsageTimeSeriesStacked(dateFilters, {
					dimension: "user",
					metric: "cost",
					topN: 2,
				}),
			);
			for (const dimension of ["provider", "model", "user"] as const) {
				expect(
					await workerService.getUsageBreakdown(dateFilters, { dimension, metric: "cacheHitRate" }),
				).toEqual(
					await service.getUsageBreakdown(dateFilters, { dimension, metric: "cacheHitRate" }),
				);
				expect(
					await workerService.getUsageTimeSeriesStacked(dateFilters, {
						dimension,
						metric: "cacheHitRate",
						topN: 2,
					}),
				).toEqual(
					await service.getUsageTimeSeriesStacked(dateFilters, {
						dimension,
						metric: "cacheHitRate",
						topN: 2,
					}),
				);
			}
			expect((await workerService.getUsageStats(filters)).cacheHitRate).toBe(0.5);
			expect((await workerService.listUsageHistory(filters)).total).toBe(2);
			expect(await workerService.listProviders()).toEqual(["anthropic", "codex"]);
			// Clear only the injected main-thread fixture: subsequent totals must still come from disk.
			cleanDb(sqlite);
			expect((await workerService.getUsageStats(filters)).totalRequests).toBe(2);
			// None of it held an ordinary reader, the ones narrators wait on.
			expect(getDbWorkerPoolStats()).toMatchObject({ workers: 0, scans: { workers: 1 } });
			fileDb.close();
		} finally {
			await shutdownDbWorkerPool();
			await rm(directory, { recursive: true, force: true });
		}
	});

	test.each([false, true])(
		"fails closed without inline scans when workers are disabled (sink throws: %s)",
		async (sinkThrows) => {
			seedUsers();
			const directory = await mkdtemp(join(tmpdir(), "usage-history-worker-"));
			const fileDb = new Database(join(directory, "usage.db"));
			const original = process.env.NARRAFORK_DB_WORKER;
			process.env.NARRAFORK_DB_WORKER = "off";
			const warn = spyOn(logger, "warn").mockImplementation(() => {
				if (sinkThrows) throw new Error("logging sink failed");
			});
			const query = spyOn(fileDb, "query");
			const prepare = spyOn(fileDb, "prepare");
			try {
				await expect(
					new UsageHistoryService(drizzle({ client: fileDb }) as typeof db).getUsageStats({}),
				).rejects.toMatchObject({
					message: "Usage statistics are temporarily unavailable",
					statusCode: 503,
					code: "USAGE_QUERY_UNAVAILABLE",
				});
				expect(warn).toHaveBeenCalledWith("Usage history aggregation worker failed", {
					entry: "usage-history-aggregation",
					phase: "read",
					errorType: "WorkersUnavailableError",
					code: undefined,
				});
				expect(JSON.stringify(warn.mock.calls)).not.toContain("disabled_by_env");
				expect(query).not.toHaveBeenCalled();
				expect(prepare).not.toHaveBeenCalled();
				expect(getDbWorkerPoolStats()).toMatchObject({ busy: 0, queued: 0, inFlight: 0 });
			} finally {
				prepare.mockRestore();
				query.mockRestore();
				warn.mockRestore();
				fileDb.close();
				await rm(directory, { recursive: true, force: true });
				if (original === undefined) delete process.env.NARRAFORK_DB_WORKER;
				else process.env.NARRAFORK_DB_WORKER = original;
				await resetDbWorkerPoolForTest();
			}
		},
	);

	for (const sinkThrows of [false, true]) {
		test.each([
			{
				label: "known",
				name: "TypeError",
				code: "SQLITE_BUSY",
				errorType: "TypeError",
				safeCode: "SQLITE_BUSY",
			},
			{
				label: "unknown",
				name: "USAGE_PRIVATE_NAME_SECRET",
				code: "SQLITE_USAGE_PRIVATE_SECRET",
				errorType: "WorkerError",
				safeCode: undefined,
			},
		])(
			`worker diagnostics project $label canaries to scalars (sink throws: ${sinkThrows})`,
			async ({ name, code, errorType, safeCode }) => {
				const fault = Object.assign(
					new TypeError(
						`postgres://alice:private@host/db token=secret ${"USAGE_PRIVATE_BODY_SECRET".repeat(1024)}`,
					),
					{
						name,
						code,
						filename: "/home/private/USAGE_PRIVATE_PATH_SECRET.sqlite",
						stack:
							"USAGE_PRIVATE_BODY_SECRET\n at USAGE_PRIVATE_STACK_SECRET (/home/private/USAGE_PRIVATE_PATH_SECRET.ts:12:34)",
						diagnostic: { contentJson: "USAGE_PRIVATE_BODY_SECRET" },
					},
				);
				const read = spyOn(workerRead, "readQuery").mockRejectedValueOnce(fault);
				const warn = spyOn(logger, "warn").mockImplementation(() => {
					if (sinkThrows) throw new Error("logging sink failed");
				});
				const clock = spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(1501);
				const controller = new AbortController();
				try {
					await expect(
						service.getUsageStats(dateFilters, { signal: controller.signal }),
					).rejects.toMatchObject({
						message: "Usage statistics are temporarily unavailable",
						statusCode: 503,
						code: "USAGE_QUERY_UNAVAILABLE",
					});
					expect(read).toHaveBeenCalledTimes(1);
					expect(read.mock.calls[0][1]).toEqual({
						maxRows: 1,
						scan: true,
						signal: controller.signal,
					});
					expect(warn.mock.calls).toEqual([
						[
							"Usage history aggregation worker failed",
							{
								entry: "usage-history-aggregation",
								phase: "read",
								errorType,
								code: safeCode,
							},
						],
						[
							"Slow usage history aggregation",
							{
								entry: "usage-history-aggregation",
								phase: "read",
								durationMs: 1501,
							},
						],
					]);
					const serialized = JSON.stringify(warn.mock.calls);
					expect(serialized.length).toBeLessThan(1024);
					for (const secret of [
						"USAGE_PRIVATE_BODY_SECRET",
						"USAGE_PRIVATE_PATH_SECRET",
						"USAGE_PRIVATE_STACK_SECRET",
						"USAGE_PRIVATE_NAME_SECRET",
						"SQLITE_USAGE_PRIVATE_SECRET",
						"alice:private",
						"token=secret",
						import.meta.dir,
					])
						expect(serialized).not.toContain(secret);
					expect(getDbWorkerPoolStats()).toMatchObject({ busy: 0, queued: 0, inFlight: 0 });
				} finally {
					clock.mockRestore();
					warn.mockRestore();
					read.mockRestore();
				}
			},
		);
	}

	test("a throwing slow-log sink cannot replace a successful aggregation result", async () => {
		seedUsers();
		const expected = await service.getUsageStats(dateFilters);
		const warn = spyOn(logger, "warn").mockImplementation(() => {
			throw new Error("logging sink failed");
		});
		const clock = spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(1501);
		try {
			expect(await service.getUsageStats(dateFilters)).toEqual(expected);
			expect(warn.mock.calls).toEqual([
				[
					"Slow usage history aggregation",
					{
						entry: "usage-history-aggregation",
						phase: "read",
						durationMs: 1501,
					},
				],
			]);
		} finally {
			clock.mockRestore();
			warn.mockRestore();
		}
	});

	test("a throwing failure sink leaves a real rejected worker task released", async () => {
		const directory = await mkdtemp(join(tmpdir(), "usage-history-worker-"));
		const fileDb = new Database(join(directory, "usage.db"));
		const warn = spyOn(logger, "warn").mockImplementation(() => {
			throw new Error("logging sink failed");
		});
		try {
			await expect(
				new UsageHistoryService(drizzle({ client: fileDb }) as typeof db).getUsageStats({}),
			).rejects.toMatchObject({
				message: "Usage statistics are temporarily unavailable",
				statusCode: 503,
				code: "USAGE_QUERY_UNAVAILABLE",
			});
			expect(warn).toHaveBeenCalledWith("Usage history aggregation worker failed", {
				entry: "usage-history-aggregation",
				phase: "read",
				errorType: "DbReadTaskExecutionError",
				code: "SQLITE_ERROR",
			});
			expect(getDbWorkerPoolStats()).toMatchObject({
				busy: 0,
				queued: 0,
				inFlight: 0,
				starting: 0,
			});
		} finally {
			warn.mockRestore();
			await shutdownDbWorkerPool();
			fileDb.close();
			await rm(directory, { recursive: true, force: true });
			await resetDbWorkerPoolForTest();
		}
	});
});

describe("UsageHistoryService cursor pagination", () => {
	test("returns stable pages for equal timestamps", async () => {
		db.insert(apiRequests)
			.values([
				{ id: "request-a", kind: "narrator", createdAt },
				{ id: "request-b", kind: "narrator", createdAt },
				{ id: "request-c", kind: "narrator", createdAt },
			])
			.run();

		const first = await service.listUsageHistoryCursor({}, 2);
		expect(first.records.map((record) => record.id)).toEqual(["request-c", "request-b"]);
		expect(first.hasMore).toBe(true);
		expect(first.nextCursor).toBeTruthy();

		const cursor = decodeUsageHistoryCursor(first.nextCursor ?? undefined);
		expect(cursor).toEqual({ createdAt, id: "request-b" });

		const second = await service.listUsageHistoryCursor({}, 2, cursor ?? undefined);
		expect(second.records.map((record) => record.id)).toEqual(["request-a"]);
		expect(second.hasMore).toBe(false);
		expect(second.nextCursor).toBeNull();
	});

	test("keeps the legacy page response data available", async () => {
		db.insert(apiRequests)
			.values([
				{ id: "request-a", kind: "narrator", createdAt },
				{ id: "request-b", kind: "narrator", createdAt },
				{ id: "request-c", kind: "narrator", createdAt },
			])
			.run();

		const page = await service.listUsageHistory({}, 1, 2);
		expect(page.total).toBe(3);
		expect(page.records.map((record) => record.id)).toEqual(["request-c", "request-b"]);
	});

	test("surfaces the agent label and external kind for external-agent records", async () => {
		db.insert(apiRequests)
			.values([
				{
					id: "external-a",
					kind: "external",
					agentLabel: "DeepSeek Harness",
					createdAt,
				},
				{
					id: "external-b",
					kind: "external",
					agentLabel: null,
					createdAt,
				},
			])
			.run();

		const page = await service.listUsageHistory({}, 1, 10);
		const records = page.records.map((record) => ({
			id: record.id,
			kind: record.kind,
			agentLabel: record.agentLabel ?? null,
		}));
		expect(records).toEqual([
			{ id: "external-b", kind: "external", agentLabel: null },
			{ id: "external-a", kind: "external", agentLabel: "DeepSeek Harness" },
		]);
	});
});
