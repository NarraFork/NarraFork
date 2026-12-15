import { describe, expect, test } from "bun:test";
import { isTouchContextMenu, TOUCH_LONG_PRESS_WINDOW_MS } from "./context-menu-input";

function contextmenu(fields: Record<string, unknown> = {}): Event {
	const event = new Event("contextmenu", { bubbles: true, cancelable: true });
	Object.assign(event, fields);
	return event;
}

const NO_POINTER = { type: "", at: 0 };

describe("isTouchContextMenu", () => {
	test("a mouse right-click is not touch, whatever the window width", () => {
		expect(isTouchContextMenu(contextmenu({ pointerType: "mouse" }), NO_POINTER, 10)).toBe(false);
	});

	test("a touch long-press is touch", () => {
		expect(isTouchContextMenu(contextmenu({ pointerType: "touch" }), NO_POINTER, 10)).toBe(true);
	});

	test("a pen keeps the menu: it cannot swipe", () => {
		expect(isTouchContextMenu(contextmenu({ pointerType: "pen" }), NO_POINTER, 10)).toBe(false);
	});

	test("the event's pointer type wins over a recent touch elsewhere", () => {
		const mouse = contextmenu({ pointerType: "mouse" });
		expect(isTouchContextMenu(mouse, { type: "touch", at: 1000 }, 1100)).toBe(false);
	});

	test("without a pointer type, Chromium's source capabilities decide", () => {
		const touch = contextmenu({ sourceCapabilities: { firesTouchEvents: true } });
		const mouse = contextmenu({ sourceCapabilities: { firesTouchEvents: false } });
		expect(isTouchContextMenu(touch, NO_POINTER, 10)).toBe(true);
		expect(isTouchContextMenu(mouse, { type: "touch", at: 0 }, 10)).toBe(false);
	});

	test("without either, a touch that just went down makes it a long-press", () => {
		const last = { type: "touch", at: 1000 };
		expect(isTouchContextMenu(contextmenu(), last, 1600)).toBe(true);
		expect(isTouchContextMenu(contextmenu(), last, 1000 + TOUCH_LONG_PRESS_WINDOW_MS)).toBe(false);
	});

	test("the keyboard's menu key (no pointer at all) opens the menu after a mouse", () => {
		expect(isTouchContextMenu(contextmenu(), { type: "mouse", at: 1000 }, 1100)).toBe(false);
		expect(isTouchContextMenu(contextmenu(), NO_POINTER, 1100)).toBe(false);
	});

	test("accepts a React synthetic event", () => {
		expect(isTouchContextMenu({ nativeEvent: contextmenu({ pointerType: "touch" }) })).toBe(true);
	});
});
