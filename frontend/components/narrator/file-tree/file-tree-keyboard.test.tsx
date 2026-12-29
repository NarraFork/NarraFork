/**
 * file-tree-keyboard.test.tsx — WAI-ARIA TreeView keyboard navigation on `FileTreeContent`.
 *
 * Mounts the real Mantine `Tree` inside `MantineProvider` so the tests exercise the actual
 * `role="tree"` / `role="treeitem"` / `aria-expanded` / roving `tabIndex` DOM and Mantine's
 * arrow/Home/End handlers alongside our capture-phase `Enter` / `Space` / `Shift+F10` /
 * `ContextMenu` handlers.
 */

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { Root } from "react-dom/client";

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

function installBrowserDom() {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	if (typeof window.matchMedia !== "function") {
		window.matchMedia = (query: string) =>
			({
				matches: false,
				media: query,
				onchange: null,
				addListener: () => {},
				removeListener: () => {},
				addEventListener: () => {},
				removeEventListener: () => {},
				dispatchEvent: () => false,
			}) as MediaQueryList;
	}
	if (typeof window.getComputedStyle !== "function") {
		window.getComputedStyle = () => ({ direction: "ltr" }) as CSSStyleDeclaration;
	}
	// linkedom does not implement rAF or update `document.activeElement` on `focus()`.
	let activeElement: Element | null = window.document.body;
	Object.defineProperty(window.document, "activeElement", {
		configurable: true,
		get: () => activeElement,
	});
	window.HTMLElement.prototype.focus = function focus(this: HTMLElement) {
		if (activeElement === this) return;
		const previous = activeElement;
		activeElement = this;
		if (previous) {
			previous.dispatchEvent(new window.Event("blur", { bubbles: false }));
		}
		this.dispatchEvent(new window.Event("focus", { bubbles: false }));
		this.dispatchEvent(new window.Event("focusin", { bubbles: true }));
	};
	const raf = (cb: FrameRequestCallback) =>
		setTimeout(() => cb(Date.now()), 0) as unknown as number;
	const caf = (id: number) => clearTimeout(id);
	const globals: Record<string, unknown> = {
		window,
		document: window.document,
		navigator: window.navigator,
		Event: window.Event,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Text: window.Text,
		getComputedStyle: window.getComputedStyle.bind(window),
		matchMedia: window.matchMedia.bind(window),
		requestAnimationFrame: raf,
		cancelAnimationFrame: caf,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [key, value] of Object.entries(globals)) {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
		if (!savedGlobals.has(key)) savedGlobals.set(key, descriptor);
		if (descriptor && !descriptor.configurable) {
			if ("writable" in descriptor && descriptor.writable) Reflect.set(globalThis, key, value);
			continue;
		}
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	return window;
}

const domWindow = installBrowserDom();

const loadCalls: string[] = [];

mock.module("./useFileTree", () => ({
	useFileTree: () => ({
		state: new Map([
			[
				"",
				{
					entries: [
						{ name: "src", path: "src", isDirectory: true, isSymlink: false },
						{ name: "a.ts", path: "a.ts", isDirectory: false, isSymlink: false, size: 3 },
						{ name: "b.ts", path: "b.ts", isDirectory: false, isSymlink: false, size: 5 },
					],
					stale: false,
				},
			],
			[
				"src",
				{
					entries: [
						{
							name: "index.ts",
							path: "src/index.ts",
							isDirectory: false,
							isSymlink: false,
							size: 10,
						},
						{ name: "util.ts", path: "src/util.ts", isDirectory: false, isSymlink: false, size: 8 },
					],
					stale: false,
				},
			],
		]),
		loading: new Set(),
		errors: new Map(),
		load: async (dir: string) => {
			loadCalls.push(dir);
		},
		reload: async () => {},
		reloadAll: () => {},
		ingest: () => {},
	}),
}));

mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("./FileRenameModal", () => ({ FileRenameModal: () => null }));
mock.module("./FileContextMenu", () => ({
	FileContextMenu: (props: {
		x: number;
		y: number;
		target: { absolutePath: string; relativePath: string; name: string };
	}) => (
		<div
			data-menu-x={props.x}
			data-menu-y={props.y}
			data-menu-path={props.target.absolutePath}
		/>
	),
}));

const { MantineProvider } = await import("@mantine/core");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FileTreeContent } = await import("./FileTreeContent");

let root: Root;
let container: HTMLElement;
let openedFiles: Array<{ absolutePath: string; fileName: string }>;

beforeEach(() => {
	loadCalls.length = 0;
	openedFiles = [];
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	act(() => {
		root.render(
			<MantineProvider>
				<FileTreeContent
					root="/repo"
					narratorId="narrator-a"
					showHidden
					onOpenFile={(absolutePath, fileName) => {
						openedFiles.push({ absolutePath, fileName });
					}}
				/>
			</MantineProvider>,
		);
	});
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

afterAll(() => {
	for (const [key, descriptor] of savedGlobals) {
		const current = Object.getOwnPropertyDescriptor(globalThis, key);
		if (current && !current.configurable) continue;
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	savedGlobals.clear();
});

function getTreeItem(value: string): HTMLElement {
	const item = container.querySelector(
		`[role="treeitem"][data-value="${value}"]`,
	) as HTMLElement | null;
	if (!item) throw new Error(`treeitem not found: ${value}`);
	return item;
}

function focusItem(item: HTMLElement) {
	act(() => {
		item.focus();
	});
}

function pressKey(
	target: HTMLElement,
	key: string,
	init: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean } = {},
) {
	const event = new domWindow.Event("keydown", { bubbles: true, cancelable: true });
	Object.assign(event, {
		key,
		shiftKey: init.shiftKey ?? false,
		ctrlKey: init.ctrlKey ?? false,
		altKey: init.altKey ?? false,
		metaKey: init.metaKey ?? false,
	});
	act(() => {
		target.dispatchEvent(event);
	});
	return event;
}

test("renders ARIA tree semantics and roving tabIndex", () => {
	const tree = container.querySelector('[role="tree"]');
	expect(tree).not.toBeNull();
	expect(tree?.getAttribute("aria-label")).toBe("fileTree.title");

	const src = getTreeItem("src");
	const a = getTreeItem("a.ts");
	const b = getTreeItem("b.ts");

	expect(src.getAttribute("aria-expanded")).toBe("false");
	expect(a.getAttribute("aria-expanded")).toBeNull();
	expect(b.getAttribute("aria-expanded")).toBeNull();

	expect(src.getAttribute("tabindex")).toBe("0");
	expect(a.getAttribute("tabindex")).toBe("-1");
	expect(b.getAttribute("tabindex")).toBe("-1");
});

test("ArrowDown, ArrowUp, Home, and End move focus across visible rows", () => {
	const src = getTreeItem("src");
	const a = getTreeItem("a.ts");
	const b = getTreeItem("b.ts");

	focusItem(src);
	expect(document.activeElement).toBe(src);

	pressKey(src, "ArrowDown");
	expect(document.activeElement).toBe(a);
	expect(a.getAttribute("tabindex")).toBe("0");
	expect(src.getAttribute("tabindex")).toBe("-1");

	pressKey(a, "End");
	expect(document.activeElement).toBe(b);

	pressKey(b, "ArrowUp");
	expect(document.activeElement).toBe(a);

	pressKey(a, "Home");
	expect(document.activeElement).toBe(src);
});

test("ArrowRight expands then moves to first child; ArrowLeft moves to parent then collapses", () => {
	const src = getTreeItem("src");
	focusItem(src);

	// First ArrowRight expands collapsed directory
	pressKey(src, "ArrowRight");
	expect(src.getAttribute("aria-expanded")).toBe("true");
	expect(loadCalls).toContain("src");
	const firstChild = getTreeItem("src/index.ts");
	expect(firstChild).not.toBeNull();

	// Second ArrowRight on expanded directory moves focus to first child
	pressKey(src, "ArrowRight");
	expect(document.activeElement).toBe(firstChild);

	// ArrowLeft on child moves focus back to parent directory
	pressKey(firstChild, "ArrowLeft");
	expect(document.activeElement).toBe(src);

	// ArrowLeft on expanded directory collapses it
	pressKey(src, "ArrowLeft");
	expect(src.getAttribute("aria-expanded")).toBe("false");
});

test("Enter and Space toggle directories and open files", () => {
	const src = getTreeItem("src");
	focusItem(src);

	pressKey(src, "Enter");
	expect(src.getAttribute("aria-expanded")).toBe("true");

	pressKey(src, " ");
	expect(src.getAttribute("aria-expanded")).toBe("false");

	const a = getTreeItem("a.ts");
	focusItem(a);
	pressKey(a, "Enter");
	expect(openedFiles).toEqual([{ absolutePath: "/repo/a.ts", fileName: "a.ts" }]);

	const b = getTreeItem("b.ts");
	focusItem(b);
	pressKey(b, " ");
	expect(openedFiles).toEqual([
		{ absolutePath: "/repo/a.ts", fileName: "a.ts" },
		{ absolutePath: "/repo/b.ts", fileName: "b.ts" },
	]);
});

test("Shift+F10 and ContextMenu open the context menu anchored to the focused file row", () => {
	const a = getTreeItem("a.ts");
	a.getBoundingClientRect = () =>
		({ left: 40, top: 60, right: 240, bottom: 84, width: 200, height: 24 }) as DOMRect;
	focusItem(a);

	const shiftF10 = pressKey(a, "F10", { shiftKey: true });
	expect(shiftF10.defaultPrevented).toBe(true);

	const menuA = container.querySelector("[data-menu-path]") as HTMLElement | null;
	expect(menuA?.dataset.menuPath).toBe("/repo/a.ts");
	expect(menuA?.dataset.menuX).toBe("140");
	expect(menuA?.dataset.menuY).toBe("84");

	const b = getTreeItem("b.ts");
	b.getBoundingClientRect = () =>
		({ left: 40, top: 84, right: 240, bottom: 108, width: 200, height: 24 }) as DOMRect;
	focusItem(b);

	const ctxEvent = pressKey(b, "ContextMenu");
	expect(ctxEvent.defaultPrevented).toBe(true);

	const menuB = container.querySelector("[data-menu-path]") as HTMLElement | null;
	expect(menuB?.dataset.menuPath).toBe("/repo/b.ts");
	expect(menuB?.dataset.menuY).toBe("108");
});

test("Shift+F10 on a directory does not open the file context menu", () => {
	const src = getTreeItem("src");
	focusItem(src);

	const event = pressKey(src, "F10", { shiftKey: true });
	expect(event.defaultPrevented).toBe(false);
	expect(container.querySelector("[data-menu-path]")).toBeNull();
});
