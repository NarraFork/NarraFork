/**
 * The reads of a coordinator's session page (lazily loaded by `TeamSessionProvider`): the live
 * summary (once: see the provider), the team record and the conversation's team mode. Renders
 * nothing; publishes to the provider, which provides them to the page.
 */
import { useTeam, useTeamSummary } from "@frontend/hooks/useTeams";
import { useEffect, useMemo } from "react";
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
	const failed = team.isError || summary.isError;
	const state = useMemo<TeamSessionState>(
		() => ({ summary: summary.data, team: team.data, failed }),
		[summary.data, team.data, failed],
	);
	useEffect(() => onState(teamId, state), [onState, teamId, state]);
	useEffect(() => onMode(mode), [onMode, mode]);
	// Leaving the team (unmount): the provider drops the mode; its state is ignored by team id.
	useEffect(() => () => onMode(null), [onMode]);
	return null;
}
