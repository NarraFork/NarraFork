import type { RecallConversationSnapshot } from "../../db-worker/recall-reader";
import { RECALL_LIMITS } from "../../recall-contract";
import type { ToolResult } from "../types";
import { quoteExcerpt, splitRecallQuotes } from "./recall-quotes";
import { type RecallArguments, recallCall } from "./recall-schema";

type Row = RecallConversationSnapshot["rows"][number];
type Interaction = RecallConversationSnapshot["tools"][number];
interface Matches {
	results: { id: string; snippet: string }[];
	hasMore: boolean;
	scanTruncated: boolean;
	unranked: boolean;
}
type Link = string | { label: string; selected: string; excerpt: string };
interface Entry {
	row: Row;
	tools: Interaction[];
	text: string;
	distance: number;
	breakBefore?: boolean;
	links: Link[];
}

const length = (text: string) => Array.from(text).length;
function clip(text: string, max: number) {
	const chars = Array.from(text);
	return chars.length <= max
		? text
		: `${chars
				.slice(0, Math.max(0, max - 1))
				.join("")
				.trimEnd()}…`;
}
function speaker(row: Row) {
	if (row.questionMessageId) return "question receipt";
	if (row.role === "assistant") return "AI";
	// A user-role envelope may be a generated follow-up. Even an attributed
	// approval is not evidence that its owner wrote the continuation prompt.
	if (row.origin !== "user" || !row.sender?.id) return "unverified input";
	const account = clip(row.sender.name || row.sender.id, 32);
	return row.hasComposerDocument ? `input:${account}` : `unverified input; account:${account}`;
}
function interaction(tool: Interaction) {
	const parts = [tool.tool_name, tool.tool_use_id, `call=${tool.status}`];
	if (tool.summary && tool.summary !== tool.tool_name) parts.push(tool.summary);
	if (tool.permissionDecidedBy) parts.push(`permission=${tool.permissionDecidedBy}`);
	if (tool.questionStatus) parts.push(`question=${tool.questionStatus}`);
	if (tool.questionDecidedBy) parts.push(`decidedBy=${tool.questionDecidedBy}`);
	if (tool.answerMessageId) parts.push(`receipt=${tool.answerMessageId}`);
	return parts.join(" ");
}

const CONTEXT_ROW_CHARS = 500;

/** Split space evenly, satisfying shorter requests first and returning unused
 * space to longer ones. Only the allocation is sorted, never the excerpts. */
function allocate(sizes: number[], budget: number, minimum: number): number[] {
	const grants = [...sizes];
	const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
	for (const [rank, i] of order.entries()) {
		const share = Math.floor(budget / (sizes.length - rank));
		const amount = Math.min(sizes[i], budget, Math.max(minimum, share));
		grants[i] = amount < minimum && amount < sizes[i] ? 0 : amount;
		budget -= grants[i];
	}
	return grants;
}

function fitExcerpts(parts: string[], budget: number): string[] {
	// Don't spend the last few characters on a bare quote number.
	const grants = allocate(parts.map(length), budget, 20);
	return parts.map((part, i) => (grants[i] ? clip(part, grants[i]) : ""));
}

const indent = (text: string) => text.replace(/\n/g, "\n  ");

function fitLinks(links: Link[], budget: number): string[] {
	// Charge all source labels and selected passages before adding surrounding text.
	const main = links.map(
		(link) => `\n  ${typeof link === "string" ? indent(link) : link.label + link.selected}`,
	);
	const spare = budget - main.reduce((sum, line) => sum + length(line), 0);
	if (spare < 0) return fitExcerpts(main, budget);
	if (!spare || links.every((link) => typeof link === "string")) return main;
	const extra = allocate(
		links.map((link) =>
			typeof link === "string" ? 0 : length(link.excerpt) - length(link.selected),
		),
		spare,
		0,
	);
	return links.map((link, i) => {
		if (typeof link === "string" || !extra[i]) return main[i];
		const excerpt = quoteExcerpt(link.excerpt, link.selected, length(link.selected) + extra[i]);
		return `\n  ${link.label}${excerpt ?? link.selected}`;
	});
}

/** Focus and links get space before adjacent context. Do not infer decisions from order. */
function formatEntries(entries: Entry[], budget: number) {
	const chosen = new Map<Entry, string>();
	const excerpts: { item: Entry; text: string }[] = [];
	let left = budget;
	const priority = [...entries].sort((a, b) => a.distance - b.distance);
	for (const item of priority) {
		const { row, distance } = item;
		const prefix = `${item.breakBefore ? "…\n" : ""}[${distance === 0 ? "*" : ""}${row.seq} ${speaker(row)}${row.inherited ? " inherited" : ""} ${row.id}] `;
		const space = length(prefix) + 1;
		if (left < space + 32) continue;
		chosen.set(item, prefix);
		left -= space + 32;
	}
	for (const item of priority) {
		const prefix = chosen.get(item);
		if (!prefix) continue;
		// Focused links are evidence. Neighbouring quotes are optional and must
		// never take the budget still needed by another row's reply.
		const focus = item.distance === 0;
		const content = indent([item.text, ...item.tools.map(interaction)].filter(Boolean).join("\n"));
		const cap = focus ? Math.min(1500, left + 32) : CONTEXT_ROW_CHARS;
		let text = clip(content, Math.min(cap, left + 32));
		if (item.links.length) {
			// Apply the row cap now. Later rows can still free space for adjacent quotes.
			const parts = fitLinks(item.links, cap - length(text));
			if (focus) {
				text += parts.join("");
			} else {
				for (const part of parts) if (part) excerpts.push({ item, text: part });
			}
		}
		left += 32 - length(text);
		chosen.set(item, prefix + text);
	}
	const quoted = fitExcerpts(
		excerpts.map((part) => part.text),
		left,
	);
	for (const [i, { item }] of excerpts.entries()) {
		chosen.set(item, chosen.get(item) + quoted[i]);
	}
	return entries.flatMap((item) => chosen.get(item) ?? []);
}

/** One conversation per request, including its visible fork prefix. Links never widen it. */
export async function readDialogue(
	input: RecallArguments,
	narratorId: string,
	time: { from?: string; to?: string } | undefined,
	signal: AbortSignal,
	matches?: Matches,
): Promise<ToolResult> {
	const { recallConversation, recallMessage } =
		await import("../../../services/search/recall-store");
	const max = input.max_chars ?? RECALL_LIMITS.defaultPageChars;
	const deadlineAt = Date.now() + 30_000;
	const targets = matches ? matches.results.map((hit) => hit.id) : [input.message_id ?? null];
	const entries = new Map<string, Entry>();
	const follows = new Set<string>();
	let pagination: RecallConversationSnapshot["pagination"] | undefined;
	let scanTruncated = !!matches?.scanTruncated;
	const focuses = new Set(targets.filter((id): id is string => id !== null));
	const notes: string[] = [];
	const base = { narratorId, dialogue: true, includeToolCalls: true };
	const limit = Math.min(
		input.limit ?? (input.message_id ? 9 : 10),
		Math.max(1, Math.floor((max - 300) / 130)),
	);
	const failure = (output: string) => ({ output, isError: true });
	for (const messageId of targets) {
		signal.throwIfAborted();
		// Filters select the hits, not their neighbours. One bounded window per hit.
		const page = await recallConversation(
			{
				...base,
				messageId,
				limit: matches ? 9 : limit,
				...(messageId
					? { direction: "around" as const }
					: {
							direction: input.direction ?? "older",
							cursor: input.cursor,
							senderKinds: input.sender_kinds,
							senderIds: input.sender_ids,
							createdFrom: time?.from,
							createdTo: time?.to,
						}),
			},
			signal,
			{ deadlineAt },
		);
		if (!page.narrator) return failure("Conversation unavailable.");
		const index = page.rows.findIndex((row) => row.id === messageId);
		if (messageId && (page.messageMissing || index < 0))
			return failure(
				"This message is unavailable in dialogue. Use read_message for a visible original, or repeat the search.",
			);
		scanTruncated ||= !!page.scanTruncated;
		if (!matches) pagination = page.pagination;
		for (const [i, row] of page.rows.entries()) {
			if (i > 0) follows.add(row.id);
			const distance = index < 0 ? 1 : Math.abs(i - index);
			const seen = entries.get(row.id);
			if (seen && (seen.row.seq !== row.seq || seen.row.bodyRevision !== row.bodyRevision))
				return failure("History changed while reading context. Retry Recall.");
			if (seen && seen.distance <= distance) continue;
			const tools = page.tools.filter((tool) => tool.message_id === row.id);
			let text = (row.content_text ?? "").trim();
			if (row.truncated) text += "…";
			entries.set(row.id, { row, tools, text, distance, links: [] });
		}
	}
	const ordered = [...entries.values()].sort(
		(a, b) => a.row.seq - b.row.seq || (a.row.id < b.row.id ? -1 : 1),
	);
	for (const item of ordered.slice(1)) item.breakBefore = !follows.has(item.row.id);
	// Never recursively follow a reference. Only expand verified visible originals;
	// a quote from an old fork, partial page, or changed source stays unverified.
	let readsLeft = 5;
	const originals = new Map<string, Awaited<ReturnType<typeof recallMessage>>>();
	async function original(id: string) {
		if (!originals.has(id) && readsLeft > 0) {
			readsLeft--;
			try {
				const page = await recallMessage(
					{ narratorId, messageId: id, offset: 0, maxChars: RECALL_LIMITS.maxPageChars },
					signal,
					{ deadlineAt },
				);
				const row = entries.get(id)?.row;
				originals.set(
					id,
					page &&
						(!row ||
							((row.bodyRevision === undefined || row.bodyRevision === page.bodyRevision) &&
								row.seq === page.seq))
						? page
						: null,
				);
			} catch (error) {
				// A single oversized optional source must not bury an otherwise readable exchange.
				if (!(error instanceof Error && "code" in error && error.code === "DB_READ_BUDGET"))
					throw error;
				originals.set(id, null);
			}
		}
		return originals.get(id);
	}
	// Focused rows get first use of the shared read budget. Then recover replies
	// behind long quotes, newest first, without looking up any of their targets.
	const priority = [...ordered].reverse().sort((a, b) => a.distance - b.distance);
	for (const item of priority) {
		const { row, links, tools } = item;
		const focused = focuses.has(row.id);
		if (
			!focused &&
			(row.role !== "user" || row.questionMessageId || !row.content_text?.includes("> [quote] "))
		)
			continue;
		const hit = matches?.results.find((hit) => hit.id === row.id);
		const body =
			row.truncated && !row.questionMessageId && (row.role === "user" || !hit)
				? await original(row.id)
				: undefined;
		if (body) item.text = clip(body.text, 1200);
		if (hit?.snippet && row.truncated) item.text = `Match excerpt: ${hit.snippet}`;
		if (
			row.role === "user" &&
			!row.questionMessageId &&
			(!row.truncated || (body && !body.hasMore))
		) {
			const split = splitRecallQuotes(body?.text ?? row.content_text ?? "");
			if (split.quotes.length) item.text = clip(split.text, 900);
			for (const [i, quote] of split.quotes.entries()) {
				if (!focused) {
					// Preserve what the reply refers to without resolving another message.
					// Format the writer's words first, then spend remaining space on the quote.
					links.push(
						`${i + 1}. Quoted: ${length(quote.text) > CONTEXT_ROW_CHARS ? clip(quote.text, 100) : quote.text}`,
					);
					continue;
				}
				const source =
					quote.kind === "message" && quote.id !== row.id ? await original(quote.id) : null;
				const excerpt =
					source &&
					!source.hasMore &&
					source.seq <= row.seq &&
					(source.role === "assistant" || source.role === "user") &&
					source.origin !== "system" &&
					!source.omittedBlocks?.some((kind) =>
						["tool_loaded", "tool_unloaded", "system_injection", "compact"].includes(kind),
					)
						? quoteExcerpt(source.text, quote.text, 300)
						: null;
				if (source && excerpt) {
					// A selection longer than the excerpt already occupies its entire 300-code-point cap.
					links.push({
						label: `${i + 1}. Quotes ${source.messageId} (${source.role === "assistant" ? "AI" : "input"}), excerpt: `,
						selected: indent(quote.text.length > excerpt.length ? excerpt : quote.text),
						excerpt: indent(excerpt),
					});
				} else {
					links.push(`${i + 1}. Unverified ${quote.kind} quote: ${clip(quote.text, 100)}`);
				}
			}
		}
		if (!focused) continue;
		const related =
			row.questionMessageId ??
			tools.find((t) => t.answerMessageId)?.answerMessageId ??
			row.triggerMessageId;
		if (!related || related === row.id) continue;
		const kind = row.questionMessageId
			? "Question"
			: tools.some((t) => t.answerMessageId === related)
				? "Receipt"
				: "Run trigger";
		if (entries.has(related)) links.push(`${kind}: ${related}`);
		else if (readsLeft > 0) {
			readsLeft--;
			const source = await recallConversation(
				{ ...base, messageId: related, direction: "around", limit: 1 },
				signal,
				{ deadlineAt },
			);
			const linked = source.rows.find((r) => r.id === related);
			if (linked)
				links.push(
					`${kind}: ${linked.id} ${clip(
						source.tools
							.filter((t) => t.message_id === related)
							.map(interaction)
							.join(" ") ||
							linked.content_text ||
							"",
						360,
					)}`,
				);
		}
	}
	signal.throwIfAborted();
	if (matches && ordered.length && max < 130 * ordered.length + 300)
		notes.push("Limited context; use message_id to focus.");
	if (scanTruncated) notes.push("Scan limit reached; more history may exist.");
	if (matches?.hasMore) notes.push("More hits: narrow the query or use action:search.");
	if (matches?.unranked) notes.push("Common terms: newest matches first.");
	if (!matches && pagination) {
		for (const direction of ["older", "newer"] as const) {
			if (!input.message_id && direction !== (input.direction ?? "older")) continue;
			const cursor = direction === "older" ? pagination.olderCursor : pagination.newerCursor;
			if (!cursor || !(direction === "older" ? pagination.hasOlder : pagination.hasNewer)) continue;
			const next = recallCall({
				...input,
				action: undefined,
				message_id: undefined,
				direction,
				cursor,
				time_range: undefined,
				from: time?.from,
				to: time?.to,
			});
			notes.push(`${direction}: ${JSON.stringify(next)}`);
		}
	}
	const heading = !ordered.length
		? "No dialogue found on this page."
		: focuses.size
			? "* focus · adjacent context"
			: "Dialogue";
	const footer = notes.join("\n");
	const lines = formatEntries(ordered, max - length(heading) - length(footer) - 4);
	if (
		(!matches && lines.length !== ordered.length) ||
		(!lines.length && length(footer) > max - length(heading) - 2)
	)
		return failure(
			"Page references exceed the dialogue budget. Increase options.max_chars or lower limit.",
		);
	const output = [heading, ...lines, footer].filter(Boolean).join("\n");
	return {
		title: "Recall: dialogue",
		output: clip(output, max),
		metadata: {
			action: "dialogue",
			narratorId,
			focus: [...focuses],
			pagination,
			scanTruncated,
			hasMore: matches?.hasMore,
		},
	};
}
