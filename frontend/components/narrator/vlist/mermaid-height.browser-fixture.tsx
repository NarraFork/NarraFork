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
import {
	MermaidViewMemory,
	MermaidViewMemoryContext,
	MermaidViewRowScopeContext,
} from "../markdown/mermaid-view-state";
import { measureMarkdown } from "./measure/measure-markdown";
import type { MermaidStubControl } from "./mermaid-height.browser-mermaid-stub";
import { parseMarkdownToPreparedBlocks } from "./parse-markdown";
import type { MeasuredElement } from "./prepared-block";
import { RenderMarkdown } from "./render/RenderMarkdown";
import { createMermaidViewRowScope } from "./vlist-row-mermaid-view";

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
	coldMath?: boolean;
	/** Intrinsic size of the SVG the stubbed mermaid returns. */
	diagram: { width: number; height: number };
}

/** Mount the row with mermaid's render held back; returns the very first frame. */
export function render(options: FixtureOptions) {
	root?.unmount();
	listRow = undefined;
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
	const before = options.coldMath
		? `Inline $${"x+".repeat(45)}y$\n\n~~~math\n\\begin{matrix}${"x\\\\".repeat(12)}y\\end{matrix}\n~~~`
		: "Before the diagram.";
	const text = `${before}\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\nAfter the diagram.`;
	mountText(text, options.width, false, options.coldMath);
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
	listRow = undefined;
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

/**
 * A list row as the exact shell hosts it: the shell's view memory, the row's scope
 * (ExactRow's), and the row box held at the override the body last reported. Unset
 * by `render`/`renderStreaming`, which mount a bare body.
 */
interface ListRow {
	memory: MermaidViewMemory;
	key: string;
	lifecycleId?: string;
	/** The override the shell holds for the row (the last reported height), if any. */
	held?: number;
	/** False while the row is out of the window (unmounted, override kept). */
	mounted: boolean;
	/** Makes every fence's source unique to this mount (see `render`). */
	tag: string;
}

let listRow: ListRow | undefined;
let rowText = "";
let rowWidth = 0;

export interface RowOptions {
	width: number;
	/** Fence contents, one per diagram, in order. */
	sources: string[];
	diagram: { width: number; height: number };
	rowKey: string;
	lifecycleId?: string;
	/** Leave the last fence open, as a reply still streaming its diagram. */
	streaming?: boolean;
}

function diagramSvg(diagram: { width: number; height: number }): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${diagram.width} ${diagram.height}" width="100%" style="max-width:${diagram.width}px"><rect width="${diagram.width}" height="${diagram.height}" fill="#5278c4"/></svg>`;
}

function rowMarkdown(sources: string[], streaming: boolean): string {
	const fence = "```";
	const parts = ["Before the diagrams."];
	sources.forEach((source, index) => {
		const open = streaming && index === sources.length - 1;
		const tagged = `${source}\n  ${listRow?.tag ?? ""}.${index}`;
		parts.push(open ? `${fence}mermaid\n${tagged}` : `${fence}mermaid\n${tagged}\n${fence}`);
		if (!open) parts.push(`Text after diagram ${index + 1}.`);
	});
	return parts.join("\n\n");
}

/** Mount a list row with renders finishing at once; returns the first frame. */
export function renderRow(options: RowOptions) {
	root?.unmount();
	reported = [];
	stub.renders = 0;
	stub.svg = diagramSvg(options.diagram);
	stub.gate = Promise.resolve();
	mounts++;
	listRow = {
		memory: new MermaidViewMemory(),
		key: options.rowKey,
		lifecycleId: options.lifecycleId,
		mounted: true,
		tag: `%% row ${mounts}`,
	};
	rowWidth = options.width;
	rowText = rowMarkdown(options.sources, options.streaming === true);
	mountText(rowText, rowWidth);
	return snapshot();
}

/** The row leaves the list window: unmounted, while the shell keeps its override. */
export function unmountRow() {
	if (!listRow) throw new Error("no list row");
	listRow.mounted = false;
	mountText(rowText, rowWidth, true);
	return snapshot();
}

export interface RemountOptions {
	/** The live row was replaced by the committed one: a new key, the same lifecycle. */
	rowKey?: string;
	/** The newest fence contents (a streaming reply went on while the row was away). */
	sources?: string[];
	streaming?: boolean;
	/** Hold every render back until `finishRender`. */
	holdRenders?: boolean;
	/** Forget every finished render first (the render cache let the diagram go). */
	evictRenders?: boolean;
}

/** The row scrolls back into the window. Returns the very first committed frame. */
export async function remountRow(options: RemountOptions = {}) {
	if (!listRow) throw new Error("no list row");
	if (options.evictRenders) {
		const diagram = await import("../markdown/MermaidDiagram");
		diagram.resetMermaidRenderCache();
	}
	if (options.holdRenders) {
		stub.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
	}
	if (options.rowKey) listRow.key = options.rowKey;
	if (options.sources) rowText = rowMarkdown(options.sources, options.streaming === true);
	reported = [];
	states = [];
	listRow.mounted = true;
	mountText(rowText, rowWidth, true);
	return snapshot();
}

/** What a narrator switch does to the shell: overrides and view choices both go. */
export function forgetRowState() {
	if (!listRow) throw new Error("no list row");
	listRow.memory.clear();
	listRow.held = undefined;
}

/** The shell's override: the row is held at the height its body last reported. */
function holdReportedHeight(height: number) {
	reported.push(height);
	const row = listRow;
	if (!row?.mounted || row.held === height) return;
	row.held = height;
	queueMicrotask(() => {
		if (listRow === row && row.mounted) mountText(rowText, rowWidth, true);
	});
}

function rowTree(element: MeasuredElement, width: number) {
	if (!listRow) return null;
	const row = listRow;
	const spec = { key: row.key, lifecycleId: row.lifecycleId };
	const scope = createMermaidViewRowScope(row.memory, () => spec);
	return (
		<MermaidViewMemoryContext.Provider value={row.memory}>
			{row.mounted ? (
				<MermaidViewRowScopeContext.Provider value={scope}>
					<div id="row" style={{ position: "relative", width, minHeight: row.held }}>
						<RenderMarkdown measured={element} onUnknownHeight={holdReportedHeight} />
					</div>
				</MermaidViewRowScopeContext.Provider>
			) : (
				<div id="row" style={{ position: "relative", width, height: row.held }} />
			)}
		</MermaidViewMemoryContext.Provider>
	);
}

function mountText(text: string, width: number, update = false, coldMath = false) {
	measured = measureMarkdown(
		text,
		width,
		coldMath
			? {
					preparedBlocks: parseMarkdownToPreparedBlocks(text, { katex: null }),
				}
			: undefined,
	);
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
					{listRow ? (
						rowTree(element, width)
					) : (
						<div id="row" style={{ position: "relative", width }}>
							<RenderMarkdown
								measured={element}
								onUnknownHeight={(height: number) => reported.push(height)}
							/>
						</div>
					)}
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

export function toggleSize(index = 0) {
	const toggle = document.querySelectorAll<HTMLElement>("[data-nf-mermaid-size-toggle]")[index];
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
		rowHeight: document.getElementById("row")?.getBoundingClientRect().height ?? null,
		/** Every diagram in the row, in order. */
		blocks: [...document.querySelectorAll<HTMLElement>('[data-vlist-unknown="mermaid"]')].map(
			(node) => {
				const shown = node.querySelector("[data-nf-mermaid-state]");
				return {
					state: shown?.getAttribute("data-nf-mermaid-state") ?? null,
					stale: shown?.hasAttribute("data-nf-mermaid-stale") ?? false,
					height: node.getBoundingClientRect().height,
				};
			},
		),
	};
}
