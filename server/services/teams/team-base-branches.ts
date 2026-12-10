/**
 * The branches a new team's base can be picked from (P3a), for the dialogs that have no session
 * to read them through yet (the project page's "new team", "start as a team"): the project
 * repository's local and remote branches, read by `gitService.getBranches` (its own 60 s timeout,
 * 256 KB output cap and 300 refs per kind), names and commit times only.
 *
 * A picker is a convenience, never a gate: git failing, or not answering within
 * {@link TEAM_BASE_BRANCHES_TIMEOUT_MS}, is answered `available: false` (logged), and the dialog
 * falls back to a text field; the team route checks whatever base is typed itself.
 */
import type { GitBranches } from "@shared/git-branches";
import type { TeamBaseBranchesResponse } from "@shared/project-teams";
import { logger } from "../../lib/logger";

/** How long the dialog's listing waits before it answers `timeout` (git itself stops at 60 s). */
export const TEAM_BASE_BRANCHES_TIMEOUT_MS = 15_000;

type BranchLister = (gitPath: string) => Promise<GitBranches>;

const seams: { list: BranchLister | null; timeoutMs: number | null } = {
	list: null,
	timeoutMs: null,
};

/** Replace the git listing and the timeout (tests); nulls restore production. */
export function setTeamBaseBranchesSeamsForTests(next: {
	list?: BranchLister | null;
	timeoutMs?: number | null;
}): void {
	if (next.list !== undefined) seams.list = next.list;
	if (next.timeoutMs !== undefined) seams.timeoutMs = next.timeoutMs;
}

async function productionList(gitPath: string): Promise<GitBranches> {
	const { gitService } = await import("../git-service");
	return gitService.getBranches(gitPath);
}

const entries = (list: GitBranches["local"]) =>
	list.map((entry) => ({ name: entry.name, committedAt: entry.committedAt }));

export async function readTeamBaseBranches(project: {
	id: string;
	gitPath: string | null;
	defaultBranch: string | null;
}): Promise<TeamBaseBranchesResponse> {
	const defaultBranch = project.defaultBranch ?? null;
	if (!project.gitPath) return { defaultBranch, available: false, reason: "not_git" };
	const listing = (seams.list ?? productionList)(project.gitPath);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), seams.timeoutMs ?? TEAM_BASE_BRANCHES_TIMEOUT_MS);
	});
	try {
		const read = await Promise.race([listing, deadline]);
		if (read === "timeout") {
			// The git processes still end at their own timeout; nobody waits for them.
			listing.catch(() => {});
			logger.warn("Team base branches were not listed in time", { projectId: project.id });
			return { defaultBranch, available: false, reason: "timeout" };
		}
		return {
			defaultBranch,
			available: true,
			branch: read.branch,
			local: entries(read.local),
			remote: entries(read.remote),
			truncated: read.truncated,
		};
	} catch (error) {
		logger.warn("Team base branches could not be listed", {
			projectId: project.id,
			error: error instanceof Error ? error.message : String(error),
		});
		return { defaultBranch, available: false, reason: "failed" };
	} finally {
		clearTimeout(timer);
	}
}
