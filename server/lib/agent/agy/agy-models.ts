/**
 * Probe `agy acp` for available bare models, thought levels, protocol version and auth state.
 *
 * Results are cached in memory and on disk (`~/.narrafork/antigravity/agy-probe.json`) keyed
 * by executable fingerprint. `detectAgy` reads the disk copy once per lookup; everything on a
 * model request or settings read only peeks at memory.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
import { agyExecutableFingerprint, locateAgyExecutable, peekAgyExecutable } from "./agy-locate";
import { type AgyProviderSettings, isAgyEnabled } from "./agy-settings";
import { isAgyThoughtLevel } from "./agy-thought-level";
import { removeAgySessionRecords } from "./agy-transcript";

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

async function readDiskProbe(fingerprint: string): Promise<AgyProbeResult | null> {
	try {
		const parsed = JSON.parse(
			await readFile(probeFilePath(), "utf8"),
		) as Partial<ProbeDiskCache> | null;
		if (
			parsed?.version === 1 &&
			parsed.fingerprint === fingerprint &&
			parsed.result &&
			typeof parsed.result.state === "string"
		) {
			return parsed.result;
		}
	} catch {
		// Missing or corrupted cache.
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

const NOT_CHECKED: AgyProbeResult = {
	state: "not_checked",
	checkedAt: new Date(0).toISOString(),
};

/** Find `agy` and restore its last probe result, without starting it. */
export async function detectAgy(configuredPath?: string): Promise<string | null> {
	const executable = await locateAgyExecutable(configuredPath);
	if (!executable) return null;
	const fp = agyExecutableFingerprint(executable);
	if (cachedFingerprint !== fp) {
		const fromDisk = await readDiskProbe(fp);
		if (fromDisk && cachedFingerprint !== fp) {
			cachedFingerprint = fp;
			cachedProbe = fromDisk;
		}
	}
	return executable;
}

/** Latest known probe state of an executable, from memory only. */
export function peekAgyProbe(executable: string | null | undefined): AgyProbeResult {
	if (!executable || !cachedProbe) return NOT_CHECKED;
	return cachedFingerprint === agyExecutableFingerprint(executable) ? cachedProbe : NOT_CHECKED;
}

/**
 * Bare Antigravity models from memory: empty while the provider is off, before the first
 * successful probe, and when `agy` is missing. Runs on every model request, so it must not
 * touch the file system.
 */
export function cachedAgyModels(config: AgyProviderSettings | undefined): AntigravityModelEntry[] {
	if (!isAgyEnabled(config)) return [];
	const probe = peekAgyProbe(peekAgyExecutable(config?.executablePath));
	return probe.state === "ready" ? (probe.catalog?.models ?? []) : [];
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

		let sessionId: string | undefined;
		try {
			const init = await client.initialize(signal);
			const version = init.agentInfo?.version;
			const session = await client.newSession({ cwd: probeDir, mcpServers: [] }, signal);
			sessionId = session.sessionId;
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
			await removeAgySessionRecords(sessionId);
		}
	})();

	inflightProbe = work;
	try {
		return await work;
	} finally {
		if (inflightProbe === work) inflightProbe = null;
	}
}

/** Seed or clear the in-memory probe cache of a located executable (tests only). */
export function setAgyProbeCacheForTest(executable: string | null, result?: AgyProbeResult): void {
	cachedFingerprint = executable && agyExecutableFingerprint(executable);
	cachedProbe = result ?? null;
}
