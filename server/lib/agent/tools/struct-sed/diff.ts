import { countDiffLineStats, type DiffLineStats } from "@shared/pretext-layout/diff-core";
import { lineStatsMetadata, wholeFileLineStats } from "../file-diff-stats";
import {
	DIFF_CONTEXT_LINES,
	MAX_DIFF_EDIT_LENGTH,
	MAX_DIFF_HUNK_LINES,
	MAX_DIFF_HUNKS,
} from "./commands";

/**
 * One changed region of the card's diff: its lines on each side plus context, and where
 * each side starts in its own file.
 *
 * The sides start at different lines whenever an earlier hunk inserted or removed lines,
 * which is the normal case for the second half of a move — hence two origins.
 */
export interface DiffHunk {
	oldText: string;
	newText: string;
	/** 1-based line of `oldText`'s first line in the file before the change. */
	oldStart: number;
	/** 1-based line of `newText`'s first line in the file after the change. */
	newStart: number;
	/** Set when a side exceeded `MAX_DIFF_HUNK_LINES` and was cut. */
	truncated?: true;
}

/** The card's diff: every changed region, each with its own context window. */
export interface DiffHunks {
	hunks: DiffHunk[];
	/** Changed regions left out past `MAX_DIFF_HUNKS`; absent when none were. */
	omittedHunks?: number;
}

/** A changed line range, `[start, end)` on each side, 0-based. */
interface ChangeSpan {
	oldStart: number;
	oldEnd: number;
	newStart: number;
	newEnd: number;
}

/**
 * Every region that changed between two texts, each with `DIFF_CONTEXT_LINES` of context.
 *
 * Replaces a single first-to-last-difference window. That window's length was the
 * DISTANCE between edits, not their size: a 14-line move across 370 lines produced a
 * 390-line window, which either exceeded the span limit (no diff at all) or blew past the
 * per-field broadcast budget and reached the card as a truncated leaf (an empty card).
 * Hunks are as long as the change, so the same move is two ~20-line hunks.
 *
 * Computed from the two texts, never from the command's range, so move/copy, substitute
 * and batches are all handled uniformly. Returns null only when nothing changed.
 */
export function diffHunks(before: string, after: string): DiffHunks | null {
	if (before === after) return null;
	const b = before.split("\n");
	const a = after.split("\n");

	// Trim equal ends before matching so a repeated line at the edge stays anchored.
	let head = 0;
	let prefix = 0;
	while (head < b.length && head < a.length && b[head] === a[head]) {
		prefix += b[head].length + 1;
		head++;
	}
	let bTail = b.length;
	let aTail = a.length;
	let suffix = 0;
	while (bTail > head && aTail > head && b[bTail - 1] === a[aTail - 1]) {
		bTail--;
		aTail--;
		suffix += b[bTail].length + 1;
	}

	// Use native zero-context hunks rather than copying millions of tokens across
	// the JS boundary for dense files. Terminate even the last (possibly empty)
	// token to preserve the card's split("\n") semantics on both sides.
	const middle = (text: string) => `${text}\n`.slice(prefix, text.length + 1 - suffix);
	const changes = Bun.diff.hunks(middle(before), middle(after), {
		context: 0,
		maxEditLength: MAX_DIFF_EDIT_LENGTH,
	});
	// Past the edit budget, show the changed middle as one coarse span, never hide it.
	const spans = changes?.map(({ oldStart, oldLines, newStart, newLines }) => ({
		oldStart: head + oldStart - 1,
		oldEnd: head + oldStart - 1 + oldLines,
		newStart: head + newStart - 1,
		newEnd: head + newStart - 1 + newLines,
	})) ?? [{ oldStart: head, oldEnd: bTail, newStart: head, newEnd: aTail }];
	const groups = groupSpans(spans);
	const kept = groups.slice(0, MAX_DIFF_HUNKS);
	const hunks = kept.map((group) => buildHunk(b, a, group));
	const omitted = groups.length - kept.length;
	return { hunks, ...(omitted > 0 ? { omittedHunks: omitted } : {}) };
}

/**
 * Merge spans whose context windows would touch, so no line is shown twice and two
 * nearby edits read as one hunk (the usual unified-diff rule).
 */
function groupSpans(spans: readonly ChangeSpan[]): ChangeSpan[] {
	const groups: ChangeSpan[] = [];
	for (const span of spans) {
		const last = groups[groups.length - 1];
		if (last && span.oldStart - last.oldEnd <= DIFF_CONTEXT_LINES * 2) {
			last.oldEnd = span.oldEnd;
			last.newEnd = span.newEnd;
		} else {
			groups.push({ ...span });
		}
	}
	return groups;
}

function buildHunk(b: readonly string[], a: readonly string[], span: ChangeSpan): DiffHunk {
	// Context is equal on both sides by construction (the lines outside a span match), so
	// the same offset applies to each.
	const lead = Math.min(DIFF_CONTEXT_LINES, span.oldStart, span.newStart);
	const trail = Math.min(DIFF_CONTEXT_LINES, b.length - span.oldEnd, a.length - span.newEnd);
	const oldFrom = span.oldStart - lead;
	const newFrom = span.newStart - lead;
	const oldEnd = span.oldEnd + trail;
	const newEnd = span.newEnd + trail;
	const oldLimit = oldFrom + MAX_DIFF_HUNK_LINES;
	const newLimit = newFrom + MAX_DIFF_HUNK_LINES;
	const cut = oldEnd > oldLimit || newEnd > newLimit;
	return {
		oldText: b.slice(oldFrom, Math.min(oldEnd, oldLimit)).join("\n"),
		newText: a.slice(newFrom, Math.min(newEnd, newLimit)).join("\n"),
		oldStart: oldFrom + 1,
		newStart: newFrom + 1,
		...(cut ? { truncated: true as const } : {}),
	};
}

/**
 * Added/removed line counts for an actual before → after rewrite.
 *
 * MUST compare the real two texts. An earlier version passed `selected region` vs
 * `content ?? ""`, which is only right for `replace`/`delete`: `substitute` has no
 * `content`, so an 89-line selection with one token rewritten reported `-89` — the
 * whole range looked deleted while the card showed a one-line edit. `insert`/`append`
 * have the mirror-image bug (region vs inserted text pretends the kept lines vanished),
 * and `copy`/`move` have no single "replacement text" at all.
 *
 * Whole-file first (same budget as Edit). When that exceeds the
 * budget, fall back to summing the hunks — the common case for a surgical substitute in a
 * large file, which is exactly when the wrong figure used to appear. A cut hunk makes the
 * sum incomplete, so the figure is withheld rather than understated.
 */
export function changeLineStats(
	before: string,
	after: string,
	hunks?: DiffHunks | null,
): DiffLineStats | null {
	const whole = wholeFileLineStats(before, after);
	if (whole) return whole;
	const diff = hunks === undefined ? diffHunks(before, after) : hunks;
	if (!diff || diff.omittedHunks || diff.hunks.some((hunk) => hunk.truncated)) return null;
	let added = 0;
	let removed = 0;
	for (const hunk of diff.hunks) {
		const stats = countDiffLineStats(hunk.oldText, hunk.newText);
		if (!stats) return null;
		added += stats.added;
		removed += stats.removed;
	}
	return { added, removed };
}

/**
 * The card's diff metadata for a change, or `{}` when it should not carry one.
 *
 * Shared by the preview and the applied write so BOTH show a diff; they differ only by
 * the preview banner. Also carries `linesAdded`/`linesRemoved` from the same before/after
 * pair, so the header figure cannot drift from the painted diff. Absent (not zero) when
 * the count cannot be established — see `changeLineStats`.
 */
export function diffMetadata(
	before: string,
	after: string,
): {
	diffHunks?: DiffHunk[];
	diffOmittedHunks?: number;
	linesAdded?: number;
	linesRemoved?: number;
} {
	const diff = diffHunks(before, after);
	return {
		...(diff ? { diffHunks: diff.hunks } : {}),
		...(diff?.omittedHunks ? { diffOmittedHunks: diff.omittedHunks } : {}),
		...lineStatsMetadata(changeLineStats(before, after, diff)),
	};
}
