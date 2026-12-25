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
	finished: z
		.array(
			z.object({
				goal: z.string().trim().min(1).describe("The goal's id."),
				result: z.string().trim().min(1).describe("What was reached, and how you checked it."),
			}),
		)
		.optional()
		.describe("Goals of a person (`/goal`) that are reached. Leave it out otherwise."),
});

/** Offered while the file outline replaces Dynamic Spec (`orchestrator.ts:requestToolAllowed`). */
export const stepsTool: ToolDefinition = {
	name: STEPS_TOOL,
	description:
		"List the steps of your current work, so that people and the session that assigned it can see how far you are. " +
		"Send the whole list every time: when you start work of several steps, and when a step starts or is done. " +
		`At most ${AGENT_STEPS_MAX} steps of one line (${AGENT_STEP_TEXT_MAX} characters), one of them \`doing\`. ` +
		"Only list what you do yourself: work you give to another agent shows up under you by its dispatch. " +
		"Steps report progress and nothing else: finish an assigned task with its Send receipt, and a goal with `finished`.",
	parameters,
	async execute(args, ctx) {
		try {
			const { steps, finished = [] } = parameters.parse(args);
			const { writeAgentSteps } = await import("@server/services/agent-steps");
			const saved = await writeAgentSteps(
				ctx.narratorId,
				steps,
				finished.map((item) => item.goal),
			);
			const progress = agentStepProgress(saved.steps);
			return {
				output: [
					progress ? `Steps saved: ${progress.done}/${progress.total} done.` : "No steps listed.",
					...(finished.length > 0
						? [`Goals finished: ${finished.map((item) => item.goal).join(", ")}.`]
						: []),
					...(saved.goals.length > 0
						? [
								`Open goals:\n${saved.goals.map((goal) => `- [${goal.id}] ${goal.text}`).join("\n")}`,
							]
						: []),
				].join("\n"),
				// Drawn as the task list card.
				metadata: { tasks: saved.steps },
			};
		} catch (error) {
			return {
				output: `Steps error: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
	},
};
