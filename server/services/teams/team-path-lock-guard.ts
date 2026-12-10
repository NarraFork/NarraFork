/**
 * Write-time locks on a project's exclusive paths (Project Teams Q4), as the permission engine
 * enforces them.
 *
 * Every agent file write (Write, Edit, NotebookEdit, StructSed, a Browser screenshot saved to a
 * file, a TransferFile download, and the obvious write targets of a shell command) whose target
 * lies in a project's repository or one of its worktrees, under one of the project's exclusive
 * paths, is refused unless the writing narrator holds that path's lock:
 *  - held by another member of the writer's team: refused, naming the holder and a ready Send
 *    line (or, when Send from the writer cannot reach it, asking for a report instead);
 *  - held by an agent of another team (or the writer is in no team): refused, asking the writer to
 *    put the change in its delivery notes or report;
 *  - held by nobody: refused, asking for the coordinator to assign it (`Team lock.assign`).
 * The refusal ignores the permission mode (bypassPermissions included). People's file operations
 * and file restores never pass through here; neither do remote devices.
 *
 * Two halves, like the team worktree allowance: {@link loadTeamPathLockGuard} reads, before the
 * synchronous decision, the projects with exclusive paths (cached), the roots (repository and
 * worktrees) of the projects a target falls in, their lock rows and each holder as the writer sees
 * it; {@link resolveTeamPathLockDeny} then matches in memory, O(targets × exclusive paths). The
 * loader only reads indexed rows under LIMITs and never runs git.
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
import { holderLabel, pathLockRowsOf } from "./team-path-locks";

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
	hits: GuardHit[];
	projects: Map<string, GuardProject>;
}

interface ExclusiveProject {
	projectId: string;
	/** Identity key of the repository root (realpath, case-folded where the platform folds). */
	root: string;
	globs: string[];
}

/** Projects read per refresh of the list of projects with exclusive paths. */
const PROJECTS_SCAN = 500;
/** Worktree roots read per project. */
const WORKTREES_SCAN = 256;
/** How long the list of projects with exclusive paths is reused (also dropped on settings save). */
const PROJECTS_TTL_MS = 10_000;

let projectsCache: { at: number; list: Promise<ExclusiveProject[]> } | null = null;

/** Drop the cached list of projects with exclusive paths (a project's settings changed). */
export function invalidateExclusivePathProjects(): void {
	projectsCache = null;
}

const fold = (path: string) => localPathIdentityKey(path);

async function canonicalRoot(path: string): Promise<string> {
	try {
		return fold(await realpath(path));
	} catch {
		return fold(path);
	}
}

async function readExclusiveProjects(): Promise<ExclusiveProject[]> {
	// Only rows whose settings mention the key are parsed (the rest never hold exclusive paths).
	const rows = db
		.select({ id: projects.id, gitPath: projects.gitPath, settings: projects.chapterSettings })
		.from(projects)
		.where(like(projects.chapterSettings, "%exclusivePaths%"))
		.limit(PROJECTS_SCAN)
		.all();
	const list: ExclusiveProject[] = [];
	for (const row of rows) {
		if (!row.gitPath) continue;
		const globs = exclusivePathsOf(row.settings);
		if (globs.length === 0) continue;
		list.push({ projectId: row.id, root: await canonicalRoot(row.gitPath), globs });
	}
	return list;
}

function exclusiveProjects(): Promise<ExclusiveProject[]> {
	const now = Date.now();
	if (!projectsCache || now - projectsCache.at > PROJECTS_TTL_MS) {
		const list = readExclusiveProjects();
		projectsCache = { at: now, list };
		list.catch(() => {
			if (projectsCache?.list === list) projectsCache = null;
		});
	}
	return projectsCache.list;
}

/** The local worktrees of a project: those scoped to it and those of its open team items. */
function worktreeRootsOf(projectId: string): string[] {
	const scoped = db
		.select({ path: narratorWorktreeResources.worktreePath })
		.from(narratorWorktreeResources)
		.where(
			and(
				eq(narratorWorktreeResources.scopeProjectId, projectId),
				eq(narratorWorktreeResources.deviceId, "local"),
			),
		)
		.limit(WORKTREES_SCAN)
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
				notInArray(teamWorkItems.state, [...TEAM_WORK_ITEM_FINISHED_STATES]),
				eq(narratorWorktreeResources.deviceId, "local"),
			),
		)
		.limit(WORKTREES_SCAN)
		.all();
	return [...new Set([...scoped, ...team].map((row) => fold(row.path)))];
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
 * Read what deciding these targets needs; null when none of them lies in a project with exclusive
 * paths (most calls: one cached list and no other read). Never throws: an unreadable state is
 * logged and gives null, like the team worktree allowance withdrawing.
 */
export async function loadTeamPathLockGuard(input: {
	narratorId: string;
	targets: readonly PathLockWriteTarget[];
	locale: Locale;
}): Promise<TeamPathLockGuard | null> {
	if (activeDatabaseBackend !== "sqlite" || input.targets.length === 0) return null;
	try {
		const list = await exclusiveProjects();
		if (list.length === 0) return null;
		const keys = input.targets.map((target) => ({ ...target, key: fold(target.path) }));
		// Roots: each project's repository, plus its worktrees when a target might be in one.
		const roots: Array<{ root: string; projectId: string }> = [];
		for (const project of list) {
			roots.push({ root: project.root, projectId: project.projectId });
			for (const root of worktreeRootsOf(project.projectId))
				roots.push({ root, projectId: project.projectId });
		}
		const hits: GuardHit[] = [];
		for (const target of keys) {
			let best: { root: string; projectId: string; relative: string } | null = null;
			for (const candidate of roots) {
				const relative = relativeTo(candidate.root, target.key);
				if (relative === null) continue;
				if (!best || candidate.root.length > best.root.length) best = { ...candidate, relative };
			}
			if (!best) continue;
			const original = target.path.replace(separators, "/");
			hits.push({
				relative: best.relative,
				shown: original.slice(original.length - best.relative.length) || ".",
				subtree: target.subtree,
				projectId: best.projectId,
			});
		}
		// Only the globs a target touches matter: a write elsewhere reads no lock at all.
		const folded = caseInsensitiveFileNames();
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
		const projectIds = [...touched.keys()];
		const writerTeam = teamIdOfNarrator(input.narratorId);
		const rows = pathLockRowsOf(projectIds);
		const holders = new Map<string, GuardHolder>();
		const holderOf = async (row: (typeof rows)[number]): Promise<GuardHolder> => {
			const known = holders.get(row.holderNarratorId);
			if (known) return known;
			const sameTeam = writerTeam !== null && row.teamId === writerTeam;
			const holder: GuardHolder = {
				id: row.holderNarratorId,
				sameTeam,
				reachable: sameTeam && (await sendReaches(input.narratorId, row.holderNarratorId)),
				label: sameTeam ? await holderLabel(row.teamId, row.holderNarratorId) : "",
			};
			holders.set(row.holderNarratorId, holder);
			return holder;
		};
		const guardProjects = new Map<string, GuardProject>();
		for (const projectId of projectIds) {
			const project = list.find((entry) => entry.projectId === projectId);
			if (!project) continue;
			const held = new Map<string, GuardHolder>();
			const globs = touched.get(projectId);
			for (const row of rows)
				if (row.projectId === projectId && globs?.has(row.pattern))
					held.set(row.pattern, await holderOf(row));
			guardProjects.set(projectId, { globs: project.globs, holders: held });
		}
		return { writerId: input.narratorId, locale: input.locale, hits, projects: guardProjects };
	} catch (error) {
		logger.warn("Team path locks could not be read for a write; not enforced on this call", {
			narratorId: input.narratorId,
			error: String(error),
		});
		return null;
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

/** Whether one write target falls under an exclusive glob (a directory: anything inside it). */
function hitTouchesGlob(hit: GuardHit, glob: string, folded: boolean): boolean {
	const pattern = folded ? glob.toLowerCase() : glob;
	if (hit.subtree && directoryTouchesGlob(hit.relative, pattern)) return true;
	return hit.relative !== "" && pathTouchesGlob(hit.relative, pattern);
}

/**
 * The refusal of a write under an exclusive path its writer does not hold, or null. Synchronous
 * and in memory: the first target (in call order) under a glob not held by the writer decides.
 */
export function resolveTeamPathLockDeny(
	guard: TeamPathLockGuard | null | undefined,
): string | null {
	if (!guard) return null;
	const folded = caseInsensitiveFileNames();
	const t = getTeamPathLockDenyLabels(guard.locale);
	for (const hit of guard.hits) {
		const project = guard.projects.get(hit.projectId);
		if (!project) continue;
		for (const glob of project.globs) {
			if (!hitTouchesGlob(hit, glob, folded)) continue;
			const holder = project.holders.get(glob);
			if (holder?.id === guard.writerId) continue;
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
	 * `mv`/`cp`/`install`/`ln` destination: when it is a directory, the files land inside it, as
	 * these source names (the caller checks the directory).
	 */
	into?: string[];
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
): ShellWriteTarget[] {
	const targets: ShellWriteTarget[] = [];
	const add = (token: string, subtree: boolean, into?: string[]) => {
		const operand = operandPath(token, cwd, home);
		if (!operand) return;
		targets.push({
			path: operand.path,
			subtree: subtree || operand.glob,
			...(into ? { into } : {}),
		});
	};
	for (const command of commands) {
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
				if (name === "mv") for (const source of operands) add(source, true);
				if (!destination) break;
				const names = operands
					.map((source) => basename(unquote(source).replace(/\/+$/, "")))
					.filter((source) => source && !GLOB_CHARS.test(source));
				add(destination, name === "mv" || recursive, names);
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
