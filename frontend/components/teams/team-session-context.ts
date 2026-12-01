/**
 * The team of a coordinator's session page (`/narrators/$narratorId`), as the session's dock
 * panels, mobile drawers and header badge see it. `TeamSessionProvider` provides it on the
 * coordinator's own session page only; every other host (a workspace, a window, a subagent's
 * page, the remote build) provides nothing, so its badge stays a link and no team panel reads.
 *
 * Two contexts, split by how often they change:
 * - {@link TeamSessionContext}: who the team is plus the hover-highlight store. Stable for the
 *   page's life, so the chat panel may read it without re-rendering on every summary poll.
 * - {@link TeamSessionStateContext}: the live summary and the team record. Read only by the
 *   badge and the team panels.
 *
 * Zero-dependency on purpose (React only): the session route and the narrator panel import it
 * on the cold path of every session.
 */
import type { TeamDetail, TeamPageSummary } from "@shared/project-teams";
import { hasTeamTrait } from "@shared/team-trait";
import { createContext, useContext, useSyncExternalStore } from "react";

/** 「等你处理」's amber text (the same as `team-page-ui.tsx`'s, without importing the team model). */
export const TEAM_ATTENTION_TEXT =
	"light-dark(var(--mantine-color-yellow-9), var(--mantine-color-yellow-4))";
/** The amber of the badge's waiting count (the sidebar team tab's). */
export const TEAM_ATTENTION_COLOR = "var(--mantine-color-yellow-6)";

/** The team panels of a coordinator's session (dock panel kinds and mobile drawer kinds). */
export const TEAM_PANEL_KINDS = ["team-attention", "team-work", "team-activity"] as const;
export type TeamPanelKind = (typeof TEAM_PANEL_KINDS)[number];

export function isTeamPanelKind(value: unknown): value is TeamPanelKind {
	return typeof value === "string" && (TEAM_PANEL_KINDS as readonly string[]).includes(value);
}

/** The work item a card or row points at, highlighted while the pointer is on it. */
export interface TeamHighlightStore {
	get: () => string | null;
	set: (itemId: string | null) => void;
	subscribe: (listener: () => void) => () => void;
}

export function createTeamHighlightStore(): TeamHighlightStore {
	let current: string | null = null;
	const listeners = new Set<() => void>();
	return {
		get: () => current,
		set: (itemId) => {
			if (itemId === current) return;
			current = itemId;
			for (const listener of listeners) listener();
		},
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

export interface TeamSession {
	projectId: string;
	/** The team id: the coordinator's narrator id. */
	teamId: string;
	highlight: TeamHighlightStore;
}

export interface TeamSessionState {
	/** The live summary (polled with backoff, nudged by the coordinator's socket). */
	summary: TeamPageSummary | undefined;
	team: TeamDetail | undefined;
	/**
	 * The team could not be read and nothing was read before (gone, no access, a project
	 * mismatch, a transient error, or teams unavailable on this deployment): the panels and the
	 * popover say so with a retry, and the default column is not laid out.
	 */
	failed: boolean;
	/** The failure is the deployment's (teams are not available on PostgreSQL: 503). */
	unavailable?: boolean;
	/** Read the summary and the team again. */
	retry?: () => void;
}

export const TeamSessionContext = createContext<TeamSession | null>(null);
export const TeamSessionStateContext = createContext<TeamSessionState | null>(null);

export function useTeamSession(): TeamSession | null {
	return useContext(TeamSessionContext);
}

export function useTeamSessionState(): TeamSessionState | null {
	return useContext(TeamSessionStateContext);
}

const NO_HIGHLIGHT = () => () => {};
const NONE = () => null;

/** The highlighted work item (re-renders only the readers of the highlight). */
export function useTeamHighlight(session: TeamSession | null): string | null {
	return useSyncExternalStore(
		session?.highlight.subscribe ?? NO_HIGHLIGHT,
		session?.highlight.get ?? NONE,
		NONE,
	);
}

/**
 * Whether a session page hosts its team: a primary (not a subagent) narrator with the `team`
 * trait and a project context (team creation and upgrade pin `contextProjectId` to the team's
 * project), outside the remote build (its router has no team routes and no dock).
 */
export function teamSessionTarget(
	narrator: { traits?: unknown; contextProjectId?: unknown; variant?: unknown } | null | undefined,
	narratorId: string,
	options: { remote: boolean },
): { projectId: string; teamId: string } | null {
	if (options.remote || !narrator || !narratorId) return null;
	if (typeof narrator.variant === "string" && narrator.variant.startsWith("subagent:")) return null;
	if (!hasTeamTrait(narrator.traits)) return null;
	const projectId = narrator.contextProjectId;
	if (typeof projectId !== "string" || !projectId) return null;
	return { projectId, teamId: narratorId };
}

/**
 * What waits for this member in the team: pending calls plus items ready to accept, the same
 * sum as the sidebar's team tab (both are members-only: an onlooker gets 0).
 */
export function teamWaitingCount(
	summary: Pick<TeamPageSummary, "access" | "pendingApprovalCount" | "readyItemCount"> | undefined,
): number {
	if (!summary || summary.access !== "write") return 0;
	return (summary.pendingApprovalCount ?? 0) + (summary.readyItemCount ?? 0);
}

/** The badge's count text: 「99+」 past 99. */
export function teamWaitingText(count: number): string {
	return count > 99 ? "99+" : String(count);
}
