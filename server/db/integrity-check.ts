/**
 * Only an explicit admin request starts a whole-database scan. It runs in a read-only
 * subprocess, independent of the HTTP request and without a time limit. Keep admission
 * closed until a cancelled subprocess actually exits. Shutdown has its own drain budget.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	type DatabaseIntegrityState,
	unsupportedDatabaseIntegrityState,
} from "@shared/database-integrity";
import { diskSafetySettings, diskSpaceMonitor } from "../lib/disk-safety";
import { hotSafe } from "../lib/hot-safe";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { envWithAmbientProxy } from "../lib/net/proxy-env";
import { WorkerHandle } from "../lib/worker-runtime/lifecycle";
import { TaskQueue } from "../lib/worker-runtime/queue";
import type { DatabaseVerificationPort } from "./backend/lifecycle-port";
import { sqliteVerificationPort } from "./backend/sqlite-verification";
import { getDbPath } from "./connection";
import { ftsIndexFindings } from "./fts";
import {
	DB_INTEGRITY_MODE_ENV,
	DB_INTEGRITY_PATH_ENV,
	DB_INTEGRITY_WORKER_FLAG,
	decodeIntegrityReport,
	type IntegrityProbeMode,
	type IntegrityProbeReport,
} from "./integrity-protocol";
import {
	clearPendingDatabaseRepair,
	readPendingDatabaseRepair,
	readPendingFtsRepair,
	recordCorruptionFinding,
	recordFtsRepair,
	shouldAttemptAutomaticRepair,
} from "./integrity-state";

/** Bound the captured output; a wrecked DB can emit a very large integrity_check report. */
export const MAX_PROBE_OUTPUT_BYTES = 256 * 1024;

function isCompiledRuntime(): boolean {
	return import.meta.url.includes("$bunfs/") || import.meta.url.includes("%7EBUN/");
}

function buildProbeCommand(): string[] {
	// The compiled binary embeds server/index.ts, which dispatches on the flag; in dev we point Bun
	// at the same entry file so both runtimes share one code path.
	if (isCompiledRuntime()) return [process.execPath, DB_INTEGRITY_WORKER_FLAG];
	// Resolve the entry from THIS module's URL, never from the process cwd: the server may be
	// started from a subdirectory or by a service manager with a different WorkingDirectory, and a
	// relative path would silently turn every probe into `unavailable`.
	const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
	return [process.execPath, entry, DB_INTEGRITY_WORKER_FLAG];
}

/**
 * Read at most {@link MAX_PROBE_OUTPUT_BYTES} from a probe stream.
 *
 * The cap bounds memory and read time on a wrecked database. The probe prints its report last, so
 * output beyond the cap means the report is dropped and the caller reports `unavailable` — an
 * inconclusive verdict, never a false `ok`.
 */
async function readBounded(
	stream: ReadableStream<Uint8Array> | null,
	onOverflow: () => void,
	signal?: AbortSignal,
): Promise<string> {
	if (!stream) return "";
	const decoder = new TextDecoder();
	const reader = stream.getReader();
	const abort = () => {
		void reader.cancel().catch(() => {});
	};
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	let out = "";
	let bytes = 0;
	try {
		while (bytes < MAX_PROBE_OUTPUT_BYTES) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			const remaining = MAX_PROBE_OUTPUT_BYTES - bytes;
			out += decoder.decode(value.subarray(0, remaining), { stream: true });
			bytes += value.byteLength;
			if (bytes >= MAX_PROBE_OUTPUT_BYTES) onOverflow();
		}
		out += decoder.decode();
	} catch {
		// Partial output is still useful for diagnostics.
	} finally {
		signal?.removeEventListener("abort", abort);
		try {
			await reader.cancel();
		} catch {
			// best effort
		}
	}
	return out;
}

interface BackgroundProbeState {
	/** Only a cold-created owner has complete launch/exit provenance. Never stamp legacy state. */
	ownerVersion?: 1;
	restartRequired?: boolean;
	state?: DatabaseIntegrityState;
	controller?: AbortController;
	/** Only a pre-upgrade --hot module may still own a delayed automatic check. */
	timer?: ReturnType<typeof setTimeout>;
	/** Owners remain registered until real subprocess exit has been confirmed. */
	running: Set<WorkerHandle<Bun.Subprocess<"ignore", "pipe", "pipe">> | { kill: () => void }>;
	queue: TaskQueue;
	closing?: Promise<{ timerCleared: boolean; killed: number }>;
	permanent?: boolean;
	tasks: Set<Promise<unknown>>;
	/** Cancellation closes admission; isolated tests reopen only after a complete drain. */
	cancelled: boolean;
}

/** A hot reload must not give a second request a fresh admission slot. */
const probeState = hotSafe<BackgroundProbeState>("narrafork.dbIntegrityProbe", () => ({
	ownerVersion: 1,
	restartRequired: false,
	running: new Set(),
	queue: new TaskQueue({ concurrency: 1, maxQueued: 8, maxQueuedBytes: 0 }),
	tasks: new Set(),
	cancelled: false,
}));
if (probeState.timer !== undefined) {
	clearTimeout(probeState.timer);
	probeState.timer = undefined;
}
// Inspect provenance before adding compatibility fields: an empty legacy registry does not prove exit.
probeState.restartRequired ||= probeState.ownerVersion !== 1 || !probeState.queue;
probeState.queue ??= new TaskQueue({ concurrency: 1, maxQueued: 8, maxQueuedBytes: 0 });
probeState.tasks ??= new Set();
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
function trackProbeTask<T>(work: Promise<T>): Promise<T> {
	probeState.tasks.add(work);
	void work.then(
		() => probeState.tasks.delete(work),
		() => probeState.tasks.delete(work),
	);
	return work;
}
async function awaitProbeDeadline<T>(work: Promise<T>, deadlineAt: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Integrity probe shutdown deadline exceeded")),
					Math.max(0, deadlineAt - Date.now()),
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function stopIntegrityProbe(
	process: Bun.Subprocess<"ignore", "pipe", "pipe">,
): Promise<void> {
	let exitConfirmed = false;
	const exited = process.exited.then(() => {
		exitConfirmed = true;
	});
	void exited.catch(() => {});
	try {
		process.kill("SIGTERM");
	} catch {
		/* retain ownership until actual exit */
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			exited,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, 250);
			}),
		]);
	} catch {
		/* a rejected exit observation is not confirmation */
	} finally {
		clearTimeout(timer);
	}
	if (!exitConfirmed) {
		try {
			process.kill("SIGKILL");
		} catch {
			/* exit observation is still required */
		}
	}
	await exited;
}

/** A read snapshot can pin WAL frames for the entire check. Watch usable space on the
 * database volume (including WAL growth and other writers), not elapsed time or DB size.
 * Keep headroom above the write-blocking tier even if optional write guards are disabled. */
const SPACE_INTERVAL_MS = 2_000;
async function scanSpaceFailure(dbPath: string): Promise<string | null> {
	const config = diskSafetySettings();
	const { space } = await diskSpaceMonitor.assess(dbPath, {
		...config,
		mode: "enforce",
		checkIntervalMs: 1_000,
	});
	if (!space) return "Cannot verify free disk space for the database WAL. Check storage and retry.";
	const minimumMb = Math.max(
		config.warningFreeMb,
		config.blockFreeMb + config.reserveMb,
		config.criticalFreeMb,
	);
	return space.freeBytes <= minimumMb * 1024 * 1024
		? `Insufficient disk space for the database WAL. Free more than ${minimumMb} MiB and retry.`
		: null;
}
/** Run the read-only probe in a subprocess. Failures remain inconclusive, never a false healthy result. */
async function executeIntegrityProbe(
	mode: IntegrityProbeMode,
	options: {
		/** test-only: override the spawned command for subprocess failure coverage. */
		command?: string[];
		signal?: AbortSignal;
	} = {},
): Promise<IntegrityProbeReport> {
	if (probeState.restartRequired) {
		return {
			status: "unavailable",
			mode,
			details: "integrity probe owner requires a cold restart",
			durationMs: 0,
		};
	}
	const dbPath = getDbPath();
	const startedAt = Date.now();
	if (!existsSync(dbPath)) {
		return { status: "unavailable", mode, details: "database file not found", durationMs: 0 };
	}

	let handle: WorkerHandle<Bun.Subprocess<"ignore", "pipe", "pipe">> | undefined;
	let permit: Awaited<ReturnType<TaskQueue["acquire"]>> | undefined;
	let abort: (() => void) | undefined;
	let spaceTimer: ReturnType<typeof setInterval> | undefined;
	const outputController = new AbortController();
	try {
		permit = await probeState.queue.acquire({ deadlineAt: Infinity, signal: options.signal });
		let spaceFailure = await scanSpaceFailure(dbPath);
		if (spaceFailure)
			return {
				status: "unavailable",
				mode,
				details: spaceFailure,
				durationMs: Date.now() - startedAt,
			};
		if (probeState.cancelled || options.signal?.aborted)
			return {
				status: "unavailable",
				mode,
				details: "probe cancelled",
				durationMs: Date.now() - startedAt,
			};
		handle = WorkerHandle.subprocess(
			options.command ?? buildProbeCommand(),
			{
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				// GUI 模式（管理器面板托管的后端）下不隐藏会让 probe 子进程弹出控制台窗口。
				windowsHide: true,
				// The probe is another NarraFork process and re-runs
				// `neutralizeAmbientProxyEnv()`; pass the real ambient proxy values so its
				// snapshot matches ours rather than the blanked placeholders.
				env: {
					...envWithAmbientProxy(),
					[DB_INTEGRITY_PATH_ENV]: dbPath,
					[DB_INTEGRITY_MODE_ENV]: mode,
					// The probe must not re-enter server startup paths that take the instance lock.
					NARRAFORK_ALLOW_MULTIPLE: "1",
				},
			},
			stopIntegrityProbe,
		);

		const spawned = handle.resource;
		const owned = handle;
		probeState.running.add(owned);
		const stop = () => {
			outputController.abort();
			void owned.close().catch(() => {});
		};
		abort = stop;
		options.signal?.addEventListener("abort", abort, { once: true });
		if (options.signal?.aborted) abort();
		let checkingSpace = false;
		spaceTimer = setInterval(async () => {
			if (checkingSpace || outputController.signal.aborted) return;
			checkingSpace = true;
			try {
				const failure = await scanSpaceFailure(dbPath).catch(
					() => "Cannot verify database WAL free space.",
				);
				if (failure && !outputController.signal.aborted) {
					spaceFailure = failure;
					stop();
				}
			} finally {
				checkingSpace = false;
			}
		}, SPACE_INTERVAL_MS);
		spaceTimer.unref();
		let overflow = false;
		const onOverflow = () => {
			overflow = true;
			stop();
		};
		const [stdout, stderr] = await Promise.all([
			readBounded(spawned.stdout, onOverflow, outputController.signal),
			readBounded(spawned.stderr, onOverflow, outputController.signal),
		]);
		const exitCode = await handle.exited;

		if (spaceFailure || overflow || probeState.cancelled || options.signal?.aborted) {
			return {
				status: "unavailable",
				mode,
				details: spaceFailure ?? (overflow ? "probe output limit exceeded" : "probe cancelled"),
				durationMs: Date.now() - startedAt,
			};
		}

		const report = decodeIntegrityReport(stdout);
		if (report) return report;

		return {
			status: "unavailable",
			mode,
			details: `probe produced no report (exit ${exitCode}): ${stderr.slice(0, 500) || stdout.slice(0, 500)}`,
			durationMs: Date.now() - startedAt,
		};
	} catch (err) {
		if (handle) void handle.close().catch(() => {});
		return {
			status: "unavailable",
			mode,
			details: `failed to spawn probe: ${err instanceof Error ? err.message : String(err)}`,
			durationMs: Date.now() - startedAt,
		};
	} finally {
		clearInterval(spaceTimer);
		if (abort) options.signal?.removeEventListener("abort", abort);
		outputController.abort();
		if (handle) {
			// Never return the admission slot while a source DB descriptor can still be live.
			await handle.close();
			probeState.running.delete(handle);
		}
		permit?.release();
	}
}
export function runIntegrityProbe(
	mode: IntegrityProbeMode,
	options: { command?: string[]; signal?: AbortSignal } = {},
): Promise<IntegrityProbeReport> {
	if (probeState.cancelled && !probeState.restartRequired)
		return Promise.resolve({
			status: "unavailable",
			mode,
			details: "probe cancelled",
			durationMs: 0,
		});
	return trackProbeTask(executeIntegrityProbe(mode, options));
}

interface ManualCheckOptions {
	verification?: DatabaseVerificationPort;
	/** Tests can provide a controlled process result without touching a database. */
	probe?: (
		mode: IntegrityProbeMode,
		options: { signal: AbortSignal },
	) => Promise<IntegrityProbeReport>;
}

function pendingRepair(): DatabaseIntegrityState["repair"] {
	const marker = readPendingDatabaseRepair();
	if (marker?.state === "unknown") return "verify";
	if (marker) return shouldAttemptAutomaticRepair(marker) ? "database" : "manual";
	return readPendingFtsRepair() ? "fts" : null;
}

export function getDatabaseIntegrityState(): DatabaseIntegrityState {
	return (
		probeState.state ?? {
			...unsupportedDatabaseIntegrityState,
			status: "idle",
			repair: pendingRepair(),
		}
	);
}

/** Return a snapshot immediately; a duplicate request never queues another scan. */
export function startDatabaseIntegrityCheck(
	mode: IntegrityProbeMode,
	options: ManualCheckOptions = {},
): DatabaseIntegrityState {
	const capability = (options.verification ?? sqliteVerificationPort).outOfBandProbe();
	if (!capability.supported || !capability.value.readOnly) return unsupportedDatabaseIntegrityState;
	if (
		probeState.restartRequired ||
		probeState.cancelled ||
		probeState.closing ||
		probeState.permanent
	) {
		return {
			...unsupportedDatabaseIntegrityState,
			status: "unavailable",
			details: "Server shutting down or restart required",
		};
	}
	if (probeState.controller) return getDatabaseIntegrityState();
	const controller = new AbortController();
	const initial: DatabaseIntegrityState = {
		status: "running",
		id: generateId(),
		mode,
		startedAt: Date.now(),
		finishedAt: null,
		details: null,
		repair: pendingRepair(),
	};
	probeState.controller = controller;
	probeState.state = initial;
	logger.info("Manual database integrity check started", { mode, id: initial.id });
	trackProbeTask(
		(async () => {
			let result = initial;
			try {
				const report = await (options.probe ?? runIntegrityProbe)(mode, {
					signal: controller.signal,
				});
				if (!controller.signal.aborted && !probeState.cancelled) {
					const repair = handleProbeReport(report);
					result = {
						...initial,
						status: report.status,
						details: report.status === "ok" ? null : report.details,
						repair,
					};
				}
			} catch (err) {
				logger.error("Manual database integrity check failed", { error: String(err) });
				result = { ...initial, status: "unavailable", details: String(err).slice(0, 500) };
			} finally {
				if (controller.signal.aborted || probeState.cancelled)
					result = { ...initial, status: "cancelled" };
				probeState.state = { ...result, finishedAt: Date.now() };
				probeState.controller = undefined;
			}
		})(),
	);
	return initial;
}

/** Cancel only the displayed job. A stale tab must not stop another admin's later check. */
export function cancelDatabaseIntegrityCheck(id: string): DatabaseIntegrityState {
	const state = getDatabaseIntegrityState();
	if (state.id === id && state.status === "running" && probeState.controller) {
		probeState.state = { ...state, status: "cancelling" };
		probeState.controller.abort();
	}
	return getDatabaseIntegrityState();
}

function handleProbeReport(report: IntegrityProbeReport): DatabaseIntegrityState["repair"] {
	if (report.status === "ok") {
		logger.info("Manual database integrity check passed", {
			mode: report.mode,
			durationMs: report.durationMs,
		});
		// A quick pass cannot disprove an index mismatch found by a full check.
		const previous = readPendingDatabaseRepair();
		if (
			previous &&
			(report.mode === "full" || (previous.mode === "quick" && previous.state !== "unknown"))
		) {
			clearPendingDatabaseRepair();
		}
		return pendingRepair();
	}
	if (report.status === "unavailable") {
		// Inconclusive, not a corruption signal — do not flag the database for repair.
		logger.warn("Manual database integrity check could not run", {
			mode: report.mode,
			details: report.details,
		});
		return pendingRepair();
	}
	// Only search indexes are broken: rebuild those on the next startup instead of recovering the
	// whole database. This check is the only one an index gets; startup reads none (fts.ts).
	const ftsTables = ftsIndexFindings(report.details);
	if (ftsTables?.length === 0) {
		logger.info("Only a search index being cleared failed the database check", {
			mode: report.mode,
			details: report.details,
		});
		return pendingRepair();
	}
	if (ftsTables) {
		logger.warn("Search index corruption detected — rebuild scheduled for next startup", {
			mode: report.mode,
			tables: ftsTables,
			details: report.details,
		});
		const write = recordFtsRepair({
			tables: ftsTables,
			details: report.details,
			detectedAt: new Date().toISOString(),
		});
		if (!write.ok) {
			logger.error("Failed to persist the search index repair — it will not run", {
				error: write.error,
				tables: ftsTables,
			});
		}
		return write.ok ? pendingRepair() : "manual";
	}
	// Record the finding but never authorize a whole-database recovery on a normal restart.
	logger.error(
		"Database corruption detected — back up the database before requesting offline repair",
		{
			mode: report.mode,
			details: report.details,
			durationMs: report.durationMs,
		},
	);
	const outcome = recordCorruptionFinding({
		mode: report.mode,
		details: report.details,
		detectedAt: new Date().toISOString(),
	});
	if (outcome.action === "failed") {
		logger.error("Failed to persist the database repair flag — repair will NOT be retried", {
			error: outcome.error,
			hint: "free disk space and run a manual integrity check again",
		});
	} else if (outcome.action === "kept" && outcome.state === "manual") {
		logger.error("Corruption persists after automatic repair was abandoned", {
			hint: `sqlite3 "${getDbPath()}" ".recover" | sqlite3 "${getDbPath()}.manual"`,
		});
	}
	return outcome.action === "failed" ? "manual" : pendingRepair();
}

/** Server shutdown only. Unlike cancelling one job, this closes admission. */
export function cancelBackgroundIntegrityCheck(
	options: { permanent?: boolean; deadlineAt?: number } = {},
): Promise<{ timerCleared: boolean; killed: number }> {
	if (options.permanent) probeState.permanent = true;
	const deadlineAt = options.deadlineAt ?? Date.now() + DEFAULT_SHUTDOWN_TIMEOUT_MS;
	if (probeState.closing) return awaitProbeDeadline(probeState.closing, deadlineAt);
	probeState.cancelled = true;
	probeState.controller?.abort();
	const timerCleared = probeState.timer !== undefined;
	clearTimeout(probeState.timer);
	probeState.timer = undefined;
	const handles = [...probeState.running];
	const drained = probeState.queue.close();
	probeState.closing = (async () => {
		await Promise.all(
			handles.map(async (handle) => {
				if ("close" in handle) await handle.close();
				else {
					handle.kill();
					throw new Error("Legacy integrity probe exit cannot be confirmed; cold restart required");
				}
			}),
		);
		await drained;
		if (probeState.restartRequired)
			throw new Error(
				"Legacy integrity probe ownership cannot be confirmed; cold restart required",
			);
		while (probeState.tasks.size) await Promise.allSettled([...probeState.tasks]);
		return { timerCleared, killed: handles.length };
	})();
	void probeState.closing.catch(() => {});
	return awaitProbeDeadline(probeState.closing, deadlineAt);
}
export function getIntegrityCheckShutdownSnapshot() {
	return {
		stopped: probeState.cancelled,
		pendingProcesses: probeState.running.size,
		pendingTasks: probeState.tasks.size,
		scheduled: probeState.timer !== undefined,
	};
}

/** Reset only isolated tests, and never hide a subprocess whose exit remains unconfirmed. */
export async function resetBackgroundIntegrityCheckForTests(): Promise<void> {
	if (process.env.NARRAFORK_TEST !== "1") throw new Error("Test-only integrity probe reset");
	await cancelBackgroundIntegrityCheck();
	probeState.queue = new TaskQueue({ concurrency: 1, maxQueued: 8, maxQueuedBytes: 0 });
	probeState.closing = undefined;
	probeState.permanent = false;
	probeState.cancelled = false;
	probeState.state = undefined;
	probeState.controller = undefined;
}
