/**
 * The step list a subagent keeps of what it is doing (`Steps` tool). It hangs under the dispatch
 * the subagent works on: whoever assigned the work reads how far it is. Steps are progress, never
 * a task: an open one does not keep a session running.
 */
export const AGENT_STEP_STATUSES = ["todo", "doing", "done"] as const;
export type AgentStepStatus = (typeof AGENT_STEP_STATUSES)[number];

export interface AgentStep {
	text: string;
	status: AgentStepStatus;
}

export const AGENT_STEPS_MAX = 20;
export const AGENT_STEP_TEXT_MAX = 200;

export interface AgentStepProgress {
	done: number;
	total: number;
	/** The step in progress, else the first one not done; null when all are. */
	current: string | null;
}

/** Null without steps. */
export function agentStepProgress(steps: readonly AgentStep[]): AgentStepProgress | null {
	if (steps.length === 0) return null;
	const current =
		steps.find((step) => step.status === "doing") ?? steps.find((step) => step.status === "todo");
	return {
		done: steps.filter((step) => step.status === "done").length,
		total: steps.length,
		current: current?.text ?? null,
	};
}

/** A subagent, or a helper of one, with its steps. */
export interface AgentStepsNode {
	narratorId: string;
	/** The session that launched it: the one asked about, or a subagent of it. */
	parentId: string;
	title: string | null;
	/** Narrator status: working / waiting / idle / archived. */
	status: string;
	steps: AgentStep[];
}

export interface AgentStepsResponse {
	/** Subagents with steps or helpers, each followed by its helpers. */
	agents: AgentStepsNode[];
}
