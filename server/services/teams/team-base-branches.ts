/**
 * The branches a new team's base can be picked from (P3a), for the dialogs that have no session
 * to read them through yet (the project page's "new team", "start as a team"): the project
 * repository's local branches and origin's remote-tracking branches, read by
 * `team-git.ts:listBaseBranchRefs` (the team git gate and hardened environment: no lazy fetch, no
 * transport; 60 s git timeout, 256 KB and 300 refs per kind), names and commit times only.
 *
 * One listing per project at a time: a request while one is running waits for that one, so
 * reopening the dialog does not pile up git processes.
 *
 * A picker is a convenience, never a gate: git failing, or not answering within
 * {@link TEAM_BASE_BRANCHES_TIMEOUT_MS}, is answered `available: false` (logged), and the dialog
 * falls back to a text field; the team route checks whatever base is typed itself.
 */
import type { TeamBaseBranchesResponse } from "@shared/project-teams";
import { logger } from "../../lib/logger";
import { type BaseBranchRefs, listBaseBranchRefs } from "./team-git";

/** How long the dialog's listing waits before it answers `timeout` (git itself stops at 60 s). */
export const TEAM_BASE_BRANCHES_TIMEOUT_MS = 15_000;

type BranchLister = (gitPath: string) => Promise<BaseBranchRefs>;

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

/** The listing running for a project (keyed by project and repository directory). */
const inFlight = new Map<string, Promise<BaseBranchRefs>>();

function listOnce(projectId: string, gitPath: string): Promise<BaseBranchRefs> {
	const key = `${projectId}\u0000${gitPath}`;
	const running = inFlight.get(key);
	if (running) return running;
	const listing = Promise.resolve()
		.then(() => (seams.list ?? listBaseBranchRefs)(gitPath))
		.finally(() => inFlight.delete(key));
	inFlight.set(key, listing);
	return listing;
}

export async function readTeamBaseBranches(project: {
	id: string;
	gitPath: string | null;
	defaultBranch: string | null;
}): Promise<TeamBaseBranchesResponse> {
	const defaultBranch = project.defaultBranch ?? null;
	if (!project.gitPath) return { defaultBranch, available: false, reason: "not_git" };
	const listing = listOnce(project.id, project.gitPath);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), seams.timeoutMs ?? TEAM_BASE_BRANCHES_TIMEOUT_MS);
	});
	try {
		const read = await Promise.race([listing, deadline]);
		if (read === "timeout") {
			// The git processes still end at their own timeout; a later request joins them.
			listing.catch(() => {});
			logger.warn("Team base branches were not listed in time", { projectId: project.id });
			return { defaultBranch, available: false, reason: "timeout" };
		}
		return {
			defaultBranch,
			available: true,
			branch: read.branch,
			local: read.local.map(({ name, committedAt }) => ({ name, committedAt })),
			remote: read.remote.map(({ name, committedAt }) => ({ name, committedAt })),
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
