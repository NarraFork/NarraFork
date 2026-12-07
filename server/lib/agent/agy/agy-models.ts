/**
 * Probe `agy acp` for available bare models, thought levels, protocol version and auth state.
 *
 * Results are cached in memory and on disk (`~/.narrafork/antigravity/agy-probe.json`) keyed
 * by executable fingerprint so startup and `/api/settings` remain instant and synchronous.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	AntigravityCatalog,
	AntigravityModelEntry,
	AntigravityProbeState,
	AntigravityThoughtLevel,
} from "@shared/antigravity";
import { getNarraforkHome } from "../../narrafork-home";
import type { AcpConfigOption } from "./acp-protocol";
import { AgyTransportError } from "./acp-transport";
import { isAgyAuthError } from "./agy-accounts";
import { AgyAcpClient } from "./agy-client";
import { agyExecutableFingerprint, resolveAgyExecutable } from "./agy-locate";
import { isAgyThoughtLevel } from "./agy-thought-level";

export interface AgyProbeResult {
	state: AntigravityProbeState;
	version?: string;
	catalog?: AntigravityCatalog;
	error?: string;
	checkedAt: string;
}

interface ProbeDiskCache {
	version: 1;
	fingerprint: string;
	result: AgyProbeResult;
}

const PROBE_TIMEOUT_MS = 30_000;

let cachedFingerprint: string | null = null;
let cachedProbe: AgyProbeResult | null = null;
let inflightProbe: Promise<AgyProbeResult> | null = null;

function probeFilePath(): string {
	return join(getNarraforkHome(), "antigravity", "agy-probe.json");
}

function readDiskProbe(fingerprint: string): AgyProbeResult | null {
	try {
		const path = probeFilePath();
		if (!existsSync(path)) return null;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ProbeDiskCache> | null;
		if (
			parsed?.version === 1 &&
			parsed.fingerprint === fingerprint &&
			parsed.result &&
			typeof parsed.result.state === "string"
		) {
			return parsed.result;
		}
	} catch {
		// Ignore corrupted cache.
	}
	return null;
}

async function writeDiskProbe(fingerprint: string, result: AgyProbeResult): Promise<void> {
	const dir = join(getNarraforkHome(), "antigravity");
	await mkdir(dir, { recursive: true });
	const file = probeFilePath();
	const tmp = `${file}.${randomUUID()}.tmp`;
	try {
		const payload: ProbeDiskCache = { version: 1, fingerprint, result };
		await writeFile(tmp, JSON.stringify(payload), { flag: "wx", mode: 0o600 });
		await rename(tmp, file);
	} finally {
		await rm(tmp, { force: true });
	}
}

/** Extract bare models and supported thought levels from ACP `configOptions`. */
export function parseAgyCatalogFromConfigOptions(
	configOptions?: readonly AcpConfigOption[],
): AntigravityCatalog {
	const models: AntigravityModelEntry[] = [];
	const thoughtLevels: AntigravityThoughtLevel[] = [];
	let defaultModel: string | undefined;
	let defaultThoughtLevel: AntigravityThoughtLevel | undefined;

	for (const opt of configOptions ?? []) {
		if (opt.id === "model") {
			if (typeof opt.currentValue === "string" && opt.currentValue) {
				defaultModel = opt.currentValue;
			}
			for (const entry of opt.options ?? []) {
				if (!entry.value) continue;
				models.push({
					id: entry.value,
					name: entry.name?.trim() || entry.value,
					...(entry.description ? { description: entry.description } : {}),
				});
			}
		} else if (opt.id === "thought_level") {
			if (isAgyThoughtLevel(opt.currentValue)) {
				defaultThoughtLevel = opt.currentValue;
			}
			for (const entry of opt.options ?? []) {
				if (isAgyThoughtLevel(entry.value) && !thoughtLevels.includes(entry.value)) {
					thoughtLevels.push(entry.value);
				}
			}
		}
	}

	return {
		models,
		thoughtLevels,
		...(defaultModel ? { defaultModel } : {}),
		...(defaultThoughtLevel ? { defaultThoughtLevel } : {}),
	};
}

/** Synchronously peek at the latest known probe state without spawning `agy`. */
export function peekAgyProbe(executable?: string | null, configuredPath?: string): AgyProbeResult {
	const resolved = executable === undefined ? resolveAgyExecutable(configuredPath) : executable;
	if (!resolved) {
		return { state: "not_checked", checkedAt: new Date(0).toISOString() };
	}
	const fp = agyExecutableFingerprint(resolved);
	if (cachedProbe && cachedFingerprint === fp) return cachedProbe;
	const fromDisk = readDiskProbe(fp);
	if (fromDisk) {
		cachedFingerprint = fp;
		cachedProbe = fromDisk;
		return fromDisk;
	}
	return { state: "not_checked", checkedAt: new Date(0).toISOString() };
}

/** Synchronously return cached bare Antigravity models (empty until first ready probe). */
export function cachedAgyModels(
	executable?: string | null,
	options?: { disabled?: boolean; configuredPath?: string },
): AntigravityModelEntry[] {
	if (options?.disabled) return [];
	const probe = peekAgyProbe(executable, options?.configuredPath);
	if (probe.state !== "ready") return [];
	return probe.catalog?.models ?? [];
}

export function invalidateAgyModelCache(): void {
	cachedFingerprint = null;
	cachedProbe = null;
}

/**
 * Run a live ACP handshake + `session/new` in an ephemeral empty directory to discover
 * available models, thought levels, and authentication status.
 */
export async function probeAgyModels(
	executable: string,
	options?: { force?: boolean; signal?: AbortSignal },
): Promise<AgyProbeResult> {
	const fp = agyExecutableFingerprint(executable);
	if (!options?.force) {
		const existing = peekAgyProbe(executable);
		if (existing.state === "ready" && existing.catalog?.models.length) {
			return existing;
		}
	}
	if (inflightProbe && !options?.force) return inflightProbe;

	const work = (async (): Promise<AgyProbeResult> => {
		const probeDir = join(getNarraforkHome(), "antigravity", "probe", randomUUID());
		await mkdir(probeDir, { recursive: true });
		const timeoutSignal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
		const signal = options?.signal
			? AbortSignal.any([options.signal, timeoutSignal])
			: timeoutSignal;

		const client = new AgyAcpClient({
			executable,
			args: [
				"--process-per-session",
				"--include-default-customizations=false",
				"--disable-telemetry",
			],
			cwd: probeDir,
		});

		try {
			const init = await client.initialize(signal);
			const version = init.agentInfo?.version;
			const session = await client.newSession({ cwd: probeDir, mcpServers: [] }, signal);
			const catalog = parseAgyCatalogFromConfigOptions(session.configOptions);
			await client.closeSession(session.sessionId);

			const result: AgyProbeResult = {
				state: catalog.models.length > 0 ? "ready" : "unavailable",
				version,
				catalog,
				checkedAt: new Date().toISOString(),
				...(catalog.models.length === 0 ? { error: "Antigravity returned no models" } : {}),
			};
			cachedFingerprint = fp;
			cachedProbe = result;
			await writeDiskProbe(fp, result).catch(() => undefined);
			return result;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			let state: AntigravityProbeState = "unavailable";
			if (/Unsupported ACP protocol version/i.test(message)) {
				state = "incompatible";
			} else if (
				isAgyAuthError(err) ||
				(err instanceof AgyTransportError && isAgyAuthError(err.diagnostics.join("\n")))
			) {
				state = "login_required";
			}
			const result: AgyProbeResult = {
				state,
				error: message.slice(0, 300),
				checkedAt: new Date().toISOString(),
			};
			cachedFingerprint = fp;
			cachedProbe = result;
			await writeDiskProbe(fp, result).catch(() => undefined);
			return result;
		} finally {
			await client.close().catch(() => undefined);
			await rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
		}
	})();

	inflightProbe = work;
	try {
		return await work;
	} finally {
		if (inflightProbe === work) inflightProbe = null;
	}
}

/** Seed in-memory probe cache for tests. */
export function setAgyProbeCacheForTest(executable: string, result: AgyProbeResult): void {
	cachedFingerprint = agyExecutableFingerprint(executable);
	cachedProbe = result;
}
