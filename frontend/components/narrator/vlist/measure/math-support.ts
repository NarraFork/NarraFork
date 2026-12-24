/**
 * math-support.ts — Bridge from the lazily-loaded KaTeX runtime to the parser.
 *
 * The prepared/measure layers are synchronous, so they cannot await KaTeX. This
 * helper can also reserve deterministic slots for a coordinator that had to
 * commit synchronously. Those slots keep their geometry across later rebuilds.
 *
 * Kept in its own module so every measure function shares one implementation.
 */

import type { MeasureElement } from "@shared/pretext-layout/layout-pipeline";
import type { MeasuredElement, PreparedBlock } from "@shared/pretext-layout/prepared-block";
import { getPreparedMarkdownBlocks } from "@shared/pretext-layout/prepared-markdown-cache";
import {
	getKatexRevision,
	getKatexRuntime,
	measureGlyphVertical,
	measureGlyphWidth,
} from "../katex-runtime";
import type { MathSupport } from "../parse-markdown";

// A synchronous measurement can contain several nested markdown bodies (e.g.
// trace → expanded reasoning). Keep the choice scoped to that one call, never
// across an await, and remember it only for the lifetime of the measured row.
// A cache hit returns the same object, including when another pane measured it.
const deferredRows = new WeakSet<MeasuredElement>();
const deferredMath: MathSupport = { katex: null };
let deferredScope: { used: boolean } | undefined;

export function withStableKatexLayout(
	measure: MeasureElement,
	previousRow: (key: string) => MeasuredElement | undefined,
): MeasureElement {
	return (kind, data, width, lod, opts, key, revision) => {
		const ready = getKatexRuntime() !== null;
		const previous = ready && key ? previousRow(key) : undefined;
		const useSlots = !ready || (previous && deferredRows.has(previous));
		const outer = deferredScope;
		deferredScope = useSlots ? { used: false } : undefined;
		try {
			// A fresh pane may already have measured this same key exactly. Never
			// borrow its geometry when remeasuring a row committed before the load.
			const row = measure(
				kind,
				data,
				width,
				lod,
				opts,
				key,
				ready && useSlots ? `${revision}~math-slots` : revision,
			);
			if (deferredScope?.used) deferredRows.add(row);
			return row;
		} finally {
			deferredScope = outer;
		}
	};
}

/** Standalone parser consumers without a coordinator keep their literal-text fallback. */
export function markdownMathSupport(): MathSupport | undefined {
	if (deferredScope) {
		deferredScope.used = true;
		return deferredMath;
	}
	const katex = getKatexRuntime();
	if (!katex) return undefined;
	// Both resolvers cover scripts KaTeX has no metrics for (CJK): `glyphWidth` fixes
	// the advance, `glyphVertical` fixes the ascent/descent (KaTeX substitutes capital
	// "M", which has no descender, so CJK formulas rendered clipped). See katex-geometry.
	return { katex, glyphWidth: measureGlyphWidth, glyphVertical: measureGlyphVertical };
}

/**
 * Parsed + prepared blocks for a markdown body, memoised ACROSS WIDTHS.
 *
 * This is the entry point every measure function should use instead of calling
 * `parseMarkdownToPreparedBlocks` directly. The parse is ~94% of a markdown
 * measure and depends only on the text, so keying it by width (as the measure
 * cache does) re-ran it on every panel resize — see prepared-markdown-cache.
 *
 * The returned array is SHARED: treat it as immutable. A consumer needing a
 * different `marginTop` must re-wrap the block in a copy.
 */
export function preparedMarkdownBlocks(markdown: string, sourceRanges = false): PreparedBlock[] {
	// Most measured rows contain no formulas at all. They need no slot scope
	// or math-specific cache entry, even if another pane has loaded the chunk.
	if (!/\$|\\[([]|```|~~~/.test(markdown)) {
		return getPreparedMarkdownBlocks(markdown, undefined, 0, sourceRanges);
	}
	return getPreparedMarkdownBlocks(
		markdown,
		markdownMathSupport(),
		deferredScope ? "slots" : getKatexRevision(),
		sourceRanges,
	);
}
