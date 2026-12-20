/**
 * Write-time locks on a project's exclusive paths (Project Teams Q4), as the permission engine
 * enforces them.
 *
 * Every agent file write (Write, Edit, NotebookEdit, StructSed, a Browser screenshot saved to a
 * file, a TransferFile download, and the obvious write targets of a shell command) whose target
 * lies in a project's repository or one of its worktrees, under one of the project's exclusive
 * paths, is refused unless the writing narrator holds that path's lock, or is a helper subagent
 * the holder started (up its `parent` chain, ending at the first team member — a work item's
 * worker is judged as itself only; {@link narratorsWritingAs}):
 *  - held by another member of the writer's team: refused, naming the holder and a ready Send
 *    line (or, when Send from the writer cannot reach it, asking for a report instead);
 *  - held by an agent of another team (or the writer is in no team): refused, asking the writer to
 *    put the change in its delivery notes or report;
 *  - held by nobody: refused, asking for the coordinator to assign it (`Team lock.assign`);
 *  - the lock state could not be read for a write that may fall under an exclusive path: refused,
 *    asking to try again shortly (a write no exclusive path can touch is never refused for it).
 * The refusal ignores the permission mode (bypassPermissions included). People's file operations
 * and file restores never pass through here; neither do remote devices.
 *
 * Two halves, like the team worktree allowance: {@link loadTeamPathLockGuard} reads, before the
 * synchronous decision, what the decision needs; {@link resolveTeamPathLockDeny} then matches in
 * memory, O(targets × exclusive paths). The loader reads in stages and stops at the first that
 * rules the call out:
 *  1. the projects with exclusive paths and the repository roots they own (cached
 *     {@link PROJECTS_TTL_MS}; the last list read is kept for when a refresh fails). No project
 *     has any: nothing else is read, and the caller does not even resolve its targets;
 *  2. in memory: whether some tail of a target (what it would be relative to any root it lies in)
 *     touches one project's globs. None does: nothing is read (no worktree list, no lock);
 *  3. only for the projects a target may touch: their worktree roots (indexed, LIMITed, realpath
 *     cached), the longest root of each target, the lock rows of the globs touched, each holder
 *     as the writer sees it, and — when a touched glob is held by another narrator — the
 *     writer's `parent` chain up to the first team member (at most `HOLDER_CHAIN_DEPTH` levels,
 *     two indexed reads each).
 * It never runs git. {@link teamPathLockGuardCurrent} re-reads the touched lock rows when the
 * tool body starts (the decision and the body are apart in time).
 */

import { realpath } from "node:fs/promises";
import { basename, isAbsolute, resolve as resolvePath } from "node:path";
import { TEAM_WORK_ITEM_FINISHED_STATES } from "@shared/project-teams";
import { and, eq, like, notInArray } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../../db";
import { narratorWorktreeResources, projects, teamWorkItems } from "../../db/schema";
import type { Locale } from "../../lib/i18n";
import { logger } from "../../lib/logger";
import { caseInsensitiveFileNames, localPathIdentityKey } from "../../lib/platform-path";
import { getTeamPathLockDenyLabels } from "../../lib/prompts/team-path-locks";
import { directoryTouchesGlob, exclusivePathsOf, pathTouchesGlob } from "./exclusive-paths";
import { teamIdOfNarrator } from "./team-membership";
import {
	holderLabel,
	narratorsWritingAs,
	type PathLockRow,
	pathLockRowsOf,
} from "./team-path-locks";

/** One path an agent call writes: absolute, symlinks resolved; `subtree` when a whole directory. */
export interface PathLockWriteTarget {
	path: string;
	subtree: boolean;
}

/** A lock's holder as the writer sees it. */
interface GuardHolder {
	id: string;
	/** In the writer's team. */
	sameTeam: boolean;
	/** Send from the writer reaches it. */
	reachable: boolean;
	label: string;
}

/** One target inside a project's repository or worktree, repository-relative. */
interface GuardHit {
	/** Repository-relative, `/` separators; folded to lower case on case-insensitive platforms. */
	relative: string;
	/** As the refusal names it (repository-relative, original case). */
	shown: string;
	subtree: boolean;
	projectId: string;
}

interface GuardProject {
	globs: string[];
	/** Each glob's holder; a glob missing here has none. */
	holders: Map<string, GuardHolder>;
}

/** What the synchronous decision needs, read before it. */
export interface TeamPathLockGuard {
	writerId: string;
	locale: Locale;
	/**
	 * The narrators whose locks are the writer's: itself, then up its `parent` chain while it is
	 * a helper subagent, ending at the first team member (a holder's helpers write as the holder;
	 * a worker never writes as its coordinator).
	 */
	writesAs: string[];
	hits: GuardHit[];
	projects: Map<string, GuardProject>;
	/**
	 * The lock state could not be read for a target that may lie under an exclusive path: the
	 * write is refused (try again shortly). `glob` when it is known which one.
	 */
	unavailable?: { shown: string; glob: string | null };
	/** The (project, glob) pairs the targets touch and their holders as read (the fence). */
	touched: Array<{ projectId: string; pattern: string; holder: string | null }>;
}

interface ExclusiveProject {
	projectId: string;
	/**
	 * Identity key of the repository root (realpath, case-folded where the platform folds); null
	 * when the project does not own it (another project on the same directory claimed it): such a
	 * project's exclusive paths apply in its own worktrees only.
	 */
	root: string | null;
	globs: string[];
}

/** Projects read per refresh of the list of projects with exclusive paths. */
const PROJECTS_SCAN = 500;
/** Worktree roots read per project. */
const WORKTREES_SCAN = 256;
/** How long the list of projects with exclusive paths is reused (also dropped on settings save). */
const PROJECTS_TTL_MS = 10_000;
/** Segments of a target looked at for its tails (deeper ones cannot be a repository's). */
const TAIL_SEGMENTS = 64;
/** Canonical worktree roots remembered (a root's realpath does not change while it exists). */
const CANONICAL_ROOTS_CACHED = 2048;

let projectsCache: { at: number; list: Promise<ExclusiveProject[]> } | null = null;
let exclusivePathRevision = 0;
/** Also invalidate deletion fences that previously touched no exclusive paths. */
export function exclusivePathPolicyRevision(): number {
	return exclusivePathRevision;
}
/** The last list read successfully: used when a refresh fails. */
let lastProjects: ExclusiveProject[] | null = null;
const canonicalRoots = new Map<string, string>();

/** Drop the cached list of projects with exclusive paths (a project's settings changed). */
export function invalidateExclusivePathProjects(): void {
	projectsCache = null;
	exclusivePathRevision++;
}

/** Forget even the last list read (tests: a first read that fails has nothing to fall back on). */
export function resetExclusivePathProjectsForTests(): void {
	projectsCache = null;
	lastProjects = null;
	canonicalRoots.clear();
}

const fold = (path: string) => localPathIdentityKey(path);

async function canonicalRoot(path: string): Promise<string> {
	try {
		return fold(await realpath(path));
	} catch {
		return fold(path);
	}
}

/**
 * The projects with exclusive paths, each with the repository root it owns. The shared checkout
 * is a project's root only when the project index gave it that root (`root_key`,
 * `assignProjectRootKey`: the first project on a directory claims it, the same rule as project
 * membership): a project pointed at a directory another project owns never locks that
 * directory's paths, yet its exclusive paths still apply in its own worktrees (its teams' work
 * item worktrees and the worktrees scoped to it).
 */
async function readExclusiveProjects(retirement = false): Promise<ExclusiveProject[]> {
	// Only rows whose settings mention the key are parsed (the rest never hold exclusive paths).
	const rows = db
		.select({
			id: projects.id,
			gitPath: projects.gitPath,
			rootKey: projects.rootKey,
			settings: projects.chapterSettings,
		})
		.from(projects)
		.where(like(projects.chapterSettings, "%exclusivePaths%"))
		.limit(retirement ? PROJECTS_SCAN + 1 : PROJECTS_SCAN)
		.all();
	if (retirement && rows.length > PROJECTS_SCAN)
		throw new Error("Project scan budget exceeded for removal lock checks");
	const list: ExclusiveProject[] = [];
	for (const row of rows) {
		const globs = exclusivePathsOf(row.settings);
		if (globs.length === 0) continue;
		const root = row.gitPath && row.rootKey ? await canonicalRoot(row.gitPath) : null;
		list.push({ projectId: row.id, root, globs });
	}
	return list;
}

function exclusiveProjects(): Promise<ExclusiveProject[]> {
	const now = Date.now();
	if (!projectsCache || now - projectsCache.at > PROJECTS_TTL_MS) {
		const list = readExclusiveProjects();
		projectsCache = { at: now, list };
		list.then(
			(read) => {
				lastProjects = read;
			},
			() => {
				if (projectsCache?.list === list) projectsCache = null;
			},
		);
	}
	return projectsCache.list;
}

/** The projects with exclusive paths, the last list read when a refresh fails, else null. */
async function exclusiveProjectsOrLast(): Promise<ExclusiveProject[] | null> {
	try {
		return await exclusiveProjects();
	} catch (error) {
		logger.warn("Projects' exclusive paths could not be read; using the last list read", {
			error: String(error),
			lastKnown: lastProjects !== null,
		});
		return lastProjects;
	}
}

/**
 * Whether any project may have exclusive paths (one cached read): false lets a caller skip
 * resolving a call's write targets at all. True when the list cannot be read and none was read
 * before (the loader then refuses the write: the paths are unknown).
 */
export async function exclusivePathsMayApply(): Promise<boolean> {
	if (activeDatabaseBackend !== "sqlite") return false;
	const list = await exclusiveProjectsOrLast();
	return list === null || list.length > 0;
}

/** Normal writes use open items. A cleanup also touches the finished item's whole checkout. */
function worktreeRootsOf(projectId: string, retirement: boolean): string[] {
	const scoped = db
		.select({ path: narratorWorktreeResources.worktreePath })
		.from(narratorWorktreeResources)
		.where(
			and(
				eq(narratorWorktreeResources.scopeProjectId, projectId),
				eq(narratorWorktreeResources.deviceId, "local"),
			),
		)
		.limit(retirement ? WORKTREES_SCAN + 1 : WORKTREES_SCAN)
		.all();
	const team = db
		.select({ path: narratorWorktreeResources.worktreePath })
		.from(teamWorkItems)
		.innerJoin(
			narratorWorktreeResources,
			eq(narratorWorktreeResources.id, teamWorkItems.worktreeResourceId),
		)
		.where(
			and(
				eq(teamWorkItems.projectId, projectId),
				retirement
					? undefined
					: notInArray(teamWorkItems.state, [...TEAM_WORK_ITEM_FINISHED_STATES]),
				eq(narratorWorktreeResources.deviceId, "local"),
			),
		)
		.limit(retirement ? WORKTREES_SCAN + 1 : WORKTREES_SCAN)
		.all();
	if (retirement && (scoped.length > WORKTREES_SCAN || team.length > WORKTREES_SCAN))
		throw new Error("Worktree root budget exceeded for removal lock checks");
	return [...new Set([...scoped, ...team].map((row) => row.path))];
}

/** A worktree root's identity key: symlinks resolved like the targets' (remembered). */
async function canonicalWorktreeRoot(path: string): Promise<string> {
	const known = canonicalRoots.get(path);
	if (known !== undefined) return known;
	const key = await canonicalRoot(path);
	if (canonicalRoots.size >= CANONICAL_ROOTS_CACHED) canonicalRoots.clear();
	canonicalRoots.set(path, key);
	return key;
}

const separators = /\\/g;

/** `path` relative to `root` (identity keys), or null when outside it. */
function relativeTo(root: string, path: string): string | null {
	const r = root.replace(separators, "/").replace(/\/+$/, "");
	const p = path.replace(separators, "/");
	if (p === r) return "";
	return p.startsWith(`${r}/`) ? p.slice(r.length + 1) : null;
}

/**
 * The globs a target may touch from any root it could lie in: a root's relative path is always a
 * tail of the target's segments, so a glob no tail touches is out of reach. In memory.
 */
function globsTailsTouch(
	key: string,
	subtree: boolean,
	globs: readonly string[],
	folded: boolean,
): string[] {
	const segments = key.replace(separators, "/").split("/").filter(Boolean).slice(-TAIL_SEGMENTS);
	const found: string[] = [];
	for (const glob of globs)
		for (let start = segments.length - 1; start >= 0; start--)
			if (touchesGlob(segments.slice(start).join("/"), subtree, glob, folded)) {
				found.push(glob);
				break;
			}
	return found;
}

function unavailableGuard(
	input: { narratorId: string; locale: Locale },
	shown: string,
	glob: string | null,
): TeamPathLockGuard {
	return {
		writerId: input.narratorId,
		locale: input.locale,
		writesAs: [input.narratorId],
		hits: [],
		projects: new Map(),
		unavailable: { shown, glob },
		touched: [],
	};
}

/**
 * Read what deciding these targets needs; null when no target can lie under an exclusive path
 * (most calls: one cached list and an in-memory match, nothing else read). Never throws: when the
 * state cannot be read for a target that may lie under an exclusive path, the guard refuses it
 * (`unavailable`); a target no exclusive path can touch is never refused for it.
 */
export async function loadTeamPathLockGuard(input: {
	narratorId: string;
	targets: readonly PathLockWriteTarget[];
	locale: Locale;
	/** A worktree deletion also touches finished items; never rely on a stale fallback. */
	retirement?: boolean;
}): Promise<TeamPathLockGuard | null> {
	if (activeDatabaseBackend !== "sqlite" || input.targets.length === 0) return null;
	const list = input.retirement
		? await readExclusiveProjects(true).catch((error) => {
				logger.warn("Cannot verify exclusive paths for worktree removal", {
					narratorId: input.narratorId,
					error: String(error),
				});
				return null;
			})
		: await exclusiveProjectsOrLast();
	// Never read, not even once: which paths are exclusive is unknown, so no write is let through.
	if (list === null) return unavailableGuard(input, input.targets[0]?.path ?? "", null);
	if (list.length === 0) return null;
	const folded = caseInsensitiveFileNames();
	const keys = input.targets.map((target) => ({ ...target, key: fold(target.path) }));
	// Stage 2, in memory: the projects (and their globs) some target may touch.
	const reachable = new Map<string, Set<string>>();
	let firstReach: { shown: string; glob: string | null } | null = null;
	for (const target of keys)
		for (const project of list) {
			const globs =
				target.subtree && project.root !== null && relativeTo(project.root, target.key) === ""
					? project.globs
					: globsTailsTouch(target.key, target.subtree, project.globs, folded);
			if (globs.length === 0) continue;
			firstReach ??= { shown: target.path, glob: globs[0] ?? null };
			const set = reachable.get(project.projectId) ?? new Set<string>();
			for (const glob of globs) set.add(glob);
			reachable.set(project.projectId, set);
		}
	// A whole-directory write no tail reaches may still hold a root: the repository (known here)
	// or a worktree (read below, for these writes only), with every exclusive path under it.
	let probing = false;
	for (const target of keys) {
		if (!target.subtree) continue;
		const within = list.filter(
			(project) => project.root !== null && relativeTo(target.key, project.root) !== null,
		);
		for (const project of within) {
			const set = reachable.get(project.projectId) ?? new Set<string>();
			for (const glob of project.globs) set.add(glob);
			reachable.set(project.projectId, set);
		}
		if (within.length > 0) firstReach ??= { shown: target.path, glob: within[0]?.globs[0] ?? null };
		probing = true;
		firstReach ??= { shown: target.path, glob: null };
	}
	if (!firstReach) return null;
	const reach = firstReach;
	try {
		// Stage 3: roots. Every repository a project owns (cached), and the worktrees of the
		// projects a target may touch (a project that owns no repository root has only these).
		const roots: Array<{ root: string; projectId: string }> = [];
		for (const project of list)
			if (project.root !== null) roots.push({ root: project.root, projectId: project.projectId });
		const worktreeProjects = probing
			? list.map((project) => project.projectId)
			: [...reachable.keys()];
		for (const projectId of worktreeProjects)
			for (const path of worktreeRootsOf(projectId, input.retirement === true))
				roots.push({ root: await canonicalWorktreeRoot(path), projectId });
		const hits: GuardHit[] = [];
		for (const target of keys) {
			let best: { root: string; projectId: string; relative: string } | null = null;
			for (const candidate of roots) {
				const relative = relativeTo(candidate.root, target.key);
				if (relative === null) continue;
				if (!best || candidate.root.length > best.root.length) best = { ...candidate, relative };
			}
			const original = target.path.replace(separators, "/");
			const bestHit = best !== null && reachable.has(best.projectId);
			if (best && bestHit)
				hits.push({
					relative: best.relative,
					shown: original.slice(original.length - best.relative.length) || ".",
					subtree: target.subtree,
					projectId: best.projectId,
				});
			if (!target.subtree) continue;
			// The directory holds a whole repository or worktree: everything under it, once per
			// project.
			const held = new Set<string>();
			for (const candidate of roots)
				if (
					!(bestHit && candidate.root === best?.root) &&
					!held.has(candidate.projectId) &&
					relativeTo(target.key, candidate.root) !== null
				) {
					held.add(candidate.projectId);
					hits.push({
						relative: "",
						shown: original,
						subtree: true,
						projectId: candidate.projectId,
					});
				}
		}
		// Only the globs a target touches matter: a write elsewhere reads no lock at all.
		const touched = new Map<string, Set<string>>();
		for (const hit of hits) {
			const project = list.find((entry) => entry.projectId === hit.projectId);
			for (const glob of project?.globs ?? []) {
				if (!hitTouchesGlob(hit, glob, folded)) continue;
				const globs = touched.get(hit.projectId) ?? new Set<string>();
				globs.add(glob);
				touched.set(hit.projectId, globs);
			}
		}
		if (touched.size === 0) return null;
		const rows = touchedLockRows(touched);
		// A holder's helper subagents write as the holder: the writer's chain (ending at the first
		// team member), read only when another narrator holds a touched glob. It goes past a holder
		// met on the way: two ancestors may hold overlapping globs.
		const writesAs = rows.some((row) => row.holderNarratorId !== input.narratorId)
			? narratorsWritingAs(input.narratorId)
			: [input.narratorId];
		const writerTeam = teamIdOfNarrator(input.narratorId);
		const holders = new Map<string, GuardHolder>();
		const holderOf = async (row: PathLockRow): Promise<GuardHolder> => {
			const known = holders.get(row.holderNarratorId);
			if (known) return known;
			const own = writesAs.includes(row.holderNarratorId);
			const sameTeam = writerTeam !== null && row.teamId === writerTeam;
			const holder: GuardHolder = {
				id: row.holderNarratorId,
				sameTeam,
				reachable: !own && sameTeam && (await sendReaches(input.narratorId, row.holderNarratorId)),
				label: !own && sameTeam ? await holderLabel(row.teamId, row.holderNarratorId) : "",
			};
			holders.set(row.holderNarratorId, holder);
			return holder;
		};
		const guardProjects = new Map<string, GuardProject>();
		const fence: TeamPathLockGuard["touched"] = [];
		for (const [projectId, globs] of touched) {
			const project = list.find((entry) => entry.projectId === projectId);
			if (!project) continue;
			const held = new Map<string, GuardHolder>();
			for (const row of rows)
				if (row.projectId === projectId && globs.has(row.pattern))
					held.set(row.pattern, await holderOf(row));
			for (const pattern of globs)
				fence.push({ projectId, pattern, holder: held.get(pattern)?.id ?? null });
			guardProjects.set(projectId, { globs: project.globs, holders: held });
		}
		return {
			writerId: input.narratorId,
			locale: input.locale,
			writesAs,
			hits,
			projects: guardProjects,
			touched: fence,
		};
	} catch (error) {
		logger.warn("Team path locks could not be read for a write that may touch one; refused", {
			narratorId: input.narratorId,
			error: String(error),
		});
		return unavailableGuard(input, reach.shown, reach.glob);
	}
}

/** The lock rows of these (project, glob) pairs (primary-key reads, bounded). */
function touchedLockRows(touched: ReadonlyMap<string, ReadonlySet<string>>): PathLockRow[] {
	const patterns = new Set<string>();
	for (const globs of touched.values()) for (const glob of globs) patterns.add(glob);
	return pathLockRowsOf([...touched.keys()], db, [...patterns]).filter((row) =>
		touched.get(row.projectId)?.has(row.pattern),
	);
}

/**
 * Whether the locks a guard was decided on are still held as read: called right before the tool
 * body starts (synchronous primary-key reads of the touched globs only; nothing for a guard that
 * touched none). A state that can no longer be read counts as changed.
 */
export function teamPathLockGuardCurrent(guard: TeamPathLockGuard | null | undefined): boolean {
	if (!guard || guard.touched.length === 0) return true;
	try {
		const touched = new Map<string, Set<string>>();
		for (const entry of guard.touched) {
			const set = touched.get(entry.projectId) ?? new Set<string>();
			set.add(entry.pattern);
			touched.set(entry.projectId, set);
		}
		const now = new Map(
			touchedLockRows(touched).map((row) => [
				`${row.projectId}\u0000${row.pattern}`,
				row.holderNarratorId,
			]),
		);
		return guard.touched.every(
			(entry) => (now.get(`${entry.projectId}\u0000${entry.pattern}`) ?? null) === entry.holder,
		);
	} catch {
		return false;
	}
}

/** Whether Send from `source` reaches `target` (the same check Send makes). */
async function sendReaches(source: string, target: string): Promise<boolean> {
	try {
		const { assertCommunicationSendAuthorizedTx } = await import(
			"../narrator-communication/access"
		);
		assertCommunicationSendAuthorizedTx(db, source, target);
		return true;
	} catch {
		return false;
	}
}

/** Whether a repository-relative path falls under an exclusive glob (a directory: anything in it). */
function touchesGlob(relative: string, subtree: boolean, glob: string, folded: boolean): boolean {
	const pattern = folded ? glob.toLowerCase() : glob;
	if (subtree && directoryTouchesGlob(relative, pattern)) return true;
	return relative !== "" && pathTouchesGlob(relative, pattern);
}

function hitTouchesGlob(hit: GuardHit, glob: string, folded: boolean): boolean {
	return touchesGlob(hit.relative, hit.subtree, glob, folded);
}

/**
 * The refusal of a write under an exclusive path its writer does not hold, or null. Synchronous
 * and in memory: the first target (in call order) under a glob not held by the writer (or a
 * narrator up its helper chain) decides.
 */
export function resolveTeamPathLockDeny(
	guard: TeamPathLockGuard | null | undefined,
): string | null {
	if (!guard) return null;
	const t = getTeamPathLockDenyLabels(guard.locale);
	if (guard.unavailable) return t.unavailable(guard.unavailable.shown, guard.unavailable.glob);
	const folded = caseInsensitiveFileNames();
	for (const hit of guard.hits) {
		const project = guard.projects.get(hit.projectId);
		if (!project) continue;
		for (const glob of project.globs) {
			if (!hitTouchesGlob(hit, glob, folded)) continue;
			const holder = project.holders.get(glob);
			if (holder && guard.writesAs.includes(holder.id)) continue;
			if (!holder) return t.unassigned(hit.shown, glob);
			if (!holder.sameTeam) return t.otherTeam(hit.shown, glob);
			return holder.reachable
				? t.sameTeam(hit.shown, glob, holder.label, holder.id)
				: t.sameTeamUnreachable(hit.shown, glob, holder.label, holder.id);
		}
	}
	return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Shell commands: the obvious write targets only (best-effort)
// ─────────────────────────────────────────────────────────────────────────────

/** One write target a shell command names, before symlinks are resolved. */
export interface ShellWriteTarget {
	/** Absolute (resolved against the command's directory). */
	path: string;
	subtree: boolean;
	/**
	 * A whole directory only when it is one (or cannot be told): an `mv` source. The caller
	 * checks, before the decision.
	 */
	subtreeIfDirectory?: boolean;
	/**
	 * `mv`/`cp`/`install`/`ln` destination: when it is a directory, the sources land inside it
	 * under their names, each a whole directory only when its source is one (the caller checks).
	 * `intoAll` is false when a source's name cannot be told (a glob or a variable): the whole
	 * destination directory then counts.
	 */
	into?: Array<{ name: string; source: string }>;
	intoAll?: boolean;
}

/** Commands run through these first words are looked at as the command they run. */
const WRAPPERS = new Set(["sudo", "command", "nice", "nohup", "exec", "time"]);
const GLOB_CHARS = /[*?[\]{}]/;

function unquote(token: string): string {
	if (token.length >= 2) {
		const first = token[0];
		if ((first === '"' || first === "'") && token.endsWith(first)) return token.slice(1, -1);
	}
	return token;
}

/** A path operand as the shell would expand it, or null when it cannot be told (a variable). */
function operandPath(
	token: string,
	cwd: string,
	home: string,
): { path: string; glob: boolean } | null {
	let value = unquote(token);
	if (!value || value.includes("$") || value.includes("`")) return null;
	if (value === "~" || value.startsWith("~/")) value = home + value.slice(1);
	const absolute = (path: string) =>
		isAbsolute(path) ? resolvePath(path) : resolvePath(cwd, path);
	if (!GLOB_CHARS.test(value)) return { path: absolute(value), glob: false };
	// A glob: the directory above its first wildcard segment, as a whole.
	const fixed: string[] = [];
	for (const segment of value.split("/")) {
		if (GLOB_CHARS.test(segment)) break;
		fixed.push(segment);
	}
	const prefix = fixed.join("/");
	return { path: absolute(prefix || "."), glob: true };
}

/** Redirection targets (`>`, `>>`, `2>`, `&>`, `>|`) of one command's text. */
const REDIRECT = /(?:&>>?|[0-9]?>>|[0-9]?>\|?)[ \t]*([^\s;|&()<>]+)/g;

/** Characters that end an unquoted shell word. */
const WORD_END = /[\s;|&()<>]/;
/** Characters of a script looked at for redirections (a longer script: its start only). */
const SCRIPT_SCAN_CHARS = 64 * 1024;

/**
 * The output redirection targets of a whole shell script, read with its quoting: a `>` inside a
 * quoted string (`git commit -m "a->b"`) or a here-document's body is no redirection, and the
 * redirections of a pipeline, a subshell or a `{ … }` group are (the parser gives those to no
 * single command). `>&2` and `>(…)` name no file. Targets are returned unquoted, as written.
 */
export function scriptRedirectTargets(script: string): string[] {
	const text = script.length > SCRIPT_SCAN_CHARS ? script.slice(0, SCRIPT_SCAN_CHARS) : script;
	const targets: string[] = [];
	const heredocs: string[] = [];
	let quote: "'" | '"' | null = null;
	let index = 0;
	while (index < text.length) {
		const char = text[index] as string;
		if (quote) {
			if (quote === '"' && char === "\\") index += 2;
			else {
				if (char === quote) quote = null;
				index++;
			}
			continue;
		}
		if (char === "\\") {
			index += 2;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			index++;
			continue;
		}
		if (char === "#" && (index === 0 || /\s/.test(text[index - 1] as string))) {
			// A comment runs to the end of the line.
			const end = text.indexOf("\n", index);
			index = end === -1 ? text.length : end;
			continue;
		}
		if (char === "<" && text.startsWith("<<<", index)) {
			index += 3;
			continue;
		}
		if (char === "<" && text[index + 1] === "<") {
			const heredoc = /^<<-?[ \t]*(['"]?)([A-Za-z0-9_.-]+)\1/.exec(text.slice(index, index + 256));
			if (heredoc) {
				heredocs.push(heredoc[2] as string);
				index += heredoc[0].length;
				continue;
			}
		}
		if (char === "\n" && heredocs.length > 0) {
			index++;
			// The bodies follow this line, each up to its delimiter alone on a line.
			for (const word of heredocs)
				while (index < text.length) {
					const end = text.indexOf("\n", index);
					const line = text.slice(index, end === -1 ? text.length : end);
					index = end === -1 ? text.length : end + 1;
					if (line.replace(/^\t+/, "") === word) break;
				}
			heredocs.length = 0;
			continue;
		}
		if (char !== ">") {
			index++;
			continue;
		}
		let next = index + 1;
		if (text[next] === ">" || text[next] === "|") next++;
		if (text[next] === "&" || text[next] === "(") {
			index = next + 1;
			continue;
		}
		while (text[next] === " " || text[next] === "\t") next++;
		// One word, its quoted parts unquoted.
		let word = "";
		let wordQuote: "'" | '"' | null = null;
		while (next < text.length) {
			const c = text[next] as string;
			if (wordQuote) {
				if (c === wordQuote) wordQuote = null;
				else word += c;
			} else if (c === "'" || c === '"') wordQuote = c;
			else if (c === "\\" && next + 1 < text.length) {
				next++;
				word += text[next];
			} else if (WORD_END.test(c)) break;
			else word += c;
			next++;
		}
		if (word) targets.push(word);
		index = next;
	}
	return targets;
}

/**
 * The obvious write targets of a shell command: redirections, `rm`/`rmdir`/`unlink`,
 * `mv` (sources and destination), `cp`/`install`/`ln` (destination), `touch`, `mkdir`,
 * `truncate`, `tee`, `chmod`/`chown`, `dd of=`, and `sed -i`/`perl -i` files. Anything else (an
 * interpreter, a generator, `git checkout`) is not seen here: the background pass notices a branch
 * that changed a locked path afterwards. A glob operand counts as its fixed directory, whole.
 */
export function shellWriteTargets(
	commands: ReadonlyArray<{ tokens: string[]; fullText: string }>,
	cwd: string,
	home: string,
	script?: string,
): ShellWriteTarget[] {
	const targets: ShellWriteTarget[] = [];
	const add = (
		token: string,
		subtree: boolean,
		extra: Pick<ShellWriteTarget, "into" | "intoAll" | "subtreeIfDirectory"> = {},
	) => {
		const operand = operandPath(token, cwd, home);
		if (!operand) return;
		targets.push({
			path: operand.path,
			subtree: subtree || operand.glob,
			...(extra.subtreeIfDirectory && !operand.glob ? { subtreeIfDirectory: true } : {}),
			...(extra.into ? { into: extra.into, intoAll: extra.intoAll ?? true } : {}),
		});
	};
	// Redirections: read from the whole script with its quoting when it is given.
	if (script !== undefined)
		for (const target of scriptRedirectTargets(script))
			if (!target.startsWith("/dev/")) add(target, false);
	for (const command of commands) {
		if (script === undefined)
			for (const match of command.fullText.matchAll(REDIRECT)) {
				const target = match[1] ?? "";
				if (!target || target.startsWith("/dev/")) continue;
				add(target, false);
			}
		let tokens = command.tokens;
		while (tokens.length > 1 && WRAPPERS.has(basename(tokens[0] ?? ""))) tokens = tokens.slice(1);
		const name = basename(tokens[0] ?? "");
		const args = tokens.slice(1);
		const flags: string[] = [];
		const operands: string[] = [];
		let ended = false;
		for (let index = 0; index < args.length; index++) {
			const arg = args[index] as string;
			if (!ended && arg === "--") {
				ended = true;
				continue;
			}
			if (!ended && arg.startsWith("-") && arg.length > 1) {
				flags.push(arg);
				// Flags whose value is the next token.
				if (
					((name === "sed" || name === "perl") && (arg === "-e" || arg === "-f")) ||
					(name === "truncate" && (arg === "-s" || arg === "-r")) ||
					((name === "cp" || name === "mv" || name === "install" || name === "ln") &&
						(arg === "-t" || arg === "--target-directory" || arg === "-S" || arg === "-m"))
				) {
					const value = args[++index];
					if (value !== undefined && (arg === "-t" || arg === "--target-directory"))
						flags.push(`--target-directory=${value}`);
				}
				continue;
			}
			operands.push(arg);
		}
		const recursive = flags.some(
			(flag) => flag === "--recursive" || flag === "--archive" || /^-[a-zA-Z]*[rRa]/.test(flag),
		);
		const targetDirectory = flags
			.find((flag) => flag.startsWith("--target-directory="))
			?.slice("--target-directory=".length);
		switch (name) {
			case "rm":
			case "rmdir":
			case "unlink":
				for (const operand of operands)
					add(operand, name !== "unlink" && (recursive || name === "rmdir"));
				break;
			case "mv":
			case "cp":
			case "install":
			case "ln": {
				if (operands.length === 0) break;
				const destination = targetDirectory ?? (operands.length > 1 ? operands.pop() : undefined);
				if (name === "mv")
					for (const source of operands) add(source, false, { subtreeIfDirectory: true });
				if (!destination) break;
				const into: Array<{ name: string; source: string }> = [];
				for (const source of operands) {
					const operand = operandPath(source, cwd, home);
					const sourceName = basename(unquote(source).replace(/\/+$/, ""));
					if (operand && !operand.glob && sourceName)
						into.push({ name: sourceName, source: operand.path });
				}
				add(destination, name === "mv" || recursive, {
					into,
					intoAll: into.length === operands.length,
				});
				break;
			}
			case "touch":
			case "mkdir":
			case "truncate":
			case "tee":
				for (const operand of operands) add(operand, false);
				break;
			case "chmod":
			case "chown":
			case "chgrp":
				for (const operand of operands.slice(1)) add(operand, recursive);
				break;
			case "dd":
				for (const operand of operands) if (operand.startsWith("of=")) add(operand.slice(3), false);
				break;
			case "sed":
			case "perl": {
				const inPlace = flags.some(
					(flag) =>
						flag === "--in-place" || flag.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(flag),
				);
				if (!inPlace) break;
				const scripted = flags.some(
					(flag) => flag === "-e" || flag === "-f" || flag.startsWith("--expression"),
				);
				for (const operand of scripted ? operands : operands.slice(1)) add(operand, false);
				break;
			}
			default:
				break;
		}
	}
	return targets;
}
