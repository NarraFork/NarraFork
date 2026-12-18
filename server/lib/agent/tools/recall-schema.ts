import { z } from "zod/v4";
import {
	RECALL_CONVERSATION_SCOPES,
	RECALL_CONVERSATION_SORTS,
	RECALL_LIMITS,
	RECALL_ORIGINS,
	RECALL_ROLES,
	RECALL_SEARCH_GROUP_BY,
	RECALL_SENDER_KINDS,
	RECALL_TOOL_STATUSES,
} from "../../recall-contract";

const reference = z.string().trim().min(1).max(256);
const query = z.string().trim().min(1).max(RECALL_LIMITS.queryChars);
const strictIso = z.iso.datetime({ precision: 3 });

/** Keep an object at the provider boundary; action-specific errors are checked here too. */
export const recallParameters = z
	.object({
		action: z
			.enum([
				"overview",
				"list_conversations",
				"list_tool_calls",
				"search",
				"read_conversation",
				"read_message",
				"read_tool_call",
			])
			.describe(
				"overview maps participants, tool usage, subagents, and key anchors; list_conversations discovers conversations by scope/title/time; list_tool_calls finds saved tool calls by name/status/path/keyword; search locates messages; read_conversation browses previews; read_message reads original body(s); read_tool_call reads saved tool evidence.",
			),
		title: query
			.optional()
			.describe(
				"list_conversations only. Literal title substring, ASCII case-insensitive; non-ASCII characters match exactly. Omit to match any title.",
			),
		scope: z
			.enum(RECALL_CONVERSATION_SCOPES)
			.optional()
			.describe(
				"list_conversations only. all (default) lists readable primary conversations; project restricts to this conversation's project; subagents lists subagent conversations spawned from this conversation (no all_narrators needed; the same live access checks still apply).",
			),
		conversation_cursor: z
			.union([
				z.object({ createdAt: strictIso, narratorId: reference }).strict(),
				z.object({ activityAt: strictIso, narratorId: reference }).strict(),
			])
			.optional()
			.describe(
				"list_conversations only. Copy the complete nextCursor, retaining scope/sort/title/from/to filters.",
			),
		tool_call_cursor: z
			.object({ createdAt: z.string().trim().min(1).max(64), id: reference })
			.strict()
			.optional()
			.describe(
				"list_tool_calls only. Copy the complete nextCursor, retaining tool_names/tool_statuses/path/query/time filters.",
			),
		search_cursor: z
			.object({ createdAt: z.string().trim().min(1).max(64), id: reference })
			.strict()
			.optional()
			.describe(
				"search only. Copy the complete nextCursor from a prior search with sort newest or oldest. Requires a single query string, one target (narrator_id, this conversation, or all_narrators without narrator_id), and no group_by; cannot combine with narrator_ids.",
			),
		query: z
			.union([query, z.array(query).min(1).max(RECALL_LIMITS.queries)])
			.optional()
			.describe(
				"search or list_tool_calls. For search: plain keywords (words in one string must all match; an array searches alternatives and returns one deduplicated list). For list_tool_calls: a single keyword string matching summary or error message.",
			),
		narrator_id: reference
			.optional()
			.describe(
				"Target conversation for actions other than list_conversations. Defaults to this conversation. Any different ID, including a subagent spawned by this conversation, requires all_narrators:true. Scheduled cross-conversation search/read_tool_call require this ID.",
			),
		narrator_ids: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxNarratorIds)
			.optional()
			.describe(
				"search only. Search a targeted set of conversation IDs (max 20) instead of a single narrator_id or all conversations. Cannot combine with narrator_id. Any ID other than this conversation, subagents included, requires all_narrators:true.",
			),
		all_narrators: z
			.boolean()
			.optional()
			.describe(
				"Explicitly request cross-conversation scope (may require approval). Required to read any other conversation, spawned subagents included, and for list_conversations unless scope:subagents. This flag and all IDs/cursors are not data authorization. Omit for this conversation, including its inherited fork history.",
			),
		sender_kinds: z
			.array(z.enum(RECALL_SENDER_KINDS))
			.min(1)
			.max(RECALL_SENDER_KINDS.length)
			.optional()
			.describe(
				"search/read_conversation only. Semantic speaker filter: human (confirmed human messages), agent (assistant or agent-to-agent messages), or system (system/runtime messages). Prefer this over roles/origins.",
			),
		sender_ids: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxSenderIds)
			.optional()
			.describe(
				"search/read_conversation only. Filter messages by specific human user ID (created_by) or agent narrator ID (author_narrator_id). Use overview to discover participant IDs.",
			),
		roles: z
			.array(z.enum(RECALL_ROLES))
			.min(1)
			.max(RECALL_ROLES.length)
			.optional()
			.describe(
				"search/read_conversation only (advanced). Match stored protocol roles before limiting results. Prefer sender_kinds for semantic speaker filtering.",
			),
		origins: z
			.array(z.enum(RECALL_ORIGINS))
			.min(1)
			.max(RECALL_ORIGINS.length)
			.optional()
			.describe(
				"search/read_conversation only (advanced). Stored authorship: user, assistant, system, or unknown (NULL legacy provenance). user does not include unknown.",
			),
		tool_names: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxToolNames)
			.optional()
			.describe(
				"list_tool_calls/read_conversation only. Filter by tool name(s), e.g. ['Bash','Edit','AskUserQuestion']. On read_conversation, implies include_tool_calls:true and returns only messages that invoked a matching tool.",
			),
		tool_statuses: z
			.array(z.enum(RECALL_TOOL_STATUSES))
			.min(1)
			.max(RECALL_TOOL_STATUSES.length)
			.optional()
			.describe(
				"list_tool_calls only. Filter tool calls by execution status (e.g. ['fail'] to find failed calls).",
			),
		path: reference
			.optional()
			.describe(
				"list_tool_calls only. Substring filter matching resolved_file_path or canonical_file_path.",
			),
		only_with_tools: z
			.boolean()
			.optional()
			.describe(
				"read_conversation only. When true, return only messages that have saved tool calls (implies include_tool_calls:true).",
			),
		group_by: z
			.enum(RECALL_SEARCH_GROUP_BY)
			.optional()
			.describe(
				"search only. none (default) returns a flat hit list; conversation groups hits by conversation (capped per conversation) so one long session does not crowd out others.",
			),
		limit: z
			.number()
			.int()
			.min(1)
			.max(RECALL_LIMITS.maxResults)
			.optional()
			.describe(
				"Maximum items returned, default 20, max 50. For search this is the TOTAL across alternative queries, not per query. For list_conversations/list_tool_calls/read_conversation this is a strict page size.",
			),
		sort: z
			.enum(["relevance", "newest", "oldest", ...RECALL_CONVERSATION_SORTS])
			.optional()
			.describe(
				"search: relevance (default), newest, or oldest. Relevance is top-K only; newest and oldest accept search_cursor to page through every match. list_conversations: recent_activity (default) or created.",
			),
		message_id: reference
			.optional()
			.describe(
				"For read_message (or use message_ids for up to 5); optional anchor for read_conversation (defaults to direction:around). Copy a message ID from Recall results; it must belong to the target conversation's history.",
			),
		message_ids: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxBatchIds)
			.optional()
			.describe(
				"read_message only. Batch read up to 5 message IDs in one call sharing the max_chars budget. Cannot combine with message_id or offset.",
			),
		direction: z
			.enum(["older", "newer", "around"])
			.optional()
			.describe(
				"read_conversation only. older starts at the latest page; newer starts at the earliest page. around requires message_id and cannot use cursor. Output is always chronological. Default around with message_id, otherwise older.",
			),
		cursor: z
			.union([
				z
					.object({
						seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
						messageId: reference,
					})
					.strict(),
				z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
			])
			.optional()
			.describe(
				"read_conversation only. Copy the complete {seq,messageId} object from olderCursor/newerCursor, with direction:older/newer. messageId breaks sequence ties so no messages are skipped. Legacy integer boundaries exclude the whole sequence; prefer returned objects. Do not combine with message_id or around.",
			),
		include_tool_calls: z
			.boolean()
			.optional()
			.describe(
				"read_conversation only, default false. Include saved tool IDs and short summaries when investigating execution or question answers; otherwise omit to keep the transcript quiet.",
			),
		tool_call_id: reference
			.optional()
			.describe(
				"read_tool_call only (or use tool_call_ids for up to 5). Use the toolUseId returned in list_tool_calls, search hits, or conversation tool summaries.",
			),
		tool_call_ids: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxBatchIds)
			.optional()
			.describe(
				"read_tool_call only. Batch read up to 5 toolUseIds in one call sharing the max_chars budget. Cannot combine with tool_call_id or offset.",
			),
		part: z
			.enum(["both", "input", "output"])
			.optional()
			.describe(
				"read_tool_call only, default both. Choose input for saved arguments/questions/answers or output for results. Each field has its own continuation offset.",
			),
		offset: z
			.number()
			.int()
			.min(0)
			.max(Number.MAX_SAFE_INTEGER)
			.optional()
			.describe(
				"read_message/read_tool_call only (single-item reads). Zero-based Unicode code-point offset, default 0. Copy nextOffset from the previous page; it is not a byte or UTF-16 offset.",
			),
		max_chars: z
			.number()
			.int()
			.min(1)
			.max(RECALL_LIMITS.maxPageChars)
			.optional()
			.describe(
				"read_message/read_tool_call only. Characters per body/field page (or shared across batch items), default 8000, max 20000.",
			),
		from: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.optional()
			.describe(
				"list_conversations/list_tool_calls/search/read_conversation only. Inclusive lower time bound: ISO timestamp or YYYY-MM-DD. Date-only bounds are UTC. list_conversations bounds conversation creation time, whatever its sort.",
			),
		to: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.optional()
			.describe(
				"list_conversations/list_tool_calls/search/read_conversation only. Inclusive upper time bound: ISO timestamp or YYYY-MM-DD (through end of that UTC date).",
			),
		time_range: z
			.string()
			.trim()
			.min(1)
			.max(32)
			.optional()
			.describe(
				"list_conversations/list_tool_calls/search/read_conversation only. Relative time window such as 24h, 7d, 2w, 1mo. Use this OR from/to, not both.",
			),
	})
	.strict()
	.superRefine((args, context) => {
		const fail = (key: string, message: string) =>
			context.addIssue({ code: "custom", path: [key], message });
		const allowed: Record<typeof args.action, ReadonlySet<string>> = {
			overview: new Set([]),
			list_conversations: new Set([
				"title",
				"scope",
				"sort",
				"limit",
				"conversation_cursor",
				"from",
				"to",
				"time_range",
			]),
			list_tool_calls: new Set([
				"tool_names",
				"tool_statuses",
				"path",
				"query",
				"limit",
				"tool_call_cursor",
				"from",
				"to",
				"time_range",
			]),
			search: new Set([
				"query",
				"narrator_ids",
				"sender_kinds",
				"sender_ids",
				"roles",
				"origins",
				"group_by",
				"limit",
				"sort",
				"search_cursor",
				"from",
				"to",
				"time_range",
			]),
			read_conversation: new Set([
				"sender_kinds",
				"sender_ids",
				"roles",
				"origins",
				"tool_names",
				"only_with_tools",
				"limit",
				"message_id",
				"direction",
				"cursor",
				"include_tool_calls",
				"from",
				"to",
				"time_range",
			]),
			read_message: new Set(["message_id", "message_ids", "offset", "max_chars"]),
			read_tool_call: new Set(["tool_call_id", "tool_call_ids", "part", "offset", "max_chars"]),
		};
		for (const [key, value] of Object.entries(args)) {
			if (
				value !== undefined &&
				!["action", "narrator_id", "all_narrators"].includes(key) &&
				!allowed[args.action].has(key)
			)
				fail(key, `${key} is not used by ${args.action}; remove it.`);
		}
		if (args.action === "list_conversations") {
			if (args.narrator_id) fail("narrator_id", "list_conversations does not accept narrator_id.");
			if (args.scope !== "subagents" && args.all_narrators !== true)
				fail(
					"all_narrators",
					"list_conversations requires all_narrators:true (may require approval), except with scope:subagents.",
				);
			if (args.sort && !["recent_activity", "created"].includes(args.sort))
				fail("sort", "list_conversations sort must be recent_activity or created.");
		}
		if (args.action === "list_tool_calls") {
			if (Array.isArray(args.query))
				fail("query", "list_tool_calls accepts a single query string, not an array.");
		}
		if (args.action === "search") {
			if (args.query === undefined)
				fail("query", "search requires query. To browse without keywords, use read_conversation.");
			if (args.sort && !["relevance", "newest", "oldest"].includes(args.sort))
				fail("sort", "search sort must be relevance, newest, or oldest.");
			if (args.narrator_id && args.narrator_ids)
				fail("narrator_ids", "Use either narrator_id or narrator_ids, not both.");
			if (args.search_cursor) {
				if (args.sort !== "newest" && args.sort !== "oldest")
					fail(
						"search_cursor",
						"search_cursor requires sort newest or oldest; relevance is top-K only.",
					);
				if (Array.isArray(args.query))
					fail("search_cursor", "search_cursor accepts a single query string, not an array.");
				if (args.narrator_ids)
					fail(
						"search_cursor",
						"search_cursor supports one target; use narrator_id instead of narrator_ids.",
					);
				if (args.group_by && args.group_by !== "none")
					fail("search_cursor", "search_cursor cannot be combined with group_by.");
			}
		}
		if (args.action === "read_message") {
			if (!args.message_id && !args.message_ids)
				fail("message_id", "read_message requires message_id or message_ids from Recall results.");
			if (args.message_id && args.message_ids)
				fail("message_ids", "Use either message_id or message_ids, not both.");
			if (args.message_ids && args.offset !== undefined)
				fail("offset", "offset is only supported for single message_id reads.");
		}
		if (args.action === "read_tool_call") {
			if (!args.tool_call_id && !args.tool_call_ids)
				fail(
					"tool_call_id",
					"read_tool_call requires tool_call_id or tool_call_ids (toolUseId) from Recall results.",
				);
			if (args.tool_call_id && args.tool_call_ids)
				fail("tool_call_ids", "Use either tool_call_id or tool_call_ids, not both.");
			if (args.tool_call_ids && args.offset !== undefined)
				fail("offset", "offset is only supported for single tool_call_id reads.");
		}
		if (args.time_range && (args.from || args.to))
			fail("time_range", "Use either time_range or from/to, not both.");
		if (args.action === "read_conversation") {
			if (args.message_id && args.cursor !== undefined)
				fail("cursor", "Use a message_id anchor or a sequence cursor, not both.");
			if (args.direction === "around" && !args.message_id)
				fail("message_id", "direction:around requires message_id.");
			if (args.message_id && args.direction && args.direction !== "around")
				fail(
					"direction",
					"message_id is an around anchor; to read older/newer pages, use cursor instead.",
				);
		}
	});

export type RecallArguments = z.infer<typeof recallParameters>;
