/**
 * The Dynamic Spec plugin commands while the file outline replaces it (`task-source/steps.ts`), in
 * the shape a spec session answers in: a protected task is a goal, any other one a step.
 */
import type { AgentStep } from "@shared/agent-steps";
import { addAgentGoal, readSessionWork, writeAgentSteps } from "./agent-steps";
import {
	compileSpecTasks,
	parseSpecTasksDocument,
	serializeSpecTasksDocument,
	type SpecTasksDocument,
} from "./spec-task-service";

export async function readTasks(narratorId: string) {
	const { goals, steps } = await readSessionWork(narratorId);
	const document: SpecTasksDocument = {
		tasks: [
			...goals.map(({ text }) => ({ text, status: "doing" as const, protected: true as const })),
			...steps,
		],
	};
	return {
		content: serializeSpecTasksDocument(document),
		revisionId: null,
		document,
		compiled: compileSpecTasks(document),
	};
}

export async function addTask(narratorId: string, text: string, isProtected: boolean) {
	const { goals, steps } = await readSessionWork(narratorId);
	const goal = goals.some((item) => item.text === text);
	const known = goal || steps.some((step) => step.text === text);
	if (!known && isProtected) await addAgentGoal(narratorId, text);
	else if (!known) await writeAgentSteps(narratorId, [...steps, { text, status: "todo" }]);
	return {
		added: !known,
		taskText: text,
		protected: known ? goal : isProtected,
		revisionId: null,
	};
}

/** The unprotected tasks become the step list; a goal is only added, never dropped or finished. */
export async function writeTasks(narratorId: string, content: string) {
	const { tasks } = parseSpecTasksDocument(content);
	for (const task of tasks)
		if (task.protected && task.status !== "done") await addAgentGoal(narratorId, task.text);
	await writeAgentSteps(
		narratorId,
		tasks
			.filter((task) => !task.protected)
			.map((task): AgentStep => ({
				text: task.text,
				status: task.status === "blocked" ? "doing" : task.status,
			})),
	);
	return { path: "tasks.json", uri: "spec://tasks.json", revisionId: null };
}
