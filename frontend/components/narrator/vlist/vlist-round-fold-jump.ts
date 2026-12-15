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

/** Whitespace-free, case-folded form, so block boundaries and letter case do not matter. */
function compactText(text: string): string {
	return text.replace(/\s+/gu, "").toLocaleLowerCase();
}

const NEEDLE_PROBE_CHARS = 32;

/**
 * Whether `text` shows `needle`. Two shapes of needle reach a jump: an excerpt
 * (a quote jump), matched as one run of text, and a search query, whose terms the
 * search found anywhere in the message and in any case, so each term only has to
 * appear somewhere in the row.
 */
function textShowsNeedle(text: string, needle: string): boolean {
	const body = compactText(text);
	const probe = compactText(needle).slice(0, NEEDLE_PROBE_CHARS);
	if (probe.length >= 2 && body.includes(probe)) return true;
	// The same cleaning the search applies before splitting its terms
	// (`sanitizeQuery` in server/services/search/query.ts).
	const terms = needle
		.replace(/['"*(){}[\]^~@:;!&|,<>\\]/g, "")
		.split(/\s+/u)
		.map(compactText)
		.filter((term) => term.length > 0);
	return terms.length > 1 && terms.every((term) => body.includes(term));
}

/**
 * The folded text row of one of `messageIds` whose text shows `needle`.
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
	for (const item of items) {
		if (item.spec.kind !== "activity-trace") continue;
		const rows = (item.spec.data as { items?: readonly FoldedRowLike[] } | null)?.items;
		if (!rows) continue;
		for (const [rowIndex, row] of rows.entries()) {
			const messageId = row.textSource?.messageId;
			if (!messageId || !ids.has(messageId) || !row.key) continue;
			if (!textShowsNeedle(row.bodyText ?? "", needle)) continue;
			return { traceKey: item.spec.key, rowKey: row.key, rowIndex, rowCount: rows.length };
		}
	}
	return null;
}

/** Open the trace, its earlier range when needed, the row, and the row's full body. */
export function openFoldedTextJumpRow(
	state: VListInteractionState,
	target: FoldedTextJumpRow,
	spec: JumpSpecLike["spec"] | undefined,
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
