/**
 * What a canvas button can change through the host page. Names follow the plugin public API's
 * commands; the authority is the viewer's own, checked by the ordinary API for every call.
 *
 * Left out on purpose: loosening approvals or the permission mode, writing Dynamic Spec files or
 * behavior rules, and switching plugins. Those decide what an agent may do, and a model wrote
 * the button.
 */
import { isCanvasNarratorId } from "./canvas";
import { REQUEST_FIELD_LIMITS } from "./gen-ui-request";

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const MODEL_CHARS = 200;
const TITLE_CHARS = 200;
const TASK_CHARS = 1000;
/** The outline's own ids; wider than a session id but never a path. */
const isBlockId = (value: unknown): value is string =>
	typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

export type CanvasCommand =
	| {
			name: "narrators.update";
			id: string;
			title?: string;
			model?: string;
			reasoningEffort?: (typeof EFFORTS)[number] | null;
	  }
	| {
			name: "narrators.create";
			title?: string;
			model?: string;
			projectId?: string;
			message?: string;
	  }
	| {
			name:
				"narrators.interrupt" | "narrators.archive" | "narrators.unarchive" | "narrators.delete";
			id: string;
	  }
	| { name: "narrators.connect"; id: string; to: string }
	| { name: "narrators.disconnect"; id: string; linkId: string }
	| { name: "tasks.add"; id: string; text: string; start: boolean }
	| { name: "tasks.setStatus"; id: string; taskId: string; status: "todo" | "done" | "cancelled" };
export type CanvasCommandName = CanvasCommand["name"];

/** Asked every time, whatever the viewer switched on: it cannot be taken back. */
export const alwaysConfirmed = ({ name }: CanvasCommand) => name === "narrators.delete";

/** One line of text, or undefined when it is not one. */
const line = (value: unknown, max: number) =>
	typeof value === "string" && value.trim() && value.trim().length <= max
		? value.trim()
		: undefined;

/** Null unless every field is known and valid: the frame is untrusted, and a typo must not act. */
export function parseCanvasCommand(name: unknown, input: unknown): CanvasCommand | null {
	if (!input || typeof input !== "object" || Array.isArray(input)) return null;
	const value = input as Record<string, unknown>;
	const only = (...fields: string[]) => Object.keys(value).every((key) => fields.includes(key));
	const has = (field: string) => value[field] !== undefined;
	const { id } = value;
	const title = line(value.title, TITLE_CHARS);
	const model = line(value.model, MODEL_CHARS);
	if ((has("title") && !title) || (has("model") && !model)) return null;
	if (name === "narrators.create") {
		const { projectId } = value;
		const message = line(value.message, REQUEST_FIELD_LIMITS.text);
		if (
			!only("title", "model", "projectId", "message") ||
			(projectId !== undefined && !isCanvasNarratorId(projectId)) ||
			(has("message") && (!message || message.startsWith("/")))
		)
			return null;
		return { name, title, model, projectId, message };
	}
	if (!isCanvasNarratorId(id)) return null;
	switch (name) {
		case "narrators.update": {
			const { reasoningEffort } = value;
			if (
				!only("id", "title", "model", "reasoningEffort") ||
				!(title || model || has("reasoningEffort")) ||
				(has("reasoningEffort") &&
					reasoningEffort !== null &&
					!EFFORTS.includes(reasoningEffort as (typeof EFFORTS)[number]))
			)
				return null;
			return {
				name,
				id,
				title,
				model,
				reasoningEffort: reasoningEffort as (typeof EFFORTS)[number] | null | undefined,
			};
		}
		case "narrators.interrupt":
		case "narrators.archive":
		case "narrators.unarchive":
		case "narrators.delete":
			return only("id") ? { name, id } : null;
		case "narrators.connect": {
			const { to } = value;
			return only("id", "to") && isCanvasNarratorId(to) && to !== id ? { name, id, to } : null;
		}
		case "narrators.disconnect": {
			const { linkId } = value;
			return only("id", "linkId") && isBlockId(linkId) ? { name, id, linkId } : null;
		}
		case "tasks.add": {
			const text = line(value.text, TASK_CHARS);
			const { start = false } = value;
			if (!only("id", "text", "start") || !text || typeof start !== "boolean") return null;
			return { name, id, text, start };
		}
		case "tasks.setStatus": {
			const { taskId, status } = value;
			if (
				!only("id", "taskId", "status") ||
				!isBlockId(taskId) ||
				(status !== "todo" && status !== "done" && status !== "cancelled")
			)
				return null;
			return { name, id, taskId, status };
		}
		default:
			return null;
	}
}
