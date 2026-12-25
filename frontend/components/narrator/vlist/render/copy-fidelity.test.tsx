/**
 * copy-fidelity.test.tsx — what a reader copies is what the author wrote.
 *
 * Every case goes through the REAL measure → render chain at a width that forces wrapping, then
 * through the copy extraction, and compares with the source. A hand-written DOM cannot catch the
 * bug this pins: the painters used to drop the one fact the copy needs, whether a visual line
 * ended because the box was full or because the source had a newline there.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installCanvasStub } from "../measure/test-canvas-stub";
import type { MeasuredElement } from "../prepared-block";

const dispose = installCanvasStub();
afterAll(dispose);
const { buildSelectionCopyText } = await import("../../content/selection-copy-text");
const { measureElement } = await import("../registry");
const { renderElement } = await import("../render-registry");
const { measureTextPreview } = await import("../measure/measure-text-preview");
const { RenderTextPreview } = await import("./RenderTextPreview");
const { measureReflectionNotice } = await import("../measure/measure-reflection-notice");
const { RenderReflectionNotice } = await import("./RenderReflectionNotice");

const WIDTH = 260;

/** Mount one row and copy all of it. `lines` proves that the text really wrapped. */
function copyRow(node: ReactNode, lineSelector: string) {
	const markup = renderToStaticMarkup(<MantineProvider>{node}</MantineProvider>);
	const { document } = parseHTML(
		`<html><body><div data-nf-row-key="r">${markup}</div></body></html>`,
	);
	for (const style of document.querySelectorAll("style")) style.remove();
	const row = document.querySelector("[data-nf-row-key]") as unknown as Element;
	const range = document.createRange();
	range.selectNodeContents(row as never);
	return {
		text: buildSelectionCopyText(range as unknown as Range, row),
		lines: row.querySelectorAll(lineSelector).length,
	};
}

function copyElement(
	kind: Parameters<typeof measureElement>[0],
	data: unknown,
	extra: Record<string, unknown> = {},
	lineSelector = "div[style*='white-space:pre']",
	opts?: unknown,
) {
	const measured = measureElement(kind, data as never, WIDTH, 5, opts as never) as MeasuredElement;
	return copyRow(renderElement(kind, measured, extra as never), lineSelector);
}

const COMMAND = `su -c 'exec 3<>/dev/ttyVVS2; stty raw -echo <&3; timeout 3 cat <&3 & sleep 1; printf "r 0x1000\\r" >&3; wait'呢`;

/** Plain bodies: the source is painted as is, so the copy must equal it. */
const PLAIN_SOURCES: Record<string, string> = {
	"a long command": COMMAND,
	"an unbreakable token": `https://example.com/${"abcdef0123456789".repeat(12)}?q=1`,
	"CJK without spaces": "这是一段没有空格也没有换行的中文文本用来确认折行处不会多出任何字符".repeat(
		4,
	),
	"real newlines, blank lines and indentation": `${"word ".repeat(20)}\n\n\n    ${"indented ".repeat(12)}\n\tif (x) {\n\t\t${"tabbed ".repeat(12)}\n\t}`,
	"runs of spaces and tabs around a wrap": `${"a    b\t\tc      ".repeat(20)}end`,
	"spaces at the end of a line": `${"trailing ".repeat(12)}   \nnext`,
	"zero-width and soft-hyphen characters": `${"zero\u200bwidth\u200b".repeat(12)} ${"co\u00adoper\u00adation ".repeat(12)}`,
	"emoji and combining marks": "👩‍👩‍👧‍👦é🇨🇳".repeat(40),
};

describe("plain bodies copy byte for byte", () => {
	for (const [name, source] of Object.entries(PLAIN_SOURCES)) {
		test(`user bubble: ${name}`, () => {
			const copied = copyElement(
				"message-bubble",
				{ role: "user", text: source, hasHeader: false },
				{ role: "user", hasHeader: false },
			);
			expect(copied.lines).toBeGreaterThan(source.split("\n").length);
			expect(copied.text).toBe(source);
		});

		test(`system card: ${name}`, () => {
			const copied = copyElement("system-text", { kind: "info", text: source }, { kind: "info" });
			expect(copied.lines).toBeGreaterThan(source.split("\n").length);
			expect(copied.text).toBe(source);
		});

		test(`live plain-text tail: ${name}`, () => {
			// Repeated past the twelve lines a live tail shows, so it paints the plain-text window.
			const long = `${source}\n`.repeat(12) + source;
			const measured = measureTextPreview(long, WIDTH, { direction: "tail" });
			expect(measured.textPreview?.plainText).toBe(true);
			const copied = copyRow(
				<RenderTextPreview measured={measured} sourceText={long} />,
				"[data-vlist-line]",
			);
			expect(copied.lines).toBeGreaterThan(8);
			expect(copied.text?.length).toBeGreaterThan(20);
			expect(long.endsWith(copied.text ?? "\0")).toBe(true);
		});

		test(`fenced code: ${name}`, () => {
			const copied = copyElement(
				"markdown",
				`\`\`\`\n${source}\n\`\`\``,
				{},
				"[data-vlist-code-line]",
			);
			expect(copied.lines).toBeGreaterThan(source.split("\n").length);
			expect(copied.text).toBe(source);
		});
	}

	test("an expanded slash command", () => {
		const text = PLAIN_SOURCES["real newlines, blank lines and indentation"];
		const copied = copyElement(
			"message-bubble",
			{ role: "user", text, commandText: "/review", hasHeader: false },
			{ role: "user", hasHeader: false },
			"div[style*='white-space:pre']",
			{ expanded: true, expandLabel: "", collapseLabel: "" },
		);
		expect(copied.text).toBe(`/review\n${text}`);
	});

	test("text around quote chips and pasted files", () => {
		const text = `${"before ".repeat(12)}\n\n> [quote] quoted words @@m:abcd1234\n> quoted words\n\n${"无空格的后文".repeat(12)}\n\nlast line`;
		const copied = copyElement(
			"message-bubble",
			{ role: "user", text, hasHeader: false },
			{ role: "user", hasHeader: false },
		);
		expect(copied.text).toBe(
			`${"before ".repeat(12).trimEnd()}\nquoted words${"无空格的后文".repeat(12)}\n\nlast line`,
		);
	});
});

describe("rendered markdown keeps every space it shows", () => {
	test("a wrap between two inline runs does not glue the words", () => {
		const source = Array.from({ length: 24 }, (_, i) =>
			i % 2 ? `**bold${i}**` : `plain${i}`,
		).join(" ");
		const copied = copyElement("markdown", source, {}, "[data-vlist-line]");
		expect(copied.lines).toBeGreaterThan(3);
		expect(copied.text).toBe(source.replaceAll("**", ""));
	});
	const LONG = "how to keep every single word of a long question apart when the card wraps it";
	// Clamped to two lines, so it has to fit them.
	const SHORTER = LONG.slice(0, 36);
	const cards: Record<string, () => { text: string | null }> = {
		"web search": () => copyElement("web-search", { query: LONG }),
		"resolved side question": () =>
			copyElement("ask-in-passing", { kind: "resolved", question: SHORTER }, { kind: "resolved" }),
		"question banner": () =>
			copyElement("ask-user-question", {
				questions: [{ header: LONG, options: [{ header: LONG }], multiSelect: false }],
			}),
		"reflection notice": () =>
			copyRow(
				<RenderReflectionNotice
					measured={measureReflectionNotice(
						{ status: "confirmed", title: "Allowed", summary: LONG } as never,
						WIDTH,
					)}
				/>,
				"div",
			),
	};
	for (const [name, copy] of Object.entries(cards)) {
		test(`${name}: wrapped words stay apart and gain no newline`, () => {
			expect(copy().text).toContain(name.startsWith("resolved") ? SHORTER : LONG);
		});
	}
	test("CJK next to inline code gains no space", () => {
		const source = "中文`code`紧挨着行内代码不应该多出空格".repeat(8);
		const copied = copyElement("markdown", source, {}, "[data-vlist-line]");
		expect(copied.lines).toBeGreaterThan(3);
		expect(copied.text).toBe(source.replaceAll("`", ""));
	});
	test("table cells and rows stay apart", () => {
		const copied = copyElement(
			"markdown",
			"| Field | Value |\n| --- | --- |\n| mode | only some very long value that wraps in its cell for sure |",
			{},
			"[data-vlist-line]",
		);
		expect(copied.text).toBe(
			"Field\tValue\nmode\tonly some very long value that wraps in its cell for sure",
		);
	});
});
