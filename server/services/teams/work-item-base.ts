/**
 * A work item's own base (P3a). The coordinator may start an item from any ref that names a
 * commit in the project's repository instead of the team's base: a local branch, `origin/<b>`
 * (origin's branch as last fetched), or another work item's branch (stacked work). The ref is
 * checked here before anything is made (`TEAM_BASE_BRANCH_UNRESOLVED`, the same code a team's base
 * gets) and stored as the item's `base_ref`, which every later comparison reads (changed paths,
 * size, diff, ready, landing checks).
 *
 * An item stacked on another item's branch starts and syncs from that branch as it is: such a
 * branch lives in this repository only, so the team's `remote` work start (fetching `origin/<b>`)
 * does not apply to it. When that other item is unfinished it is prefilled into the new item's
 * `dependsOn` by the caller, so its merge reminds the coordinator to move this item's base back.
 */
import { teamBaseBranchSchema } from "@shared/project-team-draft";
import {
	TEAM_WORK_ITEM_FINISHED_STATES,
	type TeamSettings,
	type TeamWorkItemState,
} from "@shared/project-teams";
import { and, eq } from "drizzle-orm";
import { db } from "../../db";
import { teamWorkItems } from "../../db/schema";
import { AppError, ValidationError } from "../../lib/errors";
import { teamGit } from "./team-git";
import { projectStartFacts } from "./team-work-start";

/** A base as the coordinator gave it, trimmed; refused when it could be read as an option. */
export function parseItemBase(value: string): string {
	const base = value.trim();
	if (!teamBaseBranchSchema.safeParse(base).success)
		throw new ValidationError(
			`"${base.slice(0, 200)}" cannot be a base: give a branch name, origin/<branch> or a work item's branch`,
		);
	return base;
}

/**
 * The commit `base` names in the project's repository, or 409 `TEAM_BASE_BRANCH_UNRESOLVED`.
 * Async git outside any transaction.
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
		.resolveCommit(base)
		.catch((error: unknown) => {
			if (error instanceof ValidationError) return null;
			throw error;
		});
	if (!sha)
		throw new AppError(
			`The base "${base}" does not resolve to a commit in the project's repository${
				base.startsWith("origin/") ? "; run git fetch origin there first" : ""
			}`,
			409,
			"TEAM_BASE_BRANCH_UNRESOLVED",
		);
	return sha;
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
	executor: Pick<typeof db, "select"> = db,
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
 * The settings a start or sync from `base` follows: a base that is a work item's branch is used
 * as it is (`local`), whatever the team's work start says; any other base keeps the team's.
 */
export function startSettingsFor(
	teamId: string,
	base: string,
	settings: TeamSettings | null | undefined,
): TeamSettings | null | undefined {
	return workItemOnBranch(teamId, base) ? { ...settings, workStart: "local" } : settings;
}
