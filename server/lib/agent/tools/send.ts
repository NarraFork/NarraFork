import { cleanAssistantText } from "@shared/citations";
import { givenSendText } from "@shared/communication-tool";
import { SUBAGENT_NOTICE_MAX_LENGTH } from "@shared/notification-center";
import { z } from "zod/v4";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";

const USER_TARGET_DESCRIPTION = `Username of one person. Bots: their chat (Markdown, 32,000 characters). Subagents: a one-way notification (${SUBAGENT_NOTICE_MAX_LENGTH} characters) to someone who can read this session. Not for ordinary primary sessions, and not with agent targets.`;

const INTERRUPT_DESCRIPTION = "Interrupt a running child for an urgent correction";

const SHOW_TO_USER_DESCRIPTION =
	"Set for a finding, conclusion, decision or blocker the person watching should read in full";

const TASK_DESCRIPTION = "Work to assign";
const RESOLVE_DESCRIPTION = "ID of the message that gave you the task";

const MODEL_DESCRIPTION = 'Direct child only: switch its model ("parent" follows you)';

function buildRawJsonSchema(): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		id: {
			description: 'Session ID or alias; "parent" is your delegator',
			type: "string",
		},
		ids: {
			description: "Several IDs or aliases",
			type: "array",
			items: { type: "string" },
		},
		name: {
			description: "Title, handle or unique ID prefix",
			type: "string",
		},
		names: {
			description: "Several titles or handles",
			type: "array",
			items: { type: "string" },
		},
		task: { description: TASK_DESCRIPTION, type: "string" },
		resolve: { description: RESOLVE_DESCRIPTION, type: "string" },
		message: { description: "Text to send", type: "string" },
		show_to_user: { description: SHOW_TO_USER_DESCRIPTION, type: "boolean" },
		doInterrupt: {
			description: INTERRUPT_DESCRIPTION,
			type: "boolean",
		},
	};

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
	description: `Send a message to other sessions: your parent, children, siblings or connected peers. It is queued, wakes a stopped subagent, and never waits for a reply.

- task assigns work. resolve sends the one completion receipt for a task you were given.
- Send what the recipient must act on: results, new facts, changed requirements. Not progress checks or acknowledgements.
- show_to_user: true shows a finding or decision in full to the person watching.
- To read a session's context without messaging it, use ContextBrief.
- Up to 256 KiB per message.`,
	parameters: z.object({
		id: z.string().optional(),
		ids: z.array(z.string()).optional(),
		name: z.string().optional(),
		names: z.array(z.string()).optional(),
		message: z.string().optional(),
		task: z.string().optional(),
		resolve: z.string().optional(),
		show_to_user: z.boolean().optional(),
		user: z.string().optional(),
		doInterrupt: z.boolean().optional(),
		resume: z.boolean().optional(),
		model: z.string().optional(),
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
					// A scheduled task is not a session: a plain chip, as for a person below.
					targets: result.scheduledTask
						? [{ label: result.scheduledTask, status: "sent" }]
						: result.targets,
					targetCount: result.scheduledTask ? 1 : (targetCount ?? result.targets.length),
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
