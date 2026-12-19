/**
 * Whether work can go to the local executor right now: local terminals, local
 * background commands and local Git ask this before falling back to their other
 * paths.
 */
import { logger } from "../logger";
import { settings } from "../settings";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "./endpoint";

/** How long new work waits for the local executor before taking its other path. */
export const LOCAL_EXECUTOR_WAIT_MS = 3_000;
/**
 * After an answer of "unavailable", how long new work takes its other path at
 * once, without waiting again, while the executor is still not connected. Work
 * such as Git status runs often; without this, each call would wait again for
 * an executor that just failed to start (or is still starting).
 */
export const LOCAL_EXECUTOR_RETRY_AFTER_MS = 15_000;
let unavailableLogged = false;
let unavailableAt: number | undefined;

/** Why the local executor cannot take a piece of work now. */
export type LocalExecutorUnavailableReason = "disabled" | "unavailable" | "missingFeature";

export type LocalExecutorAvailability =
	| { endpoint: string }
	| { endpoint: null; reason: LocalExecutorUnavailableReason };

/**
 * Whether the local executor can take work needing `features` now: enabled
 * (`workspace.localExecutor`), connected (or started) within `waitMs`, and
 * declaring every feature. A slower start continues in the background for later
 * work.
 */
export async function localExecutorAvailability(
	features: readonly string[],
	waitMs = LOCAL_EXECUTOR_WAIT_MS,
): Promise<LocalExecutorAvailability> {
	if (settings.workspace?.localExecutor === false) return { endpoint: null, reason: "disabled" };
	// Loaded on first use: only a NarraFork that uses the local executor needs it.
	const { localExecutorSupervisor } = await import("./supervisor");
	const supervisor = localExecutorSupervisor();
	if (
		!supervisor.isReady() &&
		unavailableAt !== undefined &&
		Date.now() - unavailableAt < LOCAL_EXECUTOR_RETRY_AFTER_MS
	)
		return { endpoint: null, reason: "unavailable" };
	const result = await Promise.race([supervisor.ensure(), Bun.sleep(waitMs).then(() => null)]);
	unavailableAt = result?.status === "ready" ? undefined : Date.now();
	if (result?.status === "unavailable" && !unavailableLogged) {
		unavailableLogged = true;
		logger.info("The local executor is unavailable; local work uses its other paths", {
			reason: result.reason,
		});
	}
	if (result?.status !== "ready") return { endpoint: null, reason: "unavailable" };
	return features.every((feature) => supervisor.hasFeature(feature))
		? { endpoint: LOCAL_EXECUTOR_ENDPOINT_ID }
		: { endpoint: null, reason: "missingFeature" };
}

/** Forget an earlier "unavailable" answer (tests). */
export function resetLocalExecutorAvailability(): void {
	unavailableAt = undefined;
	unavailableLogged = false;
}
