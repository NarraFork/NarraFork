/**
 * Coordinator housekeeping (Project Teams).
 *
 * - When a narrator is deleted, its in-memory team status bookkeeping goes with it.
 * - Once per start, the old saved-output directory is removed whole. Until P5 a coordinator's
 *   large Read/Grep/Glob/Bash results were shown head and tail only and saved in full under
 *   `~/.narrafork/coordinator-outputs/<narratorId>/`; P5 removed that, so nothing writes there
 *   now. It is a tool-output cache, not user data. The removal runs in the background with async
 *   file system calls (never blocking startup or the request path), one top-level entry at a
 *   time so a stop is honoured between entries, at most {@link LEGACY_OUTPUTS_MAX_ENTRIES}
 *   entries per start (what is left goes on the next start), and is logged. With nothing there it
 *   is one failed `readdir`.
 */
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { eventBus } from "../../lib/event-bus";
import { logger } from "../../lib/logger";
import { getNarraforkPath } from "../../lib/narrafork-home";
import { forgetTeamStatus } from "./team-status";

/** The old saved-output directory's name under the data directory. */
export const LEGACY_COORDINATOR_OUTPUTS_DIRNAME = "coordinator-outputs";
/** Top-level entries (one per coordinator) removed by one start. */
export const LEGACY_OUTPUTS_MAX_ENTRIES = 20_000;

export function legacyCoordinatorOutputsRoot(): string {
	return getNarraforkPath(LEGACY_COORDINATOR_OUTPUTS_DIRNAME);
}

/**
 * Remove the old saved-output directory. Returns how many top-level entries were removed and
 * whether the directory is gone, or null when there was none. Throws when the directory exists
 * but cannot be listed or an entry cannot be removed.
 */
export async function removeLegacyCoordinatorOutputs(
	isStopped: () => boolean = () => false,
): Promise<{ removed: number; complete: boolean } | null> {
	const root = legacyCoordinatorOutputsRoot();
	try {
		// A symlink (or anything else) in its place is removed itself, never what it points at.
		if (!(await lstat(root)).isDirectory()) {
			await rm(root, { force: true });
			return { removed: 0, complete: true };
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	const names = await readdir(root);
	let removed = 0;
	for (const name of names.slice(0, LEGACY_OUTPUTS_MAX_ENTRIES)) {
		if (isStopped()) return { removed, complete: false };
		// `rm` never follows a symlink inside either: a link is removed, not its target.
		await rm(join(root, name), { recursive: true, force: true });
		removed++;
	}
	if (isStopped() || names.length > LEGACY_OUTPUTS_MAX_ENTRIES) return { removed, complete: false };
	await rm(root, { recursive: true, force: true });
	return { removed, complete: true };
}

/** Stop admission synchronously, then drain this owner's finite filesystem work. */
export function startCoordinatorMaintenance(): () => Promise<void> {
	let stopped = false;
	const onDeleted = (event: { narratorId: string }) => {
		if (!stopped) forgetTeamStatus(event.narratorId);
	};
	eventBus.on("narrator:deleted", onDeleted);
	const startedAt = Date.now();
	const cleanup = removeLegacyCoordinatorOutputs(() => stopped).then(
		(result) => {
			if (result)
				logger.info("Removed the old saved coordinator outputs", {
					...result,
					ms: Date.now() - startedAt,
				});
		},
		(error) =>
			logger.warn("Removing the old saved coordinator outputs failed", { error: String(error) }),
	);
	return async () => {
		stopped = true;
		eventBus.off("narrator:deleted", onDeleted);
		await cleanup;
	};
}
