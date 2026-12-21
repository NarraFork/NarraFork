import { z } from "zod/v4";
import {
	RECALL_CONVERSATION_SCOPES,
	RECALL_CONVERSATION_SORTS,
	RECALL_DIRECTIONS,
	RECALL_LIMITS,
	RECALL_ORIGINS,
	RECALL_ROLES,
	RECALL_SEARCH_GROUP_BY,
	RECALL_SEARCH_SORTS,
	RECALL_SENDER_KINDS,
	RECALL_TOOL_PARTS,
	RECALL_TOOL_STATUSES,
} from "../../recall-contract";
import { zodToJsonSchema } from "../tool-registry";

function sortsFor(action: string): readonly string[] {
	return action === "list_conversations"
		? RECALL_CONVERSATION_SORTS
		: RECALL_SEARCH_SORTS;
}

const reference = z.string().trim().min(1).max(256);
const query = z.string().trim().min(1).max(RECALL_LIMITS.queryChars);
const strictIso = z.iso.datetime({ precision: 3 });

/** Keep the flat contract for existing calls and saved continuations. */
export const recallParameters = z
	.strictObject({
		query: z
			.union([query, z.array(query).min(1).max(RECALL_LIMITS.queries)])
			.optional()
			.describe("All words; an array means alternatives."),
		message_id: reference.optional(),
		limit: z
			.number()
			.int()
			.min(1)
			.max(RECALL_LIMITS.maxResults)
			.optional()
			.describe("Dialogue: 3 hits (max 5) or 10 recent messages."),
		action: z
			.enum([
				"dialogue",
				"read_message",
				"read_tool_call",
				"overview",
				"list_conversations",
				"list_tool_calls",
				"search",
				"read_conversation",
				"help",
			])
			.default("dialogue"),
		tool_call_id: reference
			.optional()
			.describe("read_tool_call takes a toolUseId."),
		narrator_id: reference
			.optional()
			.describe("Defaults to this conversation."),
		all_narrators: z
			.boolean()
			.optional()
			.describe(
				"Required for other sessions except listing your own subagents.",
			),
		title: query.optional().describe("Match part of a conversation title."),
		scope: z
			.enum(RECALL_CONVERSATION_SCOPES)
			.optional()
			.describe("list_conversations only."),
		conversation_cursor: z
			.union([
				z.strictObject({ createdAt: strictIso, narratorId: reference }),
				z.strictObject({ activityAt: strictIso, narratorId: reference }),
			])
			.optional()
			.describe("Continue from the last conversation on the previous page."),
		tool_call_cursor: z
			.strictObject({
				createdAt: z.string().trim().min(1).max(64),
				id: reference,
			})
			.optional()
			.describe("Continue from the last tool call on the previous page."),
		search_cursor: z
			.strictObject({
				createdAt: z.string().trim().min(1).max(64),
				id: reference,
			})
			.optional()
			.describe("Continue from the last match on the previous search page."),
		narrator_ids: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxNarratorIds)
			.optional()
			.describe(
				"Search up to 20 conversations instead of one. Set all_narrators:true for other conversations.",
			),
		sender_kinds: z
			.array(z.enum(RECALL_SENDER_KINDS))
			.min(1)
			.max(RECALL_SENDER_KINDS.length)
			.optional()
			.describe(
				`Filter by speaker: ${RECALL_SENDER_KINDS.map((kind) => JSON.stringify([kind])).join(", ")}.`,
			),
		sender_ids: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxSenderIds)
			.optional()
			.describe(
				'Pass a list of participant IDs from overview, e.g. ["<user_id>"].',
			),
		roles: z
			.array(z.enum(RECALL_ROLES))
			.min(1)
			.max(RECALL_ROLES.length)
			.optional()
			.describe(
				`Match roles such as ["user"]. Values: ${RECALL_ROLES.join(", ")}.`,
			),
		origins: z
			.array(z.enum(RECALL_ORIGINS))
			.min(1)
			.max(RECALL_ORIGINS.length)
			.optional()
			.describe(
				`Match origins such as ["user"]. Values: ${RECALL_ORIGINS.join(", ")}. Use "unknown" for missing origins.`,
			),
		tool_names: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxToolNames)
			.optional()
			.describe('Filter by tool name, e.g. ["Bash", "Edit"].'),
		tool_statuses: z
			.array(z.enum(RECALL_TOOL_STATUSES))
			.min(1)
			.max(RECALL_TOOL_STATUSES.length)
			.optional()
			.describe(
				`Filter by status, e.g. ["fail"]. Values: ${RECALL_TOOL_STATUSES.join(", ")}.`,
			),
		path: reference.optional().describe("Match part of a file path."),
		only_with_tools: z
			.boolean()
			.optional()
			.describe("Set true to show only messages with tool calls."),
		group_by: z
			.enum(RECALL_SEARCH_GROUP_BY)
			.optional()
			.describe(
				`${RECALL_SEARCH_GROUP_BY.join(" | ")}. Use conversation to spread hits across sessions.`,
			),
		sort: z
			.enum([...RECALL_SEARCH_SORTS, ...RECALL_CONVERSATION_SORTS])
			.optional(),
		message_ids: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxBatchIds)
			.optional()
			.describe(
				'Pass up to 5 IDs as a list instead of message_id, e.g. ["<id1>","<id2>"].',
			),
		direction: z
			.enum(RECALL_DIRECTIONS)
			.optional()
			.describe(
				`${RECALL_DIRECTIONS.join(" | ")}. Start at the end with older, at the beginning with newer, or at message_id with around.`,
			),
		cursor: z
			.union([
				z.strictObject({
					seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
					messageId: reference,
				}),
				z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
			])
			.optional()
			.describe("Continue before or after {seq,messageId} using direction."),
		include_tool_calls: z
			.boolean()
			.optional()
			.describe("Set true to include tool names, IDs and summaries."),
		tool_call_ids: z
			.array(reference)
			.min(1)
			.max(RECALL_LIMITS.maxBatchIds)
			.optional()
			.describe("Pass a list of up to 5 toolUseIds instead of tool_call_id."),
		part: z
			.enum(RECALL_TOOL_PARTS)
			.optional()
			.describe(
				`${RECALL_TOOL_PARTS.join(" | ")}. Default: ${RECALL_TOOL_PARTS[0]}.`,
			),
		offset: z
			.number()
			.int()
			.min(0)
			.max(Number.MAX_SAFE_INTEGER)
			.optional()
			.describe("Start at this character in a single record, counting from 0."),
		max_chars: z
			.number()
			.int()
			.min(1)
			.max(RECALL_LIMITS.maxPageChars)
			.optional()
			.describe(
				"Limit the text returned (default 8000 characters, up to 20000).",
			),
		from: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.optional()
			.describe("Start date or timestamp in UTC, inclusive."),
		to: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.optional()
			.describe("End date or timestamp in UTC, inclusive."),
		time_range: z
			.string()
			.trim()
			.min(1)
			.max(32)
			.optional()
			.describe(
				'Use a relative period like "24h" or "7d" instead of from and to.',
			),
	})
	.superRefine((args, context) => {
		const fail = (key: string, message: string) =>
			context.addIssue({ code: "custom", path: [key], message });
		for (const [key, value] of Object.entries(args)) {
			if (
				value !== undefined &&
				!["action", "narrator_id", "all_narrators"].includes(key) &&
				!allowed[args.action].has(key)
			)
				fail(key, `${key} is not used by ${args.action}; remove it.`);
		}
		if (args.action === "help") {
			if (args.narrator_id !== undefined || args.all_narrators !== undefined)
				fail("action", "Help is local. Omit conversation selectors.");
			if (
				args.query !== undefined &&
				(typeof args.query !== "string" || !Object.hasOwn(examples, args.query))
			)
				fail(
					"query",
					"For help, supply one action name or omit query for the index.",
				);
		}
		if (args.sort && !sortsFor(args.action).includes(args.sort))
			fail(
				"sort",
				`For ${args.action}, use ${sortsFor(args.action).join(" | ")}.`,
			);
		if (args.action === "dialogue") {
			if (args.all_narrators && !args.narrator_id)
				fail(
					"narrator_id",
					"Choose one conversation, or use action:search to search across conversations.",
				);
			if (
				args.query &&
				(args.message_id || args.direction || args.cursor !== undefined)
			)
				fail(
					"query",
					"Use a query, a message_id, or a page cursor, not a combination.",
				);
			if (args.query && args.limit && args.limit > RECALL_LIMITS.maxBatchIds)
				fail(
					"limit",
					"Dialogue expands up to 5 hits. Use action:search for a longer list.",
				);
			if (args.sort && !args.query)
				fail(
					"sort",
					"Use sort with a keyword query. To browse chronologically, use direction.",
				);
			if (args.max_chars !== undefined && args.max_chars < 512)
				fail("max_chars", "Allow at least 512 characters for dialogue.");
			if (
				args.message_id &&
				(args.sender_ids ||
					args.sender_kinds ||
					args.from ||
					args.to ||
					args.time_range)
			)
				fail(
					"message_id",
					"Use message_id alone for context, without speaker or time filters.",
				);
		}
		if (args.action === "list_conversations") {
			if (args.narrator_id)
				fail("narrator_id", "list_conversations does not accept narrator_id.");
			if (args.scope !== "subagents" && args.all_narrators !== true)
				fail(
					"all_narrators",
					"list_conversations requires all_narrators:true (may require approval), except with scope:subagents.",
				);
		}
		if (args.action === "list_tool_calls") {
			if (Array.isArray(args.query))
				fail(
					"query",
					"list_tool_calls accepts a single query string, not an array.",
				);
		}
		if (args.action === "search") {
			if (args.query === undefined)
				fail(
					"query",
					"search requires query. To browse without keywords, use read_conversation.",
				);
			if (args.narrator_id && args.narrator_ids)
				fail(
					"narrator_ids",
					"Use either narrator_id or narrator_ids, not both.",
				);
			if (args.search_cursor) {
				if (args.sort !== "newest" && args.sort !== "oldest")
					fail(
						"search_cursor",
						"search_cursor requires sort newest or oldest.",
					);
				if (Array.isArray(args.query))
					fail("search_cursor", "search_cursor accepts a single query string.");
				if (args.narrator_ids)
					fail(
						"search_cursor",
						"search_cursor supports one target; use narrator_id.",
					);
				if (args.group_by && args.group_by !== "none")
					fail(
						"search_cursor",
						"search_cursor cannot be combined with group_by.",
					);
			}
		}
		if (args.action === "read_message") {
			if (!args.message_id && !args.message_ids)
				fail(
					"message_id",
					"read_message requires message_id or message_ids from Recall results.",
				);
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
				fail(
					"tool_call_ids",
					"Use either tool_call_id or tool_call_ids, not both.",
				);
			if (args.tool_call_ids && args.offset !== undefined)
				fail(
					"offset",
					"offset is only supported for single tool_call_id reads.",
				);
		}
		if (args.time_range && (args.from || args.to))
			fail("time_range", "Use either time_range or from/to, not both.");
		if (args.action === "read_conversation" || args.action === "dialogue") {
			if (args.message_id && args.cursor !== undefined)
				fail(
					"cursor",
					"Use a message_id anchor or a sequence cursor, not both.",
				);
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
const allowed: Record<RecallArguments["action"], ReadonlySet<string>> = {
	help: new Set(["query"]),
	dialogue: new Set([
		"query",
		"message_id",
		"limit",
		"sender_kinds",
		"sender_ids",
		"sort",
		"direction",
		"cursor",
		"max_chars",
		"from",
		"to",
		"time_range",
	]),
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
	read_tool_call: new Set([
		"tool_call_id",
		"tool_call_ids",
		"part",
		"offset",
		"max_chars",
	]),
};

// The provider sees one small entry point. Old flat calls and saved page hints
// pass through the same strict contract. Never nest permission-relevant scope.
const {
	query: keywords,
	message_id,
	limit,
	action,
	tool_call_id,
	narrator_id,
	all_narrators,
	scope,
	...advanced
} = recallParameters.shape;
const examples = {
	dialogue: {
		task: "Find user messages from the last week",
		input: {
			query: "layout",
			options: { sender_kinds: ["human"], time_range: "7d" },
		},
		tip: 'Use {} for recent messages or {"message_id":"<id>"} for context. A speaker filter selects matches, not the surrounding messages.',
	},
	read_message: {
		task: "Read the original message",
		input: { action: "read_message", message_id: "<message_id>" },
	},
	read_tool_call: {
		task: "Inspect a tool call",
		input: { action: "read_tool_call", tool_call_id: "<toolUseId>" },
	},
	overview: {
		task: "See participants and key events",
		input: { action: "overview" },
	},
	list_conversations: {
		task: "Find project conversations by title",
		tip: `Scope: ${RECALL_CONVERSATION_SCOPES.map((value) => JSON.stringify(value)).join(" | ")}. Set all_narrators:true unless listing your own subagents. Dates filter by creation time.`,
		input: {
			action: "list_conversations",
			scope: "project",
			all_narrators: true,
			options: { title: "layout" },
		},
	},
	list_tool_calls: {
		task: "Find failed file edits",
		tip: "Use query to match text in a call summary or error. Use read_tool_call with the toolUseId to inspect a result.",
		input: {
			action: "list_tool_calls",
			options: { tool_names: ["Edit"], tool_statuses: ["fail"], path: "src/" },
		},
	},
	search: {
		task: "List individual matches, oldest first",
		tip: "Use all_narrators:true without a narrator_id to search across conversations. sort newest/oldest returns nextCursor; pass it as search_cursor to continue.",
		input: { action: "search", query: "layout", options: { sort: "oldest" } },
	},
	read_conversation: {
		task: "Read the timeline from the start",
		input: { action: "read_conversation", options: { direction: "newer" } },
	},
} satisfies Record<
	Exclude<RecallArguments["action"], "help">,
	{ task: string; input: Record<string, unknown>; tip?: string }
>;
const options = z.strictObject(advanced);
const entry = z.strictObject({
	query: keywords,
	message_id,
	limit,
	action: action
		.optional()
		.describe(
			"search lists hits without context. read_conversation includes system messages.",
		),
	tool_call_id,
	narrator_id,
	all_narrators,
	scope,
	options: options
		.optional()
		.describe(
			[
				`Messages: ${JSON.stringify(examples.dialogue.input.options)}`,
				`With keywords: ${JSON.stringify(examples.search.input.options)}`,
				`From the start: ${JSON.stringify(examples.read_conversation.input.options)}`,
				`list_conversations: ${JSON.stringify(examples.list_conversations.input.options)}`,
				`list_tool_calls: ${JSON.stringify(examples.list_tool_calls.input.options)}`,
			].join("\n"),
		),
});

// Expose the filters used in the examples with their actual types and enums.
// Other options are discoverable via help and still validated by the strict schema.
export function recallInputSchema() {
	const schema = zodToJsonSchema(entry);
	const { options } = schema.properties as { options: Record<string, unknown> };
	const visible = [
		"sender_kinds",
		"time_range",
		"sort",
		"direction",
		"title",
		"tool_names",
		"tool_statuses",
		"path",
		"part",
	] as const satisfies readonly (keyof typeof advanced)[];
	options.additionalProperties = true;
	options.properties = Object.fromEntries(
		visible.map((key) => {
			const type = zodToJsonSchema(advanced[key].unwrap());
			if (key === "sort")
				type.description = `${RECALL_CONVERSATION_SORTS.join(" and ")} are for list_conversations only.`;
			if (key === "direction") type.description = "around requires message_id.";
			if (key === "sender_kinds")
				type.description =
					"Use search or read_conversation for system messages.";
			if (key === "part") type.description = "read_tool_call only.";
			return [key, type];
		}),
	);
	return schema;
}

export function recallCall(input: Record<string, unknown>) {
	const base: Record<string, unknown> = Object.create(null);
	const extra: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		if (value === undefined) continue;
		if (Object.hasOwn(advanced, key)) extra[key] = value;
		else base[key] = value;
	}
	return Object.keys(extra).length ? { ...base, options: extra } : base;
}

export const recallToolParameters = z.preprocess(
	(raw) => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
		const input = { ...raw } as Record<string, unknown>;
		// Gateways may add the registry's literal dummy to all-optional tools.
		if (input.confirm === true) delete input.confirm;
		return Object.hasOwn(input, "options") ? input : recallCall(input);
	},
	entry
		.transform(({ options, ...base }) => ({ ...base, ...options }))
		.pipe(recallParameters),
);

export function recallExample(action: unknown) {
	if (typeof action !== "string" || !Object.hasOwn(examples, action)) return;
	return examples[action as keyof typeof examples].input;
}

/** Describe the task first; the examples also supply the common filters in the declaration. */
export function recallHelp(topic: RecallArguments["query"]) {
	const lines: string[] = [];
	for (const [name, example] of Object.entries(examples)) {
		if (topic && topic !== name) continue;
		lines.push(`${example.task}: ${JSON.stringify(example.input)}`);
		if (!topic) continue;
		if ("tip" in example) lines.push(example.tip);
		const fields = allowed[name as keyof typeof examples];
		for (const [key, field] of Object.entries(advanced)) {
			if (!fields.has(key)) continue;
			let usage = field.description;
			if (key === "sort") {
				const values = sortsFor(name);
				usage = `${values.join(" | ")}. Default: ${values[0]}.`;
			}
			if (key === "sender_kinds" && name === "dialogue")
				usage += " For system messages, use search or read_conversation.";
			if (key === "max_chars" && name === "dialogue")
				usage =
					"Limit the whole response to 512–20000 characters (default 8000).";
			lines.push(`options.${key}: ${usage}`);
		}
	}
	if (!topic)
		lines.push(
			'Show filters for an action: {"action":"help","query":"list_tool_calls"}',
		);
	return lines.join("\n");
}
