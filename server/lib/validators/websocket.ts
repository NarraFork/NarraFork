import { MAX_CATCH_UP_CHILD_ANCHORS } from "@shared/narrator-catch-up";
import {
	MAX_REASONING_TRANSLATION_ID_LENGTH,
	MAX_REASONING_TRANSLATION_VISIBLE_TARGETS,
} from "@shared/reasoning-translation";
import { RECENT_TABS_WS_BATCH_SIZE } from "@shared/recent-tabs";
import { z } from "zod";
import { rejectUnsupportedTerminalResourceSelector } from "./terminals";

const catchUpCursorSchema = z
	.object({
		parentLastMessageId: z.string().min(1).optional(),
		childAnchors: z
			.array(
				z
					.object({
						parentToolUseId: z.string().min(1),
						narratorId: z.string().min(1).optional(),
						lastMessageId: z.string().min(1).optional(),
					})
					.strict(),
			)
			.max(MAX_CATCH_UP_CHILD_ANCHORS)
			.optional(),
	})
	.strict();

const reasoningId = z.string().min(1).max(MAX_REASONING_TRANSLATION_ID_LENGTH);

// Narrator client → server
export const narratorWsMessageSchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("communication_subscribe"),
		subscriptionId: z.string().min(1).max(128),
		scope: z.discriminatedUnion("kind", [
			z.strictObject({
				kind: z.literal("narrator"),
				narratorId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
			}),
			z.strictObject({
				kind: z.literal("team"),
				projectId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
				teamId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
			}),
		]),
	}),
	z.strictObject({
		type: z.literal("communication_unsubscribe"),
		subscriptionId: z.string().min(1).max(128),
	}),
	z.strictObject({
		type: z.literal("reasoning_translation_visibility"),
		narratorId: reasoningId,
		visibilityId: reasoningId,
		targets: z
			.array(
				z.strictObject({
					ownerNarratorId: reasoningId,
					messageId: reasoningId,
					blockId: reasoningId,
					blockRevision: z.int().min(0),
					elementId: reasoningId,
				}),
			)
			.max(MAX_REASONING_TRANSLATION_VISIBLE_TARGETS),
	}),
	z
		.object({
			type: z.literal("editor_file_subscribe"),
			subscriptionId: z.string().min(1).max(128),
			narratorId: z.string().min(1).max(128),
			docId: z.string().uuid(),
		})
		.strict(),
	z
		.object({
			type: z.literal("editor_file_unsubscribe"),
			subscriptionId: z.string().min(1).max(128),
		})
		.strict(),
	z
		.object({
			type: z.literal("outline_page_subscribe"),
			subscriptionId: z.string().min(1).max(128),
			pageId: z.string().min(1).max(128),
		})
		.strict(),
	z
		.object({
			type: z.literal("outline_page_unsubscribe"),
			subscriptionId: z.string().min(1).max(128),
		})
		.strict(),
	z
		.object({
			type: z.literal("git_workspace_subscribe"),
			subscriptionId: z.string().min(1).max(128),
			narratorId: z.string().min(1).max(128).optional(),
			workspaceKey: z.string().min(1).max(128).optional(),
			view: z.enum(["summary", "details"]).optional(),
		})
		.strict(),
	z
		.object({
			type: z.enum(["git_workspace_unsubscribe", "git_workspace_refresh"]),
			subscriptionId: z.string().min(1).max(128),
		})
		.strict(),
	z.strictObject({
		type: z.literal("round_previews_request"),
		narratorId: z.string().min(1).max(128),
		requestId: z.string().min(1).max(128),
		// `toSeq < fromSeq` 由处理函数回空结果，不在这里拒（判别联合里不挂 refine）。
		fromSeq: z.int().min(0),
		toSeq: z.int().min(0),
	}),
	z.object({ type: z.literal("pong") }),
	z
		.object({
			type: z.literal("subscribe"),
			narratorIds: z.array(z.string().min(1)).max(RECENT_TABS_WS_BATCH_SIZE),
			catchUpCursor: catchUpCursorSchema.optional(),
			kind: z.enum(["list", "panel", "messages", "activity"]).optional(),
			requestId: z.string().min(1).optional(),
			downgrade: z.boolean().optional(),
			// Client's last-known messageVersion for this narrator. When it matches
			// the server version, the subscribe short-circuits to sync_ok instead of
			// running a full catch-up query (see narrator-ws.ts subscribe handler).
			version: z.number().int().min(0).optional(),
			// Ignored: every subscription gets the block-keyed message protocol
			// (docs/BLOCK_STORAGE-DESIGN.md §8.2). Clients loaded before P3d still send it.
			protocol: z.union([z.literal(1), z.literal(2)]).optional(),
		})
		.strict(),
	z.object({
		type: z.literal("unsubscribe"),
		narratorIds: z.array(z.string().min(1)).max(RECENT_TABS_WS_BATCH_SIZE),
	}),
	z.object({
		type: z.literal("permission_decision"),
		requestId: z.string().min(1),
		decision: z.enum(["allow", "deny"]),
		message: z.string().optional(),
		answers: z.record(z.string(), z.string()).optional(),
		feedbackText: z.string().optional(),
		compactAfter: z.boolean().optional(),
		updatedPlan: z.string().optional(),
	}),
	z.object({
		type: z.literal("buffer_message"),
		narratorId: z.string().min(1),
		text: z.string().min(1).max(100_000),
	}),
	z.object({
		type: z.literal("cancel_buffer"),
		narratorId: z.string().min(1),
	}),
	z.object({
		type: z.literal("update_buffer"),
		narratorId: z.string().min(1),
		messageId: z.string().min(1),
		text: z.string().min(1).max(100_000),
	}),
	z.object({
		type: z.literal("remove_buffer"),
		narratorId: z.string().min(1),
		messageId: z.string().min(1),
	}),
	z.object({
		type: z.literal("presence_join"),
		narratorId: z.string().min(1),
	}),
	z.object({
		type: z.literal("presence_leave"),
		narratorId: z.string().min(1),
	}),
	// Chat room subscriptions ride the narrator socket (see narrator-ws.ts). The
	// batch cap mirrors the per-connection subscription ceiling enforced there.
	z.object({
		type: z.literal("chat_subscribe"),
		roomIds: z.array(z.string().min(1)).max(50),
		requestId: z.string().min(1).max(128).optional(),
	}),
	z.object({
		type: z.literal("chat_unsubscribe"),
		roomIds: z.array(z.string().min(1)).max(50),
	}),
	z.object({ type: z.literal("subscribe_stats") }),
	z.object({ type: z.literal("unsubscribe_stats") }),
	z
		.object({
			type: z.literal("sync_check"),
			narratorId: z.string().min(1),
			version: z.number().int().min(0),
			catchUpCursor: catchUpCursorSchema.optional(),
			kind: z.enum(["messages"]).optional(),
			requestId: z.string().min(1).optional(),
		})
		.strict(),
	z.object({
		type: z.literal("update_timeout"),
		narratorId: z.string().min(1),
		toolUseId: z.string().min(1),
		timeoutMs: z.number().int().min(1000).max(86_400_000),
	}),
]);

// Terminal client → server
export const terminalWsMessageSchema = z.preprocess(
	(input, ctx) => {
		if (input && typeof input === "object" && "type" in input && input.type === "create") {
			return rejectUnsupportedTerminalResourceSelector(input, ctx);
		}
		return input;
	},
	z.discriminatedUnion("type", [
		z.object({ type: z.literal("pong") }),
		z.object({
			type: z.literal("subscribe"),
			terminalIds: z.array(z.string().min(1)),
		}),
		z.object({
			type: z.literal("unsubscribe"),
			terminalIds: z.array(z.string().min(1)),
		}),
		z.object({
			type: z.literal("input"),
			terminalId: z.string().min(1),
			data: z.string(),
		}),
		z.object({
			type: z.literal("resize"),
			terminalId: z.string().min(1),
			cols: z.number().int().min(10).max(500),
			rows: z.number().int().min(2).max(200),
		}),
		z.object({
			type: z.literal("create"),
			requestId: z.string().min(1),
			narratorId: z.string().min(1).optional(),
			deviceId: z.string().min(1).optional(),
			name: z.string().max(100).optional(),
			cols: z.number().int().min(10).max(500).optional(),
			rows: z.number().int().min(2).max(200).optional(),
		}),
		z.object({
			type: z.literal("kill"),
			terminalId: z.string().min(1),
		}),
		z.object({
			type: z.literal("rename"),
			terminalId: z.string().min(1),
			name: z.string().min(1).max(100),
		}),
	]),
);
