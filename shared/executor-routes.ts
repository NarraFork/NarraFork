/**
 * Per-capability override of where the local machine's work runs
 * (`workspace.executorRoutes`, docs/EXECUTOR_TRANSITION-DESIGN.md §4.2). The stage
 * of each capability ships with the code (server/lib/local-executor/routes.ts);
 * this setting only makes exceptions: `executor` asks for the Go executor even
 * while the capability is optional (S1), `inProcess` keeps one capability in this
 * process while it defaults to the executor (S2, S3). `auto` follows the stage.
 */
import { z } from "zod";

export const EXECUTOR_ROUTE_CAPABILITIES = [
	"fs.read",
	"fs.write",
	"search",
	"git.workspace",
	"exec.foreground",
	"exec.background",
	"terminal",
] as const;

export type ExecutorRouteCapability = (typeof EXECUTOR_ROUTE_CAPABILITIES)[number];

export const EXECUTOR_ROUTE_CHOICES = ["auto", "executor", "inProcess"] as const;

export type ExecutorRouteChoice = (typeof EXECUTOR_ROUTE_CHOICES)[number];

export type ExecutorRouteSettings = Partial<Record<ExecutorRouteCapability, ExecutorRouteChoice>>;

export type ExecutorCapabilityStage = "S0" | "S1" | "S2" | "S3" | "S4";

/** Why a call that could have gone to the executor ran in this process instead. */
export const EXECUTOR_FALLBACK_REASONS = [
	"unavailable",
	"missingFeature",
	"refused",
	"timeout",
] as const;

export type ExecutorFallbackReason = (typeof EXECUTOR_FALLBACK_REASONS)[number];

/** One row of `GET /api/settings/executor-routes`. */
export interface ExecutorRouteStatus {
	capability: ExecutorRouteCapability;
	stage: ExecutorCapabilityStage;
	choice: ExecutorRouteChoice;
	/** Fallbacks since this process started, by reason. */
	fallbacks: Partial<Record<ExecutorFallbackReason, number>>;
}

export interface ExecutorRoutesResponse {
	/** `workspace.localExecutor`: off sends every capability below S4 in-process. */
	localExecutor: boolean;
	routes: ExecutorRouteStatus[];
}

const choice = z.enum(EXECUTOR_ROUTE_CHOICES);

/** The whole `workspace.executorRoutes` object; a PATCH replaces it as a unit. */
export const executorRouteSettingsSchema = z
	.object(
		Object.fromEntries(EXECUTOR_ROUTE_CAPABILITIES.map((capability) => [capability, choice])) as {
			[K in ExecutorRouteCapability]: typeof choice;
		},
	)
	.partial()
	.strict();

/**
 * Apply a patch of route choices: each capability it names takes the new choice
 * (`auto` removes the override); the ones it leaves out keep theirs.
 */
export function mergeExecutorRouteSettings(
	current: ExecutorRouteSettings | undefined,
	patch: ExecutorRouteSettings,
): ExecutorRouteSettings {
	const merged: ExecutorRouteSettings = { ...current };
	for (const capability of EXECUTOR_ROUTE_CAPABILITIES) {
		const choice = patch[capability];
		if (choice === undefined) continue;
		if (choice === "auto") delete merged[capability];
		else merged[capability] = choice;
	}
	return merged;
}
