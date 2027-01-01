import { request } from "./client";

export interface LiveCompactStats {
	enabled: boolean;
	globalEnabled: boolean;
	overrideEnabled: boolean | null;
	preset: string;
	step: number;
	folds: number;
	counters: {
		l1Folds: number;
		l2Folds: number;
		l3Folds: number;
		reads: number;
		savedTokens: number;
	};
	tau: number | null;
	offloadPrior: number | null;
	rent: { done: number; active: number; summary: number } | null;
	lastDecision: { mode: string; urgent: boolean; authorizedCount: number } | null;
}

export function getLiveCompactStats(narratorId: string, signal?: AbortSignal) {
	return request<LiveCompactStats>(`/narrators/${encodeURIComponent(narratorId)}/live-compact`, {
		signal: signal
			? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
			: AbortSignal.timeout(10_000),
		maxResponseBytes: 64 * 1024,
	});
}

export function setLiveCompactOverride(narratorId: string, overrideEnabled: boolean | null) {
	return request<LiveCompactStats>(`/narrators/${encodeURIComponent(narratorId)}/live-compact`, {
		method: "PUT",
		body: JSON.stringify({ overrideEnabled }),
		maxResponseBytes: 64 * 1024,
	});
}
