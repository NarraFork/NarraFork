import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { DockviewApi } from "dockview-react";
import { parseHTML } from "linkedom";
import { act, type RefObject, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	parseDockviewPanelSwitchIntent,
	resolveDockviewSwitchTarget,
	useDockviewPanelKeyboardSwitch,
} from "./use-dockview-panel-keyboard-switch";

type MockPanel = {
	api: { id: string; setActive: ReturnType<typeof mock<() => void>> };
	view: { tab: { element: HTMLElement }; content: { element: HTMLElement } };
};

function makePanel(id: string, onActivate: (panel: MockPanel) => void): MockPanel {
	const tab = document.createElement("div");
	tab.className = "dv-tab";
	tab.textContent = id;
	document.body.appendChild(tab);
	const panel: MockPanel = {
		api: {
			id,
			setActive: mock(() => {
				onActivate(panel);
			}),
		},
		view: { tab: { element: tab }, content: { element: document.createElement("div") } },
	};
	return panel;
}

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
		...init,
	});
	if (init.defaultPrevented) event.preventDefault();
	return event;
}

describe("parseDockviewPanelSwitchIntent", () => {
	const base = {
		ctrlKey: true,
		altKey: true,
		metaKey: false,
		shiftKey: false,
		key: "",
		code: "",
		isComposing: false,
		defaultPrevented: false,
	};

	test("parses Ctrl+Alt+ArrowLeft/ArrowRight and Ctrl+Alt+Digit1..9", () => {
		expect(
			parseDockviewPanelSwitchIntent({ ...base, key: "ArrowRight", code: "ArrowRight" }),
		).toEqual({ kind: "cycle", delta: 1 });
		expect(
			parseDockviewPanelSwitchIntent({ ...base, key: "ArrowLeft", code: "ArrowLeft" }),
		).toEqual({
			kind: "cycle",
			delta: -1,
		});
		expect(parseDockviewPanelSwitchIntent({ ...base, key: "1", code: "Digit1" })).toEqual({
			kind: "index",
			index: 0,
		});
		expect(parseDockviewPanelSwitchIntent({ ...base, key: "9", code: "Digit9" })).toEqual({
			kind: "index",
			index: 8,
		});
	});

	test("rejects Digit0, wrong modifiers, composing, and defaultPrevented", () => {
		expect(parseDockviewPanelSwitchIntent({ ...base, key: "0", code: "Digit0" })).toBeNull();
		expect(
			parseDockviewPanelSwitchIntent({
				...base,
				ctrlKey: false,
				key: "ArrowRight",
				code: "ArrowRight",
			}),
		).toBeNull();
		expect(
			parseDockviewPanelSwitchIntent({ ...base, altKey: false, key: "1", code: "Digit1" }),
		).toBeNull();
		expect(
			parseDockviewPanelSwitchIntent({
				...base,
				shiftKey: true,
				key: "ArrowRight",
				code: "ArrowRight",
			}),
		).toBeNull();
		expect(
			parseDockviewPanelSwitchIntent({ ...base, metaKey: true, key: "1", code: "Digit1" }),
		).toBeNull();
		expect(
			parseDockviewPanelSwitchIntent({ ...base, isComposing: true, key: "1", code: "Digit1" }),
		).toBeNull();
		expect(
			parseDockviewPanelSwitchIntent({ ...base, defaultPrevented: true, key: "1", code: "Digit1" }),
		).toBeNull();
	});
});

describe("resolveDockviewSwitchTarget", () => {
	const panels = [{ api: { id: "a" } }, { api: { id: "b" } }, { api: { id: "c" } }];

	test("cycles forward and backward with wrap-around", () => {
		expect(resolveDockviewSwitchTarget(panels, "a", { kind: "cycle", delta: 1 })?.api.id).toBe("b");
		expect(resolveDockviewSwitchTarget(panels, "c", { kind: "cycle", delta: 1 })?.api.id).toBe("a");
		expect(resolveDockviewSwitchTarget(panels, "a", { kind: "cycle", delta: -1 })?.api.id).toBe(
			"c",
		);
		expect(resolveDockviewSwitchTarget(panels, null, { kind: "cycle", delta: 1 })?.api.id).toBe(
			"a",
		);
		expect(resolveDockviewSwitchTarget(panels, null, { kind: "cycle", delta: -1 })?.api.id).toBe(
			"c",
		);
	});

	test("resolves numeric index and returns null when out of range or empty", () => {
		expect(resolveDockviewSwitchTarget(panels, "a", { kind: "index", index: 1 })?.api.id).toBe("b");
		expect(resolveDockviewSwitchTarget(panels, "a", { kind: "index", index: 5 })).toBeNull();
		expect(resolveDockviewSwitchTarget([], null, { kind: "cycle", delta: 1 })).toBeNull();
	});
});

describe("useDockviewPanelKeyboardSwitch", () => {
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

	function Harness({ api, enabled = true }: { api: DockviewApi | null; enabled?: boolean }) {
		const apiRef = useRef<DockviewApi | null>(api);
		apiRef.current = api;
		useDockviewPanelKeyboardSwitch(apiRef as RefObject<DockviewApi | null>, enabled);
		return null;
	}

	test("cycles panels and jumps by digit, honoring modal and enabled guards", async () => {
		let activePanel: MockPanel | undefined;
		const setActive = (panel: MockPanel) => {
			activePanel = panel;
		};
		const p1 = makePanel("p1", setActive);
		const p2 = makePanel("p2", setActive);
		const p3 = makePanel("p3", setActive);
		activePanel = p1;

		const api = {
			get panels() {
				return [p1, p2, p3];
			},
			get activePanel() {
				return activePanel;
			},
		} as unknown as DockviewApi;

		await act(async () => {
			root.render(<Harness api={api} enabled />);
		});

		// Ctrl+Alt+ArrowRight -> p2
		const evNext = makeKeyEvent({
			ctrlKey: true,
			altKey: true,
			key: "ArrowRight",
			code: "ArrowRight",
		});
		window.dispatchEvent(evNext);
		expect(evNext.defaultPrevented).toBe(true);
		expect(activePanel).toBe(p2);
		expect(p2.api.setActive).toHaveBeenCalledTimes(1);

		// Ctrl+Alt+Digit3 -> p3
		const evDigit3 = makeKeyEvent({ ctrlKey: true, altKey: true, key: "3", code: "Digit3" });
		window.dispatchEvent(evDigit3);
		expect(evDigit3.defaultPrevented).toBe(true);
		expect(activePanel).toBe(p3);

		// Ctrl+Alt+ArrowRight wraps -> p1
		const evWrap = makeKeyEvent({
			ctrlKey: true,
			altKey: true,
			key: "ArrowRight",
			code: "ArrowRight",
		});
		window.dispatchEvent(evWrap);
		expect(activePanel).toBe(p1);

		// Ctrl+Alt+ArrowLeft wraps -> p3
		const evPrev = makeKeyEvent({
			ctrlKey: true,
			altKey: true,
			key: "ArrowLeft",
			code: "ArrowLeft",
		});
		window.dispatchEvent(evPrev);
		expect(activePanel).toBe(p3);

		// Out-of-range digit does nothing
		const evOutOfRange = makeKeyEvent({ ctrlKey: true, altKey: true, key: "8", code: "Digit8" });
		window.dispatchEvent(evOutOfRange);
		expect(evOutOfRange.defaultPrevented).toBe(false);
		expect(activePanel).toBe(p3);

		// Open modal suppresses switching
		const modal = document.createElement("div");
		modal.setAttribute("aria-modal", "true");
		document.body.appendChild(modal);
		const evInModal = makeKeyEvent({ ctrlKey: true, altKey: true, key: "1", code: "Digit1" });
		window.dispatchEvent(evInModal);
		expect(evInModal.defaultPrevented).toBe(false);
		expect(activePanel).toBe(p3);
		modal.remove();

		// Disabled (e.g. director mode) suppresses switching
		await act(async () => {
			root.render(<Harness api={api} enabled={false} />);
		});
		const evDisabled = makeKeyEvent({ ctrlKey: true, altKey: true, key: "1", code: "Digit1" });
		window.dispatchEvent(evDisabled);
		expect(evDisabled.defaultPrevented).toBe(false);
		expect(activePanel).toBe(p3);
	});
});
