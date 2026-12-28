/**
 * Browser fixture for `vlist-copy.browser.test.ts`: message rows through the real measure →
 * render chain with the browser's own fonts, under the list's copy handler.
 *
 * Test-only entry point (vlist-isolation.guard): bundled by the test, never imported.
 */
import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ensureTypographyCssVars } from "../../../lib/typography-css-vars";
import enCommon from "../../../locales/en/common.json";
import enNarrator from "../../../locales/en/narrator.json";
import { readPanelQuoteSelection } from "../composer/quote-selection";
import { measureElement } from "./registry";
import { renderElement, type RenderExtra } from "./render-registry";
import { installVListCopyHandler } from "./vlist-copy-text";
import { injectUserBubbleHeader } from "./vlist-user-bubble-header";

ensureTypographyCssVars();
const i18n = createInstance();
await i18n.init({
	lng: "en",
	ns: ["narrator", "common"],
	defaultNS: "narrator",
	resources: { en: { narrator: enNarrator, common: enCommon } },
	react: { useSuspense: false },
});

export interface FixtureRow {
	kind: "user" | "assistant" | "system";
	text: string;
	/** A user bubble with the app's real name and time row. */
	header?: boolean;
	/** A chat bubble, whose body is Markdown. */
	markdown?: boolean;
}

const queryClient = new QueryClient();
let root: Root | undefined;
let uninstall: (() => void) | undefined;

function paint({ kind, text, header = false, markdown }: FixtureRow, width: number) {
	if (kind === "assistant")
		return renderElement("markdown", measureElement("markdown", text as never, width, 5));
	if (kind === "system") {
		const data = { kind: "info", text };
		return renderElement("system-text", measureElement("system-text", data as never, width, 5), {
			kind: "info",
		});
	}
	const bodyFormat = markdown ? "markdown" : "plain";
	const data = { role: "user", text, hasHeader: header, bodyFormat };
	const extra: RenderExtra = {
		role: "user",
		hasHeader: header,
		creator: { username: "Avery" },
		createdAt: "2026-01-02T03:04:05.000Z",
	};
	injectUserBubbleHeader("message-bubble", extra);
	return renderElement(
		"message-bubble",
		measureElement("message-bubble", data as never, width, 5),
		extra,
	);
}

export function render(rows: FixtureRow[], width: number) {
	uninstall?.();
	root?.unmount();
	const host = document.getElementById("root") as HTMLElement;
	root = createRoot(host);
	flushSync(() =>
		root?.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={queryClient}>
					<MantineProvider forceColorScheme="dark">
						<div data-narrator-panel>
							<div id="list" style={{ width }}>
								{rows.map((row, index) => (
									<div
										key={index}
										data-nf-row-key={index}
										data-message-id={`message-${index}`}
										style={{ position: "relative", marginBottom: 16 }}
									>
										{paint(row, width)}
									</div>
								))}
							</div>
						</div>
						<textarea id="plain" style={{ width: 600, height: 200 }} />
						<div id="rich" contentEditable suppressContentEditableWarning />
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		),
	);
	uninstall = installVListCopyHandler(document.getElementById("list"));
}

function textNodes(row: number): Text[] {
	const walker = document.createTreeWalker(
		document.querySelector(`[data-nf-row-key="${row}"]`) as Element,
		NodeFilter.SHOW_TEXT,
	);
	const nodes: Text[] = [];
	while (walker.nextNode()) nodes.push(walker.currentNode as Text);
	return nodes;
}

/** Client points just inside the first and last characters of `from`…`to` in one row. */
export function dragPoints(row: number, from: string, to: string) {
	const edge = (needle: string, end: boolean) => {
		for (const node of textNodes(row)) {
			const at = node.data.indexOf(needle);
			if (at < 0) continue;
			const range = document.createRange();
			range.setStart(node, at);
			range.setEnd(node, at + needle.length);
			const box = range.getBoundingClientRect();
			return { x: end ? box.right - 0.5 : box.left + 0.5, y: box.top + box.height / 2 };
		}
		throw new Error(`not on one painted line: ${needle}`);
	};
	return { from: edge(from, false), to: edge(to, true) };
}

/** The bubble's box, and the box of `needle`, one painted run of its text. */
export function bubbleBoxes(row: number, needle: string) {
	const { from, to } = dragPoints(row, needle, needle);
	const bubble = document.querySelector(
		`[data-nf-row-key="${row}"] [data-quote-role="user"] > div`,
	) as HTMLElement;
	const { left, top, right, bottom } = bubble.getBoundingClientRect();
	return { bubble: { left, top, right, bottom }, text: { left: from.x, right: to.x, y: from.y } };
}

export function selectAll() {
	const list = document.getElementById("list") as HTMLElement;
	getSelection()?.selectAllChildren(list);
}

export function quote() {
	const panel = document.querySelector("[data-narrator-panel]") as Element;
	return readPanelQuoteSelection(panel, getSelection())?.text ?? null;
}

/** How many visual lines a row painted: the case is void if nothing wrapped. */
export function paintedLines(row: number) {
	const tops = new Set<number>();
	for (const node of textNodes(row)) {
		const range = document.createRange();
		range.selectNodeContents(node);
		tops.add(Math.round(range.getBoundingClientRect().top));
	}
	return tops.size;
}

export function pasted() {
	return {
		plain: (document.getElementById("plain") as HTMLTextAreaElement).value,
		rich: (document.getElementById("rich") as HTMLElement).innerText,
	};
}
