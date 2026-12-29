import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { NarratorComposerHandle } from "../composer/NarratorComposer";
import {
	isFocusComposerShortcut,
	isInterruptNarratorShortcut,
	isMacPlatform,
	isPanelShortcutOwner,
	useNarratorKeyboardShortcuts,
} from "./use-narrator-keyboard-shortcuts";

function makeKeyEvent(
	init: Partial<{
		key: string;
		code: string;
		ctrlKey: boolean;
		altKey: boolean;
		metaKey: boolean;
		shiftKey: boolean;
		isComposing: boolean;
		defaultPrevented: boolean;
		repeat: boolean;
	}>,
) {
	const event = new window.Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
	Object.assign(event, {
		key: "",
		code: "",
		ctrlKey: false,
		altKey: false,
		metaKey: false,
		shiftKey: false,
		isComposing: false,
		repeat: false,
		...init,
	});
	if (init.defaultPrevented) event.preventDefault();
	return event;
}

describe("narrator shortcut predicates", () => {
	const base = {
		ctrlKey: false,
		metaKey: false,
		altKey: false,
		shiftKey: false,
		key: "",
		code: "",
		isComposing: false,
		defaultPrevented: false,
		repeat: false,
	};

	test("isMacPlatform detects Apple platforms", () => {
		expect(isMacPlatform({ platform: "MacIntel" })).toBe(true);
		expect(isMacPlatform({ userAgentData: { platform: "macOS" } })).toBe(true);
		expect(isMacPlatform({ platform: "Linux x86_64" })).toBe(false);
		expect(isMacPlatform(undefined)).toBe(false);
	});

	test("isFocusComposerShortcut matches Ctrl+Shift+L on non-Mac and Cmd+Shift+L on Mac", () => {
		expect(
			isFocusComposerShortcut(
				{ ...base, ctrlKey: true, shiftKey: true, key: "L", code: "KeyL" },
				false,
			),
		).toBe(true);
		expect(
			isFocusComposerShortcut(
				{ ...base, metaKey: true, shiftKey: true, key: "l", code: "KeyL" },
				true,
			),
		).toBe(true);
		expect(
			isFocusComposerShortcut(
				{ ...base, metaKey: true, shiftKey: true, key: "L", code: "KeyL" },
				false,
			),
		).toBe(false);
		expect(
			isFocusComposerShortcut(
				{ ...base, ctrlKey: true, shiftKey: false, key: "l", code: "KeyL" },
				false,
			),
		).toBe(false);
		expect(
			isFocusComposerShortcut(
				{ ...base, ctrlKey: true, shiftKey: true, isComposing: true, key: "L", code: "KeyL" },
				false,
			),
		).toBe(false);
	});

	test("isInterruptNarratorShortcut matches Ctrl+. on non-Mac and Cmd+. on Mac and ignores repeat", () => {
		expect(
			isInterruptNarratorShortcut({ ...base, ctrlKey: true, key: ".", code: "Period" }, false),
		).toBe(true);
		expect(
			isInterruptNarratorShortcut({ ...base, metaKey: true, key: ".", code: "Period" }, true),
		).toBe(true);
		expect(
			isInterruptNarratorShortcut(
				{ ...base, ctrlKey: true, repeat: true, key: ".", code: "Period" },
				false,
			),
		).toBe(false);
		expect(
			isInterruptNarratorShortcut(
				{ ...base, ctrlKey: true, shiftKey: true, key: ".", code: "Period" },
				false,
			),
		).toBe(false);
		expect(
			isInterruptNarratorShortcut(
				{ ...base, ctrlKey: true, defaultPrevented: true, key: ".", code: "Period" },
				false,
			),
		).toBe(false);
	});
});

describe("isPanelShortcutOwner", () => {
	test("respects panel containment and active Dockview group", () => {
		const { document } = parseHTML(`<!doctype html><html><body>
			<div class="dv-groupview dv-active-group">
				<div data-narrator-panel id="p1"><button id="b1">A</button></div>
			</div>
			<div class="dv-groupview">
				<div data-narrator-panel id="p2"><button id="b2">B</button></div>
			</div>
			<div id="outside">outside</div>
		</body></html>`);
		const p1 = document.getElementById("p1") as unknown as HTMLElement;
		const p2 = document.getElementById("p2") as unknown as HTMLElement;
		const b1 = document.getElementById("b1") as unknown as HTMLElement;
		const b2 = document.getElementById("b2") as unknown as HTMLElement;
		const outside = document.getElementById("outside") as unknown as HTMLElement;

		// Focus inside p2 -> p2 owns it, p1 does not.
		expect(isPanelShortcutOwner(p2, b2)).toBe(true);
		expect(isPanelShortcutOwner(p1, b2)).toBe(false);

		// Focus inside p1 -> p1 owns it, p2 does not.
		expect(isPanelShortcutOwner(p1, b1)).toBe(true);
		expect(isPanelShortcutOwner(p2, b1)).toBe(false);

		// Focus outside both -> active group (p1) owns it, inactive group (p2) does not.
		expect(isPanelShortcutOwner(p1, outside)).toBe(true);
		expect(isPanelShortcutOwner(p2, outside)).toBe(false);
	});
});

describe("useNarratorKeyboardShortcuts", () => {
	let root: Root;
	const originals = new Map<string, PropertyDescriptor | undefined>();

	beforeEach(() => {
		const { window } = parseHTML("<!doctype html><html><body></body></html>");
		for (const [key, value] of Object.entries({
			window,
			document: window.document,
			IS_REACT_ACT_ENVIRONMENT: true,
		})) {
			originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
		}
		root = createRoot(document.body.appendChild(document.createElement("div")));
	});

	afterEach(async () => {
		await act(async () => {
			root.unmount();
		});
		for (const [key, desc] of originals) {
			if (desc) Object.defineProperty(globalThis, key, desc);
			else delete (globalThis as Record<string, unknown>)[key];
		}
		originals.clear();
	});

	function Harness({
		canFocusComposer,
		canInterrupt,
		onFocus,
		onInterrupt,
		isMac = false,
	}: {
		canFocusComposer: boolean;
		canInterrupt: boolean;
		onFocus: () => void;
		onInterrupt: () => void;
		isMac?: boolean;
	}) {
		const panelRootRef = useRef<HTMLDivElement | null>(null);
		const composerRef = useRef<NarratorComposerHandle | null>({
			focus: onFocus,
		} as unknown as NarratorComposerHandle);
		useNarratorKeyboardShortcuts({
			panelRootRef,
			composerRef,
			canFocusComposer,
			canInterrupt,
			onInterrupt,
			isMac,
		});
		return (
			<div ref={panelRootRef} data-narrator-panel>
				<button type="button" id="inside-btn">
					Inside
				</button>
			</div>
		);
	}

	test("focuses composer on Ctrl+Shift+L and interrupts on Ctrl+. when guards pass", async () => {
		const onFocus = mock(() => {});
		const onInterrupt = mock(() => {});

		await act(async () => {
			root.render(
				<Harness
					canFocusComposer
					canInterrupt
					onFocus={onFocus}
					onInterrupt={onInterrupt}
					isMac={false}
				/>,
			);
		});

		const evFocus = makeKeyEvent({ ctrlKey: true, shiftKey: true, key: "L", code: "KeyL" });
		window.dispatchEvent(evFocus);
		expect(evFocus.defaultPrevented).toBe(true);
		expect(onFocus).toHaveBeenCalledTimes(1);

		const evStop = makeKeyEvent({ ctrlKey: true, key: ".", code: "Period" });
		window.dispatchEvent(evStop);
		expect(evStop.defaultPrevented).toBe(true);
		expect(onInterrupt).toHaveBeenCalledTimes(1);

		// Open modal suppresses both shortcuts
		const modal = document.createElement("div");
		modal.setAttribute("aria-modal", "true");
		document.body.appendChild(modal);

		const evModalFocus = makeKeyEvent({ ctrlKey: true, shiftKey: true, key: "L", code: "KeyL" });
		window.dispatchEvent(evModalFocus);
		expect(evModalFocus.defaultPrevented).toBe(false);
		expect(onFocus).toHaveBeenCalledTimes(1);

		const evModalStop = makeKeyEvent({ ctrlKey: true, key: ".", code: "Period" });
		window.dispatchEvent(evModalStop);
		expect(evModalStop.defaultPrevented).toBe(false);
		expect(onInterrupt).toHaveBeenCalledTimes(1);
		modal.remove();

		// When idle (canInterrupt = false), Ctrl+. does not fire
		await act(async () => {
			root.render(
				<Harness
					canFocusComposer
					canInterrupt={false}
					onFocus={onFocus}
					onInterrupt={onInterrupt}
					isMac={false}
				/>,
			);
		});
		const evIdleStop = makeKeyEvent({ ctrlKey: true, key: ".", code: "Period" });
		window.dispatchEvent(evIdleStop);
		expect(evIdleStop.defaultPrevented).toBe(false);
		expect(onInterrupt).toHaveBeenCalledTimes(1);
	});
});
