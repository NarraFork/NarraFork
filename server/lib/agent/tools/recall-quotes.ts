import {
	MAX_COMPOSER_DOCUMENT_TEXT,
	MAX_COMPOSER_QUOTE_CHARS,
	MAX_COMPOSER_QUOTES,
} from "@shared/composer-document";

interface RecallQuote {
	kind: "message" | "tool";
	id: string;
	text: string;
}

// Mirror composerQuoteBlock and its label (80) and anchor (256 including the prefix) limits.
const HEADER = /^> \[quote\] (\S.{0,79}) @@([mt]):([A-Za-z0-9_-]{4,254})$/;

/** Anchors in persisted user text are candidates, not proof of origin or access. */
export function splitRecallQuotes(text: string): { text: string; quotes: RecallQuote[] } {
	if (text.length > MAX_COMPOSER_DOCUMENT_TEXT || !text.includes("> [quote] "))
		return { text, quotes: [] };
	const quotes: RecallQuote[] = [];
	const lines = text.split(/\r?\n/u);
	let fence = "";
	for (let i = 0; i < lines.length && quotes.length < MAX_COMPOSER_QUOTES; i++) {
		const line = lines[i];
		const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
		if (marker) {
			if (!fence) fence = marker[1];
			else if (marker[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = "";
			continue;
		}
		if (fence) continue;
		const header = HEADER.exec(line);
		if (!header || /(?:^| )@@[mt]:/u.test(header[1])) continue;

		const start = i;
		const body: string[] = [];
		while (lines[i + 1] === ">" || lines[i + 1]?.startsWith("> ")) {
			if (lines[i + 1].startsWith("> [quote] ")) break;
			body.push(lines[++i].slice(2).replace(/^\\(?=\\*\[quote\])/u, ""));
		}
		// Sent blocks end at a blank line, the next header or EOF (trimmed sends).
		if (lines[i + 1] && !lines[i + 1].startsWith("> [quote] ")) continue;
		const content = body.join("\n");
		if (content.length > MAX_COMPOSER_QUOTE_CHARS || !content.trim()) continue;
		quotes.push({ kind: header[2] === "m" ? "message" : "tool", id: header[3], text: content });
		// Keep the position, but do not let a long quoted paragraph push the writer's
		// actual reply past the preview budget.
		lines[start] = `[quote ${quotes.length}]`;
		lines.fill("", start + 1, i + 1);
	}
	return {
		text: quotes.length
			? lines
					.join("\n")
					.replace(/\n{3,}/gu, "\n\n")
					.trim()
			: text,
		quotes,
	};
}

export interface QuoteExcerpt {
	before: string;
	selected: string;
	after: string;
}

/** Refit the known spans without matching against display text, which can introduce duplicates. */
export function fitQuote(
	{ before, selected, after }: QuoteExcerpt,
	maxChars: number,
): QuoteExcerpt {
	const chars = [...selected];
	if (chars.length >= maxChars)
		return { before: "", selected: chars.slice(0, maxChars).join(""), after: "" };
	// Two UTF-16 units per code point suffice on either side, even for astral characters.
	const spare = maxChars - chars.length;
	const left = [...before.slice(-2 * spare)];
	const right = [...after.slice(0, 2 * spare)];
	const takeLeft = Math.min(left.length, Math.max(Math.floor(spare / 2), spare - right.length));
	return {
		before: left.slice(left.length - takeLeft).join(""),
		selected,
		after: right.slice(0, spare - takeLeft).join(""),
	};
}
/** Only a unique literal match can locate nearby evidence; include overlapping matches. */
export function quoteExcerpt(source: string, quote: string, maxChars: number): QuoteExcerpt | null {
	if (
		source.length > MAX_COMPOSER_DOCUMENT_TEXT ||
		quote.length > MAX_COMPOSER_QUOTE_CHARS ||
		!quote.trim() ||
		!quote.isWellFormed() ||
		!Number.isSafeInteger(maxChars) ||
		maxChars <= 0
	)
		return null;
	const start = source.indexOf(quote);
	if (start < 0 || source.indexOf(quote, start + 1) !== -1) return null;
	return fitQuote(
		{
			before: source.slice(0, start),
			selected: quote,
			after: source.slice(start + quote.length),
		},
		maxChars,
	);
}
