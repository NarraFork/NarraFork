import { z } from "zod/v4";
import type { ToolDefinition, ToolResult } from "../types";

const CONTEXT_BRIEF_MAX_QUESTIONS = 8;
const CONTEXT_BRIEF_MAX_QUESTION_CHARS = 2_000;
const CONTEXT_BRIEF_MAX_TOTAL_QUESTION_CHARS = 8_000;

export const contextBriefTool: ToolDefinition = {
	name: "ContextBrief",
	description:
		'Ask what another session already knows, without messaging it. A summary is made from its saved context; the session is not woken, interrupted or changed. You can ask your child subagents, your parent ("parent" or "main"), siblings in the same team and your own helpers. It runs in the background and the brief arrives in your mailbox, so end your turn or do other work; do not poll. To tell a session something, use Send.',
	parameters: z.object({
		id: z
			.string()
			.trim()
			.min(1)
			.max(256)
			.describe('Session id or unique prefix, alias, title, "parent" or "main"'),
		questions: z
			.array(z.string().trim().min(1).max(CONTEXT_BRIEF_MAX_QUESTION_CHARS))
			.max(CONTEXT_BRIEF_MAX_QUESTIONS)
			.optional()
			.describe("Answered in order. Omit for a status brief"),
		mode: z
			.enum(["auto", "primary_cached", "summary_model"])
			.optional()
			.describe(
				"Default auto: the session's own model when its prompt cache can be reused, else the summary model",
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
