/**
 * A work item's own base (P3a). The coordinator may start an item from a branch other than the
 * team's base: a local branch, `origin/<b>` (origin's branch as last fetched), or another work
 * item's branch (stacked work). Only branches: `refs/heads/<b>` is read as `<b>` and
 * `refs/remotes/origin/<b>` as `origin/<b>`; `HEAD`, `FETCH_HEAD` and the other `*_HEAD` names,
 * commit ids, tags and any other ref are refused. The branch is checked to exist before anything
 * is made (`TEAM_BASE_BRANCH_UNRESOLVED`, the code a team's base gets), resolved by its full ref
 * name so a tag of the same name never stands in, and stored as the item's `base_ref`, which
 * every later comparison reads (changed paths, size, diff, ready, landing checks).
 *
 * An item with a base of its own starts and syncs from exactly that ref, without fetching (the
 * coordinator fetches origin first): the team's work start (`remote` fetching `origin/<base>`)
 * applies only to items on the team's base. An item stacked on another item's branch gets that
 * item in its `dependsOn` while both are unfinished (marked as added for the stacking, so moving
 * the base off the branch removes it again), and the stacked-on item's merge reminds the
 * coordinator to move this item's base, whatever else it waits for.
 */
import { teamBaseBranchSchema } from "@shared/project-team-draft";
import { TEAM_WORK_ITEM_FINISHED_STATES, type TeamWorkItemState } from "@shared/project-teams";
import { and, desc, eq, inArray, notInArray } from "drizzle-orm";
import { db } from "../../db";
import { teamWorkEvents, teamWorkItems } from "../../db/schema";
import { AppError, ValidationError } from "../../lib/errors";
import { teamGit } from "./team-git";
import { projectStartFacts, type WorkStartPoint } from "./team-work-start";

type Reader = Pick<typeof db, "select">;

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
/** `HEAD`, `FETCH_HEAD`, `ORIG_HEAD`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`, …: no branch. */
const PSEUDO_REF = /^(?:[A-Z_]+_)?HEAD$/;

/**
 * A base as the coordinator gave it, as a branch: trimmed, `refs/heads/<b>` → `<b>`,
 * `refs/remotes/origin/<b>` → `origin/<b>`. Refused (400) when it cannot be a branch name or
 * names something else: `HEAD` and the `*_HEAD` names, a commit id, `refs/tags/…` or any other ref.
 * `origin/<b>` always means origin's branch, so a local branch whose own name starts with
 * `origin/` (`refs/heads/origin/<b>`) is refused as ambiguous rather than read as origin's.
 */
export function parseItemBase(value: string): string {
	let base = value.trim();
	if (base.startsWith("refs/heads/")) {
		base = base.slice("refs/heads/".length);
		if (base.startsWith("origin/"))
			throw new ValidationError(
				`"${value.trim().slice(0, 200)}" cannot be a base: a local branch named origin/… reads as origin's branch; rename it, or give origin/<branch> for origin's`,
			);
	} else if (base.startsWith("refs/remotes/origin/"))
		base = `origin/${base.slice("refs/remotes/origin/".length)}`;
	const name = base.startsWith("origin/") ? base.slice("origin/".length) : base;
	if (
		!teamBaseBranchSchema.safeParse(base).success ||
		base.startsWith("refs/") ||
		!name ||
		PSEUDO_REF.test(name) ||
		COMMIT_ID.test(name)
	)
		throw new ValidationError(
			`"${value.trim().slice(0, 200)}" cannot be a base: give a branch name, origin/<branch> or a work item's branch`,
		);
	return base;
}

/** The full ref a base names: `refs/remotes/origin/<b>` for `origin/<b>`, else `refs/heads/<b>`. */
export function itemBaseRef(base: string): string {
	return base.startsWith("origin/")
		? `refs/remotes/origin/${base.slice("origin/".length)}`
		: `refs/heads/${base}`;
}

/**
 * The commit the branch `base` names in the project's repository (by its full ref), or 409
 * `TEAM_BASE_BRANCH_UNRESOLVED`. Async git outside any transaction.
 */
export async function assertItemBaseResolves(projectId: string, base: string): Promise<string> {
	const { repo } = projectStartFacts(projectId);
	if (!repo)
		throw new AppError(
			"The team's project has no repository directory",
			409,
			"TEAM_PROJECT_NOT_GIT",
		);
	const sha = await teamGit(repo)
		.resolveCommit(itemBaseRef(base))
		.catch((error: unknown) => {
			if (error instanceof ValidationError) return null;
			throw error;
		});
	if (!sha)
		throw new AppError(
			`The base "${base}" is not a branch in the project's repository${
				base.startsWith("origin/") ? "; run git fetch origin there first" : ""
			}`,
			409,
			"TEAM_BASE_BRANCH_UNRESOLVED",
		);
	return sha;
}

/**
 * Where an item with a base of its own starts or syncs from: exactly that branch, by the commit
 * its full ref names now (a local branch as it is, `origin/<b>` as last fetched; never fetched).
 */
export async function ownBaseStartPoint(projectId: string, base: string): Promise<WorkStartPoint> {
	const commit = await assertItemBaseResolves(projectId, base);
	return { mode: "local", label: base, ref: itemBaseRef(base), commit, fetched: null };
}

/**
 * Whether an item's base is its own (given to `work.create`/`Agent` or set by `work.update`, and
 * not the team's base at the time): the latest of its `work.created` and `work.base_changed`
 * events says so (`ownBase`). Items made before P3a have none: the team's base.
 */
export function itemHasOwnBase(itemId: string, executor: Reader = db): boolean {
	const row = executor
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
	return row?.detail?.ownBase === true;
}

export interface StackedOnItem {
	id: string;
	title: string;
	state: TeamWorkItemState;
	branchName: string;
}

/** The item of `teamId` whose branch `ref` names (`team/x` or `refs/heads/team/x`), or null. */
export function workItemOnBranch(
	teamId: string,
	ref: string | null,
	executor: Reader = db,
): StackedOnItem | null {
	if (!ref) return null;
	const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
	// Every item's branch is `team/…` (`workItemBranchName`): any other ref is no item's, unread.
	if (!branch.startsWith("team/")) return null;
	// The team's items through (team_id, state, id): a team has hundreds of them at most.
	const row = executor
		.select({
			id: teamWorkItems.id,
			title: teamWorkItems.title,
			state: teamWorkItems.state,
			branchName: teamWorkItems.branchName,
		})
		.from(teamWorkItems)
		.where(and(eq(teamWorkItems.teamId, teamId), eq(teamWorkItems.branchName, branch)))
		.limit(1)
		.get();
	return row?.branchName ? { ...row, branchName: row.branchName } : null;
}

export function isUnfinished(state: TeamWorkItemState): boolean {
	return !TEAM_WORK_ITEM_FINISHED_STATES.includes(state);
}

/**
 * The dependency the item's current dependency set got for a stacking (`work.created` or
 * `work.base_changed` added it, marked `autoAdded` on that `work.dependencies_changed`), or null.
 * Only while that event is the latest change of its dependencies: a later explicit set that keeps
 * it makes it the coordinator's own.
 */
export function stackingDependencyOf(executor: Reader, itemId: string): string | null {
	const row = executor
		.select({ detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(
			and(
				eq(teamWorkEvents.workItemId, itemId),
				eq(teamWorkEvents.kind, "work.dependencies_changed"),
			),
		)
		.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
		.limit(1)
		.get();
	const added = row?.detail?.autoAdded;
	return typeof added === "string" ? added : null;
}

/** The most live items a merge's note lists as made from the merged item's branch. */
export const STACKED_NOTE_SCAN_MAX = 20;

/** A live item made from a merged item's branch, for the merge's note. */
export interface StackedItem {
	id: string;
	title: string;
	createdBy: string | null;
	started: boolean;
}

/**
 * Inside the merge transaction: the unfinished items of `teamId` whose base is `branch` (the
 * merged item's), at most {@link STACKED_NOTE_SCAN_MAX}, oldest first. Through (team_id, state,
 * id); a team has hundreds of items at most.
 */
export function itemsStackedOn(
	executor: Reader,
	teamId: string,
	branch: string | null,
): StackedItem[] {
	if (!branch) return [];
	return executor
		.select({
			id: teamWorkItems.id,
			title: teamWorkItems.title,
			createdBy: teamWorkItems.createdBy,
			state: teamWorkItems.state,
			worker: teamWorkItems.workerNarratorId,
		})
		.from(teamWorkItems)
		.where(
			and(
				eq(teamWorkItems.teamId, teamId),
				inArray(teamWorkItems.baseRef, [branch, `refs/heads/${branch}`]),
				notInArray(teamWorkItems.state, [...TEAM_WORK_ITEM_FINISHED_STATES]),
			),
		)
		.orderBy(teamWorkItems.createdAt, teamWorkItems.id)
		.limit(STACKED_NOTE_SCAN_MAX)
		.all()
		.map(({ state, worker, ...item }) => ({
			...item,
			started: state !== "queued" || worker !== null,
		}));
}
