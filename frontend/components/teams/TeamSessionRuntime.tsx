/**
 * The reads of a coordinator's session page (lazily loaded by `TeamSessionProvider`): the live
 * summary (once: see the provider), the team record and the conversation's team mode. Renders
 * nothing; publishes to the provider, which provides them to the page.
 */
import { teamsUnavailable, useTeam, useTeamSummary } from "@frontend/hooks/useTeams";
import { useCallback, useEffect, useMemo } from "react";
import type { TeamConversationMode } from "../narrator/team-conversation-mode";
import { useTeamConversationModeValue } from "./team-conversation";
import type { TeamSessionState } from "./team-session-context";

export function TeamSessionRuntime({
	projectId,
	teamId,
	onState,
	onMode,
}: {
	projectId: string;
	teamId: string;
	onState: (teamId: string, state: TeamSessionState) => void;
	onMode: (mode: TeamConversationMode | null) => void;
}) {
	const summary = useTeamSummary(projectId, teamId);
	const team = useTeam(projectId, teamId);
	const mode = useTeamConversationModeValue(projectId, teamId);
	// Failed only while nothing was read: a failed refetch keeps showing what was read before.
	const failed = (team.isError && !team.data) || (summary.isError && !summary.data);
	const unavailable = failed && (teamsUnavailable(team.error) || teamsUnavailable(summary.error));
	const { refetch: refetchSummary } = summary;
	const { refetch: refetchTeam } = team;
	const retry = useCallback(() => {
		void refetchSummary();
		void refetchTeam();
	}, [refetchSummary, refetchTeam]);
	const state = useMemo<TeamSessionState>(
		() => ({ summary: summary.data, team: team.data, failed, unavailable, retry }),
		[summary.data, team.data, failed, unavailable, retry],
	);
	useEffect(() => onState(teamId, state), [onState, teamId, state]);
	useEffect(() => onMode(mode), [onMode, mode]);
	// Leaving the team (unmount): the provider drops the mode; its state is ignored by team id.
	useEffect(() => () => onMode(null), [onMode]);
	return null;
}
