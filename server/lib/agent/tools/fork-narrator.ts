import { FORK_WORKTREE_SOURCES, type ForkWorktreeSource } from "@shared/fork-worktree-source";
import { formatOriginLabel } from "@shared/message-origin";
import { z } from "zod/v4";
import {
	exceedsForkDepthLimit,
	FORK_NARRATOR_MAX_DEPTH,
	resolveForkDepth,
} from "../fork-narrator-depth";
import type { ToolDefinition, ToolResult } from "../types";
import baseDescription from "./fork-narrator.txt" with { type: "text" };

export const forkNarratorTool: ToolDefinition = {
	name: "ForkNarrator",
	description: baseDescription,
	parameters: z.object({
		mode: z.enum(["fresh", "fork"]),
		message: z.string(),
		title: z.string().optional(),
		inheritMode: z.enum(["full", "compressed"]).optional(),
		worktreeSource: z.enum(FORK_WORKTREE_SOURCES).optional(),
		commitSha: z.string().min(1).optional(),
		model: z.string().optional(),
	}),
	rawJsonSchema: {
		type: "object" as const,
		properties: {
			mode: {
				type: "string",
				enum: ["fresh", "fork"],
			},
			message: {
				description: "What the new session should do",
				type: "string",
			},
			title: {
				type: "string",
			},
			inheritMode: {
				description: "fork: full (default), or an AI summary of the history",
				type: "string",
				enum: ["full", "compressed"],
			},
			model: {
				description: "Default: this session's. See the model list in the system prompt",
				type: "string",
			},
		},
		required: ["mode", "message"],
		additionalProperties: false,
	},
	async execute(args, ctx): Promise<ToolResult> {
		const { mode, message, title, inheritMode, worktreeSource, commitSha, model } = args as {
			mode: "fresh" | "fork";
			message: string;
			title?: string;
			inheritMode?: "full" | "compressed";
			worktreeSource?: ForkWorktreeSource;
			commitSha?: string;
			model?: string;
		};

		if (worktreeSource !== undefined || commitSha !== undefined) {
			return {
				output:
					"ForkNarrator creates an independent conversation, not files. Use the explicit CreateWorktree resource tool for worktreeSource or commitSha.",
				isError: true,
			};
		}

		try {
			const { narratorService } = await import("@server/services/narrator-service");
			const { sendMessage } = await import("@server/services/narrator-session");
			const { getToolMessage, getToolMessageWithParams } = await import("@server/lib/prompt-i18n");
			const locale = (ctx.locale ?? "en") as import("@server/lib/prompt-i18n").Locale;

			const parent = await narratorService.getById(ctx.narratorId);

			// Refuse before creating anything. A forked narrator holds this same tool and
			// its first message is written by the AI that forked it, so nothing else stops
			// a chain — every hop starts another independent running loop.
			const parentDepth = await resolveForkDepth({ id: parent.id });
			if (exceedsForkDepthLimit(parentDepth)) {
				return {
					output: getToolMessageWithParams("forkNarratorDepthExceeded", locale, {
						depth: String(parentDepth),
						limit: String(FORK_NARRATOR_MAX_DEPTH),
					}),
					isError: true,
				};
			}

			const newNarrator = await narratorService.forkStandaloneFromTool(ctx.narratorId, mode, {
				title,
				inheritMode,
				userId: ctx.userId ?? null,
				model,
				locale: ctx.locale,
				callingToolCallId: ctx.toolCallBinding?.toolCallId,
			});
			const newNarratorId = newNarrator.id;
			const newTitle = newNarrator.title ?? title ?? "Forked narrator";

			// Fire-and-forget: send the initial message to the new narrator.
			// The prompt was written by the forking AI, not by a human.
			const { logger } = await import("@server/lib/logger");
			sendMessage(
				newNarratorId,
				message,
				undefined,
				locale,
				false,
				null,
				ctx.userId ?? null,
				undefined,
				null,
				{
					origin: "assistant",
					originLabel: formatOriginLabel("forkNarrator"),
				},
			).catch((err) => {
				logger.error("ForkNarrator: failed to send initial message", {
					narratorId: newNarratorId,
					error: err instanceof Error ? err.message : String(err),
				});
			});

			const summaryFailed =
				mode === "fork" && inheritMode === "compressed" && newNarrator.inheritMode === "full";
			const success = getToolMessageWithParams("forkNarratorSuccess", locale, {
				narratorId: newNarratorId,
				title: newTitle,
			});
			return {
				output: summaryFailed
					? `${success}\n\n${getToolMessage("forkNarratorSummaryFailed", locale)}`
					: success,
			};
		} catch (err) {
			const { getToolMessageWithParams } = await import("@server/lib/prompt-i18n");
			const locale = (ctx.locale ?? "en") as import("@server/lib/prompt-i18n").Locale;
			return {
				output: getToolMessageWithParams("forkNarratorError", locale, {
					error: err instanceof Error ? err.message : String(err),
				}),
				isError: true,
			};
		}
	},
};
