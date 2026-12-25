/**
 * TraceRowInteraction.idle.test.tsx — what a folded row costs before anyone touches it.
 *
 * Scrolling a long session mounts hundreds of folded rows per second. Each used to run
 * its menu's hooks (translations, the platform query, clipboard, file navigation) and
 * build the closed menu's items on mount. These tests pin that an untouched row runs
 * none of them, and that the FIRST right-click or swipe still opens a complete menu.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const realI18n = { ...(await import("react-i18next")) };
const realPlatform = { ...(await import("@frontend/hooks/usePlatform")) };
const realClipboard = { ...(await import("@frontend/hooks/useClipboard")) };
const translations = mock((_namespace: string) => ({ t: (key: string) => key }));
const platformHook = mock(() => "linux" as const);
const clipboardHook = mock(() => ({ copied: false, copy: () => {}, reset: () => {}, error: null }));
mock.module("react-i18next", () => ({ ...realI18n, useTranslation: translations }));
mock.module("@frontend/hooks/usePlatform", () => ({ ...realPlatform, usePlatform: platformHook }));
mock.module("@frontend/hooks/useClipboard", () => ({ useClipboard: clipboardHook }));
const { TraceRowInteraction } = await import("./TraceRowInteraction");

const saved = new Map<string, PropertyDescriptor | undefined>();
let root: Root;
let container: HTMLElement;

function installDom() {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	const matchMedia = (query: string) => ({
		matches: false,
		media: query,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
	});
	class Observer {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	const requestAnimationFrame = (callback: FrameRequestCallback) =>
		setTimeout(() => callback(0), 0);
	Object.defineProperties(window, {
		innerWidth: { configurable: true, value: 1024 },
		innerHeight: { configurable: true, value: 768 },
		getSelection: { configurable: true, value: () => null },
		matchMedia: { configurable: true, value: matchMedia },
		requestAnimationFrame: { configurable: true, value: requestAnimationFrame },
		cancelAnimationFrame: { configurable: true, value: clearTimeout },
	});
	const globals = {
		window,
		document: window.document,
		navigator: window.navigator,
		Event: window.Event,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		ResizeObserver: Observer,
		MutationObserver: Observer,
		matchMedia,
		requestAnimationFrame,
		cancelAnimationFrame: clearTimeout,
		getComputedStyle: () => ({
			overflowX: "visible",
			overflowY: "visible",
			getPropertyValue: () => "",
		}),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [key, value] of Object.entries(globals)) {
		saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
}

async function renderRow() {
	await act(async () => {
		root.render(
			<MantineProvider>
				<TraceRowInteraction
					identity={{
						blockId: "tc-1",
						messageId: "m1",
						blockIndex: 0,
						copyText: "row",
						tool: { toolName: "Read", toolUseId: "tu-1", filePath: "/repo/a.ts" },
					}}
					actions={{ messageId: "m1", onForkFromMessage: () => {} }}
					narratorId="n1"
				>
					<div data-body>row title</div>
				</TraceRowInteraction>
			</MantineProvider>,
		);
	});
}

function labels() {
	return [...document.querySelectorAll(".mantine-Menu-item")].map((item) =>
		(item.textContent ?? "").trim(),
	);
}

function dispatch(type: string, props: Record<string, unknown>) {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.assign(event, props);
	document.querySelector("[data-body]")?.dispatchEvent(event);
}

function hookCalls() {
	return [translations, platformHook, clipboardHook].map((hook) => hook.mock.calls.length);
}

beforeEach(() => {
	installDom();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	for (const hook of [translations, platformHook, clipboardHook]) hook.mockClear();
});

afterEach(async () => {
	await act(async () => root.unmount());
	for (const [key, descriptor] of saved) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	saved.clear();
});

afterAll(() => {
	mock.module("react-i18next", () => realI18n);
	mock.module("@frontend/hooks/usePlatform", () => realPlatform);
	mock.module("@frontend/hooks/useClipboard", () => realClipboard);
	mock.restore();
});

test("an untouched row runs none of its menu's hooks", async () => {
	await renderRow();
	expect(document.querySelector("[data-trace-row]")?.textContent).toBe("row title");
	expect(hookCalls()).toEqual([0, 0, 0]);
	// Re-rendering the row (every streaming frame does) stays free too.
	await renderRow();
	expect(hookCalls()).toEqual([0, 0, 0]);
	expect(labels()).toEqual([]);
});

test("the first right-click opens the complete menu", async () => {
	await renderRow();
	await act(async () => dispatch("contextmenu", { clientX: 40, clientY: 50 }));
	expect(labels()).toEqual([
		"copy",
		"toolCallInspector.inspect",
		"contextMenu_copyFilePath",
		"fileReferences.missingContext",
		"contextMenu_fork",
	]);
});

test("the first swipe reveals the menu and keeps the row body mounted", async () => {
	await renderRow();
	const body = document.querySelector("[data-body]");
	const touch = (clientX: number) => ({ touches: [{ clientX, clientY: 50 }] });
	await act(async () => {
		// The whole gesture in one batch: the menu must not need an earlier render.
		dispatch("touchstart", touch(400));
		dispatch("touchmove", touch(380));
		dispatch("touchmove", touch(250));
		dispatch("touchend", { touches: [] });
	});
	expect(labels()).toContain("contextMenu_copyFilePath");
	expect(labels()).toContain("cancel");
	expect(document.querySelector("[data-body]")).toBe(body);
});
