/**
 * Antigravity subscription quota fetcher powered by native `agy usage --json`.
 *
 * Quota can only be queried for the account currently loaded in the OS keyring (`agy`
 * reads `gemini:antigravity` at startup), so snapshots are persisted per `accountId` in
 * `~/.narrafork/antigravity/quota-cache.json` and preserved across account switches.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	AntigravityQuotaBucket,
	AntigravityQuotaGroup,
	AntigravityQuotaSnapshot,
} from "@shared/antigravity";
import { epochOf, type QuotaSnapshot, type QuotaWindow } from "@shared/quota-snapshot";
import { getNarraforkHome } from "../../narrafork-home";
import { agyProcessEnvironment } from "./acp-transport";
import { agyExecutableFingerprint } from "./agy-locate";

const QUOTA_TIMEOUT_MS = 25_000;
const QUOTA_TTL_MS = 5 * 60_000;
const MAX_QUOTA_OUTPUT_BYTES = 256 * 1024;

interface RawUsageBucket {
	id?: unknown;
	name?: unknown;
	window?: unknown;
	remaining_fraction?: unknown;
	reset_time?: unknown;
}

interface RawUsageGroup {
	name?: unknown;
	buckets?: unknown;
}

interface RawUsagePayload {
	status?: unknown;
	error?: unknown;
	command?: {
		name?: unknown;
		data?: {
			groups?: unknown;
		};
	};
}

interface QuotaDiskCache {
	version: 1;
	/** Keyed by executable fingerprint → accountId → snapshot. */
	byExecutable: Record<string, Record<string, AntigravityQuotaSnapshot>>;
}

let memoryCache: QuotaDiskCache | null = null;
const inflight = new Map<string, Promise<AntigravityQuotaSnapshot | null>>();

function cacheFilePath(): string {
	return join(getNarraforkHome(), "antigravity", "quota-cache.json");
}

function loadCache(): QuotaDiskCache {
	if (memoryCache) return memoryCache;
	try {
		const path = cacheFilePath();
		if (!existsSync(path)) {
			memoryCache = { version: 1, byExecutable: {} };
			return memoryCache;
		}
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<QuotaDiskCache> | null;
		if (parsed?.version === 1 && parsed.byExecutable && typeof parsed.byExecutable === "object") {
			memoryCache = { version: 1, byExecutable: parsed.byExecutable };
			return memoryCache;
		}
	} catch {
		// Corrupt cache file: start fresh.
	}
	memoryCache = { version: 1, byExecutable: {} };
	return memoryCache;
}

async function saveCache(cache: QuotaDiskCache): Promise<void> {
	const dir = join(getNarraforkHome(), "antigravity");
	await mkdir(dir, { recursive: true });
	const file = cacheFilePath();
	const tmp = `${file}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, JSON.stringify(cache), { flag: "wx", mode: 0o600 });
		await rename(tmp, file);
	} finally {
		await rm(tmp, { force: true });
	}
}

function normalizeWindow(value: unknown): AntigravityQuotaBucket["window"] {
	if (value === "5h" || value === "weekly" || value === "monthly") return value;
	return "other";
}

function clampFraction(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	if (value < 0) return 0;
	if (value > 1) return 1;
	return value;
}

/** Parse stdout from `agy usage --json` into a normalized snapshot. */
export function parseAgyUsageJson(
	stdout: string,
	fetchedAt = new Date().toISOString(),
): AntigravityQuotaSnapshot | null {
	const trimmed = stdout.trim();
	if (!trimmed) return null;
	// `agy usage --json` may occasionally print non-JSON warning lines before the JSON object.
	const jsonStart = trimmed.indexOf("{");
	if (jsonStart < 0) return null;

	let payload: RawUsagePayload;
	try {
		payload = JSON.parse(trimmed.slice(jsonStart)) as RawUsagePayload;
	} catch {
		return null;
	}
	if (!payload || typeof payload !== "object") return null;

	const rawGroups = payload.command?.data?.groups;
	if (!Array.isArray(rawGroups)) {
		if (typeof payload.error === "string" && payload.error) {
			return { fetchedAt, groups: [], error: payload.error };
		}
		return null;
	}

	const groups: AntigravityQuotaGroup[] = [];
	for (const item of rawGroups as RawUsageGroup[]) {
		if (!item || typeof item.name !== "string" || !item.name.trim()) continue;
		const rawBuckets = Array.isArray(item.buckets) ? (item.buckets as RawUsageBucket[]) : [];
		const buckets: AntigravityQuotaBucket[] = [];
		for (const bucket of rawBuckets) {
			if (!bucket || typeof bucket !== "object") continue;
			const remainingFraction = clampFraction(bucket.remaining_fraction);
			const resetTime = typeof bucket.reset_time === "string" ? bucket.reset_time : null;
			const window = normalizeWindow(bucket.window);
			const label = typeof bucket.name === "string" ? bucket.name : undefined;
			buckets.push({ window, label, remainingFraction, resetTime });
		}
		if (buckets.length > 0) {
			groups.push({ name: item.name.trim(), buckets });
		}
	}

	return { fetchedAt, groups };
}

async function runAgyUsageJson(executable: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const proc = Bun.spawn([executable, "usage", "--json"], {
		env: agyProcessEnvironment(),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});
	const kill = () => {
		try {
			proc.kill();
		} catch {
			// Already exited.
		}
	};
	const timer = setTimeout(kill, QUOTA_TIMEOUT_MS);
	signal?.addEventListener("abort", kill, { once: true });

	const readStream = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let out = "";
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				out += decoder.decode(value, { stream: true });
				if (out.length > MAX_QUOTA_OUTPUT_BYTES) {
					out = out.slice(0, MAX_QUOTA_OUTPUT_BYTES);
					kill();
					break;
				}
			}
			out += decoder.decode();
			return out;
		} finally {
			reader.releaseLock();
		}
	};

	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			readStream(proc.stdout),
			readStream(proc.stderr),
			proc.exited,
		]);
		signal?.throwIfAborted();
		if (exitCode !== 0 && !stdout.includes("{")) {
			throw new Error(stderr.trim() || `agy usage exited with code ${exitCode}`);
		}
		return stdout;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", kill);
		if (proc.exitCode === null) kill();
	}
}

/** Read cached quota snapshots for all accounts under the current executable. */
export function peekAllAgyQuotas(executable: string): Record<string, AntigravityQuotaSnapshot> {
	const fp = agyExecutableFingerprint(executable);
	const cache = loadCache();
	return { ...(cache.byExecutable[fp] ?? {}) };
}

/** Read cached quota snapshot for a single account. */
export function peekAgyQuota(
	executable: string,
	accountId: string,
): AntigravityQuotaSnapshot | undefined {
	return peekAllAgyQuotas(executable)[accountId];
}

/** Whether a quota refresh for `accountId` is currently in flight. */
export function isAgyQuotaRefreshing(executable: string, accountId: string): boolean {
	const fp = agyExecutableFingerprint(executable);
	return inflight.has(`${fp}:${accountId}`);
}

/** Refresh quota via `agy usage --json` and store it under `accountId`. */
export async function refreshAgyQuota(
	executable: string,
	accountId: string,
	options?: {
		force?: boolean;
		signal?: AbortSignal;
		runner?: (executable: string, signal?: AbortSignal) => Promise<string>;
	},
): Promise<AntigravityQuotaSnapshot | null> {
	const fp = agyExecutableFingerprint(executable);
	const cache = loadCache();
	const existing = cache.byExecutable[fp]?.[accountId];
	if (!options?.force && existing && existing.groups.length > 0) {
		const age = Date.now() - (Date.parse(existing.fetchedAt) || 0);
		if (age >= 0 && age < QUOTA_TTL_MS) return existing;
	}

	const key = `${fp}:${accountId}`;
	const running = inflight.get(key);
	if (running && !options?.force) return running;

	const runner = options?.runner ?? runAgyUsageJson;
	const work = (async () => {
		try {
			const raw = await runner(executable, options?.signal);
			const parsed = parseAgyUsageJson(raw);
			if (!parsed || parsed.groups.length === 0) return existing ?? null;
			const current = loadCache();
			current.byExecutable[fp] = {
				...(current.byExecutable[fp] ?? {}),
				[accountId]: parsed,
			};
			await saveCache(current).catch(() => undefined);
			return parsed;
		} catch {
			return existing ?? null;
		}
	})();

	inflight.set(key, work);
	try {
		return await work;
	} finally {
		if (inflight.get(key) === work) inflight.delete(key);
	}
}

/** Convert an `AntigravityQuotaGroup` into NarraFork's shared `QuotaSnapshot` shape. */
export function agyGroupToQuotaSnapshot(
	group: AntigravityQuotaGroup,
	fetchedAt: number,
): QuotaSnapshot {
	const windows: QuotaWindow[] = [];
	for (const bucket of group.buckets) {
		const usedRatio =
			bucket.remainingFraction === null
				? null
				: Math.max(0, Math.min(1, 1 - bucket.remainingFraction));
		windows.push({
			kind: bucket.window,
			...(bucket.window === "other" && bucket.label ? { label: bucket.label } : {}),
			usedRatio,
			resetsAt: epochOf(bucket.resetTime),
		});
	}
	return {
		fetchedAt,
		scope: "subscription",
		windows,
		balances: [],
		plan: group.name,
	};
}

/** Clear in-memory quota cache (tests only). */
export function resetAgyQuotaCacheForTest(): void {
	memoryCache = null;
	inflight.clear();
}
