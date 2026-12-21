import { expect, test } from "bun:test";
import {
	composerQuoteBlock,
	MAX_COMPOSER_DOCUMENT_TEXT,
	MAX_COMPOSER_QUOTE_CHARS,
	MAX_COMPOSER_QUOTES,
} from "@shared/composer-document";
import { quoteExcerpt, splitRecallQuotes } from "../recall-quotes";
const recallQuotes = (text: string) => splitRecallQuotes(text).quotes;

const message = {
	label: "同名片段",
	anchor: "m:msg-1",
	text: "第一行\n\n[quote] 标签 @@t:fake\n\\[quote] 末行",
};
const tool = { label: message.label, anchor: "t:call_2", text: "  const x = 1;" };

test("round-trips anchored composer blocks in order, including inline placement and escaped headers", () => {
	const unanchored = composerQuoteBlock({ label: "无锚", text: "忽略" });
	const text = `看看这里\n${composerQuoteBlock(message)}中间\n${unanchored}${composerQuoteBlock(tool)}`;
	expect(recallQuotes(text.trimEnd().replaceAll("\n", "\r\n"))).toEqual([
		{ kind: "message", id: "msg-1", text: message.text },
		{ kind: "tool", id: "call_2", text: tool.text },
	]);
	expect(recallQuotes("> [quote] A @@m:aaaa\n> one\n> [quote] B @@m:bbbb\n> two")).toEqual([
		{ kind: "message", id: "aaaa", text: "one" },
		{ kind: "message", id: "bbbb", text: "two" },
	]);
});

test("ignores examples in backtick and tilde fences until a matching bare close", () => {
	const example = composerQuoteBlock(tool);
	const text = [
		"  ````md",
		"```",
		example,
		"~~~~",
		example,
		"````js",
		example,
		"`````",
		composerQuoteBlock(message),
		"~~~",
		example,
	].join("\n");
	expect(recallQuotes(text)).toEqual([{ kind: "message", id: "msg-1", text: message.text }]);
});

test("requires a complete, non-empty composer block with a single valid anchor", () => {
	for (const text of [
		"@@m:msg1\n> words",
		"text > [quote] label @@m:msg1\n> words",
		"> \\[quote] label @@m:msg1\n> words",
		"> [quote] @@m:msg1\n> words",
		"> [quote] label @@m:msg1 @@t:tool1\n> words",
		"> [quote] label @@m:msg1\n> words\nnot separated",
		"> [quote] label @@m:msg1\n>",
		"> [quote] label @@t:tool1",
		...["m:abc", "x:abcd", "t:tool/path", `m:${"a".repeat(255)}`].map((anchor) =>
			composerQuoteBlock({ ...tool, anchor }),
		),
	])
		expect(recallQuotes(text)).toEqual([]);
});

test("bounds extracted evidence and never verifies uniqueness from a truncated source", () => {
	const block = composerQuoteBlock(tool);
	expect(recallQuotes(block.repeat(MAX_COMPOSER_QUOTES + 1))).toHaveLength(MAX_COMPOSER_QUOTES);
	expect(
		recallQuotes(composerQuoteBlock({ ...tool, text: "x".repeat(MAX_COMPOSER_QUOTE_CHARS + 1) })),
	).toEqual([]);
	const long = block + "x".repeat(MAX_COMPOSER_DOCUMENT_TEXT);
	expect(recallQuotes(long)).toEqual([]);
	expect(quoteExcerpt(long, tool.text, 10)).toBeNull();
});

test("excerpt preserves adjacent source text, borrowing spare room at either edge", () => {
	const source = "123\u{20000}中\u{20001}456";
	expect(quoteExcerpt(source, "中", 3)).toEqual({
		before: "\u{20000}",
		selected: "中",
		after: "\u{20001}",
	});
	expect(quoteExcerpt(source, "12", 5)).toEqual({
		before: "",
		selected: "12",
		after: "3\u{20000}中",
	});
	expect(quoteExcerpt(source, "56", 5)).toEqual({
		before: "中\u{20001}4",
		selected: "56",
		after: "",
	});
	expect(quoteExcerpt(source, "\u{20000}中", 1)).toEqual({
		before: "",
		selected: "\u{20000}",
		after: "",
	});
	expect(quoteExcerpt(source, "\u{20000}".slice(0, 1), 1)).toBeNull();
	expect(quoteExcerpt(source, "中", 9)).toEqual({
		before: "123\u{20000}",
		selected: "中",
		after: "\u{20001}456",
	});
});

test("no excerpt for missing, altered, blank, repeated or overlapping matches", () => {
	for (const quote of ["missing", "a a", " ", "", "aa", "aaa"]) {
		expect(quoteExcerpt("aaaa ", quote, 5)).toBeNull();
	}
	expect(quoteExcerpt("one", "one", 0)).toBeNull();
});

test("a long quote cannot bury the follow-up; code samples stay untouched", () => {
	const block = composerQuoteBlock({ ...message, text: "x".repeat(4000) });
	const code = "```\n" + block + "```";
	const split = splitRecallQuotes(`${code}\n${block}还有什么没做？`);
	expect(split.text).toBe(`${code}\n[quote 1]\n\n还有什么没做？`);
	expect(split.quotes[0].text).toHaveLength(4000);
});
