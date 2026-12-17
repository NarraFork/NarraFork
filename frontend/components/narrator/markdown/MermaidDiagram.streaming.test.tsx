/**
 * MermaidDiagram.streaming.test.tsx — a diagram whose source is still streaming.
 *
 * The bug: every chunk of a streamed ```mermaid fence changed the source, and every
 * change re-rendered from scratch — "rendering" placeholder, then either the
 * diagram or (for the many chunks that end mid-statement) the red failure state
 * with raw source. The reader saw the block flash between the failure prompt and
 * the diagram the whole time the fence was being written.
 *
 * A provisional source (fence not closed yet) now never shows the failure state:
 * the last good diagram stays up, or before any render succeeded the source shows
 * under a neutral "generating" label. The real failure shows once the source is
 * final, or when a provisional source stops changing. Renders are coalesced, and a
 * remount repaints a just-rendered diagram from cache without "rendering".
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const realReactI18nextModule = { ...(await import("react-i18next")) };

mock.module("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

/** Every render call, in order; a held render waits for `release`. */
const calls: { id: string; code: string; idOnScreen: boolean }[] = [];
let hold = false;
let releases: (() => void)[] = [];

/** A statement that ends on a bare arrow is what an incomplete chunk looks like. */
function isIncomplete(code: string): boolean {
	return /-->\s*$/.test(code) || code.includes("BROKEN");
}

mock.module("mermaid", () => ({
	default: {
		initialize: () => {},
		render: async (id: string, code: string) => {
			// mermaid finds its target <svg> by id in the whole document, so an id that
			// is already on screen makes it draw into the visible diagram.
			calls.push({ id, code, idOnScreen: document.getElementById(id) !== null });
			if (hold) await new Promise<void>((resolve) => releases.push(resolve));
			if (isIncomplete(code)) throw new Error("Parse error");
			const nodes = (code.match(/-->/g) ?? []).length;
			return {
				svg: `<svg id="${id}" data-nodes="${nodes}" viewBox="0 0 400 300"><style>#${id} .n{}</style><g></g></svg>`,
			};
		},
	},
}));

const { MermaidDiagram, mermaidStreamingTimings, resetMermaidRenderCache } = await import(
	"./MermaidDiagram"
);

const timings = { ...mermaidStreamingTimings };
let root: Root | undefined;
let container: HTMLDivElement | undefined;

function installDom() {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	const matchMedia = (query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addListener() {},
		removeListener() {},
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent: () => false,
	});
	const requestAnimationFrame = (callback: FrameRequestCallback) => setTimeout(callback, 0);
	const cancelAnimationFrame = (id: number) => clearTimeout(id);
	Object.defineProperties(window, {
		requestAnimationFrame: { configurable: true, writable: true, value: requestAnimationFrame },
		cancelAnimationFrame: { configurable: true, writable: true, value: cancelAnimationFrame },
		matchMedia: { configurable: true, writable: true, value: matchMedia },
	});
	class TestResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	const globals = {
		window,
		document: window.document,
		navigator: window.navigator,
		Event: window.Event,
		MouseEvent: window.MouseEvent ?? window.Event,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		SVGElement: window.SVGElement ?? window.Element,
		ResizeObserver: TestResizeObserver,
		matchMedia,
		requestAnimationFrame,
		cancelAnimationFrame,
		getComputedStyle: window.getComputedStyle?.bind(window) ?? (() => ({})),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [key, value] of Object.entries(globals)) {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
		if (descriptor && !descriptor.configurable) {
			if ("writable" in descriptor && descriptor.writable) Reflect.set(globalThis, key, value);
			continue;
		}
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
}

/** States painted so far, one entry per change, recorded after every step. */
let seen: string[] = [];

function state(): string | null {
	return (
		document.querySelector("[data-nf-mermaid-state]")?.getAttribute("data-nf-mermaid-state") ?? null
	);
}

function record() {
	const current = state();
	if (current !== null && seen[seen.length - 1] !== current) seen.push(current);
}

function shownNodes(): number | null {
	const value = document.querySelector("[data-nf-mermaid-body] svg")?.getAttribute("data-nodes");
	return value == null ? null : Number(value);
}

async function flush() {
	for (let i = 0; i < 4; i++) {
		await act(async () => {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
		});
	}
	record();
}

async function show(code: string, provisional: boolean, target: Root | undefined = root) {
	await act(async () => {
		target?.render(
			<MantineProvider>
				<MermaidDiagram code={code} provisional={provisional} />
			</MantineProvider>,
		);
	});
	record();
	await flush();
}

async function wait(ms: number) {
	await act(async () => {
		await new Promise<void>((resolve) => setTimeout(resolve, ms));
	});
	await flush();
}

/** The chunks of one streamed diagram: each is the fence content so far. */
const HEAD = "flowchart TD";
const STREAM = [
	`${HEAD}\n  A-->`,
	`${HEAD}\n  A-->B`,
	`${HEAD}\n  A-->B\n  B-->`,
	`${HEAD}\n  A-->B\n  B-->C`,
	`${HEAD}\n  A-->B\n  B-->C\n  C-->`,
	`${HEAD}\n  A-->B\n  B-->C\n  C-->D`,
];

beforeEach(() => {
	installDom();
	resetMermaidRenderCache();
	calls.length = 0;
	hold = false;
	releases = [];
	seen = [];
	// No throttle by default so each step renders; the coalescing test sets its own.
	mermaidStreamingTimings.renderIntervalMs = 0;
	mermaidStreamingTimings.stalledSourceMs = 60_000;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	if (root) await act(async () => root?.unmount());
	container?.remove();
	root = undefined;
	container = undefined;
	Object.assign(mermaidStreamingTimings, timings);
});

afterAll(() => {
	mock.module("react-i18next", () => realReactI18nextModule);
	mock.restore();
});

describe("a streaming diagram", () => {
	test("never flashes the failure state between incomplete chunks", async () => {
		for (const chunk of STREAM) await show(chunk, true);

		// Before any chunk parsed: the neutral state. After that: the diagram, and
		// only the diagram, however many chunks failed in between.
		expect(seen).toEqual(["streaming", "fit"]);
		expect(shownNodes()).toBe(3);
		expect(document.body.textContent).not.toContain("mermaidRenderFailed");
	});

	test("keeps the last good diagram, marked stale, while a newer chunk fails", async () => {
		await show(STREAM[1] as string, true);
		expect(shownNodes()).toBe(1);
		expect(document.querySelector("[data-nf-mermaid-stale]")).toBeNull();

		await show(STREAM[2] as string, true);
		expect(state()).toBe("fit");
		expect(shownNodes()).toBe(1);
		expect(document.querySelector("[data-nf-mermaid-stale]")).not.toBeNull();

		await show(STREAM[3] as string, true);
		expect(shownNodes()).toBe(2);
		expect(document.querySelector("[data-nf-mermaid-stale]")).toBeNull();
	});

	test("renders every chunk under an id that no diagram on screen uses", async () => {
		for (const chunk of STREAM) await show(chunk, true);
		await show(STREAM[STREAM.length - 1] as string, false);

		expect(calls.length).toBeGreaterThan(1);
		expect(calls.filter((call) => call.idOnScreen)).toEqual([]);
		expect(new Set(calls.map((call) => call.id)).size).toBe(calls.length);
	});

	test("shows the source under a neutral label until the first chunk parses", async () => {
		await show(STREAM[0] as string, true);
		expect(state()).toBe("streaming");
		expect(document.body.textContent).toContain("mermaidStreaming");
		expect(document.body.textContent).toContain("A-->");
		expect(document.body.textContent).not.toContain("mermaidRenderFailed");
	});

	test("shows the real failure once the fence closes on broken source", async () => {
		await show(STREAM[1] as string, true);
		await show(`${STREAM[1]}\n  BROKEN`, true);
		expect(state()).toBe("fit");

		// Same source, fence now closed: the error is final.
		await show(`${STREAM[1]}\n  BROKEN`, false);
		expect(state()).toBe("fallback");
		expect(document.body.textContent).toContain("mermaidRenderFailed");
	});

	test("a closed fence that parses replaces the stale diagram without a rendering flash", async () => {
		await show(STREAM[1] as string, true);
		seen = [];
		await show(STREAM[2] as string, true);
		await show(STREAM[3] as string, false);
		expect(seen).toEqual(["fit"]);
		expect(shownNodes()).toBe(2);
	});

	test("a provisional source that fails and stops changing turns into the failure", async () => {
		mermaidStreamingTimings.stalledSourceMs = 30;
		await show(STREAM[0] as string, true);
		expect(state()).toBe("streaming");
		await wait(60);
		expect(state()).toBe("fallback");
	});

	test("a provisional source that keeps growing never reaches the stall", async () => {
		mermaidStreamingTimings.stalledSourceMs = 60;
		await show(STREAM[0] as string, true);
		await wait(30);
		await show(`${STREAM[0]}B`, true);
		await wait(40);
		expect(state()).toBe("fit");
		expect(seen).not.toContain("fallback");
	});
});

describe("render scheduling", () => {
	test("coalesces chunks that arrive while a render is running", async () => {
		hold = true;
		await show(STREAM[0] as string, true);
		for (const chunk of STREAM.slice(1)) await show(chunk, true);
		// One render in flight; every chunk since then waits for it.
		expect(calls.map((call) => call.code)).toEqual([STREAM[0]]);

		hold = false;
		for (const release of releases.splice(0)) release();
		await flush();
		// Straight to the newest chunk: the four in between are never rendered.
		expect(calls.map((call) => call.code)).toEqual([STREAM[0], STREAM[5]]);
		expect(shownNodes()).toBe(3);
		expect(seen).not.toContain("fallback");
	});

	test("spaces renders of a streaming source by the render interval", async () => {
		mermaidStreamingTimings.renderIntervalMs = 80;
		await show(STREAM[1] as string, true);
		await show(STREAM[3] as string, true);
		expect(calls).toHaveLength(1);
		await wait(120);
		expect(calls.map((call) => call.code)).toEqual([STREAM[1], STREAM[3]]);
		expect(shownNodes()).toBe(2);
	});
});

describe("remounting", () => {
	test("a just-rendered diagram repaints from cache with no rendering state", async () => {
		await show(STREAM[5] as string, false);
		expect(calls).toHaveLength(1);
		await act(async () => root?.unmount());

		seen = [];
		root = createRoot(container as HTMLDivElement);
		await act(async () => {
			root?.render(
				<MantineProvider>
					<MermaidDiagram code={STREAM[5] as string} />
				</MantineProvider>,
			);
		});
		// The very first committed frame already holds the diagram.
		expect(state()).toBe("fit");
		await flush();
		expect(seen).toEqual(["fit"]);
		expect(calls).toHaveLength(1);
	});

	test("a cached SVG takes the new instance's DOM ids", async () => {
		await show(STREAM[5] as string, false);
		const firstId = calls[0]?.id as string;

		const other = document.createElement("div");
		document.body.appendChild(other);
		const otherRoot = createRoot(other);
		await show(STREAM[5] as string, false, otherRoot);
		const ids = [...document.querySelectorAll("[data-nf-mermaid-body] svg")].map((svg) =>
			svg.getAttribute("id"),
		);
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
		expect(ids[0]).toBe(firstId);
		const second = other.querySelector("[data-nf-mermaid-body] svg");
		expect(second?.innerHTML).toContain(`#${ids[1]} .n`);
		expect(second?.innerHTML).not.toContain(firstId);
		await act(async () => otherRoot.unmount());
		other.remove();
	});

	test("a remounted broken diagram goes straight to its fallback", async () => {
		await show(`${HEAD}\n  BROKEN`, false);
		expect(state()).toBe("fallback");
		await act(async () => root?.unmount());
		root = createRoot(container as HTMLDivElement);
		await act(async () => {
			root?.render(
				<MantineProvider>
					<MermaidDiagram code={`${HEAD}\n  BROKEN`} />
				</MantineProvider>,
			);
		});
		expect(state()).toBe("fallback");
		expect(calls).toHaveLength(1);
	});
});
