/** Pure token alignment shared by the layout, patch and historical Edit views. */
interface Change {
	count: number;
	value: string;
	added: boolean;
	removed: boolean;
}

/**
 * Myers frontier indexed by removals: after d edits (r removals), y = x + d - 2r.
 * Keep just one predecessor bit per reachable diagonal, not a copy of the frontier
 * or a linked list of matches. Replaying the edits greedily recovers every match,
 * including the first possible occurrence among repeated lines.
 */
function editPath(a: string[], b: string[], limit: number, deadline: number): Uint8Array | null {
	if (Math.abs(a.length - b.length) > limit) return null;
	const furthest = new Int32Array(Math.min(limit, a.length) + 1);
	const trace: { low: number; bits: Uint32Array }[] = [];
	let first = 0;
	let last = 0;
	let matches = 0;
	for (let d = 0; d <= limit; d++) {
		if (performance.now() >= deadline) return null;
		const low = first;
		const high = last;
		const bits = new Uint32Array(((high - low) >>> 5) + 1);
		trace.push({ low, bits });
		// Descending so both predecessors still belong to the previous frontier.
		last++;
		for (let r = high; r >= low; r--) {
			let x = furthest[r];
			// On equal reach prefer insertion *last*, so replacements delete first.
			if (r > 0 && (r === d || furthest[r - 1] >= x)) {
				x = furthest[r - 1] + 1;
				const bit = r - low;
				bits[bit >>> 5] |= 1 << (bit & 31);
			}
			let y = x + d - 2 * r;
			while (x < a.length && a[x] === b[y]) {
				x++;
				y++;
				if ((++matches & 4095) === 0 && performance.now() >= deadline) return null;
			}
			furthest[r] = x;
			if (x === a.length && y === b.length) {
				const path = new Uint8Array(d);
				let removals = r;
				for (let step = d; step > 0; step--) {
					const row = trace[step];
					const bit = removals - row.low;
					path[step - 1] = (row.bits[bit >>> 5] >>> (bit & 31)) & 1;
					removals -= path[step - 1];
				}
				return path;
			}
			// A path that reached an edge only needs insertions / removals from here.
			if (x === a.length) last = r;
			if (y === b.length) first = Math.max(first, r + 1);
		}
	}
	return null;
}

function collect(a: string[], b: string[], path: Uint8Array): Change[] {
	const changes: Change[] = [];
	function emit(
		tokens: string[],
		start: number,
		end: number,
		type: "context" | "added" | "removed",
	) {
		if (end === start) return;
		changes.push({
			count: end - start,
			value: tokens.slice(start, end).join(""),
			added: type === "added",
			removed: type === "removed",
		});
	}
	let x = 0;
	let y = 0;
	let step = 0;
	while (true) {
		const start = x;
		while (x < a.length && a[x] === b[y]) {
			x++;
			y++;
		}
		emit(a, start, x, "context");
		if (step === path.length) return changes;
		const oldStart = x;
		const newStart = y;
		do {
			if (path[step++]) x++;
			else y++;
		} while (step < path.length && a[x] !== b[y]);
		emit(a, oldStart, x, "removed");
		emit(b, newStart, y, "added");
	}
}

/** A terminator belongs to its line. Check the budget even on a million blank lines. */
function tokenizeLines(text: string, deadline: number): string[] | null {
	const tokens: string[] = [];
	for (let start = 0; start < text.length; ) {
		if ((tokens.length & 4095) === 0 && performance.now() >= deadline) return null;
		const newline = text.indexOf("\n", start);
		const end = newline < 0 ? text.length : newline + 1;
		tokens.push(text.slice(start, end));
		start = end;
	}
	return tokens;
}

/** Both texts must already be LF-normalized and within the caller's source budget. */
export function computeLineDiff(
	before: string,
	after: string,
	budget: { timeout: number; maxEditLength: number },
): Change[] | null {
	const deadline = performance.now() + budget.timeout;
	const a = tokenizeLines(before, deadline);
	if (!a) return null;
	const b = tokenizeLines(after, deadline);
	if (!b) return null;
	const path = editPath(a, b, Math.min(a.length + b.length, budget.maxEditLength), deadline);
	if (!path) return null;
	const changes = collect(a, b, path);
	return performance.now() >= deadline ? null : changes;
}

// Keep Latin identifiers and horizontal whitespace runs whole; compare punctuation,
// CJK and other symbols by code point (not UTF-16 halves).
const WORD = /[\wÀ-ÖØ-öø-\u02ff\u1e00-\u1eff]+|[^\S\r\n]+|\r\n|./gsu;
export const MAX_WORD_DIFF_CHARS = 4_000;

export function computeWordDiff(before: string, after: string): Change[] | null {
	if (before.length + after.length > MAX_WORD_DIFF_CHARS) return null;
	const a = before.match(WORD) ?? [];
	const b = after.match(WORD) ?? [];
	const path = editPath(a, b, a.length + b.length, Number.POSITIVE_INFINITY);
	return path && collect(a, b, path);
}
