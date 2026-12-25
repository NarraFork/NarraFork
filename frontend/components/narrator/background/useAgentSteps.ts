import { REMOTE_BUILD } from "@frontend/lib/build-target";
import type { AgentGoal, AgentStep, AgentStepsNode } from "@shared/agent-steps";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { api } from "../../../lib/api";
import { narratorWSManager } from "../../../lib/narrator-ws-manager";

export interface AgentWithHelpers extends AgentStepsNode {
	helpers: AgentStepsNode[];
}

export interface SessionSteps {
	goals: readonly AgentGoal[];
	steps: readonly AgentStep[];
	/** The session's subagents that have steps or helpers, by session, newest first. */
	agents: ReadonlyMap<string, AgentWithHelpers>;
}

export const agentStepsKey = (narratorId: string) => ["agent-steps", narratorId] as const;

/** What this session works on, and its subagents and their helpers. */
export function useAgentSteps(narratorId: string, enabled: boolean): SessionSteps {
	const client = useQueryClient();
	const active = enabled && !REMOTE_BUILD;
	const { data } = useQuery({
		queryKey: agentStepsKey(narratorId),
		queryFn: ({ signal }) => api.listAgentSteps(narratorId, signal),
		enabled: active,
		refetchOnMount: "always",
		gcTime: 30_000,
	});
	useEffect(() => {
		if (!active) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Several agents may report at once: one read covers them all.
		const changed = () => {
			timer ??= setTimeout(() => {
				timer = undefined;
				void client.invalidateQueries({ queryKey: agentStepsKey(narratorId) });
			}, 250);
		};
		const handle = narratorWSManager.addListener(
			{ narratorIds: [narratorId], types: ["agent_steps_changed"] },
			changed,
		);
		const offConnection = narratorWSManager.onConnectionChange((connected) => {
			if (connected) changed();
		});
		const offRecovery = narratorWSManager.onControlPlaneRecovery(changed);
		return () => {
			clearTimeout(timer);
			narratorWSManager.removeListener(handle);
			offConnection();
			offRecovery();
		};
	}, [active, client, narratorId]);
	return useMemo(() => {
		const agents = data?.agents ?? [];
		return {
			goals: data?.goals ?? [],
			steps: data?.steps ?? [],
			agents: new Map(
				agents
					.filter((agent) => agent.parentId === narratorId)
					.map((agent) => [
						agent.narratorId,
						{ ...agent, helpers: agents.filter((helper) => helper.parentId === agent.narratorId) },
					]),
			),
		};
	}, [data, narratorId]);
}
