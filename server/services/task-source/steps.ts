/**
 * The task source of a session while the file outline replaces Dynamic Spec: its step list and
 * its people's goals (`services/agent-steps.ts`).
 *
 * Only goals continue a session, as protected tasks do under spec. Steps are progress: they are
 * repeated to the session (the periodic digest, compact) and shown to people, but an open one
 * never grants a pass. A subagent without a goal gets one only when it spent its turn budget
 * before the final reply; that it still owes a receipt is `agent-runtime/dispatch-receipts.ts`.
 *
 * The behavior fence is the spec source's: people write it in the same place under both.
 */
import { type AgentGoal, agentStepProgress } from "@shared/agent-steps";
import type { SideCarBody } from "@shared/sidecar-body";
import {
	getGoalInterruptNote,
	getStepsCompactContext,
	getStepsContinuationPrompt,
} from "../../lib/prompt-i18n";
import { readSessionWork } from "../agent-steps";
import { readTaskSession } from "./backend";
import { createSpecTaskSource } from "./spec";
import type { NarratorTaskSource, TaskView } from "./types";

/** A goal as the session reads it: the id is how it finishes one (`Steps`). */
const goalText = (goal: AgentGoal) => `[${goal.id}] ${goal.text}`;

export function createStepsTaskSource(narratorId: string): NarratorTaskSource {
	const read = () => readSessionWork(narratorId);
	const stepWith = async (status: "todo" | "doing"): Promise<TaskView | null> => {
		const step = (await read()).steps.find((item) => item.status === status);
		return step ? { ...step, protected: false } : null;
	};
	return {
		backend: "steps",
		narratorId,
		async currentTask() {
			const [goal] = (await read()).goals;
			return (
				(await stepWith("doing")) ??
				(goal ? { text: goal.text, status: "doing", protected: true } : null)
			);
		},
		nextTask: () => stepWith("todo"),
		async statusBar() {
			const { goals, steps } = await read();
			const progress = agentStepProgress(steps);
			const text = progress?.current
				? `${progress.done}/${progress.total} · ${progress.current}`
				: goals[0]?.text;
			return {
				current: text
					? { text, status: "doing", protected: !progress?.current, address: null }
					: null,
				awaitingConfirmation: { total: 0, mine: 0, from: [] },
			};
		},
		// What an interrupted session has to square with the person's next message: their goals.
		async openTasks() {
			const { goals } = await read();
			return {
				tasks: goals.map((goal) => ({ text: goalText(goal), status: "doing", protected: true })),
				revision: goals.map((goal) => goal.id).join(",") || null,
			};
		},
		async protectedOpenCount() {
			return (await read()).goals.length;
		},
		async prepareContinuation() {
			const { goals } = await read();
			const [goal] = goals;
			if (goal)
				return {
					openTask: { text: goalText(goal), protected: true, status: "doing" },
					protectedOpenCount: goals.length,
				};
			const subagent = (await readTaskSession(narratorId))?.subagent === true;
			return {
				openTask: null,
				protectedOpenCount: 0,
				...(subagent ? { turnBudgetOnly: true } : {}),
			};
		},
		continuationPrompt: getStepsContinuationPrompt,
		async taskDigest(): Promise<SideCarBody | null> {
			try {
				const { goals, steps } = await read();
				const tasks = [
					...goals.map((goal) => ({
						role: "doing" as const,
						text: goalText(goal),
						protected: true as const,
					})),
					...steps
						.filter((step) => step.status !== "done")
						.map((step) => ({
							role: step.status === "doing" ? ("doing" as const) : ("todo" as const),
							text: step.text,
						})),
				];
				// Never null while readable: the behavior fence is attached to it.
				return tasks.length > 0
					? { kind: "tasks", taskBackend: "steps", variant: "current", tasks }
					: {
							kind: "tasks",
							taskBackend: "steps",
							variant: steps.length === 0 ? "emptyNever" : "emptyDone",
						};
			} catch {
				return null;
			}
		},
		behaviorFence: createSpecTaskSource(narratorId).behaviorFence,
		contextParts: async () => [],
		async compactContext(locale) {
			try {
				const { goals, steps } = await read();
				const lines = goals.map((goal) =>
					goal.original
						? `${goalText(goal)} (${locale === "zh-CN" ? "人的原话" : "the person's own words"}: ${goal.original})`
						: goalText(goal),
				);
				return getStepsCompactContext(lines, steps, locale);
			} catch {
				return null;
			}
		},
		interruptGuardNote: (openTasks, locale) => ({
			content: getGoalInterruptNote(
				openTasks.map((task) => task.text),
				locale,
			),
			body: {
				kind: "tasks",
				taskBackend: "steps",
				variant: "current",
				tasks: openTasks.map((task) => ({ role: "doing", text: task.text, protected: true })),
			},
		}),
	};
}
