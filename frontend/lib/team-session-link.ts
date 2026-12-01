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
 * Arriving at a team is visiting the team, not the coordinator's session (the session page
 * registers no session tab for it). Once the page has consumed `?team=open` it marks the entry it
 * replaced it with (`teamArrival` in the history state), so a reload of that entry, or Back to it,
 * is still the team visit; a separate navigation to the session starts a fresh entry without it.
 *
 * Dependency-free on purpose: the recent-tabs utilities and the window helpers import it.
 */

/** The search parameter that asks the session page for its team column. */
export const TEAM_OPEN_SEARCH_KEY = "team";
export const TEAM_OPEN_SEARCH_VALUE = "open";
/** The search parameter naming the team's project, read only by the not-found fallback. */
export const TEAM_PROJECT_SEARCH_KEY = "project";

// A type (not an interface) so it is assignable to a plain search record.
export type TeamSessionSearch = {
	team: "open";
	project?: string;
};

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

/**
 * Whether the session page's current entry is a visit to the team `narratorId`: it asks for the
 * team column (`?team=open`), or it is the entry that request was replaced into (its history
 * state names this coordinator; see `teamArrivalState`).
 */
export function isTeamArrival(
	narratorId: string,
	search: { team?: unknown } | null | undefined,
	state: { teamArrival?: unknown } | null | undefined,
): boolean {
	return search?.team === TEAM_OPEN_SEARCH_VALUE || state?.teamArrival === narratorId;
}

/** The history state for the entry `?team=open` is replaced into: it stays a team visit. */
export function teamArrivalState<S extends object>(
	state: S,
	narratorId: string,
): S & { teamArrival: string } {
	return { ...state, teamArrival: narratorId };
}

/** The location an upgrade starts from (the router's current location). */
export interface TeamUpgradeOrigin {
	pathname: string;
	search?: Record<string, unknown> | null;
	/** Without the `#`, as the router keeps it. */
	hash?: string | null;
}

export interface TeamUpgradeLocation {
	to: "/narrators/$narratorId";
	params: { narratorId: string };
	/** The team parameters, after whatever the session's own URL carried (in place). */
	search: Record<string, unknown> & TeamSessionSearch;
	hash?: string;
	replace: boolean;
}

/**
 * Where an upgrade to a team goes: the session's team column. On the session's own page that is
 * the same page, so the entry is replaced (Back then leaves the session, as before the upgrade)
 * and what its URL pointed at stays: the team parameters join its search (a search hit's `find`)
 * and its hash (`#msg-…`) is kept, so once the page drops them again the entry is the one it was.
 * From another host (a workspace) the session page is a step forward that Back returns from.
 */
export function teamUpgradeLocation(
	teamId: string,
	projectId: string | null | undefined,
	origin: TeamUpgradeOrigin,
): TeamUpgradeLocation {
	const target = teamSessionLocation(teamId, projectId);
	if (origin.pathname !== teamSessionPath(teamId)) return { ...target, replace: false };
	const { team: _team, project: _project, ...search } = origin.search ?? {};
	return {
		...target,
		search: { ...search, ...target.search },
		...(origin.hash ? { hash: origin.hash } : {}),
		replace: true,
	};
}
