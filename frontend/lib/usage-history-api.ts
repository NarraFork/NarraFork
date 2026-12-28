import type {
	CredentialTotalsResponse,
	UsageBreakdownDimension,
	UsageBreakdownMetric,
	UsageBreakdownResponse,
	UsageHistoryCursorListResponse,
	UsageHistoryFilters,
	UsageHistoryGranularity,
	UsageHistoryListResponse,
	UsageHistoryProvidersResponse,
	UsageHistoryRecord,
	UsageHistoryStats,
	UsageHistoryTimeSeriesResponse,
	UsageStackedTimeSeriesResponse,
	UserUsageTotalsResponse,
} from "@frontend/types/usage-history";
import { addBuckets, bucketStartAt, normalizeUsageTimeZone } from "@shared/usage-time-zone";
import { ApiError, authorizedFetch, readFetchError } from "./api/client";

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
	const response = await authorizedFetch(url, { signal });
	if (!response.ok) {
		const error = await readFetchError(response, `HTTP ${response.status}`);
		throw new ApiError(error.message, response.status, error.data);
	}
	return response.json();
}

/**
 * 读者的日历：统计按它切日，服务端不会用自己进程的时区去猜。
 * 系统时区认不出时，Chrome 会报告自己也不接受的 `Etc/Unknown`，这里和服务端一样按 UTC 算。
 */
function readerTimeZone(): string {
	return normalizeUsageTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
}

export function usageHistoryDateFilters(
	startDay: string | null,
	endDay: string | null,
): Pick<UsageHistoryFilters, "startDate" | "endDate"> {
	const timeZone = readerTimeZone();
	const midnightLabel = (day: string) => `${day}T00:00:00.000Z`;
	const start = startDay ? bucketStartAt(midnightLabel(startDay), timeZone) : null;
	// 接口包含结束时刻；下一日的起点不一定离当天起点正好 24 小时。
	const nextDayStart = endDay
		? bucketStartAt(addBuckets(midnightLabel(endDay), 1, "day"), timeZone)
		: null;
	return {
		startDate: start?.toISOString(),
		endDate: nextDayStart ? new Date(nextDayStart.getTime() - 1).toISOString() : undefined,
	};
}

function appendUsageHistoryFilters(params: URLSearchParams, filters: UsageHistoryFilters): void {
	params.append("timeZone", readerTimeZone());
	if (filters.userId) params.append("userId", filters.userId);
	if (filters.narratorId) params.append("narratorId", filters.narratorId);
	if (filters.projectId) params.append("projectId", filters.projectId);
	if (filters.provider) params.append("provider", filters.provider);
	if (filters.credentialId) params.append("credentialId", filters.credentialId);
	if (filters.model) params.append("model", filters.model);
	if (filters.kind) params.append("kind", filters.kind);
	if (filters.startDate) params.append("startDate", filters.startDate);
	if (filters.endDate) params.append("endDate", filters.endDate);
}

export const usageHistoryApi = {
	/** Durable user totals: deliberately independent of history filters. */
	async getUserTotals(
		options: { cursor?: string; limit?: number; signal?: AbortSignal } = {},
	): Promise<UserUsageTotalsResponse> {
		const params = new URLSearchParams({ limit: String(options.limit ?? 50) });
		if (options.cursor) params.append("cursor", options.cursor);
		return fetchJson(`/api/usage-history/user-totals?${params.toString()}`, options.signal);
	},

	/**
	 * 获取使用历史记录列表
	 */
	async list(
		filters: UsageHistoryFilters & { page?: number; pageSize?: number },
	): Promise<UsageHistoryListResponse> {
		const params = new URLSearchParams();
		appendUsageHistoryFilters(params, filters);
		if (filters.page) params.append("page", filters.page.toString());
		if (filters.pageSize) params.append("pageSize", filters.pageSize.toString());

		return fetchJson(`/api/usage-history?${params.toString()}`);
	},

	/**
	 * 使用 keyset cursor 获取用量历史，避免 COUNT(*) 与 OFFSET。
	 */
	async listCursor(
		filters: UsageHistoryFilters,
		options: { cursor?: string; limit?: number; signal?: AbortSignal } = {},
	): Promise<UsageHistoryCursorListResponse> {
		const params = new URLSearchParams();
		appendUsageHistoryFilters(params, filters);
		params.append("pagination", "cursor");
		if (options.cursor) params.append("cursor", options.cursor);
		if (options.limit) params.append("limit", options.limit.toString());

		return fetchJson(`/api/usage-history?${params.toString()}`, options.signal);
	},

	/**
	 * 获取使用统计
	 */
	async getStats(filters: UsageHistoryFilters, signal?: AbortSignal): Promise<UsageHistoryStats> {
		const params = new URLSearchParams();
		appendUsageHistoryFilters(params, filters);

		return fetchJson(`/api/usage-history/stats?${params.toString()}`, signal);
	},

	/**
	 * 获取时间序列统计
	 */
	async getTimeSeries(
		filters: UsageHistoryFilters,
		options: { granularity?: UsageHistoryGranularity; signal?: AbortSignal } = {},
	): Promise<UsageHistoryTimeSeriesResponse> {
		const params = new URLSearchParams();
		appendUsageHistoryFilters(params, filters);
		if (options.granularity) params.append("granularity", options.granularity);

		return fetchJson(`/api/usage-history/timeseries?${params.toString()}`, options.signal);
	},

	/**
	 * 获取历史中出现过的 provider 列表
	 */
	async listProviders(signal?: AbortSignal): Promise<UsageHistoryProvidersResponse> {
		return fetchJson("/api/usage-history/providers", signal);
	},

	/**
	 * 按凭据聚合的终生 token/成本累计。
	 *
	 * 数据来自 credential_usage_totals，不随叙述者删除而消失。注意该表只覆盖
	 * 有凭据管理的 provider（如 codex）；Anthropic/OpenAI 直连没有 credentialId，
	 * 不在此表内，因此这里的数字不是整个部署的总账。
	 */
	async getCredentialTotals(
		provider: string,
		options: { limit?: number; signal?: AbortSignal } = {},
	): Promise<CredentialTotalsResponse> {
		const params = new URLSearchParams({ provider });
		if (options.limit) params.append("limit", options.limit.toString());
		return fetchJson(`/api/usage-history/credential-totals?${params.toString()}`, options.signal);
	},

	/**
	 * 获取单条使用记录详情
	 */
	async getRecord(id: string): Promise<UsageHistoryRecord> {
		return fetchJson(`/api/usage-history/${id}`);
	},

	/**
	 * 按维度聚合统计数据（环形图用）
	 */
	async getBreakdown(
		filters: UsageHistoryFilters,
		options: {
			dimension: UsageBreakdownDimension;
			metric: UsageBreakdownMetric;
			cluster?: boolean;
			signal?: AbortSignal;
		},
	): Promise<UsageBreakdownResponse> {
		const params = new URLSearchParams();
		appendUsageHistoryFilters(params, filters);
		params.append("dimension", options.dimension);
		params.append("metric", options.metric);
		if (options.cluster != null) params.append("cluster", options.cluster ? "true" : "false");
		return fetchJson(`/api/usage-history/breakdown?${params.toString()}`, options.signal);
	},

	/**
	 * 按维度+时间的堆叠时序数据（堆叠图用）
	 */
	async getTimeSeriesStacked(
		filters: UsageHistoryFilters,
		options: {
			dimension: UsageBreakdownDimension;
			metric: UsageBreakdownMetric;
			granularity?: UsageHistoryGranularity;
			topN?: number;
			cluster?: boolean;
			signal?: AbortSignal;
		},
	): Promise<UsageStackedTimeSeriesResponse> {
		const params = new URLSearchParams();
		appendUsageHistoryFilters(params, filters);
		params.append("dimension", options.dimension);
		params.append("metric", options.metric);
		if (options.granularity) params.append("granularity", options.granularity);
		if (options.topN) params.append("topN", options.topN.toString());
		if (options.cluster != null) params.append("cluster", options.cluster ? "true" : "false");
		return fetchJson(`/api/usage-history/timeseries-stacked?${params.toString()}`, options.signal);
	},
};
