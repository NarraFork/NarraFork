/**
 * vlist-spec-equal.ts — value equality for what a row renders from.
 *
 * Every layout build adapts the whole document again, so `spec.data` and `spec.opts` are new
 * objects for every row, also when one message was appended below. `ExactRow`'s memo compares
 * them with this instead of by identity, or each new message and each streamed token would
 * render every mounted row.
 *
 * Only plain objects and arrays are compared by value. Anything else (functions, maps, class
 * instances) must be the same reference. Unchanged messages keep their object, so most payloads
 * end at the first reference check; a comparison that has to look at more than `MAX_NODES`
 * values gives up and reports a difference, which only costs one render.
 */

const MAX_NODES = 2000;

function isPlain(value: object): boolean {
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function same(a: unknown, b: unknown, budget: { left: number }): boolean {
	if (--budget.left < 0) return false;
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) if (!same(a[i], b[i], budget)) return false;
		return true;
	}
	if (!isPlain(a) || !isPlain(b)) return false;
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	const keys = Object.keys(left);
	if (keys.length !== Object.keys(right).length) return false;
	for (const key of keys) {
		if (!Object.hasOwn(right, key) || !same(left[key], right[key], budget)) return false;
	}
	return true;
}

export function sameSpecInput(a: unknown, b: unknown): boolean {
	return same(a, b, { left: MAX_NODES });
}
