import { searchStore } from "../../../services/search/backend";
import { globalStrategy, sanitizeQuery } from "../../../services/search/query";
import type { RecallMessageResult, RecallSearchCursor } from "../../../services/search/types";
import { RECALL_LIMITS, type RecallSender } from "../../recall-contract";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";
import { type RecallArguments, recallParameters } from "./recall-schema";

function formatSender(sender?: {
	kind: RecallSender["kind"];
	id?: string | null;
	name?: string | null;
}): string {
	if (!sender) return "unknown";
	const label = sender.name || sender.id;
	if (!label) return sender.kind;
	return sender.id && sender.name && sender.name !== sender.id
		? `${sender.kind}:${sender.name}(${sender.id})`
		: `${sender.kind}:${label}`;
}

export const recallTool: ToolDefinition = {
	name: "Recall",
	description: `Find saved conversation evidence, then read the original source. Do not mistake a search snippet, a preview, an assistant paraphrase, or an automatic approval for the user's own words.

Choose the smallest action (progressive retrieval: map -> filter -> read):
- overview: inspect a conversation map first — message count, time span, participants (with real sender IDs), tool distribution (total/failed), key anchors (compacts, AskUserQuestion, commits), and spawned subagents.
- list_conversations: find saved sessions by title, scope (all/project/subagents), and creation time (from/to or time_range). sort:recent_activity (default) orders by last activity, sort:created by creation. Set all_narrators:true for scope:all/project; scope:subagents lists this session's own subagents without the flag, under the same access checks. Copy nextCursor as conversation_cursor.
- list_tool_calls: filter tool calls directly by tool_names, tool_statuses, path, query, or time without scanning message bodies. Returns toolUseId, summary, error, and inputChars/outputChars so you can jump straight to read_tool_call.
- search: locate messages with plain keywords. Filter by sender_kinds (human/agent/system), sender_ids, roles, origins, or time before limit. Supports narrator_ids for targeted multi-conversation search and group_by:"conversation" to prevent one long session from monopolizing results. Tool block hits include toolUseId and toolName. Relevance is top-K only; with a single query and one target, sort newest/oldest returns nextCursor, passed back as search_cursor to page through every match.
- read_conversation: browse chronological previews without keywords. Supports sender_kinds, sender_ids, roles, origins, tool_names (implies include_tool_calls:true), and only_with_tools:true. Copy {seq,messageId} cursor with direction:older/newer.
- read_message: read complete saved message body by message_id (or batch message_ids, up to 5 sharing the output budget). offset/max_chars use Unicode code points.
- read_tool_call: inspect saved input/output by toolUseId (tool_call_id, or batch tool_call_ids up to 5). Resolves across fork lineage. Use part:input or part:output and continue with nextOffset.

Recipes:
Inspect current conversation map: {action:"overview"}.
Find human requirements: {action:"search",query:"requirements",sender_kinds:["human"],sort:"oldest"}.
Find failed Bash or file edits: {action:"list_tool_calls",tool_names:["Bash"],tool_statuses:["fail"]}.
Find sessions in this project: {action:"list_conversations",all_narrators:true,scope:"project",time_range:"7d"}.
Find this session's subagents: {action:"list_conversations",scope:"subagents"}.
Batch read hits: {action:"read_message",message_ids:["<id1>","<id2>"]}.

Scope: defaults to this conversation, including inherited fork history. Reading another conversation, a spawned subagent included, ALWAYS requires all_narrators:true and may need approval; only listing own subagents via scope:"subagents" omits the flag. Copy IDs and continuation parameters from results; do not invent them.`,
	parameters: recallParameters,
	async execute(args, ctx): Promise<ToolResult> {
		ctx.signal.throwIfAborted();
		const parsed = recallParameters.safeParse(args);
		if (!parsed.success) {
			return {
				isError: true,
				output: `Invalid Recall arguments:\n${parsed.error.issues
					.slice(0, 5)
					.map((issue) => `- ${issue.path.join(".") || "arguments"}: ${issue.message}`)
					.join(
						"\n",
					)}\nChoose overview, list_conversations, list_tool_calls, search, read_conversation, read_message, or read_tool_call; only supply fields for that action.`,
			};
		}
		const input = parsed.data;
		const foreignNarratorIds = (input.narrator_ids ?? []).filter((id) => id !== ctx.narratorId);
		if (
			((input.narrator_id && input.narrator_id !== ctx.narratorId) ||
				foreignNarratorIds.length > 0) &&
			input.all_narrators !== true
		) {
			const target = input.narrator_id ?? foreignNarratorIds[0];
			return {
				isError: true,
				output: `Recall is scoped to the current narrator (${ctx.narratorId}). To access narrator ${target}, explicitly pass all_narrators:true (may require approval). An ID alone never grants access.`,
			};
		}
		const listing = input.action === "list_conversations";
		// Listing this session's subagents needs no all_narrators flag, but it reads other
		// conversations' metadata into this history, so it passes the same checks as any listing.
		const crossRequested = input.all_narrators === true || listing;
		const crossTarget =
			listing ||
			(input.narrator_id !== undefined && input.narrator_id !== ctx.narratorId) ||
			foreignNarratorIds.length > 0 ||
			(input.narrator_id === undefined && !input.narrator_ids?.length);
		if (ctx.crossRecallRestricted && crossRequested && crossTarget)
			return {
				isError: true,
				output:
					"Cross-conversation Recall is unavailable for mixed or unverified question answers. Start a separate turn for the intended conversation.",
			};
		const wideLookup =
			input.all_narrators === true &&
			!input.narrator_id &&
			!input.narrator_ids?.length &&
			(input.action === "search" || input.action === "read_tool_call");
		if (ctx.scheduledTaskId && wideLookup)
			return {
				isError: true,
				output:
					"Scheduled Recall requires a narrator_id for cross-conversation search or tool lookup. Use list_conversations first, then pass the returned narratorId and all_narrators:true.",
			};
		const source = input.narrator_id !== ctx.narratorId ? input.narrator_id : undefined;
		const times = buildTimeFilter({ from: input.from, to: input.to, timeRange: input.time_range });
		if (times.isError) return times;
		const needsScheduledAuthority =
			Boolean(ctx.scheduledTaskId) && (Boolean(source) || foreignNarratorIds.length > 0);
		if (!listing && !needsScheduledAuthority)
			return boundedResult(await readHistory(input, ctx, times.filter));

		const { resolveRecallAuthority } = await import("../../../services/search/recall-authority");
		const scope = {
			narratorId: ctx.narratorId,
			parentNarratorId: ctx.parentNarratorId,
			userId: ctx.userId,
			scheduledTaskId: ctx.scheduledTaskId,
			sourceNarratorId: source,
			...(foreignNarratorIds.length > 0 ? { pageNarratorIds: foreignNarratorIds } : {}),
		};
		await ctx.recheckAuthorization?.();
		const authority = await resolveRecallAuthority(scope, ctx.signal);
		if ("denied" in authority) return deniedRecall(authority.denied);
		const page = listing
			? await handleListConversations(input, ctx, times.filter, authority.principal)
			: undefined;
		const result = page?.result ?? (await readHistory(input, ctx, times.filter));
		// The listing queries ACL before LIMIT. Recheck the finite page and its lookahead
		// before publishing it; a revocation invalidates the whole page, not just one row.
		await ctx.recheckAuthorization?.();
		const current = await resolveRecallAuthority(
			{
				...scope,
				pageNarratorIds:
					page?.ids ?? (foreignNarratorIds.length > 0 ? foreignNarratorIds : undefined),
			},
			ctx.signal,
		);
		if ("denied" in current) {
			if (listing && current.denied === "source")
				return {
					isError: true,
					output: "Conversation access changed while listing. Retry the same page.",
				};
			return deniedRecall(current.denied);
		}
		if (current.principal.isAdmin !== authority.principal.isAdmin) return deniedRecall("identity");
		ctx.signal.throwIfAborted();
		return boundedResult(result);
	},
};

function deniedRecall(reason: "identity" | "destination" | "source"): ToolResult {
	return {
		isError: true,
		output: {
			identity:
				"Cross-conversation Recall requires a current, verified execution user. Scheduled runs must act as the current task creator.",
			destination:
				"Cross-conversation Recall requires an unshared private session owned by the execution user. Results are saved in the session history.",
			source: "The requested conversation is unavailable or not readable by the execution user.",
		}[reason],
	};
}

function readHistory(input: RecallArguments, ctx: ToolContext, filter?: TimeFilter) {
	const { narratorId, signal } = ctx;
	switch (input.action) {
		case "overview":
			return handleOverview(input, narratorId, signal);
		case "list_tool_calls":
			return handleListToolCalls(input, narratorId, filter, signal);
		case "read_tool_call":
			return handleReadToolCall(input, narratorId, signal);
		case "read_message":
			return handleReadMessage(input, narratorId, signal);
		case "search":
			return handleSearch(input, narratorId, filter, signal);
		case "read_conversation":
			return handleReadConversation(input, narratorId, filter, signal);
		default:
			throw new Error("Unexpected Recall history action");
	}
}

async function handleOverview(
	input: RecallArguments,
	currentNarratorId: string,
	signal: AbortSignal,
): Promise<ToolResult> {
	const narratorId = input.narrator_id ?? currentNarratorId;
	const { recallOverview } = await import("../../../services/search/recall-store");
	const overview = await recallOverview({ narratorId }, signal);
	signal.throwIfAborted();
	if (!overview.narrator) return { isError: true, output: `Narrator ${narratorId} was not found.` };
	const scope = continuationScope(narratorId, currentNarratorId);
	const lines = [
		`Overview: ${overview.narrator.title ?? narratorId} [${overview.narrator.id}]`,
		`Model: ${overview.narrator.model ?? "unknown"}; status: ${overview.narrator.status}; messages: ${overview.messageCount}${overview.narrator.forkedFromMessageId ? `; forkedFromMessage=${overview.narrator.forkedFromMessageId}` : ""}.`,
		overview.firstMessageAt
			? `Time span: ${overview.firstMessageAt} .. ${overview.lastMessageAt ?? overview.firstMessageAt}.`
			: "Time span: no messages yet.",
	];
	if (overview.participants.length > 0) {
		lines.push("\nParticipants:");
		for (const participant of overview.participants) {
			lines.push(
				`- ${formatSender(participant)}  messages=${participant.messageCount}${participant.lastMessageAt ? `  last=${participant.lastMessageAt}` : ""}`,
			);
		}
	}
	if (overview.toolStats.length > 0) {
		lines.push("\nTools:");
		for (const tool of overview.toolStats) {
			lines.push(
				`- ${tool.toolName}: ${tool.total} total${tool.failed > 0 ? `, ${tool.failed} failed` : ""}`,
			);
		}
	}
	if (overview.anchors.length > 0) {
		lines.push("\nKey anchors:");
		for (const anchor of overview.anchors) {
			lines.push(
				`- [${anchor.kind}] seq=${anchor.seq} message=${anchor.messageId} at ${anchor.createdAt}${anchor.summary ? ` — ${anchor.summary}` : ""}`,
			);
		}
	}
	if (overview.subagents.length > 0) {
		lines.push("\nSubagents:");
		for (const sub of overview.subagents) {
			lines.push(
				`- ${sub.narratorId} (${sub.subagentType ?? "subagent"}, ${sub.status}) ${JSON.stringify(sub.title)} msgs=${sub.messageCount} created=${sub.createdAt}`,
			);
		}
	}
	lines.push(
		`\nDrill down: ${JSON.stringify({ action: "list_tool_calls", ...scope })} or ${JSON.stringify({ action: "read_conversation", ...scope, sender_kinds: ["human"] })}`,
	);
	return {
		output: lines.join("\n"),
		title: `Overview: ${overview.narrator.title ?? narratorId}`,
		metadata: {
			action: "overview",
			...overview,
		},
	};
}

async function handleListToolCalls(
	input: RecallArguments,
	currentNarratorId: string,
	timeFilter: TimeFilter | undefined,
	signal: AbortSignal,
): Promise<ToolResult> {
	const narratorId = input.narrator_id ?? currentNarratorId;
	const limit = input.limit ?? RECALL_LIMITS.defaultResults;
	const { recallToolCallList } = await import("../../../services/search/recall-store");
	const result = await recallToolCallList(
		{
			narratorId,
			...(input.tool_names ? { toolNames: input.tool_names } : {}),
			...(input.tool_statuses ? { toolStatuses: input.tool_statuses } : {}),
			...(input.path ? { path: input.path } : {}),
			...(typeof input.query === "string" ? { query: input.query } : {}),
			...(timeFilter?.from ? { createdFrom: timeFilter.from } : {}),
			...(timeFilter?.to ? { createdTo: timeFilter.to } : {}),
			...(input.tool_call_cursor ? { cursor: input.tool_call_cursor } : {}),
			limit,
		},
		signal,
	);
	signal.throwIfAborted();
	if (!result.narrator) return { isError: true, output: `Narrator ${narratorId} was not found.` };
	const scope = continuationScope(narratorId, currentNarratorId);
	const filterSummary = [
		input.tool_names ? `tools=${input.tool_names.join(",")}` : "tools=all",
		input.tool_statuses ? `status=${input.tool_statuses.join(",")}` : "status=all",
		...(input.path ? [`path=${JSON.stringify(input.path)}`] : []),
		...(typeof input.query === "string" ? [`query=${JSON.stringify(input.query)}`] : []),
	].join("; ");
	const lines = [
		`Tool calls in ${result.narrator.title ?? narratorId} [${narratorId}] (${result.items.length} shown, newest first). Filters: ${filterSummary}.${describeTimeFilter(timeFilter)}`,
	];
	for (const item of result.items) {
		lines.push(
			`- [seq=${item.seq ?? "?"}] [${item.status}] ${item.toolName}: ${item.summary}  toolUseId=${item.toolUseId}  message=${item.messageId}  at ${item.createdAt}  (in=${item.inputChars}c, out=${item.outputChars}c)${item.filePath ? `  path=${item.filePath}` : ""}${item.errorMessage ? `\n  error: ${item.errorMessage}` : ""}`,
		);
	}
	if (result.items.length === 0) {
		lines.push("No tool calls match these filters.");
	}
	if (result.hasMore && result.nextCursor) {
		lines.push(
			`\nOlder page: ${JSON.stringify({
				action: "list_tool_calls",
				...scope,
				...(input.tool_names ? { tool_names: input.tool_names } : {}),
				...(input.tool_statuses ? { tool_statuses: input.tool_statuses } : {}),
				...(input.path ? { path: input.path } : {}),
				...(typeof input.query === "string" ? { query: input.query } : {}),
				...(timeFilter?.from ? { from: timeFilter.from } : {}),
				...(timeFilter?.to ? { to: timeFilter.to } : {}),
				tool_call_cursor: result.nextCursor,
				limit,
			})}`,
		);
	}
	if (result.items[0]) {
		lines.push(
			`Read first tool call: ${JSON.stringify({ action: "read_tool_call", ...scope, tool_call_id: result.items[0].toolUseId })}`,
		);
	}
	return {
		output: lines.join("\n"),
		title: `Tool calls: ${result.narrator.title ?? narratorId}`,
		metadata: {
			action: "list_tool_calls",
			narratorId,
			narratorTitle: result.narrator.title,
			items: result.items,
			hasMore: result.hasMore,
			nextCursor: result.nextCursor,
			limit,
		},
	};
}

async function handleListConversations(
	input: RecallArguments,
	ctx: ToolContext,
	filter: TimeFilter | undefined,
	principal: import("../../../services/narrator-acl").NarratorPrincipal,
): Promise<{ ids: string[]; result: ToolResult }> {
	const { listRecallConversations } = await import("../../../services/search/recall-conversations");
	const limit = input.limit ?? RECALL_LIMITS.defaultResults;
	const scope = input.scope ?? "all";
	const sortMode: "recent_activity" | "created" =
		input.sort === "created"
			? "created"
			: input.sort === "recent_activity"
				? "recent_activity"
				: input.conversation_cursor && "createdAt" in input.conversation_cursor
					? "created"
					: "recent_activity";
	let projectId: string | null | undefined;
	if (scope === "project") {
		const { resolveProjectIdForNarratorId } = await import("../../../services/narrator-project");
		projectId = await resolveProjectIdForNarratorId(ctx.narratorId, { signal: ctx.signal });
	}
	const filters = {
		title: input.title,
		from: filter?.from,
		to: filter?.to,
		...(input.scope ? { scope: input.scope } : {}),
		...(input.sort ? { sort: input.sort } : {}),
	};
	const rows = await listRecallConversations(
		{
			title: input.title,
			from: filter?.from,
			to: filter?.to,
			scope,
			sort: sortMode,
			projectId,
			parentNarratorId: ctx.narratorId,
			cursor: input.conversation_cursor,
			limit,
		},
		principal,
		ctx.signal,
	);
	const results = rows.slice(0, limit);
	const last = results.at(-1);
	const nextCursor =
		rows.length > limit && last
			? sortMode === "recent_activity"
				? { activityAt: last.activityAt, narratorId: last.narratorId }
				: { createdAt: last.createdAt, narratorId: last.narratorId }
			: null;
	const args = {
		action: "list_conversations",
		...(scope === "subagents" ? {} : { all_narrators: true }),
		...filters,
		limit,
	};
	const sortLabel = sortMode === "recent_activity" ? "most recently active first" : "newest first";
	const lines = [
		`Showing ${results.length} readable conversation(s) (scope=${scope})${describeTimeFilter(filter)}, ${sortLabel}.`,
		...results.map((row) => {
			const timeText =
				sortMode === "recent_activity"
					? `active=${row.activityAt}  created=${row.createdAt}`
					: row.createdAt;
			return `- ${timeText}  narrator=${row.narratorId}  msgs=${row.messageCount}  status=${row.status}${row.subagentType ? `  subagent=${row.subagentType}` : ""}  ${JSON.stringify(row.title)}`;
		}),
	];
	if (nextCursor)
		lines.push(`Older page: ${JSON.stringify({ ...args, conversation_cursor: nextCursor })}`);
	if (results[0])
		lines.push(
			`Read history: ${JSON.stringify({ action: "read_conversation", ...continuationScope(results[0].narratorId, ctx.narratorId) })}`,
		);
	return {
		ids: rows.map((row) => row.narratorId),
		result: {
			output: lines.join("\n"),
			title: "Recall: conversations",
			metadata: {
				...filters,
				action: "list_conversations",
				scope,
				sort: sortMode,
				results,
				limit,
				hasMore: nextCursor !== null,
				nextCursor,
			},
		},
	};
}

// ---------------------------------------------------------------------------
// Types for structured metadata
// ---------------------------------------------------------------------------

interface SearchResultItem {
	id: string;
	narratorId: string;
	narratorTitle: string | null;
	ownerNarratorId?: string;
	role: string;
	origin: string;
	sender?: RecallSender;
	seq?: number;
	hitKind?: string;
	toolUseId?: string;
	toolName?: string;
	createdAt: string;
	snippet: string;
	matchedQueries: string[];
}

interface TimeFilter {
	from?: string;
	to?: string;
	timeRange?: string;
}

interface ConversationToolCall {
	toolUseId: string;
	toolName: string;
	status: string;
	summary: string;
}

interface ConversationMessage {
	id: string;
	seq: number;
	role: string;
	origin: string;
	sender?: RecallSender;
	text: string;
	truncated: boolean;
	createdAt: string;
	toolCalls?: ConversationToolCall[];
}

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

function isDateOnly(value: string): boolean {
	return /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

function normalizeDateLike(value: string): string {
	const trimmed = value.trim();
	return trimmed.includes(" ") && !trimmed.includes("T") ? trimmed.replace(" ", "T") : trimmed;
}

function parseAbsoluteTime(value: string, boundary: "from" | "to"): string | null {
	const dateOnly = isDateOnly(value);
	const normalized = dateOnly
		? `${value.trim()}T${boundary === "to" ? "23:59:59.999" : "00:00:00.000"}Z`
		: normalizeDateLike(value);
	const explicitZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized);
	const date = new Date(explicitZone ? normalized : `${normalized}Z`);
	if (Number.isNaN(date.getTime())) return null;
	if (dateOnly && date.toISOString().slice(0, 10) !== value.trim()) return null;
	return date.toISOString();
}

function applyRelativeTimeRange(now: Date, amount: number, unit: string): Date {
	const from = new Date(now);
	const normalized = unit.toLowerCase();
	if (["m", "min", "mins", "minute", "minutes"].includes(normalized)) {
		from.setMinutes(from.getMinutes() - amount);
	} else if (["h", "hr", "hrs", "hour", "hours"].includes(normalized)) {
		from.setHours(from.getHours() - amount);
	} else if (["d", "day", "days"].includes(normalized)) {
		from.setDate(from.getDate() - amount);
	} else if (["w", "week", "weeks"].includes(normalized)) {
		from.setDate(from.getDate() - amount * 7);
	} else if (["mo", "month", "months"].includes(normalized)) {
		from.setMonth(from.getMonth() - amount);
	} else if (["y", "yr", "yrs", "year", "years"].includes(normalized)) {
		from.setFullYear(from.getFullYear() - amount);
	}
	return from;
}

function parseRelativeTimeRange(value: string): { from: string; to: string } | null {
	const match = value
		.trim()
		.match(
			/^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks|mo|month|months|y|yr|yrs|year|years)$/i,
		);
	if (!match) return null;
	const amount = Number(match[1]);
	if (!Number.isFinite(amount) || amount <= 0) return null;
	const now = new Date();
	const from = applyRelativeTimeRange(now, amount, match[2]);
	if (!Number.isFinite(from.getTime())) return null;
	return {
		from: from.toISOString(),
		to: now.toISOString(),
	};
}

function buildTimeFilter(input: {
	from?: string;
	to?: string;
	timeRange?: string;
}): { filter?: TimeFilter; isError?: false } | (ToolResult & { isError: true }) {
	const hasAbsolute = Boolean(input.from || input.to);
	if (hasAbsolute) {
		const from = input.from ? parseAbsoluteTime(input.from, "from") : undefined;
		const to = input.to ? parseAbsoluteTime(input.to, "to") : undefined;
		if (input.from && !from) {
			return { output: `Invalid from time: "${input.from}".`, isError: true };
		}
		if (input.to && !to) {
			return { output: `Invalid to time: "${input.to}".`, isError: true };
		}
		if (from && to && from > to) {
			return { output: `Invalid time range: from (${from}) is after to (${to}).`, isError: true };
		}
		return { filter: { ...(from ? { from } : {}), ...(to ? { to } : {}) } };
	}
	if (!input.timeRange) return {};
	const parsed = parseRelativeTimeRange(input.timeRange);
	if (!parsed) {
		return {
			output: `Invalid time_range: "${input.timeRange}". Use values like "24h", "7d", "2w", "1mo", or "1y".`,
			isError: true,
		};
	}
	return { filter: { from: parsed.from, to: parsed.to, timeRange: input.timeRange } };
}

function describeTimeFilter(filter: TimeFilter | undefined): string {
	if (!filter) return "";
	const parts: string[] = [];
	if (filter.from) parts.push(`from ${filter.from}`);
	if (filter.to) parts.push(`to ${filter.to}`);
	return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

function groupResultsByConversation(
	candidates: SearchResultItem[],
	limit: number,
	maxPerConversation = 3,
): { results: SearchResultItem[]; groupedTruncated: boolean } {
	const buckets = new Map<string, SearchResultItem[]>();
	for (const item of candidates) {
		const bucket = buckets.get(item.narratorId);
		if (bucket) bucket.push(item);
		else buckets.set(item.narratorId, [item]);
	}
	const results: SearchResultItem[] = [];
	const bucketList = [...buckets.values()];
	for (let round = 0; round < maxPerConversation && results.length < limit; round++) {
		for (const bucket of bucketList) {
			if (results.length >= limit) break;
			const item = bucket[round];
			if (item) results.push(item);
		}
	}
	return { results, groupedTruncated: candidates.length > results.length };
}

async function handleSearch(
	input: RecallArguments,
	currentNarratorId: string,
	timeFilter: TimeFilter | undefined,
	signal: AbortSignal,
): Promise<ToolResult> {
	const queries = [
		...new Set(
			(Array.isArray(input.query) ? input.query : [input.query ?? ""]).map((query) => query.trim()),
		),
	];
	const limit = input.limit ?? RECALL_LIMITS.defaultResults;
	const targetNarratorIds: (string | null)[] = input.narrator_ids?.length
		? [...new Set(input.narrator_ids)]
		: [input.narrator_id ?? (input.all_narrators ? null : currentNarratorId)];
	const narratorId = targetNarratorIds.length === 1 ? targetNarratorIds[0] : null;
	const groupBy = input.group_by ?? "none";
	const singlePageable =
		queries.length === 1 &&
		targetNarratorIds.length === 1 &&
		groupBy === "none" &&
		(input.sort === "newest" || input.sort === "oldest");
	const groupedAll = input.group_by === "conversation" && targetNarratorIds.includes(null);
	const fetchLimit = groupedAll ? RECALL_LIMITS.maxResults + 1 : limit + 1;
	const lists: { query: string; rows: RecallMessageResult }[] = [];
	const queryCache = new Map<string, RecallMessageResult>();
	for (const query of queries) {
		signal.throwIfAborted();
		const text = sanitizeQuery(query);
		if (!text)
			return {
				isError: true,
				output:
					"A search query has no keywords after sanitization. Use plain keywords; to browse without keywords, use read_conversation.",
			};
		for (const target of targetNarratorIds) {
			signal.throwIfAborted();
			const cacheKey = `${text.toLowerCase()}\0${target ?? ""}`;
			const cachedRows = queryCache.get(cacheKey);
			if (cachedRows) {
				lists.push({ query, rows: cachedRows });
				continue;
			}
			const rows = await searchStore.searchRecallMessages({
				text,
				strategy: globalStrategy(text),
				limit: target === null ? fetchLimit : limit + 1,
				narratorId: target,
				roles: input.roles,
				origins: input.origins,
				...(input.sender_kinds ? { senderKinds: input.sender_kinds } : {}),
				...(input.sender_ids ? { senderIds: input.sender_ids } : {}),
				...(input.search_cursor ? { cursor: input.search_cursor } : {}),
				cursorPaging: singlePageable,
				sort:
					input.sort === "newest" || input.sort === "oldest" || input.sort === "relevance"
						? input.sort
						: undefined,
				...(timeFilter?.from ? { createdFrom: timeFilter.from } : {}),
				...(timeFilter?.to ? { createdTo: timeFilter.to } : {}),
				previewChars: 300,
				signal,
			});
			queryCache.set(cacheKey, rows);
			lists.push({ query, rows });
		}
	}
	signal.throwIfAborted();
	// Interleave query/target ranks instead of letting the first alternative consume the budget.
	const unique = new Map<string, SearchResultItem>();
	for (let rank = 0; rank < fetchLimit; rank++) {
		for (const entry of lists) {
			const row = entry.rows[rank];
			if (!row) continue;
			const previous = unique.get(row.messageId);
			if (previous) {
				if (!previous.matchedQueries.includes(entry.query))
					previous.matchedQueries.push(entry.query);
				continue;
			}
			unique.set(row.messageId, {
				id: row.messageId,
				narratorId: row.narratorId,
				narratorTitle: row.narratorTitle,
				...(row.ownerNarratorId ? { ownerNarratorId: row.ownerNarratorId } : {}),
				role: row.role,
				origin: row.origin ?? "unknown",
				...(row.sender ? { sender: row.sender } : {}),
				...(row.seq != null ? { seq: row.seq } : {}),
				...(row.hitKind ? { hitKind: row.hitKind } : {}),
				...(row.toolUseId ? { toolUseId: row.toolUseId } : {}),
				...(row.toolName ? { toolName: row.toolName } : {}),
				createdAt: row.createdAt,
				snippet: row.snippet.replace(/\n/g, " ").slice(0, 300),
				matchedQueries: [entry.query],
			});
		}
	}
	const candidates = [...unique.values()];
	if ((input.sort === "oldest" || input.sort === "newest") && lists.length > 1) {
		const ascending = input.sort === "oldest";
		const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
		candidates.sort(
			(a, b) =>
				(ascending ? compare(a.createdAt, b.createdAt) : compare(b.createdAt, a.createdAt)) ||
				compare(a.id, b.id),
		);
	}
	const { results, groupedTruncated } =
		groupBy === "conversation"
			? groupResultsByConversation(candidates, limit)
			: { results: candidates.slice(0, limit), groupedTruncated: candidates.length > limit };
	let nextCursor: RecallSearchCursor | null = null;
	if (singlePageable) {
		const rows = lists[0]?.rows;
		const last = results.at(-1);
		const windowReached = Boolean(rows?.scanTruncated);
		if (last && results.length === limit && ((rows?.length ?? 0) > limit || windowReached))
			nextCursor = { createdAt: last.createdAt, id: last.id };
		else if (windowReached && rows?.nextCursor) nextCursor = rows.nextCursor;
	}
	const hasMore =
		nextCursor !== null || groupedTruncated || lists.some((entry) => entry.rows.length > limit);
	const filters = {
		roles: input.roles,
		origins: input.origins,
		...(input.sender_kinds ? { senderKinds: input.sender_kinds } : {}),
		...(input.sender_ids ? { senderIds: input.sender_ids } : {}),
		...(groupBy !== "none" ? { groupBy } : {}),
		...(timeFilter ? { timeFilter } : {}),
	};
	const scope = input.narrator_ids?.length
		? `${targetNarratorIds.length} selected conversation(s)`
		: narratorId === null
			? "all conversations (explicit cross-narrator scope)"
			: `conversation ${narratorId}`;
	const senderSummary =
		input.sender_kinds || input.sender_ids
			? ` Sender kinds: ${input.sender_kinds?.join(", ") ?? "all"}; sender IDs: ${input.sender_ids?.join(", ") ?? "all"}.`
			: "";
	const lines = [
		results.length
			? `Showing ${results.length} matching message(s) in ${scope}${describeTimeFilter(timeFilter)}${groupBy === "conversation" ? " (grouped by conversation)" : ""}.`
			: `No matching messages in ${scope}${describeTimeFilter(timeFilter)}. This does not mean the conversation has no history.`,
		`Queries: ${JSON.stringify(queries)}. Total result limit: ${limit}. Roles: ${input.roles?.join(", ") ?? "all"}; origins: ${input.origins?.join(", ") ?? "all (including unknown legacy provenance)"}.${senderSummary}`,
	];
	for (const result of results) {
		const senderTag = result.sender ? `  sender=${formatSender(result.sender)}` : "";
		const seqTag = result.seq != null ? `  seq=${result.seq}` : "";
		const hitTag = result.toolUseId
			? `  hit=tool:${result.toolName ?? "tool"}(toolUseId=${result.toolUseId})`
			: result.hitKind && result.hitKind !== "text"
				? `  hit=${result.hitKind}`
				: "";
		lines.push(
			`\n- [${result.role}; origin=${result.origin}] message ${result.id}${seqTag}${senderTag}  narrator=${result.narratorId}${result.narratorTitle ? ` (${JSON.stringify(result.narratorTitle)})` : ""}${result.ownerNarratorId && result.ownerNarratorId !== result.narratorId ? `  owner=${result.ownerNarratorId}` : ""}${hitTag}  at ${result.createdAt}\n  ${result.snippet}`,
		);
	}
	if (results[0]) {
		const firstToolHit = results.find((item) => item.toolUseId);
		lines.push(
			`\nSnippets are previews, not the complete source. Read the first hit: ${JSON.stringify({ action: "read_message", message_id: results[0].id, ...continuationScope(results[0].narratorId, currentNarratorId) })}.${firstToolHit ? ` Read matched tool call: ${JSON.stringify({ action: "read_tool_call", tool_call_id: firstToolHit.toolUseId, ...continuationScope(firstToolHit.narratorId, currentNarratorId) })}.` : ""} Use each hit's IDs to read another.`,
		);
	}
	if (nextCursor) {
		const pageArgs = {
			action: "search",
			query: queries[0],
			sort: input.sort,
			...(targetNarratorIds[0] === null
				? { all_narrators: true }
				: continuationScope(targetNarratorIds[0], currentNarratorId)),
			...(input.sender_kinds ? { sender_kinds: input.sender_kinds } : {}),
			...(input.sender_ids ? { sender_ids: input.sender_ids } : {}),
			...(input.roles ? { roles: input.roles } : {}),
			...(input.origins ? { origins: input.origins } : {}),
			...(timeFilter?.from ? { from: timeFilter.from } : {}),
			...(timeFilter?.to ? { to: timeFilter.to } : {}),
			search_cursor: nextCursor,
			limit,
		};
		lines.push(`\nNext page: ${JSON.stringify(pageArgs)}`);
	} else if (hasMore)
		lines.push(
			`More matches exist. Narrow query/sender_kinds/roles/origins/time, or browse a matching conversation with read_conversation.${input.sort === "relevance" || input.sort === undefined ? ' Relevance is top-K only; to page through every match, rerun with sort "newest" or "oldest" and follow search_cursor.' : ""}`,
		);
	const scanTruncated = lists.some((entry) => entry.rows.scanTruncated);
	const unranked = lists.some((entry) => entry.rows.unranked);
	if (scanTruncated && !nextCursor)
		lines.push(
			`Search bound reached: only the ${input.sort === "oldest" ? "oldest" : "newest"} part of a conversation's matches (or, for terms under 3 characters, of its messages) was examined. Use longer or more specific keywords, a time range, or read_conversation to reach the rest.${input.sort === "relevance" || input.sort === undefined ? ' Rerun with sort "newest" or "oldest" and follow search_cursor to page through every match.' : ""}`,
		);
	if (unranked)
		lines.push(
			"A keyword is too common to rank by relevance cheaply; those matches are listed newest first.",
		);
	return {
		output: lines.join("\n"),
		title: `Recall: ${queries.length === 1 ? queries[0] : `${queries.length} alternatives`}`,
		metadata: {
			action: "search",
			...(queries.length === 1 ? { query: queries[0] } : { queries }),
			results,
			hasMore,
			...(nextCursor ? { nextCursor } : {}),
			...(scanTruncated ? { scanTruncated } : {}),
			...(unranked ? { unranked } : {}),
			limit,
			narratorId,
			...(input.narrator_ids?.length ? { narratorIds: targetNarratorIds } : {}),
			...filters,
		},
	};
}

// ---------------------------------------------------------------------------
// read_conversation
// ---------------------------------------------------------------------------

async function handleReadConversation(
	input: RecallArguments,
	currentNarratorId: string,
	timeFilter: TimeFilter | undefined,
	signal: AbortSignal,
): Promise<ToolResult> {
	const narratorId = input.narrator_id ?? currentNarratorId;
	const includeToolCalls =
		input.include_tool_calls ?? Boolean(input.tool_names?.length || input.only_with_tools);
	const { recallConversation } = await import("../../../services/search/recall-store");
	const snapshot = await recallConversation(
		{
			narratorId,
			messageId: input.message_id ?? null,
			limit: input.limit ?? RECALL_LIMITS.defaultResults,
			direction: input.direction ?? (input.message_id ? "around" : "older"),
			cursor: input.cursor,
			roles: input.roles,
			origins: input.origins,
			...(input.sender_kinds ? { senderKinds: input.sender_kinds } : {}),
			...(input.sender_ids ? { senderIds: input.sender_ids } : {}),
			...(input.tool_names ? { toolNames: input.tool_names } : {}),
			...(input.only_with_tools ? { onlyWithTools: true } : {}),
			includeToolCalls,
			...(timeFilter?.from ? { createdFrom: timeFilter.from } : {}),
			...(timeFilter?.to ? { createdTo: timeFilter.to } : {}),
		},
		signal,
	);
	signal.throwIfAborted();
	if (!snapshot.narrator) return { isError: true, output: `Narrator ${narratorId} was not found.` };
	if (snapshot.messageMissing)
		return {
			isError: true,
			output: `Message ${input.message_id} is not in conversation ${narratorId}. Use a message ID returned for this conversation; an owner ID and a fork's history scope can differ.`,
		};
	const toolsByMessage = new Map<string, ConversationToolCall[]>();
	for (const tool of snapshot.tools) {
		const list = toolsByMessage.get(tool.message_id) ?? [];
		list.push({
			toolUseId: tool.tool_use_id,
			toolName: tool.tool_name,
			status: tool.status,
			summary: tool.summary,
		});
		toolsByMessage.set(tool.message_id, list);
	}
	const messages: ConversationMessage[] = snapshot.rows.map((row) => ({
		id: row.id,
		seq: row.seq,
		role: row.role,
		origin: row.origin ?? "unknown",
		...(row.sender ? { sender: row.sender } : {}),
		text: row.content_text ?? "",
		truncated: row.truncated,
		createdAt: row.created_at,
		...(toolsByMessage.has(row.id) ? { toolCalls: toolsByMessage.get(row.id) } : {}),
	}));
	const lines = [
		`Narrator: ${snapshot.narrator.title ?? narratorId} [${narratorId}]`,
		`Showing ${messages.length} message preview(s), in chronological order. Roles: ${input.roles?.join(", ") ?? "all"}; origins: ${input.origins?.join(", ") ?? "all"}.${input.sender_kinds ? ` Sender kinds: ${input.sender_kinds.join(", ")}.` : ""}${input.sender_ids ? ` Sender IDs: ${input.sender_ids.join(", ")}.` : ""}${input.tool_names ? ` Tool filter: ${input.tool_names.join(", ")}.` : ""}${describeTimeFilter(timeFilter)}`,
		`Tool summaries: ${includeToolCalls ? "included (effective fork lineage)" : "omitted; set include_tool_calls:true to investigate tool evidence"}.`,
	];
	for (const message of messages) {
		const senderSuffix = message.sender ? `; sender=${formatSender(message.sender)}` : "";
		lines.push(
			`\n[seq=${message.seq}] ${message.role}; origin=${message.origin}${senderSuffix} (${message.id}) at ${message.createdAt}:\n  ${message.text.replace(/\n/g, "\n  ")}${message.truncated ? "\n  [Preview truncated; use read_message for the complete source.]" : ""}`,
		);
		for (const tool of message.toolCalls ?? [])
			lines.push(
				`  [${tool.status}] ${tool.toolName}: ${tool.summary} (toolUseId=${tool.toolUseId})`,
			);
	}
	const scope = continuationScope(narratorId, currentNarratorId);
	const filterArguments = {
		...(input.roles ? { roles: input.roles } : {}),
		...(input.origins ? { origins: input.origins } : {}),
		...(input.sender_kinds ? { sender_kinds: input.sender_kinds } : {}),
		...(input.sender_ids ? { sender_ids: input.sender_ids } : {}),
		...(input.tool_names ? { tool_names: input.tool_names } : {}),
		...(input.only_with_tools ? { only_with_tools: true } : {}),
		...(timeFilter?.from ? { from: timeFilter.from } : {}),
		...(timeFilter?.to ? { to: timeFilter.to } : {}),
		...(includeToolCalls ? { include_tool_calls: true } : {}),
	};
	const pagination = snapshot.pagination;
	if (pagination.hasOlder && pagination.olderCursor !== null)
		lines.push(
			`\nOlder page: ${JSON.stringify({ action: "read_conversation", ...scope, ...filterArguments, direction: "older", cursor: pagination.olderCursor, limit: input.limit ?? RECALL_LIMITS.defaultResults })}`,
		);
	if (pagination.hasNewer && pagination.newerCursor !== null)
		lines.push(
			`\nNewer page: ${JSON.stringify({ action: "read_conversation", ...scope, ...filterArguments, direction: "newer", cursor: pagination.newerCursor, limit: input.limit ?? RECALL_LIMITS.defaultResults })}`,
		);
	if (messages[0])
		lines.push(
			`\nComplete message body: ${JSON.stringify({ action: "read_message", ...scope, message_id: messages[0].id })}`,
		);
	else
		lines.push(
			"No messages match this page and these filters. Do not infer that the conversation has no history.",
		);
	return {
		output: lines.join("\n"),
		title: `Conversation: ${snapshot.narrator.title ?? narratorId}`,
		metadata: {
			action: "read_conversation",
			narratorId,
			narratorTitle: snapshot.narrator.title,
			model: snapshot.narrator.model,
			messages,
			pagination,
		},
	};
}

// ---------------------------------------------------------------------------
// read_tool_call
// ---------------------------------------------------------------------------

async function handleReadToolCall(
	input: RecallArguments,
	currentNarratorId: string,
	signal: AbortSignal,
): Promise<ToolResult> {
	const { recallToolCallPage } = await import("../../../services/search/recall-store");
	const targetNarratorId = input.narrator_id ?? (input.all_narrators ? null : currentNarratorId);
	if (input.tool_call_ids?.length) {
		const ids = [...new Set(input.tool_call_ids)];
		const part = input.part ?? "both";
		const totalBudget = input.max_chars ?? RECALL_LIMITS.defaultPageChars;
		const fieldsPerItem = part === "both" ? 2 : 1;
		const perItemMaxChars = Math.max(1, Math.floor(totalBudget / (ids.length * fieldsPerItem)));
		const sections: string[] = [];
		const batchResults: Array<{
			toolCallId: string;
			found: boolean;
			metadata?: Record<string, unknown>;
		}> = [];
		for (const toolCallId of ids) {
			signal.throwIfAborted();
			const item = await recallToolCallPage(
				{
					toolCallId,
					narratorId: targetNarratorId,
					part: input.part ?? "both",
					offset: 0,
					maxChars: perItemMaxChars,
				},
				signal,
			);
			if (!item) {
				sections.push(`=== Tool call ${toolCallId} ===\nNot found in requested scope.`);
				batchResults.push({ toolCallId, found: false });
				continue;
			}
			sections.push(`=== Tool call ${toolCallId} ===\n${item.output}`);
			batchResults.push({
				toolCallId,
				found: true,
				metadata: item.metadata as Record<string, unknown> | undefined,
			});
		}
		return {
			output: sections.join("\n\n"),
			title: `Tool calls (${ids.length})`,
			metadata: {
				action: "read_tool_call",
				batch: true,
				results: batchResults,
			},
		};
	}
	const result = await recallToolCallPage(
		{
			toolCallId: input.tool_call_id ?? "",
			narratorId: targetNarratorId,
			part: input.part ?? "both",
			offset: input.offset ?? 0,
			maxChars: input.max_chars ?? RECALL_LIMITS.defaultPageChars,
		},
		signal,
	);
	if (!result)
		return {
			isError: true,
			output: `Tool call ${input.tool_call_id} was not found in the requested scope. Use a toolUseId from include_tool_calls:true, not a message ID or ledger row ID. Other conversations require explicit all_narrators:true approval.`,
		};
	type PageCursor = { hasMore: boolean; nextOffset: number | null };
	const metadata = result.metadata as
		| {
				narratorId?: string;
				pages?: Partial<Record<"input" | "output", PageCursor | null>>;
				question?: { questions?: PageCursor | null; answers?: PageCursor | null } | null;
		  }
		| undefined;
	const next: string[] = [];
	const continuations = new Set<string>();
	const addContinuation = (label: string, part: "input" | "output", page?: PageCursor | null) => {
		if (!page?.hasMore || page.nextOffset === null) return;
		const key = `${part}:${page.nextOffset}`;
		if (continuations.has(key)) return;
		continuations.add(key);
		next.push(
			`${label}: ${JSON.stringify({ action: "read_tool_call", ...continuationScope(targetNarratorId ?? metadata?.narratorId ?? currentNarratorId, currentNarratorId), tool_call_id: input.tool_call_id, part, offset: page.nextOffset, max_chars: input.max_chars ?? RECALL_LIMITS.defaultPageChars })}`,
		);
	};
	addContinuation("Continue input", "input", metadata?.pages?.input);
	addContinuation("Continue output", "output", metadata?.pages?.output);
	// Async answers may outlive the short launch input. They must have their own way forward.
	addContinuation("Continue saved questions", "input", metadata?.question?.questions);
	addContinuation("Continue saved answers", "input", metadata?.question?.answers);
	return { ...result, output: [result.output, ...next].join("\n") };
}

/** Like outline's bounded results: the executor must not cut the head of an exact page. */
function boundedResult(result: ToolResult): ToolResult {
	if (result.isError) return result;
	if (Buffer.byteLength(result.output, "utf8") > 512 * 1024) {
		return {
			isError: true,
			output:
				"This Recall response exceeds its bounded output budget. Use a smaller limit/max_chars, narrower roles/origins, or omit include_tool_calls, then retry. No partial page was returned.",
		};
	}
	// This flag means the tool owns truncation/pagination, not that this page lost text.
	return { ...result, truncated: true };
}

function continuationScope(narratorId: string, currentNarratorId: string) {
	return {
		narrator_id: narratorId,
		...(narratorId !== currentNarratorId ? { all_narrators: true } : {}),
	};
}

async function handleReadMessage(
	input: RecallArguments,
	currentNarratorId: string,
	signal: AbortSignal,
): Promise<ToolResult> {
	const narratorId = input.narrator_id ?? currentNarratorId;
	const { recallMessage } = await import("../../../services/search/recall-store");
	if (input.message_ids?.length) {
		const ids = [...new Set(input.message_ids)];
		const perItemMaxChars = Math.max(
			1,
			Math.floor((input.max_chars ?? RECALL_LIMITS.defaultPageChars) / ids.length),
		);
		const sections: string[] = [];
		const batchResults: Array<{
			messageId: string;
			found: boolean;
			page?: Record<string, unknown>;
		}> = [];
		for (const messageId of ids) {
			signal.throwIfAborted();
			const page = await recallMessage(
				{
					narratorId,
					messageId,
					offset: 0,
					maxChars: perItemMaxChars,
				},
				signal,
			);
			if (!page) {
				sections.push(`=== Message ${messageId} ===\nNot found in conversation ${narratorId}.`);
				batchResults.push({ messageId, found: false });
				continue;
			}
			const length = Array.from(page.text).length;
			const itemLines = [
				`=== Message ${page.messageId} (seq=${page.seq}, ${page.role}, origin=${page.origin ?? "unknown"}${page.sender ? `, sender=${formatSender(page.sender)}` : ""}, at ${page.createdAt}) ===`,
				`Unicode code points [${page.offset}, ${page.offset + length}) of ${page.totalChars}.`,
				page.text,
			];
			for (const tool of page.toolCalls ?? []) {
				itemLines.push(
					`Tool evidence: ${tool.toolName} [${tool.status}] ${tool.summary} (toolUseId=${tool.toolUseId}).`,
				);
			}
			if (page.hasMore && page.nextOffset !== null) {
				itemLines.push(
					`Continue: ${JSON.stringify({ action: "read_message", ...continuationScope(narratorId, currentNarratorId), message_id: page.messageId, offset: page.nextOffset, max_chars: perItemMaxChars })}`,
				);
			}
			sections.push(itemLines.join("\n"));
			const { originLabel: _displayOnlyLabel, ...cleanPage } = page as typeof page & {
				originLabel?: unknown;
			};
			batchResults.push({ messageId, found: true, page: cleanPage });
		}
		return {
			output: sections.join("\n\n"),
			title: `Messages (${ids.length})`,
			metadata: {
				action: "read_message",
				batch: true,
				narratorId,
				results: batchResults,
			},
		};
	}
	const page = await recallMessage(
		{
			narratorId,
			messageId: input.message_id ?? "",
			offset: input.offset ?? 0,
			maxChars: input.max_chars ?? RECALL_LIMITS.defaultPageChars,
		},
		signal,
	);
	if (!page)
		return {
			isError: true,
			output: `Message ${input.message_id} is not in conversation ${narratorId}. Use the narrator_id and message ID from a Recall result; IDs do not grant access to another conversation.`,
		};
	const length = Array.from(page.text).length;
	const lines = [
		`Message ${page.messageId} in ${page.narratorTitle ?? narratorId} [${narratorId}], seq=${page.seq}, bodyRevision=${page.bodyRevision}.`,
		`Role: ${page.role}; stored origin: ${page.origin ?? "unknown (legacy provenance, not verified human)"}${page.sender ? `; sender: ${formatSender(page.sender)}` : ""}. Created: ${page.createdAt}.`,
		`Stored message text, Unicode code points [${page.offset}, ${page.offset + length}) of ${page.totalChars}. Tool outputs and attachment bytes are not part of this text.`,
		"\n--- Stored message text ---\n",
		page.text,
	];
	if (page.omittedBlocks?.length)
		lines.push(`\nNon-text blocks: ${page.omittedBlocks.join(", ")}.`);
	for (const tool of page.toolCalls ?? [])
		lines.push(
			`Tool evidence: ${tool.toolName} [${tool.status}] ${tool.summary} (toolUseId=${tool.toolUseId}).`,
		);
	if (page.hasMore && page.nextOffset !== null)
		lines.push(
			`\nContinue this message: ${JSON.stringify({ action: "read_message", ...continuationScope(narratorId, currentNarratorId), message_id: page.messageId, offset: page.nextOffset, max_chars: input.max_chars ?? RECALL_LIMITS.defaultPageChars })}`,
		);
	// origin_label is display-only provenance; never forward it to model text or metadata.
	const { originLabel: _displayOnlyLabel, ...messagePage } = page as typeof page & {
		originLabel?: unknown;
	};
	return {
		output: lines.join("\n"),
		title: `Message: ${page.messageId}`,
		metadata: {
			action: "read_message",
			...messagePage,
			truncated: page.offset > 0 || page.hasMore,
		},
	};
}
