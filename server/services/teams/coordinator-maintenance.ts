/**
 * Coordinator housekeeping (Project Teams).
 *
 * - When a narrator is deleted, its in-memory team status bookkeeping goes with it.
 * - Once per start, the old saved-output directory is removed whole. Until P5 a coordinator's
 *   large Read/Grep/Glob/Bash results were shown head and tail only and saved in full under
 *   `~/.narrafork/coordinator-outputs/<narratorId>/`; P5 removed that, so nothing writes there
 *   now. It is a tool-output cache, not user data.
 *
 * The directory is first renamed to a private `coordinator-outputs.removing-<pid>-<time>` name
 * (only when `lstat` says it is a real directory; a symlink or file in its place is unlinked
 * itself), and the renamed path is checked again before anything inside it is removed, so a
 * path swapped in between is never followed. Leftovers of an earlier start
 * (`coordinator-outputs.removing-*` beside it) are picked up the same way. The removal runs in
 * the background with async file system calls (never blocking startup or the request path), one
 * top-level entry at a time so a stop is honoured between entries, at most
 * {@link LEGACY_OUTPUTS_MAX_ENTRIES} entries per start (what is left goes on the next start), and
 * is logged.
 */
import { lstat, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { eventBus } from "../../lib/event-bus";
import { logger } from "../../lib/logger";
import { getNarraforkHome, getNarraforkPath } from "../../lib/narrafork-home";
import { forgetTeamStatus } from "./team-status";

/** The old saved-output directory's name under the data directory. */
export const LEGACY_COORDINATOR_OUTPUTS_DIRNAME = "coordinator-outputs";
/** The prefix of a renamed copy being removed. */
export const LEGACY_REMOVING_PREFIX = `${LEGACY_COORDINATOR_OUTPUTS_DIRNAME}.removing-`;
/** Top-level entries (one per coordinator) removed by one start, over all renamed copies. */
export const LEGACY_OUTPUTS_MAX_ENTRIES = 20_000;

/** Only names `claimLegacyRoot` makes (`<prefix><pid>-<ms>`): anything else beside it is kept. */
function isRenamedCopy(name: string): boolean {
	return (
		name.startsWith(LEGACY_REMOVING_PREFIX) &&
		/^\d+-\d+$/.test(name.slice(LEGACY_REMOVING_PREFIX.length))
	);
}

export function legacyCoordinatorOutputsRoot(): string {
	return getNarraforkPath(LEGACY_COORDINATOR_OUTPUTS_DIRNAME);
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Move the live directory out of the way; a non-directory in its place is unlinked. */
async function claimLegacyRoot(): Promise<boolean> {
	const root = legacyCoordinatorOutputsRoot();
	let isDirectory: boolean;
	try {
		isDirectory = (await lstat(root)).isDirectory();
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
	if (!isDirectory) {
		// Never followed: `rm` without `recursive` unlinks a symlink or file itself.
		await rm(root, { force: true });
		return true;
	}
	await rename(root, `${root}.removing-${process.pid}-${Date.now()}`);
	return true;
}

/**
 * Remove the old saved-output directory. Returns how many top-level entries were removed and
 * whether nothing is left, or null when there was nothing to remove. Throws when a path exists
 * but cannot be renamed, listed or removed.
 */
export async function removeLegacyCoordinatorOutputs(
	isStopped: () => boolean = () => false,
): Promise<{ removed: number; complete: boolean } | null> {
	const claimedRoot = await claimLegacyRoot();
	const home = getNarraforkHome();
	let siblings: string[] = [];
	try {
		siblings = (await readdir(home)).filter(isRenamedCopy);
	} catch (error) {
		if (!isMissing(error)) throw error;
	}
	if (!claimedRoot && siblings.length === 0) return null;
	let removed = 0;
	for (const name of siblings.sort()) {
		if (isStopped()) return { removed, complete: false };
		const path = join(home, name);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(path);
		} catch (error) {
			if (isMissing(error)) continue;
			throw error;
		}
		if (!info.isDirectory()) {
			await rm(path, { force: true });
			continue;
		}
		const entries = await readdir(path);
		for (const entry of entries) {
			if (isStopped() || removed >= LEGACY_OUTPUTS_MAX_ENTRIES) return { removed, complete: false };
			// `rm` never follows a symlink inside either: a link is removed, not its target.
			await rm(join(path, entry), { recursive: true, force: true });
			removed++;
		}
		if (isStopped()) return { removed, complete: false };
		await rm(path, { recursive: true, force: true });
	}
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
