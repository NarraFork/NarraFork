import { z } from "zod/v4";
import type { ToolDefinition } from "../types";
import { describeReflectionOnlyTool } from "./reflection-description";

export const DANGER_CONFIRM_TOOL_NAME = "DangerConfirm";
export const DANGER_CANCEL_TOOL_NAME = "DangerCancel";
export const DANGER_REFLECTION_TOOLS = new Set([DANGER_CONFIRM_TOOL_NAME, DANGER_CANCEL_TOOL_NAME]);

function getActiveDangerReflectionRequestId(
	ctx: Parameters<ToolDefinition["execute"]>[1],
): string | null {
	if (
		ctx.signal.aborted ||
		ctx.reflectionLoop?.kind !== "dangerReflection" ||
		!ctx.reflectionLoop.isCurrentDangerPause?.()
	)
		return null;
	return ctx.reflectionLoop.requestId ?? null;
}

export const dangerConfirmTool: ToolDefinition = {
	name: DANGER_CONFIRM_TOOL_NAME,
	reflectionOnly: true,
	description: describeReflectionOnlyTool(
		"Danger review: let the pending operation run. Use it only when the conversation shows the operation is intended and necessary enough to accept its concrete risk.",
	),
	parameters: z.object({
		confirm: z
			.literal(true)
			.optional()
			.describe("Optional compatibility flag. When present it must be true."),
		reflection: z
			.string()
			.optional()
			.describe("Brief explanation of why the operation remains necessary despite the warning."),
	}),
	execute: async (args, ctx) => {
		const { confirmDangerReflection } = await import("@server/services/narrator-permission");
		const requestId = getActiveDangerReflectionRequestId(ctx);
		if (!requestId) {
			return {
				output: "No danger reflection pause is active for this reflection loop.",
				isError: true,
			};
		}
		const ok = await confirmDangerReflection(
			requestId,
			typeof args.reflection === "string" ? args.reflection : undefined,
		);
		return {
			output: ok
				? "Danger reflection pause confirmed. The original tool call will now continue."
				: "The danger reflection pause was already resolved by another decision path.",
			isError: !ok,
		};
	},
};

export const dangerCancelTool: ToolDefinition = {
	name: DANGER_CANCEL_TOOL_NAME,
	reflectionOnly: true,
	description: describeReflectionOnlyTool(
		"Danger review: stop the pending operation. Use it when the operation may be accidental or stale, its need is unclear, the risk is not justified, or a materially safer way does the same job.",
	),
	parameters: z.object({
		confirm: z
			.literal(true)
			.optional()
			.describe("Optional compatibility flag. When present it must be true."),
		reason: z.string().optional().describe("Brief reason for cancelling the high-risk operation."),
	}),
	execute: async (args, ctx) => {
		const { cancelDangerReflection } = await import("@server/services/narrator-permission");
		const requestId = getActiveDangerReflectionRequestId(ctx);
		if (!requestId) {
			return {
				output: "No danger reflection pause is active for this reflection loop.",
				isError: true,
			};
		}
		const ok = await cancelDangerReflection(
			requestId,
			typeof args.reason === "string" ? args.reason : undefined,
		);
		return {
			output: ok
				? "Danger reflection pause cancelled. The original tool call will not execute."
				: "The danger reflection pause was already resolved by another decision path.",
			isError: !ok,
		};
	},
};
