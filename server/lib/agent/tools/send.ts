import { cleanAssistantText } from "@shared/citations";
import { givenSendText } from "@shared/communication-tool";
import { SUBAGENT_NOTICE_MAX_LENGTH } from "@shared/notification-center";
import { z } from "zod/v4";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";

const USER_TARGET_DESCRIPTION =
	"Username of one person. Bots post to the person's bot chat (Markdown, up to 32,000 characters). " +
	`Subagents send a one-way in-app notification (plain text, up to ${SUBAGENT_NOTICE_MAX_LENGTH} characters) only to someone who can read this session. ` +
	"Ordinary primary sessions cannot send to users. Do not combine with agent targets, task, resolve, doInterrupt, resume or model.";

const INTERRUPT_DESCRIPTION =
	"Interrupt an active child subagent after queuing the message. Use only for an urgent correction that requires stopping current work, never for status polling.";

const SHOW_TO_USER_DESCRIPTION =
	"Agent messages only. The person watching this session skims it in an overview where an " +
	"agent message collapses to one line. Set true when they would want to read this message " +
	"in full without opening it: a finding, a conclusion, a decision, a blocker, or a hand-off " +
	"of results. Leave it unset for routine coordination such as assigning or adjusting work. " +
	"It changes only how the message is displayed: every message stays expandable, and " +
	"delivery, permissions and the text the recipient reads are the same either way. " +
	"Ignored for Send({ user }), which is addressed to the person directly.";

const TASK_DESCRIPTION =
	"Task to assign to the recipient. Its original receiving message ID is the task ID. An assignment is not a repeat-until-done instruction.";
const RESOLVE_DESCRIPTION =
	"Original receiving message ID of your assigned task. Send a single completion receipt to its original sender; retries never create another receipt.";

const RESUME_DESCRIPTION =
	"Legacy explicit restart request for a direct child. A new ordinary message already wakes an idle or stopped subagent.";
const MODEL_DESCRIPTION =
	'Direct child subagents only: switch the model with a newly accepted message ("parent" follows the delegator).';

function buildRawJsonSchema(): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		id: {
			description:
				'Target session ID or unambiguous alias. Subagents may use "parent" for their currently reachable delegator.',
			type: "string",
		},
		ids: {
			description:
				"Target session IDs or unambiguous aliases. May mix reachable parent/main, group members and exact peers for ordinary messages.",
			type: "array",
			items: { type: "string" },
		},
		name: {
			description:
				"Target session title, alias, handle, or unique ID prefix. Use a full ID to disambiguate.",
			type: "string",
		},
		names: {
			description:
				"Target session titles, aliases, handles, or unique ID prefixes. Ambiguous names are rejected.",
			type: "array",
			items: { type: "string" },
		},
		task: { description: TASK_DESCRIPTION, type: "string" },
		resolve: { description: RESOLVE_DESCRIPTION, type: "string" },
		message: { description: "Message to send to the target session(s).", type: "string" },
		show_to_user: { description: SHOW_TO_USER_DESCRIPTION, type: "boolean" },
		doInterrupt: {
			description: INTERRUPT_DESCRIPTION,
			type: "boolean",
		},
	};

	properties.resume = { description: RESUME_DESCRIPTION, type: "boolean" };
	properties.model = { description: MODEL_DESCRIPTION, type: "string" };
	properties.user = { description: USER_TARGET_DESCRIPTION, type: "string" };

	return {
		type: "object",
		properties,
		// Provider tool schemas require a plain top-level object. Dispatch enforces
		// the cross-field requirement (message or task) for every provider.
		required: [],
		additionalProperties: false,
	};
}

export const sendTool: ToolDefinition = {
	name: "Send",
	description:
		"Send an ordinary asynchronous message to reachable sessions. You can mix parent and sibling targets, group members and explicitly connected peers. Use a full narrator ID for ambiguous aliases. Connections are not transitive and do not grant control or history access. " +
		"Messages are queued at a safe input boundary; they do not start a second parent loop or guarantee immediate reading. A new direct message wakes an eligible stopped subagent. Duplicate receipts do not wake it again. Each target is accepted independently after whole-call authorization. " +
		"Use task to assign work and resolve to send its one completion receipt. A recipient reports its own results explicitly via Send; do not expect a child's final answer to be forwarded. Send only actionable messages, not progress checks or acknowledgements. Use show_to_user: true to display a finding or decision in full. Use ContextBrief for a read-only, non-blocking context brief about an accessible session's existing context. Send never waits for a reply. Agent messages have a 256 KiB UTF-8 body limit.",
	parameters: z.object({
		id: z
			.string()
			.optional()
			.describe(
				'Target session ID or unambiguous alias. Subagents may use "parent" for their currently reachable delegator.',
			),
		ids: z
			.array(z.string())
			.optional()
			.describe(
				"Target session IDs or unambiguous aliases. May mix reachable parent/main, group members and exact peers for ordinary messages.",
			),
		name: z
			.string()
			.optional()
			.describe(
				"Target session title, alias, handle, or unique ID prefix. Use a full ID to disambiguate.",
			),
		names: z
			.array(z.string())
			.optional()
			.describe(
				"Target session titles, aliases, handles, or unique ID prefixes. Ambiguous names are rejected.",
			),
		message: z.string().optional().describe("Message to send to the target session(s)."),
		task: z.string().optional().describe(TASK_DESCRIPTION),
		resolve: z.string().optional().describe(RESOLVE_DESCRIPTION),
		show_to_user: z.boolean().optional().describe(SHOW_TO_USER_DESCRIPTION),
		user: z.string().optional().describe(USER_TARGET_DESCRIPTION),
		doInterrupt: z.boolean().optional().describe(INTERRUPT_DESCRIPTION),
		resume: z.boolean().optional().describe(RESUME_DESCRIPTION),
		model: z.string().optional().describe(MODEL_DESCRIPTION),
	}),
	rawJsonSchema: buildRawJsonSchema(),
	async execute(args, ctx): Promise<ToolResult> {
		const raw = args as {
			id?: string;
			ids?: string[];
			name?: string;
			names?: string[];
			message?: string;
			task?: string;
			resolve?: string;
			show_to_user?: boolean;
			user?: string;
			doInterrupt?: boolean;
			resume?: boolean;
			model?: string;
		};
		// Only a given user selects a human recipient.
		if (givenSendText(raw.user)) {
			if (givenSendText(raw.task) || givenSendText(raw.resolve))
				return {
					output:
						"Send error: Nothing was sent: user cannot be combined with task or resolve. " +
						"To write to that person, omit task and resolve and put the text in message. " +
						"To assign or report a task between agents, omit user. Then call Send again.",
					isError: true,
				};
			return sendToUser(raw, ctx);
		}
		const message = raw.message?.trim() ? raw.message : raw.task;
		if (!message?.trim()) {
			return { output: "Error: message is required.", isError: true };
		}
		if (!ctx.currentToolUseId) {
			return { output: "Internal error: missing toolUseId", isError: true };
		}

		const toolUseId = ctx.currentToolUseId;
		let targetCount: number | undefined;
		try {
			const { sendSubagentMessageDetailed } = await import("@server/services/agent-communication");
			const result = await sendSubagentMessageDetailed({
				callerNarratorId: ctx.narratorId,
				id: raw.id,
				ids: raw.ids,
				name: raw.name,
				names: raw.names,
				message,
				task: raw.task,
				resolve: raw.resolve,
				showToUser: raw.show_to_user ?? false,
				doInterrupt: raw.doInterrupt,
				resume: raw.resume,
				model: raw.model,
				toolUseId: ctx.currentToolUseId,
				toolCallBinding: ctx.toolCallBinding,
				signal: ctx.signal,
				locale: ctx.locale,
				userId: ctx.userId ?? null,
				onTargetsResolved: (count) => {
					targetCount = count;
					void import("@server/services/send-delivery-resolution")
						.then(({ broadcastSendDeliveryResolved }) =>
							broadcastSendDeliveryResolved(
								ctx.narratorId,
								toolUseId,
								[],
								ctx.toolCallBinding,
								count,
							),
						)
						.catch(() => {});
				},
				onDeliveryResolved: (target) => {
					// The frontend merges by receipt; avoid O(targets²) cumulative broadcasts.
					const snapshot = [{ ...target }];
					void import("@server/services/send-delivery-resolution")
						.then(({ broadcastSendDeliveryResolved }) =>
							broadcastSendDeliveryResolved(
								ctx.narratorId,
								toolUseId,
								snapshot,
								ctx.toolCallBinding,
								targetCount,
							),
						)
						.catch(() => {});
				},
			});
			return {
				output: result.output,
				metadata: {
					kind: "send",
					// Each entry carries both the real id (for the card's session link)
					// and a readable label (for what the reader actually sees).
					targets: result.targets,
					targetCount: targetCount ?? result.targets.length,
					doInterrupt: raw.doInterrupt ?? false,
				},
			};
		} catch (err) {
			return {
				output: `Send error: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	},
};

/** A direct message to a human never creates an agent delivery receipt or wakes a session. */
async function sendToUser(
	raw: {
		user?: string;
		message?: string;
		id?: string;
		ids?: string[];
		name?: string;
		names?: string[];
		doInterrupt?: boolean;
		resume?: boolean;
		model?: string;
	},
	ctx: ToolContext,
): Promise<ToolResult> {
	if (raw.id || raw.ids?.length || raw.name || raw.names?.length) {
		return { output: "Send error: `user` cannot be combined with agent targets.", isError: true };
	}
	if (raw.resume || raw.model?.trim()) {
		return {
			output: "Send error: `user` cannot be combined with resume or model.",
			isError: true,
		};
	}
	if (raw.doInterrupt) {
		return {
			output: "Send error: a message to a person cannot interrupt.",
			isError: true,
		};
	}
	if (!raw.user?.trim()) return { output: "Error: user is required.", isError: true };
	// Native search's internal citation markers only resolve to links in assistant text,
	// where the provider's annotations carry the URLs; inside a tool argument they are
	// bare noise to the reader.
	const message = cleanAssistantText(raw.message ?? "").text;
	if (!message.trim()) return { output: "Error: message is required.", isError: true };
	try {
		const { sendNarratorMessageToUser } = await import("@server/services/bot-chat");
		const result = await sendNarratorMessageToUser({
			narratorId: ctx.narratorId,
			user: raw.user,
			message,
			toolCallId: ctx.toolCallBinding?.toolCallId,
		});
		return {
			output:
				result.channel === "notification"
					? `Delivered to ${result.username}'s notification center. No reply is expected.`
					: `Delivered to ${result.username}. A reply, if any, arrives as their next message.`,
			metadata: {
				kind: "send",
				// No `id`: a person is not a session, so the card shows a plain chip
				// instead of a link that would open a narrator page.
				targets: [{ label: result.username, status: "sent" }],
				targetCount: 1,
				doInterrupt: false,
			},
		};
	} catch (err) {
		return {
			output: `Send error: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}
}
