/**
 * The team on a coordinator's session page: provides {@link TeamSessionContext}, the live
 * {@link TeamSessionStateContext} and the conversation's team mode (`Team` calls folded into
 * chips, team events as dividers) to everything under it: the header's team badge, the dock's
 * team panels, the mobile team drawers and the coordinator's message list.
 *
 * Always mounted by the session route, `target` null for every other session: the tree under it
 * never changes shape when a session becomes a team or stops being one (upgrade, disband), so the
 * conversation is not remounted. With no target nothing is read and nothing is loaded.
 *
 * The reads live in a lazily loaded sibling ({@link TeamSessionRuntime}) that publishes what it
 * read upward, so the team code stays out of an ordinary session's cold path and the
 * conversation never waits for it. It calls `useTeamSummary` exactly once (that hook subscribes
 * to the coordinator's socket and invalidates the team's reads; a second copy would double both)
 * and the summary keeps the dividers live through its `lastEventId`.
 *
 * It never translates anything itself: the session route does not preload the `projects`
 * namespace, and a suspending translation here would suspend the whole session page.
 */
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { lazyWithRetry } from "@frontend/lib/lazy-with-retry";
import { Component, type ReactNode, Suspense, useCallback, useMemo, useState } from "react";
import {
	type TeamConversationMode,
	TeamConversationModeContext,
} from "../narrator/team-conversation-mode";
import {
	createTeamHighlightStore,
	type TeamSession,
	TeamSessionContext,
	type TeamSessionState,
	TeamSessionStateContext,
} from "./team-session-context";

const TeamSessionRuntime = REMOTE_BUILD
	? null
	: lazyWithRetry(() =>
			import("./TeamSessionRuntime").then((module) => ({ default: module.TeamSessionRuntime })),
		);

const EMPTY_STATE: TeamSessionState = { summary: undefined, team: undefined, failed: false };

/** A failed runtime chunk leaves the page an ordinary session (the badge stays a plain marker). */
class RuntimeBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
	state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	render() {
		return this.state.failed ? null : this.props.children;
	}
}

export function TeamSessionProvider({
	target,
	children,
}: {
	target: { projectId: string; teamId: string } | null;
	children: ReactNode;
}) {
	const [highlight] = useState(createTeamHighlightStore);
	const projectId = target?.projectId;
	const teamId = target?.teamId;
	const session = useMemo<TeamSession | null>(
		() => (projectId && teamId ? { projectId, teamId, highlight } : null),
		[projectId, teamId, highlight],
	);
	// What the runtime read, tagged with its team: another team's value is never shown.
	const [published, setPublished] = useState<{ teamId: string; state: TeamSessionState } | null>(
		null,
	);
	const [mode, setMode] = useState<TeamConversationMode | null>(null);
	const onState = useCallback(
		(teamId: string, state: TeamSessionState) => setPublished({ teamId, state }),
		[],
	);
	const state = session
		? published?.teamId === session.teamId
			? published.state
			: EMPTY_STATE
		: null;
	const teamMode = session && mode?.narratorId === session.teamId ? mode : null;
	return (
		<TeamSessionContext.Provider value={session}>
			<TeamSessionStateContext.Provider value={state}>
				<TeamConversationModeContext.Provider value={teamMode}>
					{children}
					{session && TeamSessionRuntime && (
						<RuntimeBoundary key={session.teamId}>
							<Suspense fallback={null}>
								<TeamSessionRuntime
									projectId={session.projectId}
									teamId={session.teamId}
									onState={onState}
									onMode={setMode}
								/>
							</Suspense>
						</RuntimeBoundary>
					)}
				</TeamConversationModeContext.Provider>
			</TeamSessionStateContext.Provider>
		</TeamSessionContext.Provider>
	);
}
