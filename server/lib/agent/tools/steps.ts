import {
	AGENT_STEP_STATUSES,
	AGENT_STEP_TEXT_MAX,
	AGENT_STEPS_MAX,
	agentStepProgress,
} from "@shared/agent-steps";
import { z } from "zod/v4";
import type { ToolDefinition } from "../types";
import { STEPS_TOOL } from "./steps-name";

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
});

/** Offered to subagents only (`orchestrator.ts:requestToolAllowed`). */
export const stepsTool: ToolDefinition = {
	name: STEPS_TOOL,
	description:
		"List the steps of your current work, so that the session that assigned it can see how far you are. " +
		"Send the whole list every time: when you start work of several steps, and when a step starts or is done. " +
		`At most ${AGENT_STEPS_MAX} steps of one line (${AGENT_STEP_TEXT_MAX} characters), one of them \`doing\`. ` +
		"Only list what you do yourself: work you give to another agent shows up under you by its dispatch. " +
		"Steps report progress and nothing else: finish the assigned task with its Send receipt.",
	parameters,
	async execute(args, ctx) {
		try {
			const { steps } = parameters.parse(args);
			const { writeAgentSteps } = await import("@server/services/agent-steps");
			const saved = await writeAgentSteps(ctx.narratorId, steps);
			const progress = agentStepProgress(saved);
			return {
				output: progress
					? `Steps saved: ${progress.done}/${progress.total} done.`
					: "Steps removed.",
				// Drawn as the task list card.
				metadata: { tasks: saved },
			};
		} catch (error) {
			return {
				output: `Steps error: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
	},
};
