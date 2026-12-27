/** Pure, bounded BM25 index. Authorization is applied before documents reach this module. */
export interface ToolSearchDocument {
	id: string;
	text: string;
	exactNames?: string[];
}
export interface ToolSearchHit {
	id: string;
	score: number;
	/** The query is this document's name, or a list of names that includes it. */
	exact: boolean;
}
const MAX_TEXT = 4096;
const EXACT_SCORE = 1_000_000;
/** Words that say nothing about which tool is wanted. */
const STOP_WORDS = new Set(
	(
		"a an and are as at be by can do does for from get has have help how i if in into is it its me my need of on or our " +
		"please so some that the them then these they this to tool tools up us use using want was we what when where which with you your"
	).split(" "),
);
const STOP_PAIRS = new Set("怎么 什么 看看 现在 一个 之前 以后 时候 需要 可以 用来".split(" "));
const STOP_CHARS = /[的了吗呢吧啊请把被给和与或在是有我你他她它们这那个些一下想要让帮能可以]+/u;

/**
 * English words with common endings dropped, and Chinese as overlapping pairs of characters:
 * a dictionary segmenter splits the same word differently depending on its neighbours.
 */
export function tokenizeToolSearch(text: string): string[] {
	const normalized = text
		.slice(0, MAX_TEXT)
		.replace(/([a-z\d])([A-Z])/g, "$1 $2")
		.toLowerCase();
	const words: string[] = [];
	for (const run of normalized.match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu) ?? []) {
		if (!/\p{Script=Han}/u.test(run)) {
			if (!STOP_WORDS.has(run)) words.push(stem(run));
			continue;
		}
		for (const part of run.split(STOP_CHARS)) {
			if (part.length === 1) words.push(part);
			for (let i = 0; i + 1 < part.length; i++) {
				const pair = part.slice(i, i + 2);
				if (!STOP_PAIRS.has(pair)) words.push(pair);
			}
		}
	}
	return words;
}

function stem(word: string): string {
	return word.length > 4 ? word.replace(/(?:ies|ing|ed|es|e|s|y)$/, "") : word.replace(/s$/, "");
}

type Index = {
	documents: { id: string; exactNames: string[]; terms: Map<string, number>; length: number }[];
	df: Map<string, number>;
	average: number;
};

async function yieldToEventLoop(signal?: AbortSignal): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
	signal?.throwIfAborted();
}

export async function searchToolDocuments(
	documents: ToolSearchDocument[],
	query: string,
	limit = 3,
	signal?: AbortSignal,
): Promise<ToolSearchHit[]> {
	signal?.throwIfAborted();
	const df = new Map<string, number>();
	const indexed: Index["documents"] = [];
	// Build a fresh index from the authorized view. Do not stringify the whole catalog
	// for an LRU key: that duplicates every document and retains schemas after changes.
	for (const document of documents) {
		if (indexed.length % 32 === 0) await yieldToEventLoop(signal);
		const bytes = Buffer.from(document.text.slice(0, MAX_TEXT), "utf8");
		const text =
			bytes.length > MAX_TEXT
				? bytes.subarray(0, MAX_TEXT - 3).toString("utf8")
				: bytes.toString("utf8");
		const tokens = tokenizeToolSearch(text);
		const terms = new Map<string, number>();
		for (const token of tokens) terms.set(token, (terms.get(token) ?? 0) + 1);
		for (const term of terms.keys()) df.set(term, (df.get(term) ?? 0) + 1);
		indexed.push({
			id: document.id.slice(0, 256),
			exactNames: (document.exactNames ?? [document.id])
				.slice(0, 4)
				.map((name) => name.slice(0, 256).toLowerCase()),
			terms,
			length: tokens.length,
		});
	}
	const index: Index = {
		documents: indexed,
		df,
		average: indexed.reduce((n, doc) => n + doc.length, 0) / (indexed.length || 1) || 1,
	};
	const boundedQuery = query.slice(0, 512);
	const terms = [...new Set(tokenizeToolSearch(boundedQuery))];
	const exactQuery = boundedQuery.trim().toLowerCase();
	const known = new Set(indexed.flatMap((doc) => doc.exactNames));
	const parts = exactQuery.split(/[\s,，、]+/).filter(Boolean);
	// "Stop, WebFetch" names two tools; "stop the browser" does not name any.
	const wanted = new Set(parts.every((part) => known.has(part)) ? parts : [exactQuery]);
	const count = index.documents.length;
	const grouped = new Map<string, number>();
	let scored = 0;
	for (const doc of index.documents) {
		if (scored++ % 32 === 0) await yieldToEventLoop(signal);
		let score = doc.exactNames.some((name) => wanted.has(name)) ? EXACT_SCORE : 0;
		for (const term of terms) {
			const tf = doc.terms.get(term) ?? 0;
			if (!tf) continue;
			const frequency = index.df.get(term) ?? 0;
			const idf = Math.log(1 + (count - frequency + 0.5) / (frequency + 0.5));
			score += (idf * (tf * 2.2)) / (tf + 1.2 * (0.25 + (0.75 * doc.length) / index.average));
		}
		if (score > (grouped.get(doc.id) ?? 0)) grouped.set(doc.id, score);
	}
	return [...grouped]
		.map(([id, score]) => ({ id, score, exact: score >= EXACT_SCORE }))
		.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
		.slice(0, Math.min(5, Math.max(1, limit)));
}
