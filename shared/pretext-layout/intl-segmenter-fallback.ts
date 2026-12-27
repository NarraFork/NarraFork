/**
 * `Intl.Segmenter` fallback for older mobile WebViews that expose `Intl` but cannot
 * construct a segmenter. `@chenglou/pretext` (the narrator list's text measurement engine)
 * constructs one unconditionally while measuring history, so the missing constructor
 * previously surfaced as `Intl.Segmenter is not a constructor` and left the message list
 * unrenderable.
 *
 * The native constructor wins whenever it is usable. The fallback covers the two
 * granularities our code and pretext consume: grapheme clusters (with combining marks,
 * variation selectors, ZWJ emoji sequences and paired regional indicators) and words
 * (CJK code points kept individually breakable, other letters/digits/connectors grouped).
 */

export type SegmenterGranularity = "grapheme" | "word" | "sentence";

export interface SegmenterSegment {
	segment: string;
	index: number;
	input: string;
	isWordLike?: boolean;
}

export interface SegmenterLike {
	segment(input: string): Iterable<SegmenterSegment>;
	resolvedOptions(): { locale: string; granularity: SegmenterGranularity };
}

export interface SegmenterOptionsLike {
	granularity?: SegmenterGranularity;
}

type SegmenterConstructor = new (
	locales?: string | readonly string[],
	options?: SegmenterOptionsLike,
) => SegmenterLike;

function intlObject(): { Segmenter?: unknown } | undefined {
	if (typeof Intl === "undefined") return undefined;
	return Intl as unknown as { Segmenter?: unknown };
}

function validateGranularity(options: SegmenterOptionsLike | undefined): SegmenterGranularity {
	const granularity = options?.granularity ?? "grapheme";
	if (granularity !== "grapheme" && granularity !== "word" && granularity !== "sentence") {
		throw new RangeError(`Invalid granularity: ${String(granularity)}`);
	}
	return granularity;
}

function resolveLocale(locales: string | readonly string[] | undefined): string {
	if (typeof locales === "string") return locales;
	if (Array.isArray(locales)) {
		const first = locales[0];
		if (typeof first === "string") return first;
	}
	return "en";
}

let markRegex: RegExp | null | undefined;
const markCache = new Map<number, boolean>();

function isCombiningMark(cp: number): boolean {
	const cached = markCache.get(cp);
	if (cached !== undefined) return cached;
	if (markRegex === undefined) {
		try {
			markRegex = new RegExp("^\\p{M}$", "u");
		} catch {
			markRegex = null;
		}
	}
	let marked: boolean;
	if (markRegex) marked = markRegex.test(String.fromCodePoint(cp));
	else
		marked =
			(cp >= 0x0300 && cp <= 0x036f) ||
			(cp >= 0x1ab0 && cp <= 0x1aff) ||
			(cp >= 0x1dc0 && cp <= 0x1dff) ||
			(cp >= 0x20d0 && cp <= 0x20ff) ||
			(cp >= 0xfe20 && cp <= 0xfe2f);
	markCache.set(cp, marked);
	return marked;
}

let wordRegex: RegExp | null | undefined;
const wordCache = new Map<number, boolean>();

function isWordCodePoint(cp: number): boolean {
	const cached = wordCache.get(cp);
	if (cached !== undefined) return cached;
	if (wordRegex === undefined) {
		try {
			wordRegex = new RegExp("^[\\p{L}\\p{N}\\p{M}\\p{Pc}]$", "u");
		} catch {
			wordRegex = null;
		}
	}
	let wordLike: boolean;
	if (wordRegex) wordLike = wordRegex.test(String.fromCodePoint(cp));
	else
		wordLike =
			(cp >= 0x30 && cp <= 0x39) ||
			(cp >= 0x41 && cp <= 0x5a) ||
			(cp >= 0x61 && cp <= 0x7a) ||
			cp === 0x5f ||
			(cp >= 0xc0 && cp <= 0x024f) ||
			(cp >= 0x0370 && cp <= 0x052f);
	wordCache.set(cp, wordLike);
	return wordLike;
}

function isGraphemeExtend(cp: number): boolean {
	return (
		isCombiningMark(cp) ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xe0100 && cp <= 0xe01ef) ||
		(cp >= 0xe0020 && cp <= 0xe007f) ||
		(cp >= 0x1f3fb && cp <= 0x1f3ff)
	);
}

function isRegionalIndicator(cp: number): boolean {
	return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

function isCjkCodePoint(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x11ff) ||
		(cp >= 0x3040 && cp <= 0x30ff) ||
		(cp >= 0x31f0 && cp <= 0x31ff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0xac00 && cp <= 0xd7af) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xff66 && cp <= 0xff9f) ||
		(cp >= 0x20000 && cp <= 0x2a6df) ||
		(cp >= 0x2a700 && cp <= 0x2b73f) ||
		(cp >= 0x2b740 && cp <= 0x2b81f) ||
		(cp >= 0x2b820 && cp <= 0x2ceaf) ||
		(cp >= 0x2ceb0 && cp <= 0x2ebef)
	);
}

function isWhitespace(cp: number): boolean {
	return (
		(cp >= 0x09 && cp <= 0x0d) ||
		cp === 0x20 ||
		cp === 0x85 ||
		cp === 0xa0 ||
		cp === 0x1680 ||
		(cp >= 0x2000 && cp <= 0x200a) ||
		cp === 0x2028 ||
		cp === 0x2029 ||
		cp === 0x202f ||
		cp === 0x205f ||
		cp === 0x3000 ||
		cp === 0xfeff
	);
}

function segmentGraphemes(input: string): SegmenterSegment[] {
	const out: SegmenterSegment[] = [];
	let start = 0;
	let index = 0;
	let previousCodePoint = -1;
	let regionalRun = 0;
	let joinNext = false;
	while (index < input.length) {
		const cp = input.codePointAt(index) ?? 0;
		const width = cp > 0xffff ? 2 : 1;
		const attaches =
			index > start &&
			(joinNext ||
				cp === 0x200d ||
				previousCodePoint === 0x200d ||
				(previousCodePoint === 0x0d && cp === 0x0a) ||
				isGraphemeExtend(cp) ||
				(isRegionalIndicator(previousCodePoint) &&
					isRegionalIndicator(cp) &&
					regionalRun % 2 === 1));
		if (!attaches) {
			if (index > start) out.push({ segment: input.slice(start, index), index: start, input });
			start = index;
			regionalRun = 0;
		}
		if (isRegionalIndicator(cp)) regionalRun++;
		joinNext = cp === 0x200d;
		previousCodePoint = cp;
		index += width;
	}
	if (start < input.length) out.push({ segment: input.slice(start), index: start, input });
	return out;
}

function segmentWords(input: string): SegmenterSegment[] {
	const graphemes = segmentGraphemes(input);
	const out: SegmenterSegment[] = [];
	let cursor = 0;
	while (cursor < graphemes.length) {
		const current = graphemes[cursor];
		const cp = current.segment.codePointAt(0) ?? 0;
		if (isWhitespace(cp)) {
			let end = cursor + 1;
			while (end < graphemes.length && isWhitespace(graphemes[end].segment.codePointAt(0) ?? 0))
				end++;
			const stop = graphemes[end - 1];
			out.push({
				segment: input.slice(current.index, stop.index + stop.segment.length),
				index: current.index,
				input,
				isWordLike: false,
			});
			cursor = end;
			continue;
		}
		if (isCjkCodePoint(cp)) {
			out.push({ ...current, isWordLike: true });
			cursor++;
			continue;
		}
		if (isWordCodePoint(cp)) {
			let end = cursor + 1;
			while (end < graphemes.length) {
				const next = graphemes[end];
				const nextCp = next.segment.codePointAt(0) ?? 0;
				if (isWhitespace(nextCp) || isCjkCodePoint(nextCp) || !isWordCodePoint(nextCp)) break;
				end++;
			}
			const stop = graphemes[end - 1];
			out.push({
				segment: input.slice(current.index, stop.index + stop.segment.length),
				index: current.index,
				input,
				isWordLike: true,
			});
			cursor = end;
			continue;
		}
		out.push({ ...current, isWordLike: false });
		cursor++;
	}
	return out;
}

function segmentSentences(input: string): SegmenterSegment[] {
	const graphemes = segmentGraphemes(input);
	const out: SegmenterSegment[] = [];
	let start = 0;
	for (let cursor = 0; cursor < graphemes.length; cursor++) {
		const current = graphemes[cursor];
		const last = current.segment.codePointAt(0) ?? 0;
		if (
			last !== 0x21 &&
			last !== 0x2e &&
			last !== 0x3f &&
			last !== 0x3002 &&
			last !== 0xff01 &&
			last !== 0xff1f
		)
			continue;
		let end = cursor + 1;
		while (end < graphemes.length && isWhitespace(graphemes[end].segment.codePointAt(0) ?? 0))
			end++;
		const stop = graphemes[end - 1];
		out.push({
			segment: input.slice(start, stop.index + stop.segment.length),
			index: start,
			input,
		});
		start = stop.index + stop.segment.length;
		cursor = end - 1;
	}
	if (start < input.length) out.push({ segment: input.slice(start), index: start, input });
	return out;
}

class SegmentCollection implements Iterable<SegmenterSegment> {
	constructor(private readonly items: SegmenterSegment[]) {}

	[Symbol.iterator](): Iterator<SegmenterSegment> {
		return this.items[Symbol.iterator]();
	}

	containing(index: number): SegmenterSegment | undefined {
		let low = 0;
		let high = this.items.length - 1;
		while (low <= high) {
			const mid = (low + high) >>> 1;
			const segment = this.items[mid];
			if (index < segment.index) high = mid - 1;
			else if (index >= segment.index + segment.segment.length) low = mid + 1;
			else return segment;
		}
		return undefined;
	}
}

class FallbackSegmenter implements SegmenterLike {
	private readonly locale: string;
	private readonly granularity: SegmenterGranularity;

	constructor(locales?: string | readonly string[], options?: SegmenterOptionsLike) {
		this.locale = resolveLocale(locales);
		this.granularity = validateGranularity(options);
	}

	segment(input: string): Iterable<SegmenterSegment> {
		if (input == null) throw new TypeError("Intl.Segmenter.segment requires an input string");
		const text = String(input);
		const items =
			this.granularity === "grapheme"
				? segmentGraphemes(text)
				: this.granularity === "word"
					? segmentWords(text)
					: segmentSentences(text);
		return new SegmentCollection(items);
	}

	resolvedOptions(): { locale: string; granularity: SegmenterGranularity } {
		return { locale: this.locale, granularity: this.granularity };
	}
}

/** Install the fallback only when `Intl.Segmenter` is missing or cannot be constructed. */
export function installIntlSegmenterFallback(): void {
	const intl = intlObject();
	if (!intl) return;
	if (typeof intl.Segmenter === "function") {
		try {
			new (intl.Segmenter as SegmenterConstructor)(undefined, { granularity: "grapheme" });
			return;
		} catch {
			// An exposed but unusable constructor still needs the fallback.
		}
	}
	Object.defineProperty(intl, "Segmenter", {
		value: FallbackSegmenter,
		writable: true,
		configurable: true,
		enumerable: false,
	});
}

/** Native segmenter when available (including the fallback installed above). */
export function getGraphemeSegmenter(locale?: string): SegmenterLike {
	const intl = intlObject();
	const Segmenter = intl?.Segmenter;
	if (typeof Segmenter === "function") {
		try {
			return new (Segmenter as SegmenterConstructor)(locale, { granularity: "grapheme" });
		} catch {
			// Fall through to a private instance if the exposed constructor rejects the call.
		}
	}
	return new FallbackSegmenter(locale, { granularity: "grapheme" });
}
