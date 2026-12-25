import { parseWorkspaceDirectoryMap, readDeviceDirectory } from "@shared/workspace-directories";
import { parseTraits } from "../lib/narrator-utils";

export function resolveNarratorSessionCwd(
	narratorCwd: string | null | undefined,
	projectGitPath: string | null | undefined,
	fallbackCwd: string,
): string {
	return narratorCwd || projectGitPath || fallbackCwd;
}

export interface NarratorLocalCwdSource {
	cwd: string | null | undefined;
	defaultDeviceId?: string | null;
	workspaceRevision?: number | null;
	workspaceContext?: { revision?: number; deviceId?: string; cwd?: string } | null;
	workspaceDirectories?: unknown;
	traits?: unknown;
}

/**
 * Raw local directory stored for a session, before project/home fallback.
 *
 * On a remote device `narrator.cwd` is the device's path, never this server's:
 * the session's local directory is the `local` entry of its per-device map.
 */
export function storedNarratorLocalCwd(
	narrator: NarratorLocalCwdSource,
	executionDeviceId: string = narrator.defaultDeviceId ?? "local",
): string | null {
	const workspaceContext =
		narrator.workspaceContext?.revision === narrator.workspaceRevision
			? narrator.workspaceContext
			: null;
	const committedLocalCwd =
		workspaceContext?.deviceId === "local" ? (workspaceContext.cwd ?? null) : null;
	const storedLocalCwd = isFormerChapterSessionWithoutDirectory({
		cwd: null,
		traits: narrator.traits,
	})
		? committedLocalCwd || narrator.cwd
		: narrator.cwd || committedLocalCwd;
	if (executionDeviceId === "local") return storedLocalCwd ?? null;
	return (
		readDeviceDirectory(parseWorkspaceDirectoryMap(narrator.workspaceDirectories), "local")?.cwd ??
		null
	);
}

/** Server-local directory for local file work of a session that may run on a device. */
export function resolveNarratorLocalCwd(
	narrator: NarratorLocalCwdSource,
	projectGitPath: string | null | undefined,
	fallbackCwd: string,
): string {
	return resolveNarratorSessionCwd(storedNarratorLocalCwd(narrator), projectGitPath, fallbackCwd);
}

/**
 * A session created inside a chapter, before chapters were removed, that never stored its
 * own directory.
 *
 * Its directory used to come from the chapter (the chapter worktree, or the project
 * directory for a root chapter), and that is gone. It must never silently run in the home
 * directory or in some project's main checkout instead: the caller asks the user to choose
 * a directory (`WORKSPACE_DIRECTORY_REQUIRED`).
 *
 * Chapter sessions are the only ones created without the `standalone` trait (every
 * creation path sets it, and releases with chapters backfilled it onto every session
 * outside a chapter), so the missing trait is what identifies them once the chapter link
 * itself is gone. Nothing may backfill `standalone` onto all sessions any more.
 */
export function isFormerChapterSessionWithoutDirectory(row: {
	cwd: string | null;
	traits: unknown;
}): boolean {
	return !row.cwd && !parseTraits(row.traits).includes("standalone");
}
