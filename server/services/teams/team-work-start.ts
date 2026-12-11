/**
 * Where a team's work item starts, and what its branch is compared against.
 *
 * A new item's branch starts from the commit its base names now: the team's `base_branch` (a local
 * branch or `origin/<b>`) or the item's own base (`work-item-base.ts`). Nothing is fetched: a base
 * of `origin/<b>` is origin's branch as the project repository last fetched it, and the coordinator
 * runs `git fetch` itself when it needs the latest. The start commit and its commit time are
 * echoed to the coordinator, so an old start is visible.
 *
 * Items started before P3b on a team whose work started from origin (`workStart: remote`) recorded
 * `startFrom: origin/<base>`; they keep being compared with origin's branch (`compareRefFor`).
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import { projects, teamWorkEvents } from "../../db/schema";
import { AppError, ValidationError } from "../../lib/errors";
import { assertNoReplacedHistory, teamGit } from "./team-git";

/** The project's repository directory (primary key), or null. */
export function projectRepoOf(projectId: string): string | null {
	return (
		db
			.select({ gitPath: projects.gitPath })
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1)
			.get()?.gitPath ?? null
	);
}

/** Where one item starts or syncs from. */
export interface WorkStartPoint {
	/** What to name: the base as given (`main`, `origin/main`). */
	label: string;
	/** The ref resolved. */
	ref: string;
	/** The commit it named when read. */
	commit: string;
}

/**
 * The start point of the team's base now: the commit it names in the project's repository, never
 * fetched. 409 `TEAM_BASE_BRANCH_UNRESOLVED` when it names none (for `origin/<b>`: fetch it first).
 */
export async function teamBaseStartPoint(
	projectId: string,
	baseBranch: string,
): Promise<WorkStartPoint> {
	const repo = projectRepoOf(projectId);
	if (!repo)
		throw new AppError(
			"The team's project has no repository directory",
			409,
			"TEAM_PROJECT_NOT_GIT",
		);
	// By the name as configured, as the team's base was checked when it was set.
	const commit = await teamGit(repo)
		.resolveCommit(baseBranch)
		.catch((error: unknown) => {
			if (error instanceof ValidationError) return null;
			throw error;
		});
	if (!commit)
		throw new AppError(
			`The team's base "${baseBranch}" does not name a commit in the project's repository${
				baseBranchOf(baseBranch).tracking ? "; run git fetch origin there first" : ""
			}`,
			409,
			"TEAM_BASE_BRANCH_UNRESOLVED",
		);
	return { label: baseBranch, ref: baseBranch, commit };
}

/**
 * Refuse to start work from a commit whose history or files a replacement ref rewrites
 * (`TEAM_GIT_REPLACED_HISTORY`): the worktree would hold the files the person's git sees, while
 * every team command reads the real ones.
 */
export async function assertStartNotReplaced(projectId: string, start: WorkStartPoint) {
	const repo = projectRepoOf(projectId);
	if (repo) await assertNoReplacedHistory(repo, [start.commit]);
}

// ── What an item's branch is compared against ───────────────────────────────

/**
 * Where an item's branch is compared from: the `startFrom` of its latest `work.created` or (P3a)
 * `work.base_changed`, so an item moved to another base (say from `origin/release` to the local
 * `release`) is compared with the base it has now, never with where it was first started. Null
 * for items made before it.
 */
export function itemStartedFrom(itemId: string): string | null {
	const row = db
		.select({ detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(
			and(
				eq(teamWorkEvents.workItemId, itemId),
				inArray(teamWorkEvents.kind, ["work.created", "work.base_changed"]),
			),
		)
		.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
		.limit(1)
		.get();
	const from = row?.detail?.startFrom;
	return typeof from === "string" ? from : null;
}

/** The remote-tracking ref of a base (`refs/remotes/origin/<base>`). */
export const remoteTrackingRef = (base: string) =>
	`refs/remotes/origin/${baseBranchOf(base).branch}`;

/**
 * The branch a base names, and whether it was given as origin's remote-tracking ref
 * (`origin/<b>` or `refs/remotes/origin/<b>`).
 */
export function baseBranchOf(base: string): { branch: string; tracking: boolean } {
	if (base.startsWith("refs/remotes/origin/"))
		return { branch: base.slice("refs/remotes/origin/".length), tracking: true };
	if (base.startsWith("origin/")) return { branch: base.slice("origin/".length), tracking: true };
	return { branch: base, tracking: false };
}

/**
 * The ref an item's branch is compared against — its changed paths, size, diff, commits since
 * review, the knowledge check: `refs/remotes/origin/<base>` for an item whose base is origin's, or
 * that started from `origin/<base>` (items of the old `remote` work start), while that ref
 * resolves; else the base itself. Comparing such an item with a local base that is behind origin
 * would count origin's commits as the item's own.
 */
export async function compareRefFor(
	itemId: string,
	base: string,
	resolve: (ref: string) => Promise<string | null>,
): Promise<string> {
	const { branch, tracking } = baseBranchOf(base);
	if (!tracking && itemStartedFrom(itemId) !== `origin/${branch}`) return base;
	const remote = remoteTrackingRef(branch);
	return (await resolve(remote).catch(() => null)) ? remote : base;
}
