/**
 * What a session works on while the file outline replaces Dynamic Spec (`outline.replaceSpec`).
 *
 * Steps: the list a session keeps of what it is doing (`Steps` tool). A subagent's hangs under the
 * dispatch it works on: whoever assigned the work reads how far it is. Steps are progress, never a
 * task: an open one does not keep a session running.
 *
 * Goals: what a person told the session to reach (`/goal`), or the session set itself because a
 * person demanded it. The session finishes one with a result, and may reword or drop one once
 * taskReflection agrees; an open one is what auto-continuation goes on.
 */
export const AGENT_STEP_STATUSES = ["todo", "doing", "done"] as const;
export type AgentStepStatus = (typeof AGENT_STEP_STATUSES)[number];

export interface AgentStep {
	text: string;
	status: AgentStepStatus;
}

export interface AgentGoal {
	id: string;
	text: string;
	/** The person's own words, once the session has reworded their goal. */
	original?: string;
	/** The session set it, not a person. */
	byAgent?: true;
}

/** One edit of the session to its goals; `goalEditKind` says which. */
export interface AgentGoalEdit {
	goal?: string;
	text?: string;
	reason: string;
}

/** With an id and a text it rewords a goal, with a text alone it adds one, with an id alone it drops one. */
export function goalEditKind(
	edit: Pick<AgentGoalEdit, "goal" | "text">,
): "add" | "reword" | "drop" {
	if (!edit.goal) return "add";
	return edit.text ? "reword" : "drop";
}

export const AGENT_GOALS_MAX = 20;
export const AGENT_GOAL_TEXT_MAX = 1000;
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
	/** The session's own. */
	goals: AgentGoal[];
	steps: AgentStep[];
	/** Subagents with steps or helpers, each followed by its helpers. */
	agents: AgentStepsNode[];
}
