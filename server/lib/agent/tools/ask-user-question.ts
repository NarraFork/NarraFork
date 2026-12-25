import { readQuery } from "@server/db/worker-read";
import {
	assertRuntimeCanAskQuestion,
	runtimePolicyForContext,
} from "@server/services/agent-runtime/policy";
import { coerceAskQuestions } from "@server/services/ask-user-question-coerce";
import type { AsyncQuestionDefinition } from "@server/services/narrator-question-service";
import { z } from "zod/v4";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";

const nonEmptyText = z.string().trim().min(1);
const questionPrompt =
	"The FULL question text, including essential constraints. Keep simple questions short; put background in context.";
const optionExplanation = "Explain the impact of this choice only if the header is not enough.";

/** Read the `withdraw` list off a raw tool input, ignoring malformed entries. */
export function readWithdrawIds(input: unknown): string[] {
	if (!input || typeof input !== "object") return [];
	const raw = (input as Record<string, unknown>).withdraw;
	if (!Array.isArray(raw)) return [];
	return raw.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
}

/** True when the model asked for asynchronous (non-blocking) submission. */
export function isAsyncAskRequest(input: unknown): boolean {
	if (!input || typeof input !== "object") return false;
	return (input as Record<string, unknown>).async === true;
}

/**
 * True when this call only withdraws questions and asks nothing new.
 *
 * Shared with the permission gate on purpose: the gate validates AskUserQuestion input
 * before prompting, and a withdraw-only call legitimately carries no `questions`. Two
 * independent copies of this rule would eventually disagree, and the failure mode is
 * the worst kind — the gate rejecting a call the tool would have handled fine.
 */
export function isWithdrawOnlyAskRequest(input: unknown): boolean {
	if (!input || typeof input !== "object") return false;
	const questions = (input as Record<string, unknown>).questions;
	const hasQuestions = Array.isArray(questions) && questions.length > 0;
	return !hasQuestions && readWithdrawIds(input).length > 0;
}

/** Why `async: true` is refused in an outline session. */
export const ASYNC_IN_OUTLINE_SESSION =
	"AskUserQuestion with async: true is not available in this session. To ask without stopping, use Ask: it records the question under your task (with your recommendation) and the answer comes back as a message. AskUserQuestion without async still asks and waits for the answer.";

/** A root session whose tasks are outline tasks (`task_backend` outline): it has `Ask`. */
async function isOutlineRootSession(narratorId: string): Promise<boolean> {
	try {
		const { isOutlineEnabled } = await import("@server/services/outline/feature");
		if (!isOutlineEnabled()) return false;
		const { readNarratorTaskBackend } = await import("@server/services/outline/access-reads");
		const row = await readNarratorTaskBackend(narratorId);
		return !!row && !row.subagent && row.backend === "outline";
	} catch {
		return false;
	}
}

export const askUserQuestionTool: ToolDefinition = {
	name: "AskUserQuestion",
	description: `Ask the user one to four questions and wait for the answers. Use it for preferences, unclear requirements and choices that are theirs. An answer is not permission for a protected action.

- header is a short title; the full question goes in description; background goes in context. There are no other text fields (no question, label or content).
- Give 2 to 4 options, or none for free text. "Other" is always added. Put the option you recommend first and end its header with "(Recommended)".
- Explain effects and trade-offs only when the headers are not enough. Use preview (markdown, single-select only) when the user has to compare mockups, code or diagrams.
- In plan mode, clarify before the plan is final. To get the plan approved use ExitPlanMode; the user cannot see the plan before that.

async: true asks without waiting: you get an id, carry on with a sensible default, and the answer arrives later as a message. Use it only when the answer would refine the work, not decide your next step. It needs context: the background and what you will do meanwhile. Do not ask the same question again; if you cannot go on, end the turn. Withdraw questions that no longer matter with withdraw. If you have the Ask tool, async is refused: use Ask instead.`,
	rawJsonSchema: {
		type: "object",
		properties: {
			questions: {
				description: "1 to 4 questions",
				minItems: 1,
				maxItems: 4,
				type: "array",
				items: {
					type: "object",
					properties: {
						header: {
							description: "Short title, 1 to 8 words",
							type: "string",
							minLength: 1,
						},
						description: {
							description: "The full question",
							type: "string",
						},
						options: {
							description: "2 to 4 distinct choices, or an empty array for free text",
							minItems: 0,
							maxItems: 4,
							type: "array",
							items: {
								type: "object",
								properties: {
									header: {
										description: "Choice, 1 to 5 words",
										type: "string",
										minLength: 1,
									},
									description: {
										description: "Effect of this choice, when the header is not enough",
										type: "string",
									},
									preview: {
										description: "Markdown shown beside the options",
										type: "string",
									},
								},
								required: ["header"],
								additionalProperties: false,
							},
						},
						multiSelect: {
							description: "Allow several answers",
							default: false,
							type: "boolean",
						},
					},
					required: ["header", "options"],
					additionalProperties: false,
				},
			},
			context: {
				type: "string",
				description: "Background; required with async, up to 2 KiB",
			},
			async: {
				description: "Ask without waiting",
				default: false,
				type: "boolean",
			},
			withdraw: {
				description:
					"Ids of your async questions that no longer need an answer; can be sent without questions",
				type: "array",
				items: { type: "string" },
			},
		},
		// `questions` stays required in the ADVERTISED schema: asking is what this tool
		// is for. A withdraw-only call is a maintenance action the description explains,
		// and the Zod schema below accepts it.
		required: ["questions"],
		additionalProperties: false,
	},
	parameters: z
		.object({
			questions: z
				.array(
					z.object({
						header: nonEmptyText,
						description: z.string().optional(),
						options: z.array(
							z.object({
								header: nonEmptyText,
								description: z.string().optional(),
								preview: z.string().optional(),
							}),
						),
						multiSelect: z.boolean().optional(),
					}),
				)
				// Optional (not `.min(1)`) so a withdraw-only maintenance call validates. A
				// call with neither questions nor withdraw ids is rejected by the refinement
				// below rather than silently doing nothing.
				.optional(),
			context: z.string().optional(),
			async: z.boolean().optional(),
			withdraw: z.array(z.string()).optional(),
		})
		.refine(
			(value) => (value.questions?.length ?? 0) > 0 || (value.withdraw?.length ?? 0) > 0,
			"Provide at least one question, or withdraw ids",
		),

	async execute(args, ctx): Promise<ToolResult> {
		const input = args as Record<string, unknown>;
		try {
			assertRuntimeCanAskQuestion(runtimePolicyForContext(ctx));
			const { assertNarratorCanAskQuestion } =
				await import("@server/services/narrator-question-service");
			await assertNarratorCanAskQuestion(ctx.narratorId);
		} catch (error) {
			return {
				output: `AskUserQuestion error: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
		const answers = input.answers as Record<string, string | string[]> | undefined;

		// Withdrawals run first and independently of the mode: a call may withdraw stale
		// questions while asking new ones, and the withdrawal should take effect even if
		// the new question turns out to be unrecordable.
		const withdrawnNote = await applyWithdrawals(input, ctx);

		// A call carrying answers is the SYNCHRONOUS path completing: the permission gate
		// merged the user's answers into the input and the tool now reports them to the
		// model. This is also how an async question's answers reach the model if the row
		// is ever replayed, so it must stay ahead of the async branch.
		if (answers && Object.keys(answers).length > 0) {
			const lines: string[] = ["User answered:"];
			for (const [key, value] of Object.entries(answers)) {
				if (Array.isArray(value)) {
					lines.push(`- ${key}: ${value.join(", ")}`);
				} else {
					lines.push(`- ${key}: ${value}`);
				}
			}
			return { output: joinSections(withdrawnNote, lines.join("\n")) };
		}

		const questions = Array.isArray(input.questions) ? input.questions : [];

		if (isAsyncAskRequest(input) && questions.length > 0) {
			// Outline sessions ask without blocking through `Ask` (owner decision Q5, outline P2 PR 7):
			// the question goes under its task, and its answer is the person's confirmation.
			if (await isOutlineRootSession(ctx.narratorId)) {
				return {
					output: joinSections(withdrawnNote, ASYNC_IN_OUTLINE_SESSION),
					isError: true,
				};
			}
			try {
				return { output: joinSections(withdrawnNote, await submitAsyncQuestions(input, ctx)) };
			} catch (error) {
				return {
					output: joinSections(
						withdrawnNote,
						`Failed to submit asynchronously: ${error instanceof Error ? error.message : String(error)}`,
					),
					isError: true,
				};
			}
		}

		if (questions.length === 0) {
			// Withdraw-only call: the withdrawal note IS the result.
			return { output: withdrawnNote || "No questions were provided." };
		}

		return { output: joinSections(withdrawnNote, "No answers were provided by the user.") };
	},
};

/** Join non-empty sections with a blank line. */
function joinSections(...sections: (string | null | undefined)[]): string {
	return sections
		.map((s) => s?.trim())
		.filter((s): s is string => !!s)
		.join("\n\n");
}

/**
 * Apply a call's `withdraw` list, returning a note for the model (or "" for none).
 *
 * Never throws: a failed withdrawal leaves a stale entry in the user's inbox, which is
 * a cosmetic problem, while failing the tool call would lose the questions the same
 * call may be asking.
 */
async function applyWithdrawals(input: Record<string, unknown>, ctx: ToolContext): Promise<string> {
	const ids = readWithdrawIds(input);
	if (ids.length === 0) return "";
	try {
		const { withdrawAsyncQuestions } = await import("@server/services/narrator-question-service");
		const { withdrawn, skipped } = await withdrawAsyncQuestions(ctx.narratorId, ids);
		const parts: string[] = [];
		if (withdrawn.length > 0) parts.push(`Withdrew ${withdrawn.length} pending question(s).`);
		if (skipped.length > 0) {
			// Named rather than counted: a skipped id is either already decided or not
			// this narrator's, and the model can only tell which if it knows which id.
			parts.push(
				`Could not withdraw ${skipped.length} id(s) (already answered, dismissed, or not yours): ${skipped.join(", ")}.`,
			);
		}
		return parts.join(" ");
	} catch (err) {
		return `Failed to withdraw questions: ${err instanceof Error ? err.message : String(err)}`;
	}
}

/**
 * Record an asynchronous question and tell the model how to behave meanwhile.
 *
 * The acknowledgement is the whole contract with the model, so it states all three
 * things it must do: continue with a default, expect a later message, and not re-ask.
 * Without the last one an agent tends to re-submit the same question a few tool calls
 * later, which is how an inbox becomes unusable.
 */
async function submitAsyncQuestions(
	input: Record<string, unknown>,
	ctx: ToolContext,
): Promise<string> {
	const toolUseId = ctx.currentToolUseId;
	if (!toolUseId) {
		// No tool_use id → no way to anchor the row idempotently. Fall back to the
		// blocking semantics' message rather than recording something unrecoverable.
		return "Could not submit asynchronously (no tool call identity available). Ask again without `async` if you need an answer.";
	}

	try {
		if (ctx.toolCallBinding) {
			const { narratorPersistence } = await import("@server/services/narrator-persistence");
			await narratorPersistence.validateToolCallBinding(
				ctx.narratorId,
				toolUseId,
				ctx.toolCallBinding,
			);
		}
		const [{ db }, { narratorToolCalls }, service, { and, eq }] = await Promise.all([
			import("@server/db"),
			import("@server/db/schema"),
			import("@server/services/narrator-question-service"),
			import("drizzle-orm"),
		]);

		// The DB row id is the idempotency anchor and the tool only knows its tool_use
		// id, so resolve one from the other — the same lookup `exit-plan-reflection`
		// does for its own persistence.
		const call = await readQuery(
			db.query.narratorToolCalls.findFirst({
				where: and(
					eq(narratorToolCalls.narratorId, ctx.narratorId),
					eq(narratorToolCalls.toolUseId, toolUseId),
					eq(narratorToolCalls.toolName, "AskUserQuestion"),
					...(ctx.toolCallBinding
						? [
								eq(narratorToolCalls.id, ctx.toolCallBinding.toolCallId),
								eq(narratorToolCalls.executionAttempt, ctx.toolCallBinding.attempt),
							]
						: []),
				),
				columns: { id: true, inputJson: true, permissionDecidedBy: true },
			}),
			{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 30_000, signal: ctx.signal },
		);
		if (!call) {
			return "Could not submit asynchronously (tool call not found). Ask again without `async` if you need an answer.";
		}

		const persistedInput =
			call.inputJson && typeof call.inputJson === "object"
				? (call.inputJson as Record<string, unknown>)
				: {};
		// This exemption is a permission-component decision, never a model-owned flag.
		const deferredByUser =
			input.deferredByUser === true &&
			call.permissionDecidedBy === "user" &&
			persistedInput.deferredByUser === true &&
			persistedInput.async === true;
		const { record } = await service.createAsyncQuestion({
			narratorId: ctx.narratorId,
			toolCallId: call.id,
			toolUseId,
			// Normalize before persisting so the inbox and answer path share one shape
			// even when a provider still sends legacy field names.
			questions: coerceAskQuestions(input.questions) as AsyncQuestionDefinition[],
			context: typeof input.context === "string" ? input.context : null,
			// ToolContext.userId is server-owned; the answerer's identity must never replace it.
			executionPrincipal: {
				version: 1,
				userId: ctx.userId ?? null,
				...(ctx.scheduledTaskId ? { scheduledTaskId: ctx.scheduledTaskId } : {}),
				...(ctx.crossRecallRestricted ? { crossRecallRestricted: true } : {}),
			},
			// `deferredByUser` is set by the permission gate when the user pressed "answer
			// later" on a BLOCKING prompt. Recording that distinction matters for reading
			// the history back: the agent did not choose to defer, the user did.
			origin: deferredByUser ? "user_deferred" : "agent_async",
		});

		const openCount = await service.countOpenAsyncQuestions(ctx.narratorId);
		const deferred = record.origin === "user_deferred";
		const lines = deferred
			? [
					// The agent asked a BLOCKING question and the user chose to answer later. It
					// must not read this as its own request having failed, and it must not
					// re-ask — which is what an agent does when it only learns "no answer".
					`The user chose to answer this question later (id: ${record.id}). They accepted the question; they have not declined it.`,
					"Continue with a sensible default for now. Their answer will arrive as a message in this conversation; adjust your work then.",
					`If the answer blocks your next step, end the turn. Use Question({ action: "get", id: "${record.id}" }) to inspect it; the answer will notify automatically.`,
				]
			: [
					`Question submitted asynchronously (id: ${record.id}). Continue working with a sensible default — do NOT wait and do NOT ask this again.`,
					"The user's answer will arrive as a message in this conversation; adjust your work then.",
					`If the answer later decides your next step, end the turn. Question({ action: "get", id: "${record.id}" }) recovers its context; the answer notifies automatically.`,
					`If it stops mattering, withdraw it: AskUserQuestion({ withdraw: ["${record.id}"] }).`,
				];
		if (openCount >= service.ASYNC_QUESTION_SOFT_LIMIT) {
			lines.push(
				`Note: ${openCount} questions are now waiting for this session. Decide remaining small points yourself, or ask synchronously when you genuinely need an answer.`,
			);
		}
		return lines.join("\n");
	} catch (err) {
		throw new Error(
			`${err instanceof Error ? err.message : String(err)}. Ask again without \`async\` if you need an answer.`,
		);
	}
}
