/**
 * Browser fixture for `send-body.browser.test.ts`: one Send bubble through the real adapter →
 * measure → render chain, with the shell's row box around it and a plain row below, so the test
 * can press the bubble's own "expand" control and read what Chromium laid out.
 *
 * Test-only entry point (vlist-isolation.guard): bundled by the test, never imported.
 */
import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ensureTypographyCssVars } from "../../../lib/typography-css-vars";
import enCommon from "../../../locales/en/common.json";
import enNarrator from "../../../locales/en/narrator.json";
import { ImageViewerProvider } from "../../common/ImageViewerProvider";
import type { MeasuredCommunicationBubble } from "./measure/measure-communication-bubble";
import { measureElement } from "./registry";
import { renderElement, resolveRenderExtra } from "./render-registry";
import { adaptSegment } from "./segment-adapter";

ensureTypographyCssVars();
const i18n = createInstance();
await i18n.init({
	lng: "en",
	ns: ["narrator", "common"],
	defaultNS: "narrator",
	resources: { en: { narrator: enNarrator, common: enCommon } },
	react: { useSuspense: false },
});

export interface FixtureOptions {
	width: number;
	message: string;
	/** The page carries only this many leading characters until {@link hydrate}. */
	cutTo?: number;
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let root: Root | undefined;
let options: FixtureOptions;
let expanded = false;
let hydrated = false;
let measured: MeasuredCommunicationBubble;

function paint() {
	const { message, cutTo, width } = options;
	const input = {
		id: "peer",
		message:
			cutTo === undefined
				? message
				: { _truncated: true, preview: message.slice(0, cutTo), fullLength: message.length },
	};
	const [spec] = adaptSegment(
		{
			kind: "tool-run",
			sourceMessages: [],
			items: [
				{
					kind: "tool",
					msg: rowWithElements({ id: "m", role: "assistant" }, []),
					blockIndex: 0,
					isSubagent: false,
					tc: {
						id: "row-send",
						toolUseId: "tu-send",
						toolName: "Send",
						inputJson: input,
						status: "success",
					},
				},
			],
		} as never,
		{
			lod: 5,
			viewportHeight: 900,
			resolveToolCategory: () => "send",
			isTextExpanded: () => expanded,
			resolveFullToolInput: () => (hydrated ? { id: "peer", message } : undefined),
		} as never,
	);
	if (!spec) throw new Error("no Send bubble");
	measured = measureElement(
		spec.kind,
		spec.data,
		width,
		5,
		spec.opts,
	) as MeasuredCommunicationBubble;
	const extra = resolveRenderExtra(spec) as Record<string, unknown>;
	extra.onToggleTextExpanded = () => {
		expanded = !expanded;
		paint();
	};
	flushSync(() =>
		root?.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={queryClient}>
					<MantineProvider forceColorScheme="dark">
						<ImageViewerProvider>
							<div data-row style={{ width, height: measured.height, overflow: "hidden" }}>
								{renderElement(spec.kind, measured, extra)}
							</div>
							<div data-next style={{ height: 20 }} />
						</ImageViewerProvider>
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		),
	);
}

export function render(next: FixtureOptions) {
	root?.unmount();
	root = createRoot(document.getElementById("root") as HTMLElement);
	options = next;
	expanded = false;
	hydrated = false;
	paint();
}

/** The full message the reader's expansion asked for arrives. */
export function hydrate() {
	hydrated = true;
	paint();
}

function element(selector: string): HTMLElement {
	const found = document.querySelector<HTMLElement>(selector);
	if (!found) throw new Error(`missing ${selector}`);
	return found;
}

export function report() {
	const body = element("[data-vlist-communication-body]");
	const button = element("[data-vlist-text-preview-toggle]").getBoundingClientRect();
	const frame = element("[data-vlist-communication-frame]").getBoundingClientRect();
	const box = body.getBoundingClientRect();
	// A wide table's cells lie in its own scroll box.
	const lines = [...body.querySelectorAll<HTMLElement>("[data-vlist-line]")].filter(
		(line) => !line.closest("[data-vlist-table]"),
	);
	// A wrapped line keeps the space it broke at, which hangs past the text and shows nothing.
	const glyphs = lines.flatMap((line) => {
		const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
		const rects: DOMRect[] = [];
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const visible = node.textContent?.trimEnd().length ?? 0;
			if (visible === 0) continue;
			const range = document.createRange();
			range.setStart(node, 0);
			range.setEnd(node, visible);
			rects.push(range.getBoundingClientRect());
		}
		return rects;
	});
	return {
		/** Wider than the frame's inside: the strip that used to bring the bars up. */
		blankStrip: measured.contentWidth - body.offsetWidth,
		// The space each classic bar takes out of the box.
		verticalBar: body.offsetWidth - body.clientWidth,
		horizontalBar: body.offsetHeight - body.clientHeight,
		hiddenBelow: body.scrollHeight - body.clientHeight,
		bodyHeight: box.height,
		frameHeight: frame.height,
		measuredHeight: measured.height,
		nextTop: element("[data-next]").getBoundingClientRect().top,
		buttonInside: button.top >= box.top && button.bottom <= box.bottom + 0.5,
		// Where the reader would click: the button itself, not a bar painted over it.
		buttonOnTop: !!document
			.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2)
			?.closest("[data-vlist-text-preview-toggle]"),
		buttonExpanded: element("[data-vlist-text-preview-toggle]").getAttribute("aria-expanded"),
		textRight: Math.max(...glyphs.map((rect) => rect.right)),
		textBottom: Math.max(...glyphs.map((rect) => rect.bottom)),
		buttonTop: button.top,
		bodyRight: box.right,
		text: body.textContent ?? "",
		tableScrolls: (() => {
			const table = body.querySelector<HTMLElement>("[data-vlist-table]");
			return table ? table.scrollWidth > table.clientWidth : null;
		})(),
	};
}
