/**
 * The task source of a subagent in a spec session: its own step list (`services/agent-steps.ts`).
 *
 * Steps are progress for whoever assigned the work, not tasks. They are repeated to the subagent
 * (the periodic digest, compact), but never keep it running: what a subagent owes is the
 * dispatch it received, and `agent-runtime/dispatch-receipts.ts` reminds it of that. It gets
 * another pass only when one spent its turn budget before the final reply.
 *
 * A `/goal` a person gives a subagent is still a protected task in its `spec://tasks.json`; while
 * one is open, everything here is the spec source's. The behavior fence always is.
 */
import { agentStepProgress } from "@shared/agent-steps";
import type { SideCarBody } from "@shared/sidecar-body";
import { getStepsCompactContext, getStepsContinuationPrompt } from "../../lib/prompt-i18n";
import { readAgentSteps } from "../agent-steps";
import { readTaskSession } from "./backend";
import { createSpecTaskSource } from "./spec";
import type { NarratorTaskSource, TaskView } from "./types";

/** Whether a person's goal is open in the subagent's own `spec://tasks.json`. */
export async function hasOpenSpecGoal(narratorId: string): Promise<boolean> {
	return (await createSpecTaskSource(narratorId).protectedOpenCount()) > 0;
}

/**
 * Refuses an agent's write to its `spec://tasks.json` when it is a subagent without a goal there:
 * nothing reads the file then, and whoever assigned the work would not see it.
 */
export async function assertAgentUsesTasksFile(narratorId: string, uri: string): Promise<void> {
	if (uri !== "spec://tasks.json") return;
	if (!(await readTaskSession(narratorId))?.subagent) return;
	if (await hasOpenSpecGoal(narratorId)) return;
	throw new Error(
		"This session does not use spec://tasks.json. List your steps with Steps instead.",
	);
}

export function createStepsTaskSource(narratorId: string): NarratorTaskSource {
	const spec = createSpecTaskSource(narratorId);
	const onGoal = () => hasOpenSpecGoal(narratorId).catch(() => false);
	const readSteps = async () => (await readAgentSteps([narratorId])).get(narratorId) ?? [];
	const stepWith = async (status: "todo" | "doing"): Promise<TaskView | null> => {
		const step = (await readSteps()).find((item) => item.status === status);
		return step ? { ...step, protected: false } : null;
	};
	const currentTask = async () => ((await onGoal()) ? spec.currentTask() : stepWith("doing"));
	return {
		...spec,
		currentTask,
		async nextTask() {
			return (await onGoal()) ? spec.nextTask() : stepWith("todo");
		},
		async statusBar(viewerUserId) {
			if (await onGoal()) return spec.statusBar(viewerUserId);
			const progress = agentStepProgress(await readSteps());
			return {
				current: progress?.current
					? {
							text: `${progress.done}/${progress.total} · ${progress.current}`,
							status: "doing",
							protected: false,
							address: null,
						}
					: null,
				awaitingConfirmation: { total: 0, mine: 0, from: [] },
			};
		},
		// An interrupted subagent has nothing to reconcile: its steps start nothing.
		async openTasks() {
			return (await onGoal()) ? spec.openTasks() : { tasks: [], revision: null };
		},
		async prepareContinuation(options) {
			return (await onGoal())
				? spec.prepareContinuation(options)
				: { openTask: null, protectedOpenCount: 0, turnBudgetOnly: true };
		},
		continuationPrompt: (input) =>
			input.form === "bounded" && input.turnBudgetOnly
				? getStepsContinuationPrompt(input)
				: spec.continuationPrompt(input),
		async taskDigest(): Promise<SideCarBody | null> {
			if (await onGoal()) return spec.taskDigest();
			try {
				const steps = await readSteps();
				const open = steps.filter((step) => step.status !== "done");
				if (open.length === 0)
					return {
						kind: "tasks",
						taskBackend: "steps",
						variant: steps.length === 0 ? "emptyNever" : "emptyDone",
					};
				return {
					kind: "tasks",
					taskBackend: "steps",
					variant: "current",
					tasks: open.map((step) => ({
						role: step.status === "doing" ? "doing" : "todo",
						text: step.text,
					})),
				};
			} catch {
				return null;
			}
		},
		async compactContext(locale) {
			if (await onGoal()) return spec.compactContext(locale);
			try {
				return getStepsCompactContext(await readSteps(), locale);
			} catch {
				return null;
			}
		},
	};
}
