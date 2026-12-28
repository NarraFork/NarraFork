/**
 * The route table: for each capability of the local machine that can move to the
 * Go executor, which implementation serves it. One row per capability, as
 * docs/EXECUTOR_TRANSITION-DESIGN.md §4 lays out; the stage ships with the code,
 * so which side runs a capability by default changes with a release.
 *
 *   S0  in-process only (the executor side is not used yet)
 *   S1  in-process by default; the executor only when chosen
 *   S2  the executor by default, in-process when it is unavailable
 *   S3  in-process only when the executor is unavailable
 *   S4  executor only: an unavailable executor is an error
 *
 * Callers ask {@link localExecutorEndpointFor} before taking their in-process
 * path, so this file is the one place that decides it. The per-capability setting
 * `workspace.executorRoutes` makes exceptions to the stage (shared/executor-routes.ts).
 */
import {
	FEATURE_FS_CONDITIONAL_WRITE_V1,
	FEATURE_FS_MKDIR_EXCLUSIVE_V1,
	FEATURE_FS_READ_BOUNDED_V1,
	FEATURE_FS_READ_ENCODING_V1,
	FEATURE_FS_READ_LINES_V1,
	FEATURE_FS_READ_OFFSET_V1,
	FEATURE_FS_STAT_RESOLVED_PATH_V1,
	FEATURE_GIT_WORKSPACE_V1,
	FEATURE_GLOB_BOUNDED_V1,
	SESSION_DURABLE_FEATURE,
	SESSION_EXEC_EXACT_FEATURE,
	SESSION_EXEC_FEATURE,
} from "../../../shared/executor-protocol";
import {
	EXECUTOR_FALLBACK_REASONS,
	type ExecutorCapabilityStage,
	type ExecutorFallbackReason,
	type ExecutorRouteCapability,
	type ExecutorRouteChoice,
	type ExecutorRouteStatus,
} from "../../../shared/executor-routes";
import { AppError } from "../errors";
import { logger } from "../logger";
import { settings } from "../settings";
import { localExecutorAvailability } from "./availability";

export type CapabilityStage = ExecutorCapabilityStage;

/**
 * What may run in-process after the executor path failed (design §4.3):
 * `retry` a read-only capability may run again in-process even when the outcome
 * is unknown; `notSent` only when the call certainly never reached the executor;
 * `sessions` the capability reconciles through its executor session instead.
 */
export type ExecutorFallback = "retry" | "notSent" | "sessions";

export interface ExecutorRoute {
	stage: CapabilityStage;
	/** Features the local executor must declare to serve the capability. */
	features: readonly string[];
	fallback: ExecutorFallback;
}

export const EXECUTOR_ROUTES = {
	/** statFile, readFileBytes, readLines, listDir, fileExists, resolvePathIdentity. */
	"fs.read": {
		stage: "S0",
		features: [
			FEATURE_FS_STAT_RESOLVED_PATH_V1,
			FEATURE_FS_READ_BOUNDED_V1,
			FEATURE_FS_READ_OFFSET_V1,
			FEATURE_FS_READ_LINES_V1,
			FEATURE_FS_READ_ENCODING_V1,
		],
		fallback: "retry",
	},
	/** writeFileBytes, conditionalWriteFileBytes, removeFile, mkdirp, mkdirExclusive. */
	"fs.write": {
		stage: "S0",
		features: [FEATURE_FS_CONDITIONAL_WRITE_V1, FEATURE_FS_MKDIR_EXCLUSIVE_V1],
		fallback: "notSent",
	},
	/** glob, grep. */
	search: { stage: "S0", features: [FEATURE_GLOB_BOUNDED_V1], fallback: "retry" },
	/**
	 * Local Git management (status summary, diffs, stage and commit, history, branches,
	 * push and fetch) and the workspace watcher. Change and staging lists stay in-process.
	 * A call the executor cannot take runs in-process (services/local-executor-git.ts).
	 */
	"git.workspace": { stage: "S2", features: [FEATURE_GIT_WORKSPACE_V1], fallback: "notSent" },
	/** execCommand in the foreground (P5). */
	"exec.foreground": {
		stage: "S0",
		features: [SESSION_EXEC_FEATURE, SESSION_EXEC_EXACT_FEATURE],
		fallback: "notSent",
	},
	/**
	 * Background commands. Without the exact feature (an executor started by an
	 * older NarraFork, not yet upgraded) the executor would run the command through
	 * its own login shell and environment.
	 */
	"exec.background": {
		stage: "S2",
		features: [SESSION_DURABLE_FEATURE, SESSION_EXEC_FEATURE, SESSION_EXEC_EXACT_FEATURE],
		fallback: "notSent",
	},
	/** Local terminals: sessions that outlive this process. */
	terminal: { stage: "S2", features: [SESSION_DURABLE_FEATURE], fallback: "sessions" },
} as const satisfies Record<ExecutorRouteCapability, ExecutorRoute>;

export type ExecutorCapability = ExecutorRouteCapability;

/** The setting `workspace.executorRoutes.<capability>`, `auto` when unset. */
export function executorRouteChoice(capability: ExecutorCapability): ExecutorRouteChoice {
	return settings.workspace?.executorRoutes?.[capability] ?? "auto";
}

/**
 * The local executor's endpoint when `capability` should go to it now, or null to
 * take the in-process path (design §4.1):
 *
 * 1. S4 has no in-process path: the executor, or an error.
 * 2. `inProcess` chosen, or the capability is still S0: in-process.
 * 3. `workspace.localExecutor` off: in-process (the master switch wins below S4).
 * 4. `executor` chosen: the executor, or an error. A capability the user moved to
 *    the executor never falls back to this process unnoticed.
 * 5. `auto`: S1 in-process; S2 and S3 the executor when it can take the work,
 *    otherwise in-process, counted as a fallback.
 *
 * Waits as {@link localExecutorAvailability} does.
 */
export async function localExecutorEndpointFor(
	capability: ExecutorCapability,
	waitMs?: number,
): Promise<string | null> {
	const route: ExecutorRoute = EXECUTOR_ROUTES[capability];
	const choice = executorRouteChoice(capability);
	if (route.stage === "S4" || (choice === "executor" && route.stage !== "S0")) {
		if (route.stage !== "S4" && settings.workspace?.localExecutor === false) return null;
		const availability = await localExecutorAvailability(route.features, waitMs);
		if (availability.endpoint !== null) return availability.endpoint;
		throw new LocalExecutorRouteUnavailableError(capability, availability.reason);
	}
	if (choice === "inProcess" || route.stage === "S0" || route.stage === "S1") return null;
	const availability = await localExecutorAvailability(route.features, waitMs);
	if (availability.endpoint !== null) return availability.endpoint;
	if (availability.reason !== "disabled") recordExecutorFallback(capability, availability.reason);
	return null;
}

/** The executor was required for a capability (S4, or chosen) and cannot take it. */
export class LocalExecutorRouteUnavailableError extends AppError {
	constructor(
		readonly capability: ExecutorCapability,
		readonly reason: "disabled" | "unavailable" | "missingFeature" | "refused",
		detail?: string,
	) {
		super(
			reason === "missingFeature"
				? `The local executor does not support ${capability} yet; update it, or set workspace.executorRoutes.${capability} to auto`
				: reason === "refused"
					? `The local executor refused ${capability}${detail ? ` (${detail})` : ""}, and ${capability} is set to run only there`
					: `The local executor is unavailable, and ${capability} is set to run only there`,
			503,
			"LOCAL_EXECUTOR_UNAVAILABLE",
		);
		this.name = "LocalExecutorRouteUnavailableError";
	}
}

const FALLBACK_LOG_INTERVAL_MS = 10 * 60_000;
const fallbackCounts = new Map<string, number>();
const fallbackLog = new Map<string, { at: number; unlogged: number }>();

/**
 * Count a call that could have gone to the executor and ran in-process instead
 * (design §4.3): the counts decide when a capability may move on a stage. Logged
 * on the first fallback of a kind, then at most every ten minutes with the count.
 */
export function recordExecutorFallback(
	capability: ExecutorCapability,
	reason: ExecutorFallbackReason,
	detail?: string,
): void {
	const key = `${capability}\u0000${reason}`;
	fallbackCounts.set(key, (fallbackCounts.get(key) ?? 0) + 1);
	const now = Date.now();
	const last = fallbackLog.get(key);
	if (last && now - last.at < FALLBACK_LOG_INTERVAL_MS) {
		last.unlogged++;
		return;
	}
	fallbackLog.set(key, { at: now, unlogged: 0 });
	logger.info("Local work ran in-process instead of on the local executor", {
		capability,
		reason,
		...(last?.unlogged ? { sinceLastLog: last.unlogged + 1 } : {}),
		...(detail ? { detail } : {}),
	});
}

/** The route of every capability, for the settings page. */
export function executorRouteStatuses(): ExecutorRouteStatus[] {
	return (Object.keys(EXECUTOR_ROUTES) as ExecutorCapability[]).map((capability) => {
		const fallbacks: ExecutorRouteStatus["fallbacks"] = {};
		for (const reason of EXECUTOR_FALLBACK_REASONS) {
			const count = fallbackCounts.get(`${capability}\u0000${reason}`);
			if (count) fallbacks[reason] = count;
		}
		return {
			capability,
			stage: EXECUTOR_ROUTES[capability].stage,
			choice: executorRouteChoice(capability),
			fallbacks,
		};
	});
}

/** Tests only. */
export function resetExecutorFallbacks(): void {
	fallbackCounts.clear();
	fallbackLog.clear();
}
