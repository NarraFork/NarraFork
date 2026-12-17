/** Real measure → RenderMarkdown → lazy MermaidDiagram, observed through every load state. */
import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import { MERMAID_COLLAPSED_HEIGHT } from "@shared/pretext-layout/mermaid-geometry";
import { createInstance } from "i18next";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ensureTypographyCssVars } from "../../../lib/typography-css-vars";
import enCommon from "../../../locales/en/common.json";
import { measureMarkdown } from "./measure/measure-markdown";
import type { MermaidStubControl } from "./mermaid-height.browser-mermaid-stub";
import type { MeasuredElement } from "./prepared-block";
import { RenderMarkdown } from "./render/RenderMarkdown";

ensureTypographyCssVars();
const i18n = createInstance();
await i18n.init({
	lng: "en",
	ns: ["common"],
	resources: { en: { common: enCommon } },
	react: { useSuspense: false },
});

let root: Root | undefined;
let measured: MeasuredElement | undefined;
let reported: number[] = [];
let release: (() => void) | undefined;
let mounts = 0;
/** Every data-nf-mermaid-state the block has painted since the last mount, in order. */
let states: string[] = [];
let stateObserver: MutationObserver | undefined;

const stub: MermaidStubControl = { gate: Promise.resolve(), svg: "", renders: 0 };
(globalThis as { __nfMermaidStub?: MermaidStubControl }).__nfMermaidStub = stub;

export interface FixtureOptions {
	width: number;
	source: string;
	/** Intrinsic size of the SVG the stubbed mermaid returns. */
	diagram: { width: number; height: number };
}

/** Mount the row with mermaid's render held back; returns the very first frame. */
export function render(options: FixtureOptions) {
	root?.unmount();
	reported = [];
	stub.renders = 0;
	stub.svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${options.diagram.width} ${options.diagram.height}" width="100%" style="max-width:${options.diagram.width}px"><rect width="${options.diagram.width}" height="${options.diagram.height}" fill="#5278c4"/></svg>`;
	stub.gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	// A mermaid comment makes every mount's source unique: the diagram keeps
	// finished renders by source, and each test must watch its own render happen.
	mounts++;
	const source = `${options.source}\n  %% mount ${mounts}`;
	const text = `Before the diagram.\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\nAfter the diagram.`;
	mountText(text, options.width);
	// Read synchronously: the lazy diagram chunk cannot have resolved yet.
	return snapshot();
}

/**
 * Mount a reply that is still streaming its diagram: the fence has no closing
 * line. Renders are not held back here; the stub fails any chunk that ends on a
 * bare arrow, the way a real incomplete statement fails to parse.
 */
export function renderStreaming(options: FixtureOptions) {
	root?.unmount();
	reported = [];
	stub.renders = 0;
	stub.svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${options.diagram.width} ${options.diagram.height}" width="100%" style="max-width:${options.diagram.width}px"><rect width="${options.diagram.width}" height="${options.diagram.height}" fill="#5278c4"/></svg>`;
	stub.gate = Promise.resolve();
	mounts++;
	streamWidth = options.width;
	streamTag = `%% stream ${mounts}`;
	mountText(streamingText(options.source, false), options.width);
	return snapshot();
}

let streamWidth = 0;
let streamTag = "";

function streamingText(source: string, closed: boolean): string {
	const fence = `Before the diagram.\n\n\`\`\`mermaid\n  ${streamTag}\n${source}`;
	return closed ? `${fence}\n\`\`\`\n\nAfter the diagram.` : fence;
}

/** Feed the next chunk into the same mounted row, as the live reply does. */
export function streamTo(source: string, closed: boolean) {
	mountText(streamingText(source, closed), streamWidth, true);
	return snapshot();
}

/** States the block painted since the last mount (consecutive repeats collapsed). */
export function paintedStates() {
	return [...states];
}

function recordState() {
	const value = document
		.querySelector('[data-vlist-unknown="mermaid"] [data-nf-mermaid-state]')
		?.getAttribute("data-nf-mermaid-state");
	if (value && states[states.length - 1] !== value) states.push(value);
}

function mountText(text: string, width: number, update = false) {
	measured = measureMarkdown(text, width);
	const element = measured;
	if (!update) {
		states = [];
		stateObserver?.disconnect();
		root = createRoot(document.getElementById("root") as HTMLElement);
		stateObserver = new MutationObserver(recordState);
		stateObserver.observe(document.getElementById("root") as HTMLElement, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ["data-nf-mermaid-state"],
		});
	}
	flushSync(() => {
		root?.render(
			<I18nextProvider i18n={i18n}>
				<MantineProvider forceColorScheme="dark">
					<div id="row" style={{ position: "relative", width }}>
						<RenderMarkdown
							measured={element}
							onUnknownHeight={(height: number) => reported.push(height)}
						/>
					</div>
					<div id="sentinel" style={{ height: 20 }}>
						Following row
					</div>
				</MantineProvider>
			</I18nextProvider>,
		);
	});
	recordState();
}

/** Let the held mermaid render finish (or fail, for a FAIL source). */
export function finishRender() {
	release?.();
}

export function renders() {
	return stub.renders;
}

export function toggleSize() {
	const toggle = document.querySelector<HTMLElement>("[data-nf-mermaid-size-toggle]");
	if (!toggle) throw new Error("size toggle missing");
	toggle.click();
}

export async function settle() {
	await document.fonts.ready;
	for (let i = 0; i < 4; i++)
		await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

export function snapshot() {
	if (!measured) throw new Error("fixture not rendered");
	const block = document.querySelector<HTMLElement>('[data-vlist-unknown="mermaid"]');
	const body = document.querySelector<HTMLElement>("[data-md-body]");
	const state = block?.querySelector("[data-nf-mermaid-state]");
	const blockBox = block?.getBoundingClientRect();
	const svg = block?.querySelector("svg")?.getBoundingClientRect();
	const contained =
		!blockBox ||
		!svg ||
		(svg.top >= blockBox.top - 0.5 &&
			svg.bottom <= blockBox.bottom + 0.5 &&
			svg.left >= blockBox.left - 0.5 &&
			svg.right <= blockBox.right + 0.5);
	return {
		collapsedHeight: MERMAID_COLLAPSED_HEIGHT,
		predictedBody: measured.frame.contentHeight,
		state: state?.getAttribute("data-nf-mermaid-state") ?? null,
		blockHeight: blockBox?.height ?? null,
		bodyHeight: body?.getBoundingClientRect().height ?? null,
		sentinelTop: (document.getElementById("sentinel") as HTMLElement).getBoundingClientRect().top,
		svgHeight: svg?.height ?? null,
		contained,
		reported: [...reported],
	};
}
