import {
	AGENT_GOAL_TEXT_MAX,
	AGENT_STEP_STATUSES,
	AGENT_STEP_TEXT_MAX,
	AGENT_STEPS_MAX,
	type AgentGoalEdit,
	agentStepProgress,
} from "@shared/agent-steps";
import { z } from "zod/v4";
import type { ToolDefinition } from "../types";
import { STEPS_TOOL } from "./steps-name";
import { consumeTaskReflectionGrant } from "./task-reflection";

const parameters = z.object({
	steps: z
		.array(
			z.object({
				text: z.string().trim().min(1).describe("One line: what this step gets done."),
				status: z.enum(AGENT_STEP_STATUSES),
			}),
		)
		.max(AGENT_STEPS_MAX)
		.describe("The whole list, in order. It replaces the previous one; [] removes it."),
	finished: z
		.array(
			z.object({
				goal: z.string().trim().min(1).describe("The goal's id."),
				result: z.string().trim().min(1).describe("What was reached, and how you checked it."),
			}),
		)
		.optional()
		.describe("Goals that are reached. Leave it out otherwise."),
	goals: z
		.array(
			z
				.object({
					goal: z.string().trim().min(1).optional().describe("The goal's id."),
					text: z
						.string()
						.trim()
						.min(1)
						.max(AGENT_GOAL_TEXT_MAX)
						.optional()
						.describe("The new wording: something that can be seen to be reached."),
					reason: z.string().trim().min(1).describe("Why, from what the person asked for."),
				})
				.refine((edit) => edit.goal || edit.text, "Give `goal`, `text` or both."),
		)
		.optional()
		.describe(
			"Edits to goals: `{ goal, text }` rewords one, `{ text }` adds one, `{ goal }` drops one. To split a goal, reword it and add the rest. Leave it out otherwise.",
		),
});

/** The goal edits of a `Steps` call, for its review before it runs; empty when it has none. */
export function goalEditsOf(input: unknown): AgentGoalEdit[] {
	return parameters.safeParse(input).data?.goals ?? [];
}

/** Offered while the file outline replaces Dynamic Spec (`orchestrator.ts:requestToolAllowed`). */
export const stepsTool: ToolDefinition = {
	name: STEPS_TOOL,
	description:
		"List the steps of your current work, so that people and the session that assigned it can see how far you are. " +
		"Send the whole list every time: when you start work of several steps, and when a step starts or is done. " +
		`At most ${AGENT_STEPS_MAX} steps of one line (${AGENT_STEP_TEXT_MAX} characters), one of them \`doing\`. ` +
		"Only list what you do yourself: work you give to another agent shows up under you by its dispatch. " +
		"Steps report progress and nothing else: finish an assigned task with its Send receipt, and a goal with `finished`. " +
		"`goals` edits the goals themselves; rewording or dropping one is reviewed first.",
	parameters,
	async execute(args, ctx) {
		try {
			const { steps, finished = [], goals: edits = [] } = parameters.parse(args);
			const { writeAgentSteps } = await import("@server/services/agent-steps");
			const finishedIds = finished.map((item) => item.goal);
			const saved = await writeAgentSteps(ctx.narratorId, steps, {
				finished: finishedIds,
				edits,
				reviewed: consumeTaskReflectionGrant(ctx.narratorId, ctx.currentToolUseId),
			});
			const progress = agentStepProgress(saved.steps);
			return {
				output: [
					progress ? `Steps saved: ${progress.done}/${progress.total} done.` : "No steps listed.",
					...(finished.length > 0 ? [`Goals finished: ${finishedIds.join(", ")}.`] : []),
					...(edits.length > 0 ? [`Goals edited: ${edits.length}.`] : []),
					...(saved.goals.length > 0
						? [
								`Open goals:\n${saved.goals.map((goal) => `- [${goal.id}] ${goal.text}`).join("\n")}`,
							]
						: []),
				].join("\n"),
				// Drawn as the task list card; a call that touches goals shows them above the steps.
				metadata: {
					tasks: [
						...(finished.length + edits.length > 0
							? [
									...saved.closed.map((goal) => ({
										text: goal.text,
										status: finishedIds.includes(goal.id) ? "done" : "dropped",
										protected: true,
									})),
									...saved.goals.map((goal) => ({
										text: goal.text,
										status: "doing",
										protected: true,
									})),
								]
							: []),
						...saved.steps,
					],
				},
			};
		} catch (error) {
			return {
				output: `Steps error: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
	},
};
