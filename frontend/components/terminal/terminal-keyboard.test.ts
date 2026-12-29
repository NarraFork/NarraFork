import { describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import {
	createTerminalKeyEventHandler,
	escapeTerminalFocus,
	isTerminalEscapeFocusShortcut,
	isTerminalPassthroughShortcut,
	type TerminalKeyHandlerTarget,
} from "./terminal-keyboard";

function makeKeyEvent(
	overrides: Partial<KeyboardEvent> & { key: string; type?: string },
): KeyboardEvent {
	let defaultPrevented = false;
	return {
		type: overrides.type ?? "keydown",
		key: overrides.key,
		code: overrides.code ?? "",
		shiftKey: overrides.shiftKey ?? false,
		ctrlKey: overrides.ctrlKey ?? false,
		altKey: overrides.altKey ?? false,
		metaKey: overrides.metaKey ?? false,
		get defaultPrevented() {
			return defaultPrevented;
		},
		preventDefault() {
			defaultPrevented = true;
		},
	} as unknown as KeyboardEvent;
}

describe("terminal keyboard shortcuts", () => {
	it("recognizes Shift+Escape as the focus-escape shortcut", () => {
		expect(isTerminalEscapeFocusShortcut(makeKeyEvent({ key: "Escape", shiftKey: true }))).toBe(
			true,
		);
		expect(isTerminalEscapeFocusShortcut(makeKeyEvent({ key: "Escape" }))).toBe(false);
		expect(
			isTerminalEscapeFocusShortcut(makeKeyEvent({ key: "Escape", shiftKey: true, ctrlKey: true })),
		).toBe(false);
		expect(
			isTerminalEscapeFocusShortcut(makeKeyEvent({ key: "Escape", shiftKey: true, altKey: true })),
		).toBe(false);
		expect(
			isTerminalEscapeFocusShortcut(makeKeyEvent({ key: "Escape", shiftKey: true, metaKey: true })),
		).toBe(false);
	});

	it("recognizes global app passthrough shortcuts", () => {
		expect(isTerminalPassthroughShortcut(makeKeyEvent({ key: "k", ctrlKey: true }))).toBe(true);
		expect(isTerminalPassthroughShortcut(makeKeyEvent({ key: "K", metaKey: true }))).toBe(true);
		expect(
			isTerminalPassthroughShortcut(makeKeyEvent({ key: "`", code: "Backquote", ctrlKey: true })),
		).toBe(true);
		expect(isTerminalPassthroughShortcut(makeKeyEvent({ key: "ArrowUp", ctrlKey: true }))).toBe(
			true,
		);
		expect(isTerminalPassthroughShortcut(makeKeyEvent({ key: "ArrowDown", ctrlKey: true }))).toBe(
			true,
		);

		// Should NOT be intercepted as global passthrough
		expect(isTerminalPassthroughShortcut(makeKeyEvent({ key: "c", ctrlKey: true }))).toBe(false);
		expect(isTerminalPassthroughShortcut(makeKeyEvent({ key: "v", ctrlKey: true }))).toBe(false);
		expect(
			isTerminalPassthroughShortcut(makeKeyEvent({ key: "k", ctrlKey: true, shiftKey: true })),
		).toBe(false);
		expect(isTerminalPassthroughShortcut(makeKeyEvent({ key: "k", altKey: true }))).toBe(false);
		expect(isTerminalPassthroughShortcut(makeKeyEvent({ key: "ArrowUp" }))).toBe(false);
	});
});

describe("escapeTerminalFocus", () => {
	it("blurs xterm and moves focus to the active dockview tab when inside a dockview group", () => {
		const { document } = parseHTML(`
			<div class="dv-groupview">
				<div class="dv-tabs-container">
					<div class="dv-tab" tabindex="0">Other</div>
					<div class="dv-tab dv-active-tab" tabindex="0">Terminal</div>
				</div>
				<div class="dv-content-container">
					<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>
				</div>
			</div>
		`);
		const xtermEl = document.querySelector(".xterm") as HTMLElement;
		const activeTab = document.querySelector(".dv-tab.dv-active-tab") as HTMLElement;
		const blur = mock(() => {});
		const focus = mock(() => {});
		activeTab.focus = focus;

		const target = escapeTerminalFocus({ blur, element: xtermEl });
		expect(blur).toHaveBeenCalledTimes(1);
		expect(target).toBe(activeTab);
		expect(focus).toHaveBeenCalledTimes(1);
	});

	it("falls back to nearest focusable sibling/ancestor outside xterm when not in dockview", () => {
		const { document } = parseHTML(`
			<div class="panel">
				<button id="close-btn" type="button">Close</button>
				<div class="term-host">
					<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>
				</div>
			</div>
		`);
		const xtermEl = document.querySelector(".xterm") as HTMLElement;
		const closeBtn = document.querySelector("#close-btn") as HTMLElement;
		const blur = mock(() => {});
		const focus = mock(() => {});
		closeBtn.focus = focus;

		const target = escapeTerminalFocus({ blur, element: xtermEl });
		expect(blur).toHaveBeenCalledTimes(1);
		expect(target).toBe(closeBtn);
		expect(focus).toHaveBeenCalledTimes(1);
	});

	it("falls back to term.blur() alone when no external focusable element exists", () => {
		const { document } = parseHTML(`
			<div class="only-term">
				<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>
			</div>
		`);
		const xtermEl = document.querySelector(".xterm") as HTMLElement;
		const blur = mock(() => {});

		const target = escapeTerminalFocus({ blur, element: xtermEl });
		expect(blur).toHaveBeenCalledTimes(1);
		expect(target).toBeNull();
	});
});

describe("createTerminalKeyEventHandler", () => {
	function makeHarness(selection = "") {
		const { document } = parseHTML(`
			<div class="wrapper">
				<button id="outside-btn" type="button">Outside</button>
				<div class="xterm">
					<div class="xterm-screen"></div>
				</div>
			</div>
		`);
		const xtermEl = document.querySelector(".xterm") as HTMLElement;
		const screenEl = document.querySelector(".xterm-screen") as HTMLElement;
		const outsideBtn = document.querySelector("#outside-btn") as HTMLElement;
		screenEl.getBoundingClientRect = () =>
			({
				top: 100,
				left: 50,
				width: 800,
				height: 400,
				right: 850,
				bottom: 500,
				x: 50,
				y: 100,
				toJSON() {},
			}) as DOMRect;

		const blur = mock(() => {});
		const clearSelection = mock(() => {});
		const onCopySelection = mock((_s: string) => {});
		const onOpenPastePopover = mock((_pos: { top: number; left: number }) => {});
		const outsideFocus = mock(() => {});
		outsideBtn.focus = outsideFocus;

		const term: TerminalKeyHandlerTarget = {
			blur,
			element: xtermEl,
			getSelection: () => selection,
			clearSelection,
			cols: 80,
			rows: 20,
			buffer: { active: { cursorX: 10, cursorY: 5 } },
		};

		const handler = createTerminalKeyEventHandler({
			term,
			onCopySelection,
			onOpenPastePopover,
		});

		return {
			handler,
			blur,
			clearSelection,
			onCopySelection,
			onOpenPastePopover,
			outsideFocus,
		};
	}

	it("handles Shift+Escape by preventing default, escaping focus, and blocking xterm", () => {
		const { handler, blur, outsideFocus } = makeHarness();
		const event = makeKeyEvent({ key: "Escape", shiftKey: true });
		expect(handler(event)).toBe(false);
		expect(event.defaultPrevented).toBe(true);
		expect(blur).toHaveBeenCalledTimes(1);
		expect(outsideFocus).toHaveBeenCalledTimes(1);
	});

	it("lets global shortcuts pass through to window listeners without preventing default", () => {
		const { handler } = makeHarness();
		for (const event of [
			makeKeyEvent({ key: "k", ctrlKey: true }),
			makeKeyEvent({ key: "k", metaKey: true }),
			makeKeyEvent({ key: "`", code: "Backquote", ctrlKey: true }),
			makeKeyEvent({ key: "ArrowUp", ctrlKey: true }),
			makeKeyEvent({ key: "ArrowDown", ctrlKey: true }),
		]) {
			expect(handler(event)).toBe(false);
			expect(event.defaultPrevented).toBe(false);
		}
	});

	it("copies on Ctrl+C when selection is non-empty and passes SIGINT through when empty", () => {
		const withSel = makeHarness("selected text");
		expect(withSel.handler(makeKeyEvent({ key: "c", ctrlKey: true }))).toBe(false);
		expect(withSel.onCopySelection).toHaveBeenCalledWith("selected text");
		expect(withSel.clearSelection).toHaveBeenCalledTimes(1);

		const noSel = makeHarness("");
		expect(noSel.handler(makeKeyEvent({ key: "c", ctrlKey: true }))).toBe(true);
		expect(noSel.onCopySelection).not.toHaveBeenCalled();
	});

	it("opens paste popover at cursor coordinates on Ctrl+V", () => {
		const { handler, onOpenPastePopover } = makeHarness();
		const event = makeKeyEvent({ key: "v", ctrlKey: true });
		expect(handler(event)).toBe(false);
		expect(event.defaultPrevented).toBe(true);
		expect(onOpenPastePopover).toHaveBeenCalledWith({
			top: 100 + 5 * (400 / 20),
			left: 50 + 10 * (800 / 80),
		});
	});

	it("ignores non-keydown events", () => {
		const { handler, blur } = makeHarness();
		expect(handler(makeKeyEvent({ key: "Escape", shiftKey: true, type: "keyup" }))).toBe(true);
		expect(blur).not.toHaveBeenCalled();
	});
});
