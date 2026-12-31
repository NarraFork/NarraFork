import { activeDatabaseBackend, db } from "@server/db";
import { apiRequests, narrators, users } from "@server/db/schema";
import { readQuery } from "@server/db/worker-read";
import { aggregateCostStatus, type CostStatus } from "@server/lib/cost-estimate";
import { resolveCredentialDisplayName } from "@server/lib/credential-display-name";
import { workerFailureDetails } from "@server/lib/db-worker/failure";
import { AppError } from "@server/lib/errors";
import { logger } from "@server/lib/logger";
import { ROUTE_ONLY_PREFIX } from "@server/lib/model-route-snapshot";
import {
	encodeUsageHistoryCursor,
	type UsageHistoryCursor,
} from "@server/lib/usage-history-cursor";
import { narratorProjectIdColumn } from "@server/services/narrator-project";
import { normalizeModelFamily } from "@shared/model-id";
import {
	addBuckets,
	bucketLabelAt,
	bucketStartAt,
	countBucketsBetween,
	normalizeUsageTimeZone,
} from "@shared/usage-time-zone";
import { usageBucketExpression } from "./usage-bucket-sql";

// A successful main request also stores its route in diagnostics_json. Do not turn it
// into an error/diagnostics affordance or pull the JSON into either list query.
const hasErrorDiagnostics = sql<number>`CASE WHEN ${apiRequests.diagnosticsJson} NOT LIKE ${`${ROUTE_ONLY_PREFIX}%`} THEN 1 ELSE 0 END`;

const costCoverageSelection = {
	unpricedRequestCount: sql<number>`coalesce(sum(case when ${apiRequests.costStatus} in ('partial','unknown') or (${apiRequests.costStatus} is null and ${apiRequests.costUsd} is null) then 1 else 0 end), 0)`,
	partialRequestCount: sql<number>`coalesce(sum(case when ${apiRequests.costStatus} = 'partial' then 1 else 0 end), 0)`,
};
function costCoverage(row?: {
	totalRequests?: number;
	requestCount?: number;
	count?: number;
	unpricedRequestCount?: number;
	partialRequestCount?: number;
}) {
	const unpricedRequestCount = Number(row?.unpricedRequestCount ?? 0);
	const partialRequestCount = Number(row?.partialRequestCount ?? 0);
	return {
		unpricedRequestCount,
		partialRequestCount,
		costStatus: aggregateCostStatus(
			Number(row?.totalRequests ?? row?.requestCount ?? row?.count ?? 0),
			unpricedRequestCount,
			partialRequestCount,
		),
		costIsPartial: unpricedRequestCount > 0,
	};
}
interface CostCoverage {
	costStatus: CostStatus;
	costIsPartial: boolean;
	unpricedRequestCount: number;
	partialRequestCount: number;
}

import { and, type Column, desc, eq, gt, gte, isNotNull, isNull, lte, or, sql } from "drizzle-orm";

export interface UsageHistoryFilters {
	/** Historical owner; __unattributed__ selects requests with no recorded owner. */
	userId?: string;
	narratorId?: string;
	projectId?: string;
	provider?: string;
	/** Exact credential id — narrows history to one account in a provider pool. */
	credentialId?: string;
	model?: string;
	kind?: string;
	startDate?: string;
	endDate?: string;
	/** 读者日历的 IANA 时区；时间序列按它切日，缺省 UTC。 */
	timeZone?: string;
	includeSubagents?: boolean;
}

/**
 * 命中率 = 缓存读取 / 总输入（读取 + 写入 + 未缓存输入）。
 *
 * 哪些请求进分母，看 `cache_usage_reported`（provider 的 usage 里有没有缓存计数字段）：
 *   - true：上报了缓存计数，即使读写都是 0 也是真实未命中（新会话首轮、缓存过期、
 *     OpenAI 系没有写入计数的未命中），必须进分母；
 *   - false：provider 没上报缓存计数，读写列里的 0 只是占位，排除；
 *   - null：旧记录或适配器无法判断。`cached_input_tokens` 等是 NOT NULL DEFAULT 0
 *     （见 drizzle/0180），区分不了，只能退回"有缓存读或写才算"的启发式。
 *
 * 并列展示的读取/写入总量与这里的分子、写入部分一致（被排除的请求读写本就为 0）；
 * 并列的"输入"总量包含未参与请求的输入，两者不要求相等。
 */
const reportsCacheUsage = or(
	eq(apiRequests.cacheUsageReported, true),
	and(
		isNull(apiRequests.cacheUsageReported),
		or(gt(apiRequests.cachedInputTokens, 0), gt(apiRequests.cacheCreationInputTokens, 0)),
	),
);

const cacheHitRateSelection = {
	cacheHitRateReadTokens: sql<number>`coalesce(sum(case when ${reportsCacheUsage} then coalesce(${apiRequests.cachedInputTokens}, 0) else 0 end), 0)`,
	cacheHitRateInputTokens: sql<number>`coalesce(sum(case when ${reportsCacheUsage} then coalesce(${apiRequests.cachedInputTokens}, 0) + coalesce(${apiRequests.cacheCreationInputTokens}, 0) + coalesce(${apiRequests.inputTokens}, 0) else 0 end), 0)`,
};

interface CacheHitRateTotals {
	cacheHitRateReadTokens: number;
	cacheHitRateInputTokens: number;
}

function cacheHitRate(row?: Partial<CacheHitRateTotals>): number | null {
	const denominator = toNumber(row?.cacheHitRateInputTokens);
	return denominator > 0 ? toNumber(row?.cacheHitRateReadTokens) / denominator : null;
}

/** Only requests that timed their decode AND reported output take part in the speed. */
const decodeSpeedParticipates = sql`${apiRequests.decodeMs} > 0 AND ${apiRequests.outputTokens} > 0`;

const decodeSpeedSelection = {
	decodeSpeedOutputTokens: sql<number>`coalesce(sum(CASE WHEN ${decodeSpeedParticipates} THEN ${apiRequests.outputTokens} END), 0)`,
	decodeSpeedMs: sql<number>`coalesce(sum(CASE WHEN ${decodeSpeedParticipates} THEN ${apiRequests.decodeMs} END), 0)`,
};

function outputTokensPerSecond(
	row: { decodeSpeedOutputTokens?: unknown; decodeSpeedMs?: unknown } | undefined,
): number | null {
	const decodeMs = toNumber(row?.decodeSpeedMs);
	return decodeMs > 0 ? toNumber(row?.decodeSpeedOutputTokens) / (decodeMs / 1000) : null;
}

export interface UsageHistoryStats extends CostCoverage, CacheHitRateTotals {
	/** Ratio in [0, 1]; null means no participating requests. */
	cacheHitRate: number | null;
	totalRequests: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheCreationTokens: number;
	totalCacheReadTokens: number;
	totalCacheCreation5mTokens: number;
	totalCacheCreation1hTokens: number;
	totalReasoningTokens: number;
	totalTokens: number;
	totalCost: number;
	averageDurationMs: number;
	averageTtftMs: number;
	/**
	 * Output speed weighted by tokens: Σ output tokens / Σ decode seconds over requests
	 * that recorded both. Null when no request did (e.g. only pre-decode-timing rows).
	 */
	outputTokensPerSecond: number | null;
}

export type UsageHistoryGranularity = "hour" | "day" | "month";

export interface UsageHistoryTimeSeriesPoint extends CostCoverage, CacheHitRateTotals {
	cacheHitRate: number | null;
	timestamp: string;
	requestCount: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheCreationTokens: number;
	totalCacheReadTokens: number;
	totalCacheCreation5mTokens: number;
	totalCacheCreation1hTokens: number;
	totalReasoningTokens: number;
	totalTokens: number;
	totalCost: number;
	averageDurationMs: number;
	averageTtftMs: number;
	errorCount: number;
	meterUsage: number;
	meterUnit: string | null;
}

export interface UsageHistoryTimeSeriesResponse {
	granularity: UsageHistoryGranularity;
	points: UsageHistoryTimeSeriesPoint[];
	bucketCount: number;
	maxBuckets: number;
	truncated: boolean;
	requestedStartDate: string;
	requestedEndDate: string;
	effectiveStartDate: string;
	effectiveEndDate: string;
	generatedAt: string;
}

export interface UsageHistoryTimeSeriesOptions {
	granularity?: UsageHistoryGranularity;
	now?: Date;
}

export type UsageBreakdownDimension = "provider" | "model" | "kind" | "user";
export type UsageBreakdownMetric =
	| "requests"
	| "tokens"
	| "cost"
	| "inputTokens"
	| "outputTokens"
	| "cachedInputTokens"
	| "cacheCreationTokens"
	| "cacheHitRate"
	| "reasoningTokens";

export interface UsageBreakdownEntry {
	label: string;
	value: number | null;
	percentage: number;
	count: number;
}

export interface UsageBreakdownResponse extends CostCoverage {
	dimension: UsageBreakdownDimension;
	metric: UsageBreakdownMetric;
	entries: UsageBreakdownEntry[];
	total: number | null;
}

export interface UsageStackedTimeSeriesResponse extends CostCoverage {
	granularity: UsageHistoryGranularity;
	dimension: UsageBreakdownDimension;
	metric: UsageBreakdownMetric;
	series: Array<{
		label: string;
		color: string;
		data: Array<{ timestamp: string; value: number | null }>;
	}>;
	timestamps: string[];
	truncated: boolean;
	effectiveStartDate: string;
	effectiveEndDate: string;
}

const USAGE_TIME_SERIES_CONFIG = {
	hour: { maxBuckets: 744, defaultBuckets: 24 * 7 },
	day: { maxBuckets: 366, defaultBuckets: 90 },
	month: { maxBuckets: 60, defaultBuckets: 24 },
} satisfies Record<UsageHistoryGranularity, { maxBuckets: number; defaultBuckets: number }>;

interface UsageTimeSeriesRange {
	startBucketLabel: string;
	endBucketLabel: string;
	requestedStartDate: string;
	requestedEndDate: string;
	effectiveStartDate: string;
	effectiveEndDate: string;
	truncated: boolean;
}

function parseDateOrNull(value: string | undefined): Date | null {
	if (!value) return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date;
}

/** Longest model substring we will match on. Model ids are far shorter. */
const MODEL_FILTER_MAX_LENGTH = 128;

/**
 * Normalize a model filter into a safe LIKE needle.
 *
 * Escapes the LIKE wildcards so a `%` typed by the user narrows nothing
 * unexpectedly, and caps the length so the per-row comparison stays cheap on a
 * filter that is already known to scan (see buildWhereConditions).
 */
function normalizeModelFilter(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	return trimmed.slice(0, MODEL_FILTER_MAX_LENGTH).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 桶标签落在哪个日历，由查询声明的读者时区决定；服务端不推断。 */
function usageTimeZoneOf(filters: UsageHistoryFilters): string {
	return normalizeUsageTimeZone(filters.timeZone);
}

function buildBucketTimestamps(
	startLabel: string,
	endLabel: string,
	granularity: UsageHistoryGranularity,
): string[] {
	const timestamps: string[] = [];
	let cursor = startLabel;
	const maxBuckets = USAGE_TIME_SERIES_CONFIG[granularity].maxBuckets;
	while (cursor <= endLabel && timestamps.length < maxBuckets) {
		timestamps.push(cursor);
		cursor = addBuckets(cursor, 1, granularity);
	}
	return timestamps;
}

function resolveUsageTimeSeriesRange(
	filters: UsageHistoryFilters,
	granularity: UsageHistoryGranularity,
	timeZone: string,
	now: Date,
): UsageTimeSeriesRange {
	const config = USAGE_TIME_SERIES_CONFIG[granularity];
	const parsedEnd = parseDateOrNull(filters.endDate);
	const requestedEnd = parsedEnd ?? now;
	const parsedStart = parseDateOrNull(filters.startDate);
	const clampedStart =
		parsedStart && parsedStart.getTime() > requestedEnd.getTime() ? requestedEnd : parsedStart;
	const endLabel = bucketLabelAt(requestedEnd, granularity, timeZone);
	let startLabel = clampedStart
		? bucketLabelAt(clampedStart, granularity, timeZone)
		: addBuckets(endLabel, -(config.defaultBuckets - 1), granularity);
	let effectiveStart = clampedStart ?? bucketStartAt(startLabel, timeZone);
	let truncated = false;

	if (countBucketsBetween(startLabel, endLabel, granularity) > config.maxBuckets) {
		startLabel = addBuckets(endLabel, -(config.maxBuckets - 1), granularity);
		effectiveStart = bucketStartAt(startLabel, timeZone);
		truncated = true;
	}

	return {
		startBucketLabel: startLabel,
		endBucketLabel: endLabel,
		requestedStartDate: effectiveStart.toISOString(),
		requestedEndDate: requestedEnd.toISOString(),
		effectiveStartDate: effectiveStart.toISOString(),
		effectiveEndDate: requestedEnd.toISOString(),
		truncated,
	};
}

function getBucketExpression(
	granularity: UsageHistoryGranularity,
	timeZone: string,
	range: { start: Date; end: Date },
) {
	return usageBucketExpression({
		dialect: activeDatabaseBackend === "postgres" ? "postgres" : "sqlite",
		granularity,
		timeZone,
		start: range.start,
		end: range.end,
	});
}

function toNumber(value: unknown): number {
	const numberValue = Number(value ?? 0);
	return Number.isFinite(numberValue) ? numberValue : 0;
}

export interface UsageHistoryRecord {
	id: string;
	userId: string | null;
	username: string | null;
	narratorId: string | null;
	// 外部 Agent 写入时自带的叙述者文本（无 narrator 关联时用于占位显示）
	agentLabel?: string | null;
	kind: string;
	provider: string | null;
	credentialId: string | null;
	credentialName: string | null;
	model: string | null;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	cacheCreationInputTokens: number;
	cacheCreation5mTokens: number;
	cacheCreation1hTokens: number;
	reasoningTokens: number;
	ttftMs: number | null;
	uploadMs: number | null;
	gatewayReceiveMs: number | null;
	durationMs: number | null;
	costUsd: number | null;
	costStatus: CostStatus | null;
	costMissingFields: string[] | null;
	contextPercent: number | null;
	meterUsage: number | null;
	meterUnit: string | null;
	createdAt: string;
	errorMessage?: string | null;
	narratorTitle?: string | null;
	projectId?: string | null;
	/** Bounded diagnostics summary exists (list rows never carry its content). */
	hasDiagnostics?: boolean;
	diagnostics?: unknown | null;
	/** Attempt id in the request recorder; locates ring/pinned evidence for this row. */
	recordingRequestId?: string | null;
}

interface UsageHistoryListRow {
	id: string;
	userId: string | null;
	username: string | null;
	narratorId: string | null;
	agentLabel: string | null;
	kind: string;
	provider: string | null;
	credentialId: string | null;
	model: string | null;
	inputTokens: number | null;
	outputTokens: number | null;
	cachedInputTokens: number | null;
	cacheCreationInputTokens: number | null;
	cacheCreation5mTokens: number | null;
	cacheCreation1hTokens: number | null;
	reasoningTokens: number | null;
	ttftMs: number | null;
	uploadMs: number | null;
	gatewayReceiveMs: number | null;
	durationMs: number | null;
	costUsd: number | null;
	costStatus: CostStatus | null;
	costMissingFields: string[] | null;
	contextPercent: number | null;
	meterUsage: number | null;
	meterUnit: string | null;
	hasDiagnostics: number | null;
	recordingRequestId: string | null;
	errorMessage: string | null;
	createdAt: string;
	narratorTitle: string | null;
	projectId: string | null;
}

/** Statistics of one narrator are served by its index; all others read the history itself. */
function readsWholeHistory(filters: UsageHistoryFilters): boolean {
	return !filters.narratorId;
}

function isFiltered(filters: UsageHistoryFilters): boolean {
	return [
		filters.userId,
		filters.narratorId,
		filters.projectId,
		filters.provider,
		filters.credentialId,
		filters.model,
		filters.kind,
	].some((value) => !!value?.trim());
}

export interface UsageHistoryExecutionOptions {
	signal?: AbortSignal;
}

export class UsageHistoryService {
	constructor(private readonly database: typeof db = db) {}

	/**
	 * Every read here runs on a read worker; none falls back to a main-thread scan. Statements
	 * over the whole history go to the single scan reader (`scan`): the page asks for several at
	 * once, and on the ordinary readers they make narrator reads wait until those time out.
	 */
	private async read<Row>(
		query: Parameters<typeof readQuery<Row>>[0],
		maxRows: number,
		scan: boolean,
		execution: UsageHistoryExecutionOptions = {},
	): Promise<Row[]> {
		const startedAt = Date.now();
		try {
			return await readQuery(query, { maxRows, scan, signal: execution.signal });
		} catch (error) {
			try {
				const diagnostic = workerFailureDetails(error, false);
				// Leaving the page or changing a filter cancels its reads; that is not a failure.
				if (!execution.signal?.aborted)
					logger.warn("Usage history aggregation worker failed", {
						entry: "usage-history-aggregation",
						phase: "read",
						errorType: diagnostic.errorType,
						code: diagnostic.code,
					});
			} catch {
				// Diagnostics must not replace the public error after the worker releases its task.
			}
			throw new AppError(
				"Usage statistics are temporarily unavailable",
				503,
				"USAGE_QUERY_UNAVAILABLE",
			);
		} finally {
			const durationMs = Date.now() - startedAt;
			if (durationMs > 1000) {
				try {
					logger.warn("Slow usage history aggregation", {
						entry: "usage-history-aggregation",
						phase: "read",
						durationMs,
					});
				} catch {
					// A slow-log sink cannot change a completed result or a pending rejection.
				}
			}
		}
	}

	/**
	 * Get credential display name from provider snapshots.
	 *
	 * Delegates to the shared resolver: the dump spill store needs the same answer, and two
	 * copies of this lookup would drift the moment a provider changes its snapshot shape.
	 */
	private getCredentialName(provider: string | null, credentialId: string | null): string | null {
		return resolveCredentialDisplayName(provider, credentialId);
	}

	private mapListRecord(row: UsageHistoryListRow): UsageHistoryRecord {
		return {
			...row,
			costMissingFields:
				typeof row.costMissingFields === "string"
					? JSON.parse(row.costMissingFields)
					: row.costMissingFields,
			credentialName: this.getCredentialName(row.provider, row.credentialId),
			inputTokens: row.inputTokens ?? 0,
			outputTokens: row.outputTokens ?? 0,
			cachedInputTokens: row.cachedInputTokens ?? 0,
			cacheCreationInputTokens: row.cacheCreationInputTokens ?? 0,
			cacheCreation5mTokens: row.cacheCreation5mTokens ?? 0,
			cacheCreation1hTokens: row.cacheCreation1hTokens ?? 0,
			reasoningTokens: row.reasoningTokens ?? 0,
			hasDiagnostics: Number(row.hasDiagnostics) === 1,
			errorMessage: row.errorMessage,
		};
	}

	private parseDiagnostics(diagnosticsJson: string | null): unknown | null {
		if (!diagnosticsJson) return null;
		try {
			const parsed = JSON.parse(diagnosticsJson);
			if (parsed && typeof parsed === "object") delete parsed.modelRoute;
			return parsed;
		} catch {
			return null;
		}
	}

	async listProviders(execution: UsageHistoryExecutionOptions = {}): Promise<string[]> {
		const query = this.database
			.select({ provider: apiRequests.provider })
			.from(apiRequests)
			.where(sql`${apiRequests.provider} is not null and trim(${apiRequests.provider}) <> ''`)
			.groupBy(apiRequests.provider)
			.orderBy(sql`lower(${apiRequests.provider}) asc`)
			.limit(1000);

		const rows = await this.read(query, 1000, true, execution);
		return rows.flatMap((row) => (row.provider ? [row.provider] : []));
	}

	async listUsageHistory(
		filters: UsageHistoryFilters,
		page = 1,
		pageSize = 50,
		execution: UsageHistoryExecutionOptions = {},
	): Promise<{ records: UsageHistoryRecord[]; total: number }> {
		const offset = (page - 1) * pageSize;
		const conditions = this.buildWhereConditions(filters);

		const countQuery = this.database
			.select({ count: sql<number>`count(*)` })
			.from(apiRequests)
			.where(and(...conditions));

		const [countResult] = await this.read(countQuery, 1, readsWholeHistory(filters), execution);
		const total = countResult?.count ?? 0;

		const query = this.database
			.select({
				id: apiRequests.id,
				userId: apiRequests.userId,
				username: users.username,
				narratorId: apiRequests.narratorId,
				agentLabel: apiRequests.agentLabel,
				kind: apiRequests.kind,
				provider: apiRequests.provider,
				credentialId: apiRequests.credentialId,
				model: apiRequests.model,
				inputTokens: apiRequests.inputTokens,
				outputTokens: apiRequests.outputTokens,
				cachedInputTokens: apiRequests.cachedInputTokens,
				cacheCreationInputTokens: apiRequests.cacheCreationInputTokens,
				cacheCreation5mTokens: apiRequests.cacheCreation5mTokens,
				cacheCreation1hTokens: apiRequests.cacheCreation1hTokens,
				reasoningTokens: apiRequests.reasoningTokens,
				ttftMs: apiRequests.ttftMs,
				uploadMs: apiRequests.uploadMs,
				gatewayReceiveMs: apiRequests.gatewayReceiveMs,
				durationMs: apiRequests.durationMs,
				costUsd: apiRequests.costUsd,
				costStatus: apiRequests.costStatus,
				costMissingFields: apiRequests.costMissingFields,
				contextPercent: apiRequests.contextPercent,
				meterUsage: apiRequests.meterUsage,
				meterUnit: apiRequests.meterUnit,
				hasDiagnostics: hasErrorDiagnostics,
				recordingRequestId: apiRequests.recordingRequestId,
				errorMessage: apiRequests.errorMessage,
				createdAt: apiRequests.createdAt,
				narratorTitle: narrators.title,
				projectId: narratorProjectIdColumn,
			})
			.from(apiRequests)
			.leftJoin(narrators, eq(apiRequests.narratorId, narrators.id))
			.leftJoin(users, eq(apiRequests.userId, users.id))
			.where(and(...conditions))
			.orderBy(desc(apiRequests.createdAt), desc(apiRequests.id))
			.limit(pageSize)
			.offset(offset);
		// OFFSET walks every skipped row, so a page is never a short read.
		const records = await this.read(query, pageSize, true, execution);

		return {
			records: records.map((row) => this.mapListRecord(row as UsageHistoryListRow)),
			total,
		};
	}

	async listUsageHistoryCursor(
		filters: UsageHistoryFilters,
		limit = 50,
		cursor?: UsageHistoryCursor,
		execution: UsageHistoryExecutionOptions = {},
	): Promise<{
		records: UsageHistoryRecord[];
		hasMore: boolean;
		nextCursor: string | null;
		limit: number;
	}> {
		const requestedLimit = Number.isFinite(limit) ? Math.trunc(limit) : 50;
		const boundedLimit = Math.min(Math.max(requestedLimit, 1), 100);
		const conditions = this.buildWhereConditions(filters);
		if (cursor) {
			conditions.push(
				sql`(${apiRequests.createdAt}, ${apiRequests.id}) < (${cursor.createdAt}, ${cursor.id})`,
			);
		}

		const query = this.database
			.select({
				id: apiRequests.id,
				userId: apiRequests.userId,
				username: users.username,
				narratorId: apiRequests.narratorId,
				agentLabel: apiRequests.agentLabel,
				kind: apiRequests.kind,
				provider: apiRequests.provider,
				credentialId: apiRequests.credentialId,
				model: apiRequests.model,
				inputTokens: apiRequests.inputTokens,
				outputTokens: apiRequests.outputTokens,
				cachedInputTokens: apiRequests.cachedInputTokens,
				cacheCreationInputTokens: apiRequests.cacheCreationInputTokens,
				cacheCreation5mTokens: apiRequests.cacheCreation5mTokens,
				cacheCreation1hTokens: apiRequests.cacheCreation1hTokens,
				reasoningTokens: apiRequests.reasoningTokens,
				ttftMs: apiRequests.ttftMs,
				uploadMs: apiRequests.uploadMs,
				gatewayReceiveMs: apiRequests.gatewayReceiveMs,
				durationMs: apiRequests.durationMs,
				costUsd: apiRequests.costUsd,
				costStatus: apiRequests.costStatus,
				costMissingFields: apiRequests.costMissingFields,
				contextPercent: apiRequests.contextPercent,
				meterUsage: apiRequests.meterUsage,
				meterUnit: apiRequests.meterUnit,
				hasDiagnostics: hasErrorDiagnostics,
				recordingRequestId: apiRequests.recordingRequestId,
				errorMessage: apiRequests.errorMessage,
				createdAt: apiRequests.createdAt,
				narratorTitle: narrators.title,
				projectId: narratorProjectIdColumn,
			})
			.from(apiRequests)
			.leftJoin(narrators, eq(apiRequests.narratorId, narrators.id))
			.leftJoin(users, eq(apiRequests.userId, users.id))
			.where(and(...conditions))
			.orderBy(desc(apiRequests.createdAt), desc(apiRequests.id))
			.limit(boundedLimit + 1);
		// Newest-first with no filter reads one page off the index. A filter can walk the whole
		// history before it finds a page of matches.
		const rows = await this.read(query, boundedLimit + 1, isFiltered(filters), execution);

		const hasMore = rows.length > boundedLimit;
		const records = (hasMore ? rows.slice(0, boundedLimit) : rows).map((row) =>
			this.mapListRecord(row as UsageHistoryListRow),
		);
		const lastRow = rows[boundedLimit - 1];

		return {
			records,
			hasMore,
			nextCursor:
				hasMore && lastRow
					? encodeUsageHistoryCursor({ createdAt: lastRow.createdAt, id: lastRow.id })
					: null,
			limit: boundedLimit,
		};
	}

	async getUsageStats(
		filters: UsageHistoryFilters,
		execution: UsageHistoryExecutionOptions = {},
	): Promise<UsageHistoryStats> {
		const conditions = this.buildWhereConditions(filters, true);

		const query = this.database
			.select({
				totalRequests: sql<number>`count(*)`,
				totalInputTokens: sql<number>`coalesce(sum(${apiRequests.inputTokens}), 0)`,
				totalOutputTokens: sql<number>`coalesce(sum(${apiRequests.outputTokens}), 0)`,
				totalCacheCreationTokens: sql<number>`coalesce(sum(${apiRequests.cacheCreationInputTokens}), 0)`,
				totalCacheReadTokens: sql<number>`coalesce(sum(${apiRequests.cachedInputTokens}), 0)`,
				...cacheHitRateSelection,
				totalCacheCreation5mTokens: sql<number>`coalesce(sum(${apiRequests.cacheCreation5mTokens}), 0)`,
				totalCacheCreation1hTokens: sql<number>`coalesce(sum(${apiRequests.cacheCreation1hTokens}), 0)`,
				totalReasoningTokens: sql<number>`coalesce(sum(${apiRequests.reasoningTokens}), 0)`,
				totalCost: sql<number>`coalesce(sum(${apiRequests.costUsd}), 0)`,
				...costCoverageSelection,
				averageDurationMs: sql<number>`coalesce(avg(${apiRequests.durationMs}), 0)`,
				averageTtftMs: sql<number>`coalesce(avg(${apiRequests.ttftMs}), 0)`,
				...decodeSpeedSelection,
			})
			.from(apiRequests)
			.where(and(...conditions));

		const [stats] = await this.read(query, 1, readsWholeHistory(filters), execution);
		const totalInputTokens = stats?.totalInputTokens ?? 0;
		const totalOutputTokens = stats?.totalOutputTokens ?? 0;
		const totalCacheCreationTokens = stats?.totalCacheCreationTokens ?? 0;
		const totalCacheReadTokens = stats?.totalCacheReadTokens ?? 0;
		const totalReasoningTokens = stats?.totalReasoningTokens ?? 0;

		return {
			cacheHitRate: cacheHitRate(stats),
			cacheHitRateReadTokens: toNumber(stats?.cacheHitRateReadTokens),
			cacheHitRateInputTokens: toNumber(stats?.cacheHitRateInputTokens),
			totalRequests: stats?.totalRequests ?? 0,
			totalInputTokens,
			totalOutputTokens,
			totalCacheCreationTokens,
			totalCacheReadTokens,
			totalCacheCreation5mTokens: stats?.totalCacheCreation5mTokens ?? 0,
			totalCacheCreation1hTokens: stats?.totalCacheCreation1hTokens ?? 0,
			totalReasoningTokens,
			totalTokens:
				totalInputTokens + totalOutputTokens + totalCacheCreationTokens + totalCacheReadTokens,
			totalCost: stats?.totalCost ?? 0,
			...costCoverage(stats),
			averageDurationMs: stats?.averageDurationMs ?? 0,
			averageTtftMs: stats?.averageTtftMs ?? 0,
			outputTokensPerSecond: outputTokensPerSecond(stats),
		};
	}

	async getUsageTimeSeries(
		filters: UsageHistoryFilters,
		options: UsageHistoryTimeSeriesOptions = {},
		execution: UsageHistoryExecutionOptions = {},
	): Promise<UsageHistoryTimeSeriesResponse> {
		const granularity = options.granularity ?? "day";
		const config = USAGE_TIME_SERIES_CONFIG[granularity];
		const timeZone = usageTimeZoneOf(filters);
		const range = resolveUsageTimeSeriesRange(
			filters,
			granularity,
			timeZone,
			options.now ?? new Date(),
		);
		const conditions = this.buildWhereConditions(
			{
				...filters,
				startDate: range.effectiveStartDate,
				endDate: range.effectiveEndDate,
			},
			true,
		);
		const bucket = getBucketExpression(granularity, timeZone, {
			start: new Date(range.effectiveStartDate),
			end: new Date(range.effectiveEndDate),
		});

		const query = this.database
			.select({
				bucket,
				requestCount: sql<number>`count(*)`,
				totalInputTokens: sql<number>`coalesce(sum(${apiRequests.inputTokens}), 0)`,
				totalOutputTokens: sql<number>`coalesce(sum(${apiRequests.outputTokens}), 0)`,
				totalCacheCreationTokens: sql<number>`coalesce(sum(${apiRequests.cacheCreationInputTokens}), 0)`,
				totalCacheReadTokens: sql<number>`coalesce(sum(${apiRequests.cachedInputTokens}), 0)`,
				...cacheHitRateSelection,
				totalCacheCreation5mTokens: sql<number>`coalesce(sum(${apiRequests.cacheCreation5mTokens}), 0)`,
				totalCacheCreation1hTokens: sql<number>`coalesce(sum(${apiRequests.cacheCreation1hTokens}), 0)`,
				totalReasoningTokens: sql<number>`coalesce(sum(${apiRequests.reasoningTokens}), 0)`,
				totalCost: sql<number>`coalesce(sum(${apiRequests.costUsd}), 0)`,
				...costCoverageSelection,
				averageDurationMs: sql<number>`coalesce(avg(${apiRequests.durationMs}), 0)`,
				averageTtftMs: sql<number>`coalesce(avg(${apiRequests.ttftMs}), 0)`,
				meterUsage: sql<number>`coalesce(sum(${apiRequests.meterUsage}), 0)`,
				meterUnit: sql<
					string | null
				>`case when count(distinct ${apiRequests.meterUnit}) = 1 then max(${apiRequests.meterUnit}) when count(distinct ${apiRequests.meterUnit}) > 1 then 'mixed' else null end`,
			})
			.from(apiRequests)
			.where(and(...conditions))
			.groupBy(bucket)
			.orderBy(bucket);

		// Counted apart: error text is not in idx_api_requests_usage, and reading it in the main
		// aggregate would visit every row of the table. Failed requests have an index of their own.
		const errorQuery = this.database
			.select({ bucket, errorCount: sql<number>`count(*)` })
			.from(apiRequests)
			.where(
				and(
					...conditions,
					isNotNull(apiRequests.errorMessage),
					sql`trim(${apiRequests.errorMessage}) <> ''`,
				),
			)
			.groupBy(bucket);

		const scan = readsWholeHistory(filters);
		const [rows, errorRows] = await Promise.all([
			this.read(query, config.maxBuckets, scan, execution),
			this.read(errorQuery, config.maxBuckets, scan, execution),
		]);
		const rowsByBucket = new Map(rows.map((row) => [row.bucket, row]));
		const errorsByBucket = new Map(errorRows.map((row) => [row.bucket, row.errorCount]));
		const points = buildBucketTimestamps(
			range.startBucketLabel,
			range.endBucketLabel,
			granularity,
		).map((timestamp) => {
			const row = rowsByBucket.get(timestamp);
			const totalInputTokens = toNumber(row?.totalInputTokens);
			const totalOutputTokens = toNumber(row?.totalOutputTokens);
			const totalCacheCreationTokens = toNumber(row?.totalCacheCreationTokens);
			const totalCacheReadTokens = toNumber(row?.totalCacheReadTokens);
			return {
				timestamp,
				cacheHitRate: cacheHitRate(row),
				cacheHitRateReadTokens: toNumber(row?.cacheHitRateReadTokens),
				cacheHitRateInputTokens: toNumber(row?.cacheHitRateInputTokens),
				requestCount: toNumber(row?.requestCount),
				totalInputTokens,
				totalOutputTokens,
				totalCacheCreationTokens,
				totalCacheReadTokens,
				totalCacheCreation5mTokens: toNumber(row?.totalCacheCreation5mTokens),
				totalCacheCreation1hTokens: toNumber(row?.totalCacheCreation1hTokens),
				totalReasoningTokens: toNumber(row?.totalReasoningTokens),
				totalTokens:
					totalInputTokens + totalOutputTokens + totalCacheCreationTokens + totalCacheReadTokens,
				totalCost: toNumber(row?.totalCost),
				...costCoverage(row),
				averageDurationMs: toNumber(row?.averageDurationMs),
				averageTtftMs: toNumber(row?.averageTtftMs),
				errorCount: toNumber(errorsByBucket.get(timestamp)),
				meterUsage: toNumber(row?.meterUsage),
				meterUnit: row?.meterUnit ?? null,
			};
		});

		return {
			granularity,
			points,
			bucketCount: points.length,
			maxBuckets: config.maxBuckets,
			truncated: range.truncated,
			requestedStartDate: range.requestedStartDate,
			requestedEndDate: range.requestedEndDate,
			effectiveStartDate: range.effectiveStartDate,
			effectiveEndDate: range.effectiveEndDate,
			generatedAt: new Date().toISOString(),
		};
	}

	async getUsageRecord(
		id: string,
		execution: UsageHistoryExecutionOptions = {},
	): Promise<UsageHistoryRecord | null> {
		const query = this.database
			.select({
				id: apiRequests.id,
				userId: apiRequests.userId,
				username: users.username,
				narratorId: apiRequests.narratorId,
				kind: apiRequests.kind,
				provider: apiRequests.provider,
				credentialId: apiRequests.credentialId,
				model: apiRequests.model,
				inputTokens: apiRequests.inputTokens,
				outputTokens: apiRequests.outputTokens,
				cachedInputTokens: apiRequests.cachedInputTokens,
				cacheCreationInputTokens: apiRequests.cacheCreationInputTokens,
				cacheCreation5mTokens: apiRequests.cacheCreation5mTokens,
				cacheCreation1hTokens: apiRequests.cacheCreation1hTokens,
				reasoningTokens: apiRequests.reasoningTokens,
				ttftMs: apiRequests.ttftMs,
				uploadMs: apiRequests.uploadMs,
				gatewayReceiveMs: apiRequests.gatewayReceiveMs,
				durationMs: apiRequests.durationMs,
				costUsd: apiRequests.costUsd,
				costStatus: apiRequests.costStatus,
				costMissingFields: apiRequests.costMissingFields,
				contextPercent: apiRequests.contextPercent,
				meterUsage: apiRequests.meterUsage,
				meterUnit: apiRequests.meterUnit,
				diagnosticsJson: apiRequests.diagnosticsJson,
				recordingRequestId: apiRequests.recordingRequestId,
				errorMessage: apiRequests.errorMessage,
				createdAt: apiRequests.createdAt,
				narratorTitle: narrators.title,
				projectId: narratorProjectIdColumn,
			})
			.from(apiRequests)
			.leftJoin(narrators, eq(apiRequests.narratorId, narrators.id))
			.leftJoin(users, eq(apiRequests.userId, users.id))
			.where(eq(apiRequests.id, id))
			.limit(1);
		const [record] = await this.read(query, 1, false, execution);

		if (!record) return null;
		const { diagnosticsJson, ...rest } = record;
		const hasDiagnostics = !!diagnosticsJson && !diagnosticsJson.startsWith(ROUTE_ONLY_PREFIX);
		return {
			...rest,
			credentialName: this.getCredentialName(record.provider, record.credentialId),
			inputTokens: record.inputTokens ?? 0,
			outputTokens: record.outputTokens ?? 0,
			cachedInputTokens: record.cachedInputTokens ?? 0,
			cacheCreationInputTokens: record.cacheCreationInputTokens ?? 0,
			cacheCreation5mTokens: record.cacheCreation5mTokens ?? 0,
			cacheCreation1hTokens: record.cacheCreation1hTokens ?? 0,
			reasoningTokens: record.reasoningTokens ?? 0,
			hasDiagnostics,
			diagnostics: hasDiagnostics ? this.parseDiagnostics(diagnosticsJson) : null,
			errorMessage: record.errorMessage,
		};
	}

	async getUsageBreakdown(
		filters: UsageHistoryFilters,
		options: {
			dimension: UsageBreakdownDimension;
			metric: UsageBreakdownMetric;
			cluster?: boolean;
		},
		execution: UsageHistoryExecutionOptions = {},
	): Promise<UsageBreakdownResponse> {
		const { dimension, metric, cluster = true } = options;
		const conditions = this.buildWhereConditions(filters, true);

		const dimensionColumn = this.getDimensionColumn(dimension);
		const metricAgg = this.getMetricAggregation(metric);
		const shouldCluster = dimension === "model" && cluster;
		const queryLimit = shouldCluster ? 200 : 20;

		const query = this.database
			.select({
				label: dimension === "user" ? this.getDimensionLabel(dimension) : dimensionColumn,
				value: metricAgg,
				...cacheHitRateSelection,
				count: sql<number>`count(*)`,
				// Window totals are evaluated before LIMIT, so user proportions include all users.
				overallValue:
					dimension === "user" ? sql<number>`sum(${metricAgg}) over ()` : sql<number>`0`,
				overallCount: dimension === "user" ? sql<number>`sum(count(*)) over ()` : sql<number>`0`,
			})
			.from(apiRequests)
			.where(and(...conditions))
			.groupBy(dimensionColumn)
			.orderBy(sql`${metricAgg} DESC NULLS LAST`)
			.limit(queryLimit);

		// Coverage and the overall ratio include the whole filter, not just top-N. Asked for
		// together so it shares the execution of the page's own statistics request.
		const [rows, coverage] = await Promise.all([
			this.read(query, queryLimit, readsWholeHistory(filters), execution),
			this.getUsageStats(filters, execution),
		]);
		const grouped = new Map<
			string,
			{ label: string; value: number; count: number } & CacheHitRateTotals
		>();
		for (const [index, row] of rows.entries()) {
			const label = shouldCluster ? normalizeModelFamily(row.label) : row.label;
			const key = shouldCluster ? label : String(index);
			const previous = grouped.get(key) ?? {
				label,
				value: 0,
				count: 0,
				cacheHitRateReadTokens: 0,
				cacheHitRateInputTokens: 0,
			};
			previous.value += toNumber(row.value);
			previous.count += toNumber(row.count);
			previous.cacheHitRateReadTokens += toNumber(row.cacheHitRateReadTokens);
			previous.cacheHitRateInputTokens += toNumber(row.cacheHitRateInputTokens);
			grouped.set(key, previous);
		}
		const entries: UsageBreakdownEntry[] = [...grouped.values()]
			.map((row) => ({
				label: row.label,
				value: metric === "cacheHitRate" ? cacheHitRate(row) : row.value,
				count: row.count,
				percentage: 0,
			}))
			.sort((a, b) => (b.value ?? -1) - (a.value ?? -1))
			.slice(0, 20);

		const visibleTotal = entries.reduce((sum, entry) => sum + (entry.value ?? 0), 0);
		const total =
			metric === "cacheHitRate"
				? coverage.cacheHitRate
				: dimension === "user"
					? toNumber(rows[0]?.overallValue)
					: visibleTotal;
		if (dimension === "user") {
			const otherCount =
				toNumber(rows[0]?.overallCount) - entries.reduce((sum, entry) => sum + entry.count, 0);
			if (otherCount > 0)
				entries.push({
					label: "other",
					value:
						metric === "cacheHitRate"
							? cacheHitRate({
									cacheHitRateReadTokens:
										coverage.cacheHitRateReadTokens -
										rows.reduce((sum, row) => sum + toNumber(row.cacheHitRateReadTokens), 0),
									cacheHitRateInputTokens:
										coverage.cacheHitRateInputTokens -
										rows.reduce((sum, row) => sum + toNumber(row.cacheHitRateInputTokens), 0),
								})
							: (total ?? 0) - visibleTotal,
					count: otherCount,
					percentage: 0,
				});
		}
		for (const entry of entries) {
			// Ratios are not additive shares of the overall ratio.
			entry.percentage =
				metric !== "cacheHitRate" && total != null && total > 0
					? Math.round(((entry.value ?? 0) / total) * 10000) / 100
					: 0;
		}
		return { dimension, metric, entries, total, ...costCoverage(coverage) };
	}

	async getUsageTimeSeriesStacked(
		filters: UsageHistoryFilters,
		options: {
			dimension: UsageBreakdownDimension;
			metric: UsageBreakdownMetric;
			granularity?: UsageHistoryGranularity;
			topN?: number;
			cluster?: boolean;
			now?: Date;
		},
		execution: UsageHistoryExecutionOptions = {},
	): Promise<UsageStackedTimeSeriesResponse> {
		const granularity = options.granularity ?? "day";
		const topN = Math.min(Math.max(options.topN ?? 5, 2), 10);
		const { dimension, metric, cluster = true } = options;
		const shouldCluster = dimension === "model" && cluster;
		const timeZone = usageTimeZoneOf(filters);
		const range = resolveUsageTimeSeriesRange(
			filters,
			granularity,
			timeZone,
			options.now ?? new Date(),
		);
		const conditions = this.buildWhereConditions(
			{
				...filters,
				startDate: range.effectiveStartDate,
				endDate: range.effectiveEndDate,
			},
			true,
		);

		const dimensionColumn = this.getDimensionColumn(dimension);
		const metricAgg = this.getMetricAggregation(metric);

		// Group users by historical ID, never by their mutable display names.
		const topQuery = this.database
			.select({
				label: dimensionColumn,
				displayLabel: dimension === "user" ? this.getDimensionLabel(dimension) : dimensionColumn,
				total: metricAgg,
				...cacheHitRateSelection,
			})
			.from(apiRequests)
			.where(and(...conditions))
			.groupBy(dimensionColumn)
			.orderBy(sql`${metricAgg} DESC NULLS LAST`, dimensionColumn)
			.limit(shouldCluster ? 200 : topN);
		const topLabelsRaw = await this.read(
			topQuery,
			shouldCluster ? 200 : topN,
			readsWholeHistory(filters),
			execution,
		);
		const familyTotals = new Map<string, number>();
		const familyCacheTotals = new Map<string, CacheHitRateTotals>();
		if (shouldCluster) {
			for (const row of topLabelsRaw) {
				const family = normalizeModelFamily(row.label);
				const totals = familyCacheTotals.get(family) ?? {
					cacheHitRateReadTokens: 0,
					cacheHitRateInputTokens: 0,
				};
				totals.cacheHitRateReadTokens += toNumber(row.cacheHitRateReadTokens);
				totals.cacheHitRateInputTokens += toNumber(row.cacheHitRateInputTokens);
				familyCacheTotals.set(family, totals);
				familyTotals.set(
					family,
					metric === "cacheHitRate"
						? (cacheHitRate(totals) ?? -1)
						: (familyTotals.get(family) ?? 0) + toNumber(row.total),
				);
			}
		}
		const topLabelSet = new Set(
			shouldCluster
				? [...familyTotals.entries()]
						.sort((a, b) => b[1] - a[1])
						.slice(0, topN)
						.map(([label]) => label)
				: topLabelsRaw.map((row) => row.label),
		);
		const displayLabels = new Map(topLabelsRaw.map((row) => [row.label, row.displayLabel]));

		// Fold non-top dimensions into NULL in SQL, not after transferring every dimension.
		// NULL is an internal "other" bucket distinct from real labels such as "other".
		const bucket = getBucketExpression(granularity, timeZone, {
			start: new Date(range.effectiveStartDate),
			end: new Date(range.effectiveEndDate),
		});
		const groupedLabel = shouldCluster
			? dimensionColumn
			: topLabelSet.size
				? sql<string | null>`case when ${dimensionColumn} in (${sql.join(
						[...topLabelSet].map((label) => sql`${label}`),
						sql`, `,
					)}) then ${dimensionColumn} else null end`
				: sql<string | null>`null`;
		const bucketQuery = this.database
			.select({
				bucket,
				label: groupedLabel,
				value: metricAgg,
				...cacheHitRateSelection,
				requestCount: sql<number>`count(*)`,
				...costCoverageSelection,
			})
			.from(apiRequests)
			.where(and(...conditions))
			.groupBy(bucket, groupedLabel)
			.orderBy(bucket);
		const rows = await this.read(
			bucketQuery,
			shouldCluster ? 10_000 : USAGE_TIME_SERIES_CONFIG[granularity].maxBuckets * (topN + 1),
			readsWholeHistory(filters),
			execution,
		);

		// Step 3: build timestamps and series
		const timestamps = buildBucketTimestamps(
			range.startBucketLabel,
			range.endBucketLabel,
			granularity,
		);

		// Group data by label+bucket
		type BucketTotals = CacheHitRateTotals & { value: number };
		const dataMap = new Map<string, Map<string, BucketTotals>>();
		const otherMap = new Map<string, BucketTotals>();

		for (const row of rows) {
			const label = shouldCluster ? normalizeModelFamily(row.label) : row.label;
			let target = otherMap;
			if (label !== null && topLabelSet.has(label)) {
				target = dataMap.get(label) ?? new Map<string, BucketTotals>();
				dataMap.set(label, target);
			}
			const previous = target.get(row.bucket) ?? {
				value: 0,
				cacheHitRateReadTokens: 0,
				cacheHitRateInputTokens: 0,
			};
			previous.value += toNumber(row.value);
			previous.cacheHitRateReadTokens += toNumber(row.cacheHitRateReadTokens);
			previous.cacheHitRateInputTokens += toNumber(row.cacheHitRateInputTokens);
			target.set(row.bucket, previous);
		}
		const bucketValue = (totals: BucketTotals | undefined) =>
			metric === "cacheHitRate" ? cacheHitRate(totals) : (totals?.value ?? 0);

		// Build series
		const STACKED_COLORS = [
			"var(--mantine-color-indigo-6)",
			"var(--mantine-color-cyan-6)",
			"var(--mantine-color-green-6)",
			"var(--mantine-color-orange-6)",
			"var(--mantine-color-violet-6)",
			"var(--mantine-color-red-6)",
			"var(--mantine-color-teal-6)",
			"var(--mantine-color-yellow-6)",
			"var(--mantine-color-pink-6)",
			"var(--mantine-color-blue-6)",
		];

		const series: UsageStackedTimeSeriesResponse["series"] = [];
		let colorIndex = 0;
		for (const label of topLabelSet) {
			const labelData = dataMap.get(label);
			series.push({
				label: displayLabels.get(label) ?? label,
				color: STACKED_COLORS[colorIndex % STACKED_COLORS.length],
				data: timestamps.map((ts) => ({ timestamp: ts, value: bucketValue(labelData?.get(ts)) })),
			});
			colorIndex++;
		}

		// Add "other" series if there's any data
		const hasOtherData = otherMap.size > 0;
		if (hasOtherData) {
			series.push({
				label: "other",
				color: "var(--mantine-color-gray-6)",
				data: timestamps.map((ts) => ({ timestamp: ts, value: bucketValue(otherMap.get(ts)) })),
			});
		}

		return {
			granularity,
			dimension,
			metric,
			series,
			...costCoverage(
				rows.reduce(
					(sum, row) => ({
						requestCount: sum.requestCount + toNumber(row.requestCount),
						unpricedRequestCount: sum.unpricedRequestCount + toNumber(row.unpricedRequestCount),
						partialRequestCount: sum.partialRequestCount + toNumber(row.partialRequestCount),
					}),
					{ requestCount: 0, unpricedRequestCount: 0, partialRequestCount: 0 },
				),
			),
			timestamps,
			truncated: range.truncated,
			effectiveStartDate: range.effectiveStartDate,
			effectiveEndDate: range.effectiveEndDate,
		};
	}

	private getDimensionLabel(dimension: UsageBreakdownDimension) {
		return dimension === "user"
			? sql<string>`case when ${apiRequests.userId} is null then '__unattributed__' else coalesce((select ${users.username} from ${users} where ${users.id} = ${apiRequests.userId}), ${apiRequests.userId}) end`
			: this.getDimensionColumn(dimension);
	}

	private getDimensionColumn(dimension: UsageBreakdownDimension) {
		switch (dimension) {
			case "provider":
				return sql<string>`coalesce(${apiRequests.provider}, 'unknown')`;
			case "model":
				return sql<string>`coalesce(${apiRequests.model}, 'unknown')`;
			case "kind":
				// An expression like the others: grouping by the bare column makes SQLite walk
				// idx_api_requests_kind and fetch every row from the table.
				return sql<string>`coalesce(${apiRequests.kind}, 'unknown')`;
			case "user":
				return sql<string>`coalesce(${apiRequests.userId}, '__unattributed__')`;
		}
	}

	private getMetricAggregation(metric: UsageBreakdownMetric) {
		switch (metric) {
			case "requests":
				return sql<number>`count(*)`;
			case "tokens":
				return sql<number>`coalesce(sum(${apiRequests.inputTokens}), 0) + coalesce(sum(${apiRequests.outputTokens}), 0) + coalesce(sum(${apiRequests.cachedInputTokens}), 0) + coalesce(sum(${apiRequests.cacheCreationInputTokens}), 0)`;
			case "cost":
				return sql<number>`coalesce(sum(${apiRequests.costUsd}), 0)`;
			case "inputTokens":
				return sql<number>`coalesce(sum(${apiRequests.inputTokens}), 0)`;
			case "cachedInputTokens":
				return sql<number>`coalesce(sum(${apiRequests.cachedInputTokens}), 0)`;
			case "cacheCreationTokens":
				return sql<number>`coalesce(sum(${apiRequests.cacheCreationInputTokens}), 0)`;
			// Sum eligible numerators/denominators before division; no participants stays NULL.
			case "cacheHitRate":
				return sql<
					number | null
				>`${cacheHitRateSelection.cacheHitRateReadTokens} * 1.0 / nullif(${cacheHitRateSelection.cacheHitRateInputTokens}, 0)`;
			case "outputTokens":
				return sql<number>`coalesce(sum(${apiRequests.outputTokens}), 0)`;
			case "reasoningTokens":
				return sql<number>`coalesce(sum(${apiRequests.reasoningTokens}), 0)`;
		}
	}

	/**
	 * `aggregate`: the statement reads every match, not the first page of them. A provider, kind,
	 * user or credential usually covers a large share of the history, and SQLite, without
	 * statistics, would still pick that column's index and fetch each match from the wide table.
	 * The unary plus keeps it on idx_api_requests_usage, which holds every aggregated column.
	 * Not for one narrator's statistics (its index is the right one), nor on PostgreSQL, which
	 * has statistics and no such operator for text.
	 */
	private buildWhereConditions(filters: UsageHistoryFilters, aggregate = false) {
		const keepUsageIndex =
			aggregate && readsWholeHistory(filters) && activeDatabaseBackend === "sqlite";
		const filterable = (column: Column) => (keepUsageIndex ? sql`+${column}` : sql`${column}`);
		const conditions = [];
		const provider = filters.provider?.trim();
		const model = normalizeModelFilter(filters.model);
		const kind = filters.kind?.trim();
		const credentialId = filters.credentialId?.trim();
		const userId = filters.userId?.trim();
		if (userId) {
			conditions.push(
				userId === "__unattributed__"
					? sql`${filterable(apiRequests.userId)} IS NULL`
					: sql`${filterable(apiRequests.userId)} = ${userId}`,
			);
		}

		if (filters.narratorId) {
			// Both sides of the OR must be predicates on `api_requests.narrator_id` so
			// SQLite can serve them from idx_api_requests_narrator (it plans this as a
			// MULTI-INDEX OR). Matching `narrators.parentNarratorId` directly puts a
			// joined-table column in the OR instead, which defeats that index and
			// degrades every caller into a full scan of api_requests — measured at
			// 223ms vs 46ms over 385k rows, on a query that runs whenever a narrator
			// page is opened.
			conditions.push(
				filters.includeSubagents
					? or(
							eq(apiRequests.narratorId, filters.narratorId),
							sql`${apiRequests.narratorId} IN (SELECT ${narrators.id} FROM ${narrators} WHERE ${narrators.parentNarratorId} = ${filters.narratorId})`,
						)
					: eq(apiRequests.narratorId, filters.narratorId),
			);
		}
		if (filters.projectId) {
			// A subquery rather than a join, so statements that need no narrator column skip it.
			conditions.push(
				sql`${filterable(apiRequests.narratorId)} IN (SELECT ${narrators.id} FROM ${narrators} WHERE ${narratorProjectIdColumn} = ${filters.projectId})`,
			);
		}
		if (provider) conditions.push(sql`${filterable(apiRequests.provider)} = ${provider}`);
		// Exact match, backed by idx_api_requests_credential: credential ids are
		// opaque nanoids, so a LIKE here would only buy a table scan.
		if (credentialId)
			conditions.push(sql`${filterable(apiRequests.credentialId)} = ${credentialId}`);
		if (kind) conditions.push(sql`${filterable(apiRequests.kind)} = ${kind}`);
		// KNOWN SCAN: substring matching cannot seek any index, so a model filter tests
		// every candidate entry of idx_api_requests_usage, on the scan reader.
		// Kept as a substring because the UI
		// exposes it as a free-text box ("Filter by model") and users rely on partial
		// names like "codex" or "mini"; switching to a prefix would silently change
		// what their saved filters return.
		//
		// It is bounded in practice: this filter is only reachable from the admin
		// usage-history page, every caller of buildWhereConditions applies a LIMIT
		// (page/cursor pagination) or aggregates into a fixed number of buckets, and
		// the pattern is length-capped above so a pathological input cannot make the
		// per-row comparison expensive. Escaped for LIKE so `%`/`_` in the input
		// cannot widen the match beyond what the user typed.
		if (model) {
			conditions.push(sql`${apiRequests.model} LIKE ${`%${model}%`} ESCAPE '\\'`);
		}
		if (filters.startDate) conditions.push(gte(apiRequests.createdAt, filters.startDate));
		if (filters.endDate) conditions.push(lte(apiRequests.createdAt, filters.endDate));

		return conditions;
	}
}

export const usageHistoryService = new UsageHistoryService();
