import { z } from "zod/v4";
import type { ToolDefinition, ToolResult } from "../types";

const CONTEXT_BRIEF_MAX_QUESTIONS = 8;
const CONTEXT_BRIEF_MAX_QUESTION_CHARS = 2_000;
const CONTEXT_BRIEF_MAX_TOTAL_QUESTION_CHARS = 8_000;

export const contextBriefTool: ToolDefinition = {
	name: "ContextBrief",
	description:
		"Request a non-blocking, read-only context brief about an accessible session's persisted context " +
		"(primary narrators may brief child subagents; subagents may brief their parent/main narrator via " +
		'"parent" or "main", siblings in the same team, or their own helpers). ' +
		"Prefers reusing the target session's primary model prompt cache when available and falls back " +
		"automatically to the configured summary model. " +
		"This is strictly one-way and read-only: it does NOT Send a message, wake, interrupt, or modify " +
		"the target's context. Use ContextBrief when you only need information already present in another " +
		"session's context; use Send only to deliver new information, requirements, or corrections. " +
		"Runs asynchronously in the background and delivers the brief to your mailbox — end your turn or " +
		"continue independent work without polling. Omit questions for a focused status brief.",
	parameters: z.object({
		id: z
			.string()
			.trim()
			.min(1)
			.max(256)
			.describe(
				'Target session ID, task alias, title, unique ID prefix, or "parent"/"main" (for subagents briefing their parent/primary narrator).',
			),
		questions: z
			.array(z.string().trim().min(1).max(CONTEXT_BRIEF_MAX_QUESTION_CHARS))
			.max(CONTEXT_BRIEF_MAX_QUESTIONS)
			.optional()
			.describe(
				"Questions to answer from the target's persisted context, in order. Omit or pass an empty array for a focused status brief.",
			),
		mode: z
			.enum(["auto", "primary_cached", "summary_model"])
			.optional()
			.describe(
				'Optional execution mode: "auto" (default: reuse target primary model cache with automatic summary-model fallback), "primary_cached", or "summary_model".',
			),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		const raw = args as {
			id?: string;
			questions?: string[];
			mode?: "auto" | "primary_cached" | "summary_model";
		};
		const id = raw.id?.trim();
		if (!id) return { output: "ContextBrief error: id is required.", isError: true };

		const questions = (raw.questions ?? []).map((question) => question.trim()).filter(Boolean);
		if (questions.length > CONTEXT_BRIEF_MAX_QUESTIONS) {
			return {
				output: `ContextBrief error: at most ${CONTEXT_BRIEF_MAX_QUESTIONS} questions are allowed.`,
				isError: true,
			};
		}
		if (questions.some((question) => question.length > CONTEXT_BRIEF_MAX_QUESTION_CHARS)) {
			return {
				output: `ContextBrief error: each question must be at most ${CONTEXT_BRIEF_MAX_QUESTION_CHARS} characters.`,
				isError: true,
			};
		}
		const totalQuestionChars = questions.reduce((sum, question) => sum + question.length, 0);
		if (totalQuestionChars > CONTEXT_BRIEF_MAX_TOTAL_QUESTION_CHARS) {
			return {
				output: `ContextBrief error: questions may contain at most ${CONTEXT_BRIEF_MAX_TOTAL_QUESTION_CHARS} characters in total.`,
				isError: true,
			};
		}

		try {
			const { resolveContextBriefTarget } = await import("@server/services/agent-communication");
			const target = await resolveContextBriefTarget({
				callerNarratorId: ctx.narratorId,
				id,
			});
			const { agentLabelFromNarrator } = await import("@server/services/subagent-label");
			const targetLabel =
				target.title?.trim() ||
				agentLabelFromNarrator(target, ctx.parentNarratorId ?? ctx.narratorId);
			const { contextAskService } = await import("@server/services/context-ask-service");
			const started = await contextAskService.startAsync({
				callerNarratorId: ctx.narratorId,
				target: { id: target.id, title: target.title, status: target.status },
				targetLabel,
				questions,
				locale: ctx.locale,
				userId: ctx.userId,
				toolUseId: ctx.currentToolUseId,
				mode: raw.mode,
			});
			const isZh = ctx.locale === "zh-CN";
			const output = isZh
				? `已启动对 ${targetLabel} 的 ContextBrief 后台简报任务（任务 ${JSON.stringify(started.alias)}）。你可以继续无依赖的工作，或结束本轮等待收件箱结果。如需取消，可调用 Stop({ type: "bash", id: ${JSON.stringify(started.alias)} })。`
				: `ContextBrief started for ${targetLabel} (task ${JSON.stringify(started.alias)}). End your turn or continue independent work. Results arrive in the mailbox. Stop({ type: "bash", id: ${JSON.stringify(started.alias)} }) cancels it.`;
			return {
				output,
				title: `ContextBrief: ${targetLabel}`,
				metadata: {
					kind: "context_brief",
					status: started.status,
					taskId: started.taskId,
					taskAlias: started.alias,
					target: started.target,
					questions: started.questions,
				},
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { output: `ContextBrief error: ${message}`, isError: true };
		}
	},
};

/** Backward-compatible alias for tests and internal imports referencing the previous tool name. */
export const contextAskTool: ToolDefinition = contextBriefTool;
