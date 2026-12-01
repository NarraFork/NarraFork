/**
 * Where a team opens: its coordinator's session page `/narrators/$narratorId` (the team id is the
 * coordinator's narrator id) with `?team=open`, which lays out the team column (等你处理, 工作,
 * 动态) and is then replaced away. `project` names the team's project for the page's fallback
 * when the coordinator cannot be read (gone, or no access): a button back to that project.
 *
 * Every entry point goes through here: the project page's team cards and 「等你处理」, creating
 * and upgrading a team, the sidebar's team tab (and its 「在窗口中打开」), the team badge outside
 * the coordinator's page, and the redirect of the retired team page URL
 * `/projects/$projectId/teams/$teamId`.
 *
 * Dependency-free on purpose: the recent-tabs utilities and the window helpers import it.
 */

/** The search parameter that asks the session page for its team column. */
export const TEAM_OPEN_SEARCH_KEY = "team";
export const TEAM_OPEN_SEARCH_VALUE = "open";
/** The search parameter naming the team's project, read only by the not-found fallback. */
export const TEAM_PROJECT_SEARCH_KEY = "project";

export interface TeamSessionSearch {
	team: "open";
	project?: string;
}

export function teamSessionSearch(projectId?: string | null): TeamSessionSearch {
	return projectId ? { team: "open", project: projectId } : { team: "open" };
}

/** Router navigation options to a team (`navigate(...)`, `redirect(...)`). */
export function teamSessionLocation(teamId: string, projectId?: string | null) {
	return {
		to: "/narrators/$narratorId" as const,
		params: { narratorId: teamId },
		search: teamSessionSearch(projectId),
	};
}

/** The same place as a path (without the deployment's base path). */
export function teamSessionHref(teamId: string, projectId?: string | null): string {
	const search = new URLSearchParams({ [TEAM_OPEN_SEARCH_KEY]: TEAM_OPEN_SEARCH_VALUE });
	if (projectId) search.set(TEAM_PROJECT_SEARCH_KEY, projectId);
	return `${teamSessionPath(teamId)}?${search.toString()}`;
}

/** The coordinator's session path: what the page shows, for matching the current location. */
export function teamSessionPath(teamId: string): string {
	return `/narrators/${encodeURIComponent(teamId)}`;
}
