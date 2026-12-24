/**
 * An element tree as open-computer-use prints it, reduced to what names each element, by index.
 *
 * Every action returns a new tree and numbers it afresh, so an index the model read before the
 * first of several steps may mean another element by the third. OCU goes by the newest numbering
 * without a word, so `locateElement` finds where the element the model meant is now.
 */
export type ElementTree = readonly string[];

/** What follows the elements; the text in it can look like an element line. */
const AFTER_TREE = /^(?:Selected text: \[|The focused UI element is )/m;
/** States printed after the role (macOS) or the name (Linux). */
const STATES =
	/ \((?:(?:checked|selected|expanded|collapsed|pressed|offscreen|disabled|settable|string|boolean|float)(?:, |(?=\))))+\)/g;
/** What an element holds, offers and where it is; a step may change it on the same element. */
const DETAILS = /,? (?:Value|Placeholder|Secondary Actions|Frame): .*$/;

export function parseElementTree(text: string): ElementTree {
	const tree: string[] = [];
	for (const line of (text.split(AFTER_TREE, 1)[0] ?? "").split("\n")) {
		const match = /^\s*(\d+)(?: (.*))?$/.exec(line);
		// Indexes count up from 0; any other number starts a line of some element's own text.
		if (!match || Number(match[1]) !== tree.length) continue;
		tree.push((match[2] ?? "").replace(DETAILS, "").replace(STATES, "").trim());
	}
	return tree;
}

/** The index in `now` of the element that `index` meant in `seen`, or undefined when unsure. */
export function locateElement(
	seen: ElementTree,
	now: ElementTree,
	index: number,
): number | undefined {
	const wanted = seen[index];
	if (wanted === undefined) return undefined;
	const same = (tree: ElementTree) => [...tree.keys()].filter((i) => tree[i] === wanted);
	const before = same(seen);
	const after = same(now);
	// Alike elements ("Delete" in every row) keep their order as long as none came or went.
	if (before.length === after.length) return after[before.indexOf(index)];
	// Its own name changed, as a text area's does on macOS, while everything around it stayed.
	const unmoved =
		seen.length === now.length &&
		seen[index - 1] === now[index - 1] &&
		seen[index + 1] === now[index + 1];
	return unmoved ? index : undefined;
}
