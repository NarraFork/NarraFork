/**
 * Whether work can go to the local executor right now: local terminals and local
 * background commands ask this before falling back to their other paths.
 */
import { logger } from "../logger";
import { settings } from "../settings";
import { LOCAL_EXECUTOR_ENDPOINT_ID, localExecutorEnabledOnPlatform } from "./endpoint";

/** How long new work waits for the local executor before taking its other path. */
export const LOCAL_EXECUTOR_WAIT_MS = 3_000;
let unavailableLogged = false;

/**
 * The local executor's endpoint when it can take work now: enabled
 * (`workspace.localExecutor`), on a platform it is enabled on, connected (or started) within
 * `waitMs`, and declaring every feature in `features`. A slower start continues
 * in the background for later work.
 */
export async function localExecutorEndpointWithin(
	features: readonly string[],
	waitMs = LOCAL_EXECUTOR_WAIT_MS,
): Promise<string | null> {
	if (!localExecutorEnabledOnPlatform() || settings.workspace?.localExecutor === false) return null;
	// Loaded on first use: only a NarraFork that uses the local executor needs it.
	const { localExecutorSupervisor } = await import("./supervisor");
	const supervisor = localExecutorSupervisor();
	const result = await Promise.race([supervisor.ensure(), Bun.sleep(waitMs).then(() => null)]);
	if (result?.status === "unavailable" && !unavailableLogged) {
		unavailableLogged = true;
		logger.info("The local executor is unavailable; local work uses its other paths", {
			reason: result.reason,
		});
	}
	if (result?.status !== "ready") return null;
	return features.every((feature) => supervisor.hasFeature(feature))
		? LOCAL_EXECUTOR_ENDPOINT_ID
		: null;
}
