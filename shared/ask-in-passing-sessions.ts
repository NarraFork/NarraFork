/**
 * Shared shapes for a parent session's ask-in-passing children.
 *
 * Asking something "in passing" forks a separate read-only child session, and
 * until now that child had exactly one entry point: the card in the parent's
 * transcript. Scroll a few screens and it is gone. The background-tasks panel
 * lists everything else the session spawned, so it is the natural home for these
 * too — this module is the wire shape that panel reads plus the two pure helpers
 * its rows and its finished-section merge need.
 *
 * The parent's own list (`/narrators`) already groups children under their host
 * with the same 20-per-parent cap; the panel reuses that budget rather than
 * inventing a second paging scheme for a list that is small by construction.
 */

/**
 * A per-parent cap, matching `ASK_IN_PASSING_CHILD_ROWS_PER_PARENT` on the
 * server. Both the session list and this panel use it, so a parent can never
 * show a different set of children in two places.
 */
export const ASK_IN_PASSING_SESSIONS_LIMIT = 20;

/** One ask-in-passing child session, as the panel row needs it. */
export interface AskInPassingSession {
	id: string;
	title: string | null;
	status: string;
	/** Derived markers (`unread`, …), parsed the same way the list parses them. */
	substatus: string[];
	parentNarratorId: string | null;
	createdAt: string;
	/** Bumped by any write, including the archive transition — see `endedAt`. */
	updatedAt: string;
	/** Public traits only; internal bookkeeping never leaves the server. */
	traits: string[];
	permissionMode: string | null;
}

export interface AskInPassingSessionsResponse {
	active: AskInPassingSession[];
	archived: AskInPassingSession[];
	activeTruncated: boolean;
	archivedTruncated: boolean;
}

/** The empty response, for a host that has none (or one the caller cannot read). */
export function emptyAskInPassingSessions(): AskInPassingSessionsResponse {
	return { active: [], archived: [], activeTruncated: false, archivedTruncated: false };
}

/**
 * When a child session stopped working.
 *
 * `updatedAt` rather than a dedicated column: archiving IS the stop transition,
 * and it bumps `updatedAt` inside the same write that sets the status. So the
 * newest write of a finished child is exactly when it finished, and a session
 * that never had a `createdAt` still yields something sortable.
 */
export function askInPassingSessionEndedAt(
	session: Pick<AskInPassingSession, "updatedAt" | "createdAt">,
): string {
	return session.updatedAt || session.createdAt;
}

/**
 * Text filter shared by `filterAskInPassingSessions` and the panel's search box.
 *
 * Same shape as `matchesBackgroundTaskQuery` (every whitespace-separated term,
 * case-insensitive), so one search field over two kinds of row behaves alike.
 * The id is matched as a PREFIX because that is what a row without a title
 * displays (`#` + first 8 characters) — searching for what you can see has to
 * work.
 */
export function matchesAskInPassingQuery(
	session: Pick<AskInPassingSession, "id" | "title">,
	terms: readonly string[],
): boolean {
	const title = (session.title ?? "").toLowerCase();
	const id = session.id.toLowerCase();
	return terms.every((term) => title.includes(term) || id.startsWith(term));
}

/** The visible rows for a search query, keeping server order. */
export function filterAskInPassingSessions<T extends Pick<AskInPassingSession, "id" | "title">>(
	sessions: readonly T[],
	query: string,
): T[] {
	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return [...sessions];
	return sessions.filter((session) => matchesAskInPassingQuery(session, terms));
}
