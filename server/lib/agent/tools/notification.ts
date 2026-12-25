import {
	listNotificationChannels,
	NotificationSendForbiddenError,
	sendUserNotification,
} from "@server/services/notification-service";
import { z } from "zod/v4";
import type { ToolDefinition } from "../types";

const targetFields = {
	user_id: z
		.string()
		.min(1)
		.max(128)
		.refine((value) => value.trim().length > 0)
		.optional(),
	username: z
		.string()
		.min(1)
		.max(128)
		.refine((value) => value.trim().length > 0)
		.optional(),
};
const targetIsExclusive = (value: { user_id?: string; username?: string }) =>
	(value.user_id !== undefined) !== (value.username !== undefined);

export const notificationParameters = z
	.discriminatedUnion("action", [
		z.object({ action: z.literal("list_channels"), ...targetFields }).strict(),
		z
			.object({
				action: z.literal("send"),
				...targetFields,
				title: z
					.string()
					.min(1)
					.max(120)
					.refine((value) => value.trim().length > 0),
				message: z
					.string()
					.min(1)
					.max(4000)
					.refine((value) => value.trim().length > 0),
				channels: z
					.array(z.enum(["dingtalk", "feishu"]))
					.min(1)
					.max(2)
					.optional(),
			})
			.strict(),
	])
	.refine(targetIsExclusive, { message: "Specify exactly one of user_id or username" });

export const notificationTool: ToolDefinition = {
	name: "Notification",
	description:
		"Send a DingTalk or Feishu notification to one user (send), or check which channels work for them (list_channels). Name exactly one user, by user_id or username; users cannot be searched or listed. Explicit sends ignore the automatic done/waiting switches. Check the result of each channel: partial_failure is not complete success, and nothing is retried or redirected.",
	parameters: notificationParameters,
	// Providers require an object root; the runtime discriminated union retains strict action validation.
	rawJsonSchema: {
		type: "object",
		properties: {
			action: {
				type: "string",
				enum: ["list_channels", "send"],
			},
			user_id: {
				type: "string",
				minLength: 1,
				maxLength: 128,
			},
			username: {
				type: "string",
				minLength: 1,
				maxLength: 128,
				description: "Exact and case-sensitive",
			},
			title: {
				type: "string",
				minLength: 1,
				maxLength: 120,
				description: "send: required",
			},
			message: {
				type: "string",
				minLength: 1,
				maxLength: 4000,
				description: "send: required",
			},
			channels: {
				type: "array",
				minItems: 1,
				maxItems: 2,
				items: { type: "string", enum: ["dingtalk", "feishu"] },
				description: "send: only these. Default: all that work",
			},
		},
		required: ["action"],
		additionalProperties: false,
	},
	async execute(args, ctx) {
		const parsed = notificationParameters.safeParse(args);
		if (!parsed.success)
			return {
				output: "Invalid Notification input. Specify one exact user and valid action fields.",
				isError: true,
			};
		try {
			const input = parsed.data;
			if (input.action === "list_channels") {
				return { output: JSON.stringify(await listNotificationChannels(input)) };
			}
			const result = await sendUserNotification(input, {
				narratorId: ctx.narratorId,
				signal: ctx.signal,
			});
			return { output: JSON.stringify(result), isError: result.status !== "success" };
		} catch (error) {
			if (error instanceof NotificationSendForbiddenError) {
				return { output: error.message, isError: true };
			}
			// Database/network error strings can include queries, secrets or webhook URLs.
			return {
				output: "Notification operation failed or the exact user does not exist.",
				isError: true,
			};
		}
	},
};
