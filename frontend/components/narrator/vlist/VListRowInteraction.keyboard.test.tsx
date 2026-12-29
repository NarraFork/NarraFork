/**
 * VListRowInteraction.keyboard.test.tsx — keyboard context menu (Shift+F10 /
 * ContextMenu) and selection-mode Space toggle for VListRowInteraction rows.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const setCtxMenuPosMock = mock((_pos: { x: number; y: number; flipY: boolean }) => {});
const setCtxMenuOpenedMock = mock((_opened: boolean) => {});
const toggleBlockMock = mock((_blockId: string) => {});
const rangeSelectToMock = mock((_blockId: string) => {});
let selectionModeMock = false;

const realSwipeMenuModule = { ...(await import("@frontend/hooks/useSwipeMenu")) };
const realMessageSelectionModule = { ...(await import("../message/MessageSelectionCtx")) };

mock.module("@frontend/hooks/useSwipeMenu", () => ({
	useSwipeMenu: () => ({
		swipeBoxRef: { current: null },
		swipeMenuRef: { current: null },
		swipeOffset: 0,
		swipeRevealed: false,
		swipeClosing: false,
		closeSwipe: () => {},
		ctxMenuOpened: false,
		setCtxMenuOpened: setCtxMenuOpenedMock,
		ctxMenuPos: { x: 0, y: 0, flipY: false },
		setCtxMenuPos: setCtxMenuPosMock,
		swipeStyle: {},
		swipeTransition: "",
		swipeMenuTransition: "",
		getSwipeMenuPosition: () => ({ left: 0, top: 0 }),
	}),
}));

mock.module("../message/MessageSelectionCtx", () => ({
	...realMessageSelectionModule,
	useMessageSelection: () => ({
		selectionMode: selectionModeMock,
		selectedBlockIds: new Set<string>(),
		deselectBlock: () => {},
		rangeSelectTo: rangeSelectToMock,
		toggleBlock: toggleBlockMock,
	}),
}));

afterAll(() => {
	mock.module("@frontend/hooks/useSwipeMenu", () => realSwipeMenuModule);
	mock.module("../message/MessageSelectionCtx", () => realMessageSelectionModule);
});

const { VListRowInteraction } = await import("./VListRowInteraction");

const globalDescriptors = new Map<string, PropertyDescriptor | undefined>();
let root: Root | undefined;
let container: HTMLDivElement | undefined;

function installDom() {
	const { window: win } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	Object.defineProperties(win, {
		innerWidth: { configurable: true, writable: true, value: 1024 },
		innerHeight: { configurable: true, writable: true, value: 800 },
		getSelection: { configurable: true, value: () => null },
		matchMedia: {
			configurable: true,
			writable: true,
			value: () => ({
				matches: false,
				media: "",
				onchange: null,
				addListener() {},
				removeListener() {},
				addEventListener() {},
				removeEventListener() {},
				dispatchEvent: () => false,
			}),
		},
	});
	const globals = {
		window: win,
		document: win.document,
		navigator: win.navigator,
		Event: win.Event,
		KeyboardEvent: win.KeyboardEvent ?? win.Event,
		HTMLElement: win.HTMLElement,
		Element: win.Element,
		Node: win.Node,
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		matchMedia: win.matchMedia,
		getComputedStyle: win.getComputedStyle?.bind(win) ?? (() => ({})),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [key, value] of Object.entries(globals)) {
		globalDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
}

function restoreDom() {
	for (const [key, descriptor] of globalDescriptors) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete (globalThis as Record<string, unknown>)[key];
	}
	globalDescriptors.clear();
}

function renderRow(
	children: ReactNode = <div>message body</div>,
	extraProps: Partial<Parameters<typeof VListRowInteraction>[0]> = {},
) {
	const queryClient = new QueryClient();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			<QueryClientProvider client={queryClient}>
				<MantineProvider>
					<VListRowInteraction
						blockId="msg-1"
						messageId="m-1"
						blockIndex={0}
						copyText="hello"
						actions={{}}
						{...extraProps}
					>
						{children}
					</VListRowInteraction>
				</MantineProvider>
			</QueryClientProvider>,
		);
	});
	const row = container.querySelector("[data-content-block]") as HTMLElement;
	if (!row) throw new Error("data-content-block not rendered");
	return row;
}

function dispatchKeyDown(
	target: Element,
	key: string,
	modifiers: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {},
) {
	const event = new Event("keydown", { bubbles: true, cancelable: true }) as Event &
		Record<string, unknown>;
	event.key = key;
	event.shiftKey = modifiers.shiftKey ?? false;
	event.ctrlKey = modifiers.ctrlKey ?? false;
	event.metaKey = modifiers.metaKey ?? false;
	event.altKey = modifiers.altKey ?? false;
	act(() => {
		target.dispatchEvent(event);
	});
	return event;
}

describe("VListRowInteraction keyboard support", () => {
	beforeEach(() => {
		installDom();
		setCtxMenuPosMock.mockClear();
		setCtxMenuOpenedMock.mockClear();
		toggleBlockMock.mockClear();
		rangeSelectToMock.mockClear();
		selectionModeMock = false;
	});

	afterEach(() => {
		if (root) act(() => root!.unmount());
		container?.remove();
		root = undefined;
		container = undefined;
		restoreDom();
	});

	it("renders interactive row with tabIndex=0", () => {
		const row = renderRow();
		expect(row.getAttribute("tabindex")).toBe("0");
	});

	it("opens context menu anchored to row bounding rect on Shift+F10", () => {
		const row = renderRow();
		row.getBoundingClientRect = () =>
			({ left: 100, top: 200, width: 500, height: 80, right: 600, bottom: 280 }) as DOMRect;

		const ev = dispatchKeyDown(row, "F10", { shiftKey: true });
		expect(ev.defaultPrevented).toBe(true);
		expect(setCtxMenuPosMock).toHaveBeenCalledWith({ x: 116, y: 224, flipY: false });
		expect(setCtxMenuOpenedMock).toHaveBeenCalledWith(true);
	});

	it("opens context menu on ContextMenu key and flips upward near viewport bottom", () => {
		const row = renderRow();
		row.getBoundingClientRect = () =>
			({ left: 50, top: 620, width: 500, height: 60, right: 550, bottom: 680 }) as DOMRect;

		const ev = dispatchKeyDown(row, "ContextMenu");
		expect(ev.defaultPrevented).toBe(true);
		expect(setCtxMenuPosMock).toHaveBeenCalledWith({ x: 66, y: 644, flipY: true });
		expect(setCtxMenuOpenedMock).toHaveBeenCalledWith(true);
	});

	it("does not hijack Shift+F10 when focus is inside an input or textarea", () => {
		const row = renderRow(<input data-test-input="" />);
		const input = row.querySelector("[data-test-input]")!;

		dispatchKeyDown(input, "F10", { shiftKey: true });
		expect(setCtxMenuOpenedMock).not.toHaveBeenCalled();
	});

	it("leaves Shift+F10 and ContextMenu to the browser for selected text", () => {
		const row = renderRow();
		Object.defineProperty(window, "getSelection", {
			configurable: true,
			value: () => ({ rangeCount: 1, isCollapsed: false }),
		});
		expect(dispatchKeyDown(row, "F10", { shiftKey: true }).defaultPrevented).toBe(false);
		expect(dispatchKeyDown(row, "ContextMenu").defaultPrevented).toBe(false);
		expect(setCtxMenuOpenedMock).not.toHaveBeenCalled();
	});

	it("toggles selection on Space and range-selects on Shift+Space when selectionMode is active", () => {
		selectionModeMock = true;
		const row = renderRow();

		const ev1 = dispatchKeyDown(row, " ");
		expect(ev1.defaultPrevented).toBe(true);
		expect(toggleBlockMock).toHaveBeenCalledWith("msg-1");

		const ev2 = dispatchKeyDown(row, " ", { shiftKey: true });
		expect(ev2.defaultPrevented).toBe(true);
		expect(rangeSelectToMock).toHaveBeenCalledWith("msg-1");
	});

	it("accepts Space and Shift+Space on unselected chat rows without block selection", () => {
		const onToggleSelect = mock((_opts: { shiftKey: boolean }) => {});
		const row = renderRow(<div>body</div>, {
			onToggleSelect,
			selected: false,
			messageSelectionMode: true,
		});
		expect(dispatchKeyDown(row, " ").defaultPrevented).toBe(true);
		expect(dispatchKeyDown(row, " ", { shiftKey: true }).defaultPrevented).toBe(true);
		expect(onToggleSelect.mock.calls).toEqual([[{ shiftKey: false }], [{ shiftKey: true }]]);
		expect(toggleBlockMock).not.toHaveBeenCalled();
		expect(rangeSelectToMock).not.toHaveBeenCalled();
	});

	it("leaves Space for scrolling when chat selection is empty", () => {
		const onToggleSelect = mock(() => {});
		const row = renderRow(<div>body</div>, { onToggleSelect, messageSelectionMode: false });
		expect(dispatchKeyDown(row, " ").defaultPrevented).toBe(false);
		expect(onToggleSelect).not.toHaveBeenCalled();
	});

	it("does not toggle selection on Space when selectionMode is inactive or target is a child", () => {
		const row1 = renderRow(<button type="button" data-child-btn="" />);
		dispatchKeyDown(row1, " ");
		expect(toggleBlockMock).not.toHaveBeenCalled();

		act(() => root!.unmount());
		container?.remove();

		selectionModeMock = true;
		const row2 = renderRow(<button type="button" data-child-btn="" />);
		const childBtn = row2.querySelector("[data-child-btn]")!;
		dispatchKeyDown(childBtn, " ");
		expect(toggleBlockMock).not.toHaveBeenCalled();
	});
});
