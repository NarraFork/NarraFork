import { unlink } from "node:fs/promises";
import { epochOf, type QuotaSnapshot, type QuotaWindow } from "@shared/quota-snapshot";
import { identifyService } from "@shared/sourcing/identify";
import { logger } from "./logger";
import { getNarraforkPath } from "./narrafork-home";
import { outboundFetch } from "./net/outbound-fetch";
import { resolveProxyForUrl } from "./net/proxy";
import { shownSubjectId, type UsageSubject, usageSubjects } from "./provider-key-subjects";
import { type CustomApiProviderConfig, settings } from "./settings";
import { quotaNetworkIdentity } from "./sourcing/quota-identity";
import { quotaStore } from "./sourcing/quota-store";

/**
 * Kimi (kimi.com / kimi.ai coding plan) usage quota cache.
 *
 * One quota snapshot per key in the shared quota store (sourcing/quota-store.ts), under
 * the key's (baseUrl, apiKey) identity. Refresh is demand-driven — on startup, when
 * provider settings change, and stale-while-revalidate when the frontend reads it — so
 * nothing polls while no Kimi provider is in use. Only the 5-hour and monthly
 * limits participate in display, key selection and quota waits.
 */

export interface KimiUsageWindow {
	/** Current API reports a fraction directly, without absolute counters. */
	usedRatio?: number;
	used: number | null;
	limit: number | null;
	remaining: number | null;
	/** ISO timestamp when the window resets, as reported upstream. */
	resetTime: string | null;
}

export interface KimiUsagePayload {
	fiveHour: KimiUsageWindow | null;
	monthly: KimiUsageWindow | null;
}

export interface KimiUsageCache extends KimiUsagePayload {
	fetchedAt: number;
	/** Last fetch/parse error; stale window data is kept alongside it. */
	error: string | null;
}

const KIMI_USAGES_PATH = "/coding/v1/usages";
const KIMI_CLI_USER_AGENT = "KimiCLI/1.6";
const FETCH_TIMEOUT_MS = 15_000;

/**
 * Age at which a cached entry counts as stale, in ms.
 *
 * The app's global cadence for this endpoint: the HTTP route revalidates entries
 * older than this, so N readers polling at any rate cannot produce more than one
 * upstream call per provider per window. Exported because a second reader — the
 * quota-wall resolver in `kimi-quota-wait.ts` — must not raise that rate, and
 * sharing the number is what keeps the two from drifting apart.
 */
export const KIMI_USAGES_STALE_MS = 60_000;

/**
 * Refreshes currently in flight, keyed by provider id.
 *
 * Required because staleness is judged by `fetchedAt`, which is only written once
 * a fetch RESOLVES. Without this map every request arriving during a refresh sees
 * the same stale (or absent) entry and starts its own upstream call: the first
 * page load has no cache at all, the frontend polls on a 60s interval, and a
 * NarratorPanel can be mounted several times over (workspace / dock) across
 * several tabs and users — so "one refresh per stale window" silently became "one
 * per reader per interval" against a third-party API.
 *
 * Joining the in-flight promise also means concurrent callers observe the same
 * result rather than racing to overwrite the cache in arrival order.
 */
const refreshInFlightByProvider = new Map<string, Promise<KimiUsageCache | null>>();
/** Keys this module has read or written a snapshot for, so a purge can find dead ones. */
const knownIds = new Set<string>();

// The plaintext cache this module kept before the quota store; its numbers carried no
// credential identity, so they are dropped and probed again rather than imported.
void unlink(getNarraforkPath("kimi-usages.json")).catch(() => {});

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/** True when an enabled provider's baseUrl points at a kimi.com / kimi.ai host. */
export function isKimiCustomApiProvider(config: { baseUrl?: string; disabled?: boolean }): boolean {
	return !config.disabled && identifyService(config).templateId === "kimi-code";
}

// ---------------------------------------------------------------------------
// Response parsing (pure — unit tested)
// ---------------------------------------------------------------------------

function normalizeNumber(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

function normalizeResetTime(value: unknown): string | null {
	if (typeof value === "string" && value.trim()) return value.trim();
	// `reset_in` (seconds-until-reset) appears in some payload variants.
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
		return new Date(Date.now() + value * 1000).toISOString();
	}
	return null;
}

function normalizeWindow(record: unknown): KimiUsageWindow | null {
	if (!record || typeof record !== "object") return null;
	const r = record as Record<string, unknown>;
	const used = normalizeNumber(r.used);
	const limit = normalizeNumber(r.limit);
	const remaining = normalizeNumber(r.remaining ?? r.left);
	const resetTime = normalizeResetTime(r.resetTime ?? r.reset_time ?? r.reset_in);
	const ratio = normalizeNumber(r.used_ratio ?? r.usedRatio);
	const usedRatio = ratio != null && ratio >= 0 ? ratio : undefined;
	if (usedRatio == null && used == null && limit == null && remaining == null && resetTime == null)
		return null;
	return { usedRatio, used, limit, remaining, resetTime };
}

/** Legacy responses may still have explicit windows alongside the retired weekly aggregate. */
function legacyBucket(window: unknown): keyof KimiUsagePayload | null {
	if (!window || typeof window !== "object") return null;
	const w = window as Record<string, unknown>;
	const duration = normalizeNumber(w.duration);
	if (duration == null || duration <= 0) return null;
	let minutes: number;
	switch (String(w.timeUnit ?? "").toUpperCase()) {
		case "TIME_UNIT_MINUTE":
			minutes = duration;
			break;
		case "TIME_UNIT_HOUR":
			minutes = duration * 60;
			break;
		case "TIME_UNIT_DAY":
			minutes = duration * 1440;
			break;
		case "TIME_UNIT_MONTH":
			return duration === 1 ? "monthly" : null;
		default:
			return null;
	}
	if (minutes === 300) return "fiveHour";
	return minutes >= 28 * 1440 && minutes <= 31 * 1440 ? "monthly" : null;
}

/** Prefer named ratios. Neither `usage` nor `model_name: all` identifies a monthly limit. */
export function parseKimiUsagesResponse(body: unknown): KimiUsagePayload {
	const record = (body ?? {}) as Record<string, unknown>;
	const usages = record.usages as Record<string, unknown> | undefined;
	const payload: KimiUsagePayload = {
		fiveHour: normalizeWindow(usages?.limit_5h),
		// Show a single monthly window; prefer the overall limit to the Code breakdown.
		monthly:
			normalizeWindow(usages?.limit_month_total) ?? normalizeWindow(usages?.limit_month_code),
	};
	if (Array.isArray(record.limits)) {
		for (const entry of record.limits) {
			const bucket = legacyBucket(entry?.window);
			if (bucket) payload[bucket] ??= normalizeWindow(entry.detail ?? entry.usage ?? entry);
		}
	}
	if (Array.isArray(record.data)) {
		for (const entry of record.data) {
			const name = String(entry?.model_name ?? entry?.modelName ?? "")
				.trim()
				.toLowerCase();
			if (/^(?:5\s*h|five[-_ ]?hour)/.test(name)) payload.fiveHour ??= normalizeWindow(entry);
			else if (/month|月/.test(name)) payload.monthly ??= normalizeWindow(entry);
		}
	}
	return payload;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

/** Fetch and parse usages for one Kimi provider. Throws on transport/HTTP errors. */
export async function fetchKimiUsage(
	config: CustomApiProviderConfig,
	signal?: AbortSignal,
): Promise<KimiUsagePayload> {
	const url = new URL(KIMI_USAGES_PATH, config.baseUrl);
	const response = await outboundFetch(
		url,
		{
			headers: {
				Authorization: `Bearer ${config.apiKey}`,
				"User-Agent": KIMI_CLI_USER_AGENT,
				Accept: "application/json",
			},
			signal: signal
				? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
				: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		},
		{
			proxyUrl: resolveProxyForUrl(url, config.proxy),
			tlsRejectUnauthorized: config.tlsRejectUnauthorized,
			retryPolicy: "idempotent-only",
		},
	);
	if (!response.ok) {
		throw new Error(`Kimi usages request failed with HTTP ${response.status}`);
	}
	return parseKimiUsagesResponse(await response.json());
}

// ---------------------------------------------------------------------------
// Quota snapshots
// ---------------------------------------------------------------------------

/** Share used; a window reporting nothing left counts as used up whatever its other fields. */
export function kimiUsedRatio(window: KimiUsageWindow): number | null {
	if (window.usedRatio != null) return window.usedRatio;
	if (window.remaining === 0) return 1;
	if (window.limit == null || window.limit <= 0) return null;
	if (window.used != null) return window.used / window.limit;
	return window.remaining == null ? null : 1 - window.remaining / window.limit;
}

function kimiSnapshot(
	payload: KimiUsagePayload,
	fetchedAt: number,
	error: string | null,
): QuotaSnapshot {
	const window = (kind: "5h" | "monthly", w: KimiUsageWindow | null): QuotaWindow[] =>
		w ? [{ kind, usedRatio: kimiUsedRatio(w), resetsAt: epochOf(w.resetTime) }] : [];
	const { fiveHour, monthly } = payload;
	return {
		fetchedAt,
		...(error !== null ? { error } : {}),
		scope: "subscription",
		windows: [...window("5h", fiveHour), ...window("monthly", monthly)],
		balances: [],
		detail: { fiveHour, monthly } satisfies KimiUsagePayload,
	};
}

/** A snapshot read from disk, rebuilt from its validated detail. */
function restoreSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
	const detail = (snapshot.detail ?? {}) as Record<string, unknown>;
	return kimiSnapshot(
		{
			fiveHour: normalizeWindow(detail.fiveHour),
			monthly: normalizeWindow(detail.monthly),
		},
		snapshot.fetchedAt,
		snapshot.error ?? null,
	);
}

/** The account and effective network whose allowance a new request would use. */
export const kimiQuotaIdentity = (config: CustomApiProviderConfig): string =>
	JSON.stringify([config.baseUrl, config.apiKey, quotaNetworkIdentity(config, settings.proxy)]);

/** One quota probe: fetch, then the shared snapshot shape. Throws on failure. */
export async function probeKimiQuota(
	credential: UsageSubject,
	signal?: AbortSignal,
): Promise<QuotaSnapshot> {
	return kimiSnapshot(await fetchKimiUsage(credential.config, signal), Date.now(), null);
}

function usageOf(subject: UsageSubject): KimiUsageCache | undefined {
	const snapshot = quotaStore.get(subject.id, kimiQuotaIdentity(subject.config), restoreSnapshot);
	if (!snapshot) return undefined;
	knownIds.add(subject.id);
	const { fiveHour, monthly } = snapshot.detail as KimiUsagePayload;
	return {
		fiveHour,
		monthly,
		fetchedAt: snapshot.fetchedAt,
		error: snapshot.error ?? null,
	};
}

function setUsage(subject: UsageSubject, snapshot: QuotaSnapshot): void {
	knownIds.add(subject.id);
	quotaStore.set(subject.id, kimiQuotaIdentity(subject.config), snapshot);
}

// ---------------------------------------------------------------------------
// Public API
//
// Entries are per key (see provider-key-subjects.ts): a provider with several keys has
// one entry each, and a migrated first key keeps the provider's id. Provider-level reads
// report the provider's first usable key.
// ---------------------------------------------------------------------------

const kimiSubjects = () => usageSubjects(isKimiCustomApiProvider);

function refreshSubject(subject: UsageSubject): Promise<KimiUsageCache | null> {
	const id = subject.id;
	const inFlight = refreshInFlightByProvider.get(id);
	if (inFlight) return inFlight;
	const run = (async (): Promise<KimiUsageCache | null> => {
		const expectedIdentity = kimiQuotaIdentity(subject.config);
		const existing = usageOf(subject);
		// A provider can be edited or re-purposed while the request is out; its late answer
		// must not publish into the snapshot another source now reads for this credential.
		const current = () =>
			kimiSubjects().some(
				(s) => s.id === subject.id && kimiQuotaIdentity(s.config) === expectedIdentity,
			);
		try {
			const fresh = await probeKimiQuota(subject);
			if (current()) setUsage(subject, fresh);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (!current()) return null;
			// Keep stale window data visible; only the error field advances.
			//
			// `fetchedAt` advances too when there was no previous entry, so a provider
			// that fails every time is not treated as permanently stale — otherwise the
			// staleness check would re-fetch it on every single request.
			setUsage(
				subject,
				kimiSnapshot(
					{
						fiveHour: existing?.fiveHour ?? null,
						monthly: existing?.monthly ?? null,
					},
					existing?.fetchedAt ?? Date.now(),
					message,
				),
			);
			logger.debug("Kimi usage refresh failed", { provider: subject.config.name, error: message });
		} finally {
			// Cleared in `finally` so a thrown/rejected refresh cannot wedge the slot
			// shut and block every later attempt.
			refreshInFlightByProvider.delete(id);
		}
		return usageOf(subject) ?? null;
	})();
	refreshInFlightByProvider.set(id, run);
	return run;
}

/**
 * Refresh the usage a provider reports (its first usable key). No-op for non-Kimi
 * providers. Concurrent calls for the same key share ONE upstream request.
 */
export function refreshKimiUsage(providerId: string): Promise<KimiUsageCache | null> {
	const subjects = kimiSubjects();
	const subject = subjects.find((s) => s.id === shownSubjectId(subjects, providerId));
	return subject ? refreshSubject(subject) : Promise.resolve(null);
}

/** Refresh one key's usage (key list). */
export function refreshKimiKeyUsage(keyId: string): Promise<KimiUsageCache | null> {
	const subject = kimiSubjects().find((s) => s.id === keyId);
	return subject ? refreshSubject(subject) : Promise.resolve(null);
}

/** Refresh usage for every key of every configured Kimi provider. */
export async function refreshAllKimiUsages(): Promise<void> {
	await Promise.allSettled(kimiSubjects().map(refreshSubject));
}

/** Refresh keys whose cache is missing or older than maxAgeMs. */
export async function refreshStaleKimiUsages(maxAgeMs: number): Promise<void> {
	const now = Date.now();
	await Promise.allSettled(
		kimiSubjects()
			.filter((s) => now - (usageOf(s)?.fetchedAt ?? 0) > maxAgeMs)
			.map(refreshSubject),
	);
}

/** The usage a provider reports: that of its first usable key. */
export function getKimiCachedUsage(providerId: string): KimiUsageCache | undefined {
	const subjects = kimiSubjects();
	const subject = subjects.find((s) => s.id === shownSubjectId(subjects, providerId));
	return subject ? usageOf(subject) : undefined;
}

export const isKimiQuotaRefreshing = (keyId: string): boolean =>
	refreshInFlightByProvider.has(keyId);

/** Identity-checked snapshot for the public quota projection. */
export function getKimiQuotaSnapshot(keyId: string): QuotaSnapshot | undefined {
	const subject = kimiSubjects().find((s) => s.id === keyId);
	return subject
		? quotaStore.get(subject.id, kimiQuotaIdentity(subject.config), restoreSnapshot)
		: undefined;
}

/** Key id → its usage (key list). */
export function getKimiKeyUsages(): Record<string, KimiUsageCache> {
	const result: Record<string, KimiUsageCache> = {};
	for (const subject of kimiSubjects()) {
		const cache = usageOf(subject);
		if (cache) result[subject.id] = cache;
	}
	return result;
}

/**
 * Drop cached usage of the given providers' keys (removed or changed identity), and
 * of keys that no longer exist.
 */
export function purgeKimiUsageCache(providerIds: string[]): void {
	const purge = new Set(providerIds);
	const live = new Map(kimiSubjects().map((s) => [s.id, s.providerId]));
	for (const id of [...knownIds, ...live.keys()]) {
		const providerId = live.get(id);
		if (providerId === undefined || purge.has(providerId) || purge.has(id)) {
			quotaStore.remove(id);
			knownIds.delete(id);
		}
	}
}
