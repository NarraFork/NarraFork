import type { AsyncQuestionRecord } from "@server/services/narrator-question-service";
import { QUESTION_NOTE_MAX_BYTES } from "@shared/question-protocol";
import { z } from "zod/v4";
import type { ToolDefinition, ToolResult } from "../types";

// PreToolUse runs before validation. Only expose the routing fields, never free-form
// notes, withdrawal reasons, unknown arguments or broken JSON fragments.
const hookParameters = z.object({
	action: z.enum(["get", "list", "resolve", "withdraw"]),
	id: z.string().min(1).max(200).optional(),
	ids: z.array(z.string().min(1).max(200)).max(100).optional(),
	filter: z.enum(["open", "pending", "history", "all"]).optional(),
	cursor: z.string().max(2048).optional(),
	limit: z.number().int().min(1).max(32).optional(),
	answerMessageId: z.string().min(1).max(200).optional(),
});
const parameters = hookParameters.extend({
	note: z.string().max(QUESTION_NOTE_MAX_BYTES).optional(),
	reason: z.string().max(QUESTION_NOTE_MAX_BYTES).optional(),
});
export function questionHookInput(input: unknown) {
	return hookParameters.safeParse(input).data ?? {};
}

// Keep the projection local to this execution, not in persisted tool metadata.
// Unclassified results (including service errors with SQL parameters) stay private.
const hookOutput = Symbol("questionHookOutput");
export function questionHookOutput(result: ToolResult & { [hookOutput]?: string }) {
	return result[hookOutput] ?? "";
}
function hookRecord<T extends Pick<AsyncQuestionRecord, "resolution" | "withdrawReason">>(
	record: T,
) {
	return {
		...record,
		resolution: record.resolution && { ...record.resolution, note: "" },
		withdrawReason: null,
		...("answers" in record ? { answers: null, annotations: null } : {}),
	};
}
function reply(value: unknown, visible = value) {
	const output = JSON.stringify(value);
	if (visible === null) return { output };
	return { output, [hookOutput]: visible === value ? output : JSON.stringify(visible) };
}
function usageError(message: string) {
	const output = `Question error: ${message}`;
	return { output, isError: true, [hookOutput]: output };
}

/** Lifecycle management is independent of the capability to create new questions. */
export const questionTool: ToolDefinition = {
	name: "Question",
	description:
		"Manage your own persistent questions after compact: action=get returns the bounded original snapshot, full previews and paginated user events; list returns summaries (open/pending/history/all); resolve confirms handling of the latest answerMessageId with a non-empty explanation (2KiB); withdraw ends open questions with a reason. Cannot create questions or access another narrator's items.",
	parameters,
	async execute(args, ctx) {
		try {
			const input = args as z.infer<typeof parameters>;
			const service = await import("@server/services/narrator-question-service");
			switch (input.action) {
				case "get": {
					if (!input.id) return usageError("get requires id.");
					const detail = await service.getBoundedQuestionDetail(input.id, {
						narratorId: ctx.narratorId,
						cursor: input.cursor,
						limit: input.limit,
					});
					if (!detail.record) return reply(detail);
					if (detail.record.origin === "input_request") return reply(detail, null);
					return reply(detail, {
						...detail,
						record: hookRecord(detail.record),
						events: detail.events.map((event) => ({ ...event, text: null, resolution: null })),
					});
				}
				case "list": {
					const page = await service.listQuestionSummaries({
						narratorId: ctx.narratorId,
						filter: input.filter ?? "all",
						cursor: input.cursor,
						limit: input.limit,
					});
					const items = page.items
						.filter((item) => item.origin !== "input_request")
						.map(hookRecord);
					return reply(page, { ...page, items });
				}
				case "resolve": {
					if (!input.id || !input.answerMessageId || !input.note)
						return usageError("resolve requires id, answerMessageId and note.");
					const result = await service.resolveAsyncQuestion({
						id: input.id,
						narratorId: ctx.narratorId,
						answerMessageId: input.answerMessageId,
						note: input.note,
					});
					if (!result.ok) return reply(result);
					if (result.record.origin === "input_request") return reply(result, null);
					return reply(result, { ...result, record: hookRecord(result.record) });
				}
				case "withdraw": {
					if (!input.reason?.trim()) return usageError("withdraw requires a non-empty reason.");
					const result = await service.withdrawAsyncQuestions(
						ctx.narratorId,
						input.ids ?? (input.id ? [input.id] : []),
						input.reason,
					);
					return reply(result);
				}
				default:
					return usageError("Unknown Question action.");
			}
		} catch (error) {
			return {
				output: `Question error: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
	},
};
