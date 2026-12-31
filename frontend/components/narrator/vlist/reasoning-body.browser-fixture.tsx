/**
 * Browser fixture for `reasoning-body.browser.test.ts`: an opened reasoning body, as the
 * standalone block and as a row of a trace, through the real measure → render chain.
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
import { ImageViewerProvider } from "../../common/ImageViewerProvider";
import { measureReasoning } from "./measure/measure-reasoning";
import { measureActivityTrace } from "./measure/measure-tool-run";
import { RenderReasoning } from "./render/RenderReasoning";
import { RenderToolRun } from "./render/RenderToolRun";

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
	form: "block" | "trace-row";
	width: number;
	text: string;
	translatedText?: string;
	/** The browser's own font size (px); 16 when absent. */
	browserFont?: number;
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let root: Root | undefined;

function body({ form, width, text, translatedText }: FixtureOptions) {
	if (form === "block")
		return (
			<RenderReasoning
				measured={measureReasoning({ text, translatedText }, width, 5, {
					expanded: true,
					textExpanded: true,
				})}
			/>
		);
	const key = "step";
	return (
		<RenderToolRun
			measured={measureActivityTrace(
				[{ key, title: "Step", bodyText: text, fixedReasoningFrame: true }],
				width,
				{ expandedIndices: [0], textExpandedKeys: [key] },
			)}
		/>
	);
}

export function render(options: FixtureOptions) {
	root?.unmount();
	document.documentElement.style.fontSize = `${options.browserFont ?? 16}px`;
	root = createRoot(document.getElementById("root") as HTMLElement);
	flushSync(() =>
		root?.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={queryClient}>
					<MantineProvider forceColorScheme="dark">
						<ImageViewerProvider>
							<div style={{ width: options.width }}>{body(options)}</div>
						</ImageViewerProvider>
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		),
	);
}

/** The box that holds the opened body: the nearest ancestor of its text that can scroll. */
function scrollBox(): HTMLElement {
	let box = document.querySelector<HTMLElement>("[data-vlist-inline-block]")?.parentElement;
	while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
	if (!box) throw new Error("no scroll box around the reasoning body");
	return box;
}

export function report() {
	const box = scrollBox();
	const style = getComputedStyle(box);
	const borderX =
		Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.borderRightWidth);
	const inside = box.getBoundingClientRect().left + box.clientLeft + box.clientWidth;
	// A wide table's cells lie in its own scroll box.
	const lines = [...box.querySelectorAll<HTMLElement>("[data-vlist-line]")].filter(
		(line) => !line.closest("[data-vlist-table]"),
	);
	// Without the space a wrapped line broke at, which shows nothing.
	const textRights = lines.flatMap((line) => {
		const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
		const rights: number[] = [];
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const visible = node.textContent?.trimEnd().length ?? 0;
			if (visible === 0) continue;
			const range = document.createRange();
			range.setStart(node, 0);
			range.setEnd(node, visible);
			rights.push(range.getBoundingClientRect().right);
		}
		return rights;
	});
	const table = box.querySelector<HTMLElement>("[data-vlist-table]");
	return {
		// The space each classic bar takes out of the box.
		verticalBar: box.offsetWidth - borderX - box.clientWidth,
		horizontalBar: box.offsetHeight - box.clientHeight,
		/** How far the widest line, its trailing space included, reaches past the box. */
		pastRight: Math.max(...lines.map((line) => line.getBoundingClientRect().right)) - inside,
		hiddenBelow: box.scrollHeight - box.clientHeight,
		textPastRight: Math.max(...textRights) - inside,
		tableScrolls: table ? table.scrollWidth > table.clientWidth : null,
	};
}
