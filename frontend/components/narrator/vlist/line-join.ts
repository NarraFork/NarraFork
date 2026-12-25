/**
 * line-join.ts — What the SOURCE holds between one painted line and the next.
 *
 * A visual line ends either because the source had a newline there or because the box was
 * full. On screen the two look the same; the copy (content/selection-copy-text.ts) must tell
 * them apart. The layout knows, so the painters hand it over as an attribute on the line.
 */

import {
	type LayoutCursor,
	type LayoutLineRange,
	materializeLineRange,
	type PreparedTextWithSegments,
	walkLineRanges,
} from "@chenglou/pretext";
import type { PreparedRichInline, RichInlineCursor } from "@chenglou/pretext/rich-inline";
import { LINE_JOIN_ATTR } from "../content/selection-copy-text";

/** One painted line of a plain (`pre-wrap`) body. */
export interface TextLine {
	/** The line's source characters. */
	text: string;
	/** pretext reserved room for a hyphen here: the wrap fell on a soft hyphen (U+00AD). */
	hyphen: boolean;
	/** Source characters up to the next line; undefined on the last one. */
	join: string | undefined;
}

/** The source between two cursors of a prepared body. */
function sourceBetween(
	prepared: PreparedTextWithSegments,
	start: LayoutCursor,
	end: LayoutCursor,
): string {
	const { segments } = prepared;
	const head = (segmentIndex: number, graphemes: number) => {
		if (graphemes === 0) return "";
		return materializeLineRange(prepared, {
			width: 0,
			start: { segmentIndex, graphemeIndex: 0 },
			end: { segmentIndex, graphemeIndex: graphemes },
		}).text;
	};
	const text =
		segments.slice(start.segmentIndex, end.segmentIndex).join("") +
		head(end.segmentIndex, end.graphemeIndex);
	return text.slice(head(start.segmentIndex, start.graphemeIndex).length);
}

/** Lay out a plain body, keeping what the source holds at every line end. */
export function layoutTextLines(
	prepared: PreparedTextWithSegments,
	width: number,
	/** Paint only the first / last `maxLines` lines. */
	{ maxLines = Number.POSITIVE_INFINITY, from = "head" }: LineWindow = {},
): TextLine[] {
	const ranges: LayoutLineRange[] = [];
	walkLineRanges(prepared, width, (range) => {
		if (from === "head" && ranges.length >= maxLines) return;
		ranges.push(range);
		if (ranges.length > maxLines) ranges.shift();
	});
	// pretext's own line text drops soft hyphens and paints one it broke on as a real "-".
	const softHyphens = prepared.kinds.includes("soft-hyphen");
	return ranges.map((range, index) => {
		const next = ranges[index + 1];
		const { start, end } = range;
		// The walker may count the newline that ended a line as part of its range.
		const hardBreak =
			end.graphemeIndex === 0 && prepared.kinds[end.segmentIndex - 1] === "hard-break";
		const textEnd = hardBreak ? { segmentIndex: end.segmentIndex - 1, graphemeIndex: 0 } : end;
		return {
			text: softHyphens
				? sourceBetween(prepared, start, textEnd)
				: materializeLineRange(prepared, range).text,
			hyphen:
				softHyphens &&
				end.segmentIndex > start.segmentIndex &&
				prepared.kinds[end.segmentIndex - 1] === "soft-hyphen",
			join: next && sourceBetween(prepared, textEnd, next.start),
		};
	});
}

interface LineWindow {
	maxLines?: number;
	from?: "head" | "tail";
}

/**
 * The source between a rich inline line and the next one, from the line's `end`.
 * Undefined at the end of the flow.
 *
 * pretext pays the space between two items as a gap BEFORE the second one, and a gap that
 * would open a line is dropped. Inside one item the space stays at the end of the line.
 */
export function richLineJoin(flow: PreparedRichInline, end: RichInlineCursor): string | undefined {
	if (end.segmentIndex !== 0 || end.graphemeIndex !== 0) return "";
	// Not in the public type: `items` are the prepared, non-empty items the cursor indexes.
	const { items } = flow as unknown as { items: readonly { gapBefore: number }[] };
	const next = items[end.itemIndex];
	return next && (next.gapBefore > 0 ? " " : "");
}

/**
 * The attribute for a painted line. Omitted when it says what the copy assumes anyway:
 * `implied` is "" for a `data-vlist-line`, and a newline for every other box.
 */
export function lineJoinProps(
	join: string | undefined,
	implied: "" | "\n" = "\n",
): { [LINE_JOIN_ATTR]?: string } {
	return join === undefined || join === implied ? {} : { [LINE_JOIN_ATTR]: join };
}
