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
 * path, so this file is the one place that decides it.
 */
import {
	FEATURE_FS_CONDITIONAL_WRITE_V1,
	FEATURE_FS_MKDIR_EXCLUSIVE_V1,
	FEATURE_FS_READ_BOUNDED_V1,
	FEATURE_FS_READ_OFFSET_V1,
	FEATURE_FS_STAT_RESOLVED_PATH_V1,
	FEATURE_GIT_WORKSPACE_V1,
	FEATURE_GLOB_BOUNDED_V1,
	SESSION_DURABLE_FEATURE,
	SESSION_EXEC_EXACT_FEATURE,
	SESSION_EXEC_FEATURE,
} from "../../../shared/executor-protocol";
import { localExecutorEndpointWithin } from "./availability";

export type CapabilityStage = "S0" | "S1" | "S2" | "S3" | "S4";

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
	/** statFile, readFileBytes, listDir, fileExists, resolvePathIdentity. */
	"fs.read": {
		stage: "S0",
		features: [
			FEATURE_FS_STAT_RESOLVED_PATH_V1,
			FEATURE_FS_READ_BOUNDED_V1,
			FEATURE_FS_READ_OFFSET_V1,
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
	/** The local Git workspace operations, gitStatus, gitDiff (pilot, P3). */
	"git.workspace": { stage: "S0", features: [FEATURE_GIT_WORKSPACE_V1], fallback: "notSent" },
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
} as const satisfies Record<string, ExecutorRoute>;

export type ExecutorCapability = keyof typeof EXECUTOR_ROUTES;

/**
 * The local executor's endpoint when `capability` should go to it now, or null to
 * take the in-process path. Waits as {@link localExecutorEndpointWithin} does.
 * An S4 capability has no in-process path, so an unavailable executor throws.
 */
export async function localExecutorEndpointFor(
	capability: ExecutorCapability,
	waitMs?: number,
): Promise<string | null> {
	const route: ExecutorRoute = EXECUTOR_ROUTES[capability];
	// S1 runs on the executor only when chosen; that choice (the per-capability
	// setting workspace.executorRoutes) arrives with the first S1 capability.
	if (route.stage === "S0" || route.stage === "S1") return null;
	const endpoint = await localExecutorEndpointWithin(route.features, waitMs);
	if (endpoint || route.stage !== "S4") return endpoint;
	throw new Error(`The local executor is unavailable; ${capability} has no other path`);
}
