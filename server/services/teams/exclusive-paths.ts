/**
 * A project's exclusive paths (`chapter_settings.teams.exclusivePaths`): the setting as stored and
 * how a repository-relative path is matched against one glob.
 *
 * Kept free of the team services on purpose: the permission engine matches every agent file
 * write against these globs (`team-path-lock-guard.ts`), so this module only reads the project
 * row and never imports the work item, narrator or permission services.
 */

import {
	TEAM_CHANGED_DIR_SUFFIX,
	TEAM_EXCLUSIVE_PATH_MAX_LENGTH,
	TEAM_EXCLUSIVE_PATHS_MAX,
} from "@shared/project-teams";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { projects } from "../../db/schema";

/**
 * One exclusive path as stored: `./` dropped, and a trailing `/` (a directory) made `dir/**`.
 * A bare name without glob characters (`drizzle`) is matched as itself and everything under it.
 */
export function normalizeExclusivePath(pattern: string): string {
	const trimmed = pattern.trim().replace(/^(\.\/)+/, "");
	return trimmed.endsWith("/") ? `${trimmed.replace(/\/+$/, "")}/**` : trimmed;
}

/** Whether a pattern is made of `*` and `**` segments only (it matches everything): too broad. */
export function exclusivePathMatchesEverything(pattern: string): boolean {
	const segments = normalizeExclusivePath(pattern).split("/").filter(Boolean);
	return segments.every((segment) => /^\*+$/.test(segment));
}

/**
 * The exclusive path globs of a project setting value (`chapter_settings`), sanitized, without
 * duplicates, in their stored order; at most {@link TEAM_EXCLUSIVE_PATHS_MAX} (a longer list
 * stored before the limit was lowered keeps its first ones).
 */
export function exclusivePathsOf(chapterSettings: unknown): string[] {
	let value = chapterSettings;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return [];
		}
	}
	const teams = (value as { teams?: { exclusivePaths?: unknown } } | null)?.teams;
	const list = teams?.exclusivePaths;
	if (!Array.isArray(list)) return [];
	const globs = list
		.filter(
			(glob): glob is string =>
				typeof glob === "string" &&
				glob.trim().length > 0 &&
				glob.length <= TEAM_EXCLUSIVE_PATH_MAX_LENGTH,
		)
		.map(normalizeExclusivePath)
		.filter((glob) => glob.length > 0 && !exclusivePathMatchesEverything(glob));
	return [...new Set(globs)].slice(0, TEAM_EXCLUSIVE_PATHS_MAX);
}

/** The project's exclusive path globs (primary-key read). */
export function projectExclusivePaths(projectId: string): string[] {
	const row = db
		.select({ settings: projects.chapterSettings })
		.from(projects)
		.where(eq(projects.id, projectId))
		.limit(1)
		.get();
	return exclusivePathsOf(row?.settings);
}

const globCache = new Map<string, InstanceType<typeof Bun.Glob>>();
function glob(pattern: string) {
	let compiled = globCache.get(pattern);
	if (!compiled) {
		compiled = new Bun.Glob(pattern);
		if (globCache.size > 500) globCache.clear();
		globCache.set(pattern, compiled);
	}
	return compiled;
}

const GLOB_MAGIC = /[*?[\]{}!]/;

/**
 * Whether one stored changed path touches one exclusive path. A pattern without glob characters
 * names a file or a directory: it touches itself and everything under it. A collapsed top-level
 * directory (`dir/`) counts when the pattern could match anything under it — its first segment
 * matches the directory or starts with `**` — so a collapsed item errs toward touching it.
 */
export function pathTouchesGlob(path: string, pattern: string): boolean {
	const normalized = normalizeExclusivePath(pattern);
	if (!normalized) return false;
	const collapsed = path.endsWith(TEAM_CHANGED_DIR_SUFFIX);
	const plain = collapsed ? path.slice(0, -TEAM_CHANGED_DIR_SUFFIX.length) : path;
	if (!GLOB_MAGIC.test(normalized)) {
		if (plain === normalized || plain.startsWith(`${normalized}/`)) return true;
		// `drizzle/meta/x.json` collapsed to `drizzle/` may hold it.
		return collapsed && normalized.startsWith(`${plain}/`);
	}
	if (!collapsed) return glob(normalized).match(path);
	const first = normalized.split("/")[0] ?? "";
	if (first.startsWith("**")) return true;
	return normalized.includes("/") && glob(first).match(plain);
}

/**
 * Whether a write to a whole directory (`dir`, repository-relative, `""` for the root: an
 * `rm -r`, a `mv` of the directory, a recursive download into it) may touch one exclusive path.
 * Errs toward touching: the directory is the glob's fixed part, above it or below it, or the
 * glob starts with a wildcard.
 */
export function directoryTouchesGlob(dir: string, pattern: string): boolean {
	const normalized = normalizeExclusivePath(pattern);
	if (!normalized) return false;
	const dirSegments = dir.split("/").filter(Boolean);
	if (dirSegments.length === 0) return true;
	const fixed: string[] = [];
	for (const segment of normalized.split("/").filter(Boolean)) {
		if (GLOB_MAGIC.test(segment)) break;
		fixed.push(segment);
	}
	const common = Math.min(fixed.length, dirSegments.length);
	for (let index = 0; index < common; index++)
		if (fixed[index] !== dirSegments[index]) {
			return false;
		}
	// The directory holds the glob's fixed part, or lies under it (a whole-name pattern covers
	// everything below; a wildcard below the fixed part may match inside the directory).
	return true;
}

/** The changed paths that touch an exclusive glob (at most `limit`, in order). */
export function exclusiveHits(
	paths: readonly string[],
	globs: readonly string[],
	limit = 5,
): string[] {
	if (globs.length === 0) return [];
	const hits: string[] = [];
	for (const path of paths) {
		if (globs.some((pattern) => pathTouchesGlob(path, pattern))) hits.push(path);
		if (hits.length >= limit) break;
	}
	return hits;
}

/**
 * The exclusive paths a repository-relative path touches, in the project's order: the globs
 * themselves first (an agent naming `drizzle/**` means that glob), else every glob it matches.
 */
export function globsForPath(path: string, globs: readonly string[]): string[] {
	const normalized = normalizeExclusivePath(path);
	if (globs.includes(normalized)) return [normalized];
	return globs.filter((pattern) => pathTouchesGlob(normalized, pattern));
}
