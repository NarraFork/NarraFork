/**
 * vlist-round-fold-jump.ts — Let a search jump reach assistant text folded into a
 * finished round at L1.
 *
 * At L1 a finished round folds its in-between assistant text into the round's
 * Process trace, two folds deep: the trace's own header fold, then the text row's
 * body. A search hit inside that text resolves to the trace (the only row of the
 * message on screen), and scrolling to it leaves the matched sentence hidden.
 *
 * These pure helpers find the folded row that holds the match and open the path to
 * it — trace header, the "earlier" range when the row sits in it, the row, and its
 * full body — so the shell can scroll to the row itself. They only ever OPEN: a
 * jump never folds something the reader opened.
 */

import { ADAPTER_ACTIVITY_MAX_VISIBLE, resolveTextExpansionPreference } from "./segment-adapter";
import {
	isTraceRowExpanded,
	isVListTextExpanded,
	setVListExpanded,
	setVListTextExpanded,
	type VListInteractionState,
} from "./vlist-interaction-state";

/** The folded text row a jump should open, inside its trace. */
export interface FoldedTextJumpRow {
	traceKey: string;
	rowKey: string;
	rowIndex: number;
	rowCount: number;
}

/** The parts of a render item these helpers read (structural; any list item fits). */
interface JumpSpecLike {
	spec: {
		key: string;
		kind: string;
		data?: unknown;
		lifecycleId?: string;
		textBodyPreferences?: Readonly<Record<string, { specKey: string; bodyKey?: string }>>;
	};
}

interface FoldedRowLike {
	key?: string;
	bodyText?: string | null;
	textSource?: { messageId?: string };
}

/** Drop inline Markdown markers from prose (never from code; see `visibleText`). */
function visibleProse(markdown: string): string {
	return markdown
		.replace(/!?\[([^\]]*)\]\((?:<[^>]*>|[^)\s]*)(?:\s+"[^"]*")?\)/gu, "$1")
		.replace(/<(https?:\/\/[^>\s]+)>/gu, "$1")
		.replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gmu, "")
		.replace(/~~/gu, "")
		.replace(/(^|[^\p{L}\p{N}])[*_]+|[*_]+(?=[^\p{L}\p{N}]|$)/gmu, "$1");
}

/**
 * The row's Markdown source as the reader sees it: inline markers, link syntax and
 * line-leading block markers dropped from prose. A quote is copied from the rendered
 * text, so "finished **successfully**" in the source must read "finished
 * successfully". Code renders literally, so a code span or fenced block keeps its
 * contents (`__init__` stays `__init__`) and loses only its backticks or fences.
 * Underscores and asterisks inside a word (snake_case, 2*3) stay.
 */
function visibleText(markdown: string): string {
	const parts: string[] = [];
	let prose = "";
	let fence: string | null = null;
	for (const line of markdown.split("\n")) {
		const marker = /^[ \t]{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
		if (fence === null && marker) {
			parts.push(visibleInline(prose));
			prose = "";
			fence = marker;
		} else if (
			fence !== null &&
			marker &&
			marker[0] === fence[0] &&
			marker.length >= fence.length
		) {
			fence = null;
		} else if (fence !== null) {
			parts.push(line);
		} else {
			prose += `${line}\n`;
		}
	}
	parts.push(visibleInline(prose));
	return parts.join("\n");
}

/** Prose with its code spans kept literal. */
function visibleInline(text: string): string {
	let out = "";
	let last = 0;
	for (const match of text.matchAll(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/gu)) {
		out += visibleProse(text.slice(last, match.index));
		out += match[2] ?? "";
		last = (match.index ?? 0) + match[0].length;
	}
	return out + visibleProse(text.slice(last));
}

/** Whitespace-free, case-folded form, so block boundaries and letter case do not matter. */
function compactText(text: string): string {
	return text.replace(/\s+/gu, "").toLocaleLowerCase();
}

const NEEDLE_PROBE_CHARS = 32;

/** Case-folded with whitespace kept (runs collapsed), so a term never spans two words. */
function wordText(text: string): string {
	return text.replace(/\s+/gu, " ").toLocaleLowerCase();
}

/** The whole needle as one run of words (a quote, or a search typed as a phrase). */
function phraseMatches(text: string, needle: string): boolean {
	const phrase = wordText(needle).trim();
	return phrase.length >= 2 && wordText(text).includes(phrase);
}

/**
 * The needle's start with all whitespace dropped: a quote whose selection crossed
 * a line or block break the row's text spells differently. The loosest match, so
 * it only decides when nothing better does.
 */
function compactPrefixMatches(text: string, needle: string): boolean {
	const probe = compactText(needle).slice(0, NEEDLE_PROBE_CHARS);
	return probe.length >= 2 && compactText(text).includes(probe);
}

/**
 * The needle as search terms: each appears somewhere in the row, in any case, the
 * way the search found the message. Matched with whitespace intact, as the search
 * does, so "typescript" is not found in "Type Script".
 */
function termsMatch(text: string, needle: string): boolean {
	// The same cleaning the search applies before splitting its terms
	// (`sanitizeQuery` in server/services/search/query.ts).
	const terms = needle
		.replace(/['"*(){}[\]^~@:;!&|,<>\\]/g, "")
		.split(/\s+/u)
		.map((term) => term.toLocaleLowerCase())
		.filter((term) => term.length > 0);
	if (terms.length < 2) return false;
	const body = wordText(text);
	return terms.every((term) => body.includes(term));
}

/**
 * The folded text row of one of `messageIds` that shows `needle`.
 *
 * Two shapes of needle reach a jump: a quote excerpt and a search query. Rows are
 * compared as rendered text (Markdown markers dropped, as a quote was copied) and
 * ranked by how strongly they show it, and the first row of the strongest kind
 * wins wherever it sits: the whole needle as one run of words, then every search
 * term (word boundaries intact), then the needle's start with whitespace dropped.
 * So an earlier row with the same words in another order never takes a quote's
 * jump, and a later row that only joins two words never takes a search's. A
 * complete match in the Markdown source (a search that hit a link's address) ranks
 * after the rendered text's complete matches but before any truncated prefix.
 *
 * Needle-only on purpose: without one there is no evidence the reader wants the
 * folded text rather than the message's visible rows, and the ordinary jump
 * already lands on the round's Process row.
 */
export function findFoldedTextJumpRow(
	items: readonly JumpSpecLike[],
	messageIds: readonly string[],
	needle: string | undefined,
): FoldedTextJumpRow | null {
	if (!needle || compactText(needle).length < 2) return null;
	const ids = new Set(messageIds.filter(Boolean));
	if (ids.size === 0) return null;
	// Complete matches first, the rendered text ahead of the Markdown source (a
	// link's address included, which the search also indexes); the truncated
	// compact prefix only when nothing complete matched anywhere.
	const ranks: readonly [(text: string, needle: string) => boolean, "text" | "source"][] = [
		[phraseMatches, "text"],
		[termsMatch, "text"],
		[phraseMatches, "source"],
		[termsMatch, "source"],
		[compactPrefixMatches, "text"],
		[compactPrefixMatches, "source"],
	];
	const best: (FoldedTextJumpRow | null)[] = ranks.map(() => null);
	for (const item of items) {
		if (item.spec.kind !== "activity-trace") continue;
		const rows = (item.spec.data as { items?: readonly FoldedRowLike[] } | null)?.items;
		if (!rows) continue;
		for (const [rowIndex, row] of rows.entries()) {
			const messageId = row.textSource?.messageId;
			if (!messageId || !ids.has(messageId) || !row.key) continue;
			const source = row.bodyText ?? "";
			const forms = { text: visibleText(source), source };
			const hit = { traceKey: item.spec.key, rowKey: row.key, rowIndex, rowCount: rows.length };
			if (phraseMatches(forms.text, needle)) return hit;
			for (const [rank, [matches, form]] of ranks.entries()) {
				if (!best[rank] && matches(forms[form], needle)) best[rank] = hit;
			}
		}
	}
	return best.find((hit) => hit !== null) ?? null;
}

/** Expand only the requested trace path, including rows outside its default suffix. */
export function openTraceJumpRow(
	state: VListInteractionState,
	target: FoldedTextJumpRow,
): VListInteractionState {
	let next = setVListExpanded(state, target.traceKey, true);
	if (
		target.rowIndex < target.rowCount - ADAPTER_ACTIVITY_MAX_VISIBLE &&
		!next.showEarlier.has(target.traceKey)
	) {
		const showEarlier = new Set(next.showEarlier);
		showEarlier.add(target.traceKey);
		next = { ...next, showEarlier };
	}
	if (!isTraceRowExpanded(next, target.traceKey, target.rowKey)) {
		const rows = new Map(next.expandedTraceRows);
		const open = new Set(rows.get(target.traceKey) ?? []);
		open.add(target.rowKey);
		rows.set(target.traceKey, open);
		next = { ...next, expandedTraceRows: rows };
	}
	return next;
}

/** Open the trace, its earlier range when needed, the row, and the row's full body. */
export function openFoldedTextJumpRow(
	state: VListInteractionState,
	target: FoldedTextJumpRow,
	spec: JumpSpecLike["spec"] | undefined,
): VListInteractionState {
	let next = openTraceJumpRow(state, target);
	const preference = resolveTextExpansionPreference(
		spec ?? { key: target.traceKey },
		target.rowKey,
	);
	if (!isVListTextExpanded(next, preference.specKey, preference.bodyKey)) {
		next = setVListTextExpanded(
			next,
			target.traceKey,
			true,
			target.rowKey,
			preference.specKey,
			preference.bodyKey ?? null,
		);
	}
	return next;
}
