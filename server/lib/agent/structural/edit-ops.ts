/**
 * edit-ops.ts — The StructSed mutations, as pure text functions.
 *
 * Everything here takes text plus a 1-based inclusive line range and returns new text.
 * No IO, no provider, no tool context: the address (structural or sed-style) has already
 * been resolved to lines by the caller. That split is what makes these testable in
 * isolation, and it is also what makes the operations REPLAYABLE — the rebuild path
 * re-applies them from a recorded line range without needing tree-sitter to be installed.
 *
 * Line granularity throughout. `locate` reports line-bounded ranges, and a sub-line
 * delete would leave a stray blank line with half an indent behind; whole-line semantics
 * mean "delete this function" removes exactly the function's lines.
 *
 * All functions operate on LF-normalized text. The caller restores the file's original
 * ending via `applyLineEnding`, matching how Edit and Write already work.
 */

/** Raised when an operation cannot be applied to the given text. */
export class EditOpError extends Error {}

/** Cap on substitute matches, so one call cannot rewrite an entire large file silently. */
export const MAX_SUBSTITUTE_MATCHES = 1000;

/** Wall-clock budget for a substitute scan, guarding against catastrophic backtracking. */
export const SUBSTITUTE_TIMEOUT_MS = 2000;

export interface LineRange {
	/** 1-based inclusive. */
	startLine: number;
	endLine: number;
}

/** Do two inclusive line ranges share any line? */
export function rangesOverlap(a: LineRange, b: LineRange): boolean {
	return a.startLine <= b.endLine && b.startLine <= a.endLine;
}

/**
 * Split into lines, remembering whether the text ended with a newline.
 *
 * The flag matters: joining `["a", "b"]` cannot distinguish `"a\nb"` from `"a\nb\n"`, and
 * silently adding or dropping a trailing newline shows up as a spurious diff line on
 * every subsequent edit.
 */
export function splitLines(text: string): { lines: string[]; trailingNewline: boolean } {
	if (text === "") return { lines: [], trailingNewline: false };
	const trailingNewline = text.endsWith("\n");
	const body = trailingNewline ? text.slice(0, -1) : text;
	return { lines: body.split("\n"), trailingNewline };
}

function joinLines(lines: readonly string[], trailingNewline: boolean): string {
	if (lines.length === 0) return "";
	return lines.join("\n") + (trailingNewline ? "\n" : "");
}

/**
 * Validate a range against the text, with a message naming the actual bounds.
 *
 * Line 1 of an EMPTY file is accepted: `splitLines("")` is legitimately zero lines,
 * but "line 1" of nothing is the only way to name where content goes, and every
 * operation handles it coherently (a slice of an empty array inserts at the start).
 * Rejecting it made an empty file — including a file being created — impossible to
 * write into at all, while reporting the misleading "past the end of the file".
 */
function assertRange(range: LineRange, total: number): void {
	if (range.startLine < 1 || range.endLine < range.startLine) {
		throw new EditOpError(
			`Invalid line range ${range.startLine}-${range.endLine}: start must be >= 1 and end >= start.`,
		);
	}
	if (total === 0 && range.startLine === 1) return;
	if (range.startLine > total) {
		throw new EditOpError(`Line ${range.startLine} is past the end of the file (${total} lines).`);
	}
}

/** Leading whitespace of a line, i.e. the indent an insertion should align to. */
function indentOf(line: string | undefined): string {
	if (!line) return "";
	const match = /^[ \t]*/.exec(line);
	return match ? match[0] : "";
}

/**
 * Re-indent a block to sit at `anchorIndent`.
 *
 * The block's OWN first-line indent is treated as its baseline and subtracted, so internal
 * structure is preserved: a method whose body is indented one level deeper than its
 * signature keeps that relationship wherever it lands.
 *
 * This exists because misplaced indentation is the quietest failure mode of string-based
 * editing — the code is correct, the diff looks plausible, and the file no longer parses.
 * The anchor indent is a by-product of the resolved range, so aligning costs nothing.
 *
 * Blank lines are left empty rather than filled with the anchor indent: trailing
 * whitespace on an otherwise empty line is what most formatters strip on save, which
 * would show up as an unrelated diff on the next write.
 */
export function reindentBlock(content: string, anchorIndent: string): string {
	const { lines, trailingNewline } = splitLines(content);
	if (lines.length === 0) return content;
	const baseline = indentOf(lines[0]);
	const adjusted = lines.map((line) => {
		if (line.trim() === "") return "";
		const stripped = line.startsWith(baseline) ? line.slice(baseline.length) : line.trimStart();
		return anchorIndent + stripped;
	});
	return joinLines(adjusted, trailingNewline);
}

/** Where a same-file copy/move puts the block, relative to an anchor range. */
export type MovePlacement = "before" | "after";

/**
 * A copied or moved block, indented for its destination, and the 0-based line it goes before.
 *
 * An anchor inside the source range is rejected: "move these lines to somewhere between
 * these lines" has no meaningful result, and picking one would be a guess.
 */
function placeBlock(
	lines: readonly string[],
	source: LineRange,
	options: { anchor?: LineRange; placement?: MovePlacement },
): { placed: string[]; insertAt: number } {
	assertRange(source, lines.length);
	const sourceEnd = Math.min(source.endLine, lines.length);
	const block = lines.slice(source.startLine - 1, sourceEnd);
	if (block.length === 0) {
		throw new EditOpError(`Source range ${source.startLine}-${source.endLine} selected no lines.`);
	}

	const anchor = options.anchor;
	if (anchor) {
		assertRange(anchor, lines.length);
		const anchorEnd = Math.min(anchor.endLine, lines.length);
		// Overlap in either direction is ambiguous, not just anchor-inside-source.
		const overlaps = anchor.startLine <= sourceEnd && source.startLine <= anchorEnd;
		if (overlaps) {
			throw new EditOpError(
				`Destination ${anchor.startLine}-${anchorEnd} overlaps the source ${source.startLine}-${sourceEnd}; ` +
					"pick a destination outside the range being moved.",
			);
		}
	}

	// The insertion point in ORIGINAL line numbering (0-based index to insert before).
	const insertAt = anchor
		? options.placement === "after"
			? Math.min(anchor.endLine, lines.length)
			: anchor.startLine - 1
		: lines.length;

	// Indent the block to its destination, so a method moved into a deeper scope lands
	// correctly rather than keeping the source's indentation.
	const anchorIndent = anchor
		? indentOf(lines[anchor.startLine - 1])
		: indentOf(lines[insertAt - 1]);
	const placed = splitLines(reindentBlock(joinLines(block, false), anchorIndent)).lines;
	return { placed, insertAt };
}

/**
 * The block a cross-file copy/move sends to another file, indented at column 0.
 *
 * Returned separately from the destination write because the two files are two distinct
 * authorized writes; this is just the payload.
 */
export function extractBlock(text: string, source: LineRange): string {
	const { lines } = splitLines(text);
	assertRange(source, lines.length);
	const end = Math.min(source.endLine, lines.length);
	const block = lines.slice(source.startLine - 1, end);
	if (block.length === 0) {
		throw new EditOpError(`Source range ${source.startLine}-${source.endLine} selected no lines.`);
	}
	// Rebased to column 0: the destination decides the final indent, and carrying the
	// source's leading whitespace would nest the block by however deep it used to be.
	return reindentBlock(joinLines(block, false), "");
}

export interface SubstituteOptions {
	/** Regex flags; `g` and `i` are honoured, others rejected. */
	flags?: string;
	maxMatches?: number;
	timeoutMs?: number;
}

/**
 * How many capture groups a pattern declares, and the names of the named ones.
 *
 * Derived by compiling `(?:pattern)|` and matching its empty alternative: the result
 * array has one slot per group and `.groups` carries every declared name. That works for
 * backreferences and lookaround without re-implementing a regex parser — counting `(` in
 * the source text would have to reason about escapes, character classes and the whole
 * `(?:` / `(?=` / `(?<=` family, and would eventually get one of them wrong.
 *
 * Returns null when the probe itself will not compile. Group checking is then skipped
 * rather than the substitution refused: this is a best-effort reading of the pattern, and
 * rejecting a pattern that compiles perfectly well on its own would be the worse error.
 */
function describeCaptureGroups(pattern: string): { count: number; names: Set<string> } | null {
	try {
		const probe = new RegExp(`(?:${pattern})|`).exec("");
		if (!probe) return null;
		return { count: probe.length - 1, names: new Set(Object.keys(probe.groups ?? {})) };
	} catch {
		return null;
	}
}

/**
 * Reject a replacement template that references a capture group the pattern does not have.
 *
 * Both ways this can go wrong are silent, and they corrupt in OPPOSITE directions — which
 * is why "it behaves like sed" is not a safe assumption to carry over:
 *
 *   - `"foo".replace(/foo/, "[$1]")` → `"[$1]"`. With no group to resolve, JS writes the
 *     reference through as LITERAL TEXT. A typo becomes `$1` sitting in the source file.
 *   - `"foo".replace(/(?<a>f)/, "[$<b>]")` → `"[]oo"`. A group that exists but was not
 *     matched, or an unknown NAME among known names, expands to the EMPTY STRING — the
 *     edit quietly deletes a span instead.
 *
 * Neither raises anything, so without this check the only evidence is the damaged file.
 *
 * What is deliberately NOT rejected, because it is well-defined in JS and someone may
 * mean it: a trailing lone `$` (a literal dollar sign — unlike some engines, this is not
 * an error here), `$&` / `` $` `` / `$'`, and `$10` against a one-group pattern, which the
 * spec resolves as group 1 followed by a literal `0`.
 */
export function validateReplacementTemplate(pattern: string, replacement: string): void {
	const groups = describeCaptureGroups(pattern);
	if (!groups) return;

	for (let i = 0; i < replacement.length; i++) {
		if (replacement[i] !== "$") continue;
		const next = replacement[i + 1];
		// A lone `$` at the very end is a literal dollar sign.
		if (next === undefined) break;
		if (next === "$" || next === "&" || next === "`" || next === "'") {
			i++;
			continue;
		}

		if (next === "<") {
			// `$<…>` is only a group reference when the pattern declares named groups at
			// all; otherwise the spec makes the whole thing literal text.
			if (groups.names.size === 0) {
				throw new EditOpError(
					`Replacement references \`$<…>\` but the pattern declares no named groups, ` +
						`so JS would write \`$<…>\` into the file as literal text. ` +
						`Use \`$1\` for a positional group, or declare \`(?<name>…)\` in the pattern.`,
				);
			}
			const close = replacement.indexOf(">", i + 2);
			if (close === -1) {
				throw new EditOpError("Replacement has an unterminated `$<` group reference.");
			}
			const name = replacement.slice(i + 2, close);
			if (!groups.names.has(name)) {
				throw new EditOpError(
					`Replacement references the named group \`$<${name}>\`, which the pattern does ` +
						`not declare. JS expands an unknown name to the EMPTY STRING, so this would ` +
						`silently delete that span. Declared names: ${[...groups.names].join(", ")}.`,
				);
			}
			i = close;
			continue;
		}

		if (next >= "0" && next <= "9") {
			// The spec prefers the two-digit reading, then falls back to one digit; only
			// when neither names a real group is the text written through literally.
			const pair = replacement.slice(i + 1, i + 3);
			const two = /^\d\d$/.test(pair) ? Number(pair) : Number.NaN;
			if (two >= 1 && two <= groups.count) {
				i += 2;
				continue;
			}
			const one = Number(next);
			if (one >= 1 && one <= groups.count) {
				i += 1;
				continue;
			}
			throw new EditOpError(
				groups.count === 0
					? `Replacement references \`$${next}\` but the pattern declares no capture ` +
							`groups, so JS would write \`$${next}\` into the file as literal text. ` +
							`Use \`$&\` for the whole match, or add a group to the pattern.`
					: `Replacement references \`$${next}\` but the pattern declares only ` +
							`${groups.count} capture group(s), so JS would write it into the file as ` +
							`literal text.`,
			);
		}
	}
}

export interface SubstituteResult {
	text: string;
	/** How many replacements were made, for the tool's report. */
	replacements: number;
}

/**
 * Regex-replace inside the range only.
 *
 * Applied line by line rather than to the joined block, for two reasons: a `g` flag then
 * means "every match on every line in range" (what sed means by it), and a pathological
 * pattern is bounded per line instead of against the whole block. A useful side effect is
 * that `^` and `$` anchor to each line for free, with no `m` flag involved.
 *
 * ── Either the whole range is substituted, or not one byte changes ──────────────────
 * The scan runs to completion BEFORE anything is rewritten. Every reason to refuse —
 * the match cap, the timeout, a zero-width pattern, a bad replacement template — is
 * therefore raised while the original text is still intact, and the caller gets an error
 * instead of a file that was half-processed. A half-substituted file is worse than an
 * untouched one: it looks finished, and the reader has no way to tell which half is which.
 *
 * The timeout is checked between lines. It cannot interrupt a single catastrophic match —
 * that would need a separate process — but it does stop a pattern that is merely slow
 * from running across thousands of lines.
 */
export function substituteInRange(
	text: string,
	range: LineRange,
	pattern: string,
	replacement: string,
	options: SubstituteOptions = {},
): SubstituteResult {
	const { lines, trailingNewline } = splitLines(text);
	const { changed, replacements } = substituteLines(lines, range, pattern, replacement, options);
	if (replacements === 0) return { text, replacements };
	const next = [...lines];
	for (const [index, line] of changed) next[index] = line;
	return { text: joinLines(next, trailingNewline), replacements };
}

/** `substituteInRange` on lines: the rewritten ones by 0-based index, nothing applied. */
function substituteLines(
	lines: readonly string[],
	range: LineRange,
	pattern: string,
	replacement: string,
	options: SubstituteOptions,
): { changed: Map<number, string>; replacements: number } {
	assertRange(range, lines.length);
	const maxMatches = options.maxMatches ?? MAX_SUBSTITUTE_MATCHES;
	const timeoutMs = options.timeoutMs ?? SUBSTITUTE_TIMEOUT_MS;

	const rawFlags = options.flags ?? "";
	const unsupported = rawFlags.replace(/[gi]/g, "");
	if (unsupported) {
		throw new EditOpError(
			`Unsupported substitute flags: "${unsupported}". Only "g" and "i" are supported. ` +
				`"m" and "s" are not missing features: the substitution already runs one line at a ` +
				`time, so "^" and "$" anchor per line, and no pattern here can span a line break.`,
		);
	}
	const global = rawFlags.includes("g");
	const flags = global ? (rawFlags.includes("i") ? "gi" : "g") : rawFlags;

	let regex: RegExp;
	try {
		// A fresh regex per line would be wasteful, but a shared `g` regex carries
		// `lastIndex` between lines; `String.match`/`String.replace` reset it, so sharing
		// is safe here.
		regex = new RegExp(pattern, flags);
	} catch (error) {
		throw new EditOpError(
			`Invalid substitute pattern: ${error instanceof Error ? error.message : String(error)}. ` +
				`This is the JS engine, so backreferences (\\1) and lookaround ((?=) (?!) (?<=) ` +
				`(?<!)) ARE available; what it does not have is a linear-time guarantee, so deeply ` +
				`nested quantifiers can backtrack catastrophically and hit the timeout below.`,
		);
	}

	// Raised before the scan: this one is a property of the two inputs alone.
	validateReplacementTemplate(pattern, replacement);

	const started = Date.now();
	const end = Math.min(range.endLine, lines.length);

	// ── Pass 1: scan. Nothing is rewritten here. ─────────────────────────────────────
	const hits: number[] = [];
	let replacements = 0;
	for (let i = range.startLine - 1; i < end; i++) {
		if (Date.now() - started > timeoutMs) {
			throw new EditOpError(
				`Substitute exceeded ${timeoutMs}ms and was abandoned; no lines were changed. ` +
					`Narrow the range, or simplify a pattern whose nested quantifiers are backtracking.`,
			);
		}
		const line = lines[i];
		if (line === undefined) continue;
		const matches = line.match(regex);
		if (!matches) continue;
		const found = global ? matches.length : 1;

		// Zero-width matches are the one failure that looks like success. `/x*/g` and
		// `/\b/g` match BETWEEN characters, so `replace` inserts the replacement text at
		// every such position: "abc" becomes "|a|b|c|".
		//
		// Two things make this worth a dedicated check rather than a note in the docs:
		//
		//   - Asking whether the pattern can match the empty string is NOT sufficient.
		//     `/\b/.test("")` is FALSE — an empty string contains no word boundary — yet
		//     `\b` produces four zero-width hits on "ab cd". Only looking at the matches
		//     actually found answers the question.
		//   - More than one zero-width hit on a single line is the discriminator. Exactly
		//     one is what a deliberate `s/^/prefix/` or `s/$/;/` produces, and those are
		//     ordinary sed idioms worth keeping; a second one on the same line means the
		//     text is being injected into the middle of it.
		const zeroWidth = global
			? matches.reduce((n, m) => (m === "" ? n + 1 : n), 0)
			: matches[0] === ""
				? 1
				: 0;
		if (zeroWidth > 1) {
			throw new EditOpError(
				`Pattern /${pattern}/ produces ZERO-WIDTH matches (it can match between two ` +
					`characters — "x*", "\\b", "(?:)" and friends), ${zeroWidth} of them on line ` +
					`${i + 1} alone. Replacing them would insert the replacement text between ` +
					`characters and scramble the line, so nothing was changed. Rewrite it to match ` +
					`at least one character (e.g. "\\w+" instead of "\\w*", or the real characters ` +
					`around a "\\b").`,
			);
		}

		if (replacements + found > maxMatches) {
			throw new EditOpError(
				`Substitute would exceed ${maxMatches} replacements; nothing was changed. ` +
					`Narrow the range.`,
			);
		}
		hits.push(i);
		replacements += found;
	}

	// ── Pass 2: apply. Every reason to refuse has already been raised. ───────────────
	const changed = new Map<number, string>();
	for (const i of hits) {
		const line = lines[i];
		if (line !== undefined) changed.set(i, line.replace(regex, replacement));
	}
	return { changed, replacements };
}

// ─────────────────────────────────────────────────────────────────────────────
// Batch application.
// ─────────────────────────────────────────────────────────────────────────────

/** What one operation does to its range. Content is LF-normalized. */
export type BatchEdit =
	| { command: "delete" }
	| { command: "replace" | "insert" | "append"; content: string }
	| { command: "substitute"; pattern: string; replacement: string; flags?: string }
	| {
			command: "copy" | "move";
			/** Resolved destination; absent means end of file. */
			anchor?: LineRange;
			placement?: MovePlacement;
	  };

/** One already-addressed operation in a batch. */
export interface BatchOperation {
	/** Resolved source range, in ORIGINAL file line numbers. */
	range: LineRange;
	edit: BatchEdit;
	/** For error messages: which operation this was, 1-based as the caller listed it. */
	index: number;
}

/** Which side of its gap an inserted block belongs to. */
const AFTER_LINE_ABOVE = 0;
const BEFORE_LINE_BELOW = 1;
const END_OF_FILE = 2;

/**
 * Apply several operations to one text as a single unit.
 *
 * ── Why every address is relative to the ORIGINAL file ───────────────────────────────
 * Applying in the caller's order makes each operation's address depend on how much the
 * previous ones shifted the file — the model would have to predict the intermediate state
 * to write the second address, which is not something it can do reliably. So nothing is
 * applied one after another: each operation is worked out against the original lines, as
 * lines it rewrites and blocks it puts into a gap between two of them, and the result is
 * assembled in one pass. Applying from the bottom up is not enough, because copy and move
 * touch two places: whichever end is handled first shifts everything between the two.
 *
 * ── Why overlaps are rejected outright ───────────────────────────────────────────────
 * Two operations touching the same line have no defined combined result: whichever runs
 * second sees text the first rewrote, so the outcome depends on ordering the caller did not
 * choose. Rejecting the whole batch is the honest answer; picking an order would produce a
 * plausible file that nobody asked for. A copy or move destination strictly inside a range
 * that is replaced or moved is the same case: the two lines it sits between are gone.
 *
 * ── Where a block goes when its destination changes too ──────────────────────────────
 * It takes the destination's place in the original file. Deleting, replacing or moving the
 * destination line does not carry the block along. Several blocks in one gap: those placed
 * after the line above, then those placed before the line below, then those sent to the end
 * of the file, each group in the order listed.
 *
 * Atomicity is structural rather than transactional: this returns ONE final string, so a
 * failure part-way through throws and no intermediate state is ever written to disk.
 */
export function applyBatch(
	text: string,
	operations: readonly BatchOperation[],
): { text: string; replacements?: number } {
	if (operations.length === 0) throw new EditOpError("A batch needs at least one operation.");

	const { lines, trailingNewline } = splitLines(text);
	for (const op of operations) assertRange(op.range, lines.length);

	// Sorted by start line so overlap detection only has to compare neighbours.
	const ordered = [...operations].sort((a, b) => a.range.startLine - b.range.startLine);
	for (let i = 1; i < ordered.length; i++) {
		const previous = ordered[i - 1];
		const current = ordered[i];
		if (!previous || !current) continue;
		if (rangesOverlap(previous.range, current.range)) {
			throw new EditOpError(
				`Operations ${describeOperation(previous)} and ${describeOperation(current)} overlap. ` +
					"Every address in a batch is relative to the original file, so overlapping ranges have no defined result — split them into separate calls.",
			);
		}
	}

	/** What each original line became; absent means unchanged. */
	const rewritten = new Map<number, readonly string[]>();
	/** Blocks for the gap before each 0-based line; `lines.length` is the end of the file. */
	const gaps = new Map<number, { side: number; block: readonly string[] }[]>();
	const insert = (at: number, side: number, block: readonly string[]) => {
		const gap = gaps.get(at);
		if (gap) gap.push({ side, block });
		else gaps.set(at, [{ side, block }]);
	};
	const destinations: { op: BatchOperation; at: number }[] = [];
	let replacements: number | undefined;

	for (const op of operations) {
		const { range, edit } = op;
		const start = range.startLine - 1;
		const end = Math.min(range.endLine, lines.length);
		const remove = () => {
			for (let i = start; i < end; i++) rewritten.set(i, []);
		};
		// Aligned to the range's FIRST line, also when appending: that line is the one that
		// describes where this construct lives, whatever nested block the range ends in.
		const align = (content: string) =>
			splitLines(reindentBlock(content, indentOf(lines[start]))).lines;
		try {
			switch (edit.command) {
				case "delete":
					remove();
					break;
				case "replace":
					remove();
					// An empty file has no line 1 to rewrite.
					if (start < lines.length) rewritten.set(start, align(edit.content));
					else insert(start, BEFORE_LINE_BELOW, align(edit.content));
					break;
				case "insert":
					insert(start, BEFORE_LINE_BELOW, align(edit.content));
					break;
				case "append":
					insert(end, AFTER_LINE_ABOVE, align(edit.content));
					break;
				case "substitute": {
					const { flags } = edit;
					const result = substituteLines(lines, range, edit.pattern, edit.replacement, { flags });
					for (const [index, line] of result.changed) rewritten.set(index, [line]);
					replacements = (replacements ?? 0) + result.replacements;
					break;
				}
				case "copy":
				case "move": {
					const { placed, insertAt } = placeBlock(lines, range, edit);
					const side = !edit.anchor
						? END_OF_FILE
						: edit.placement === "after"
							? AFTER_LINE_ABOVE
							: BEFORE_LINE_BELOW;
					insert(insertAt, side, placed);
					destinations.push({ op, at: insertAt });
					if (edit.command === "move") remove();
					break;
				}
			}
		} catch (error) {
			throw new EditOpError(
				`Operation ${op.index} (${edit.command}) failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	for (const { op, at } of destinations) {
		// Its own source is not a conflict here: `placeBlock` already refused a destination in it.
		const inside = operations.find(
			(other) =>
				other !== op &&
				(other.edit.command === "replace" || other.edit.command === "move") &&
				other.range.startLine - 1 < at &&
				at < Math.min(other.range.endLine, lines.length),
		);
		if (inside) {
			throw new EditOpError(
				`Operation ${op.index} (${op.edit.command}) puts its block between lines ${at} and ${at + 1}, ` +
					`inside the range of operation ${describeOperation(inside)}. ` +
					"Pick a destination at the edge of that range, or split them into separate calls.",
			);
		}
	}

	const out: string[] = [];
	for (let i = 0; i <= lines.length; i++) {
		const gap = gaps.get(i);
		if (gap) {
			// The sort is stable, so blocks on the same side keep the order they were listed in.
			gap.sort((a, b) => a.side - b.side);
			for (const { block } of gap) for (const line of block) out.push(line);
		}
		const line = lines[i];
		if (line === undefined) continue;
		const now = rewritten.get(i);
		if (now) for (const replaced of now) out.push(replaced);
		else out.push(line);
	}
	return {
		text: joinLines(out, trailingNewline),
		...(replacements !== undefined ? { replacements } : {}),
	};
}

function describeOperation({ index, edit, range }: BatchOperation): string {
	return `${index} (${edit.command}, L${range.startLine}-${range.endLine})`;
}
