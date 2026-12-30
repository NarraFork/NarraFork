import { ApiError, getAuthSnapshot } from "@frontend/lib/api/client";
import { modelCatalogApi } from "@frontend/lib/api/model-catalog";
import { narratorCommunicationApi } from "@frontend/lib/api/narrator-communication";
import { narratorsApi } from "@frontend/lib/api/narrators";
import { outlineApi } from "@frontend/lib/api/outline";
import { projectsApi } from "@frontend/lib/api/projects";
import type { CanvasCommand } from "@shared/canvas-commands";

const api = {
	...narratorsApi,
	...narratorCommunicationApi,
	getSessionTaskBoard: outlineApi.getSessionTaskBoard,
	addBoardTask: outlineApi.addBoardTask,
	updateBoardTask: outlineApi.updateBoardTask,
	getProject: projectsApi.getProject,
	listModels: modelCatalogApi.options,
};
export type CanvasCommandApi = typeof api;

/** A `genUi.command.*` text and its values. */
export interface CommandStep {
	key: string;
	values: Record<string, string>;
}
export interface PreparedCommand {
	/** What it does in the host's words, with the names the server has now. */
	steps: CommandStep[];
	run(): Promise<void>;
}

/**
 * Looks up what a command is about before anything happens: the reader sees real names, not the
 * canvas's own label, and a target that is missing or not theirs fails here.
 */
export async function prepareCanvasCommand(
	command: CanvasCommand,
	send: (narratorId: string, text: string) => Promise<void>,
	signal: AbortSignal,
	client: CanvasCommandApi = api,
): Promise<PreparedCommand> {
	// The host checks the first write. Each later request would otherwise pick up a new login.
	const owner = getAuthSnapshot();
	const nameOf = async (id: string) => {
		const { title, handle } = (await client.getNarrator(id, signal)) as {
			title?: string | null;
			handle?: string | null;
		};
		return title || (handle ? `@${handle}` : id);
	};
	if (command.name === "narrators.create") {
		const { title, model, projectId, message } = command;
		const steps: CommandStep[] = [
			{ key: title ? "createNamed" : "create", values: { title: title ?? "" } },
		];
		if (projectId) {
			const project = (await client.getProject(projectId)) as { name?: string };
			steps.push({ key: "inProject", values: { project: project.name || projectId } });
		}
		if (model) steps.push({ key: "withModel", values: { model } });
		if (message) steps.push({ key: "withMessage", values: { text: message } });
		return {
			steps,
			run: async () => {
				const created = await client.createNarrator({ title, model, contextProjectId: projectId });
				if (message && getAuthSnapshot() === owner) await send(String(created.id), message);
			},
		};
	}
	const { id } = command;
	const target = await nameOf(id);
	const step = (key: string, values: Record<string, string> = {}) => ({
		key,
		values: { target, ...values },
	});
	switch (command.name) {
		case "narrators.update": {
			const { title, model, reasoningEffort } = command;
			const parts: [CommandStep, () => Promise<unknown>][] = [];
			// The effort a model accepts depends on the model, so that one goes first.
			if (model)
				parts.push([step("model", { model }), () => client.updateNarratorModel(id, model)]);
			if (reasoningEffort !== undefined)
				parts.push([
					reasoningEffort === null
						? step("effortDefault")
						: step("effort", { effort: reasoningEffort }),
					() => client.updateNarratorReasoningEffort(id, reasoningEffort),
				]);
			if (title)
				parts.push([step("rename", { title }), () => client.updateNarratorTitle(id, title)]);
			return {
				steps: parts.map(([text]) => text),
				run: async () => {
					for (const [, change] of parts) {
						if (getAuthSnapshot() !== owner) return;
						await change();
					}
				},
			};
		}
		case "narrators.interrupt":
			return {
				steps: [step("interrupt")],
				run: async () => void (await client.interruptNarrator(id)),
			};
		case "narrators.archive":
			return { steps: [step("archive")], run: async () => void (await client.archiveNarrator(id)) };
		case "narrators.unarchive":
			return {
				steps: [step("unarchive")],
				run: async () => void (await client.unarchiveNarrator(id)),
			};
		case "narrators.delete":
			return { steps: [step("delete")], run: async () => void (await client.deleteNarrator(id)) };
		case "narrators.connect": {
			const { to } = command;
			return {
				steps: [step("connect", { other: await nameOf(to) })],
				run: async () =>
					void (await client.mutateCommunication(id, { kind: "connect", targetNarratorId: to })),
			};
		}
		case "narrators.disconnect": {
			const { linkId } = command;
			return {
				steps: [step("disconnect")],
				run: async () =>
					void (await client.mutateCommunication(id, { kind: "disconnect", peerId: linkId })),
			};
		}
		case "tasks.add": {
			const { text, start } = command;
			return {
				steps: [step(start ? "taskAddStart" : "taskAdd", { text })],
				run: async () => void (await client.addBoardTask(id, { text, start })),
			};
		}
		case "tasks.setStatus": {
			const { taskId, status } = command;
			const { sections } = await client.getSessionTaskBoard(id);
			const task = sections
				.flatMap(({ open, finished }) => [...open, ...finished])
				.find((item) => item.id === taskId);
			if (!task) throw new ApiError("Task not found", 404);
			return {
				steps: [step(`task_${status}`, { text: task.title })],
				run: async () =>
					void (await client.updateBoardTask(taskId, { status, baseVersionSeq: task.versionSeq })),
			};
		}
	}
}
