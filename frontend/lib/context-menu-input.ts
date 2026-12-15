/**
 * context-menu-input.ts — did this `contextmenu` come from a touch long-press?
 *
 * The conversation's row menus have two ways in: a right-click, and on touch a left
 * swipe. A long-press on touch fires `contextmenu` too (Android Chrome, Firefox), and that
 * one has to stay out: on a phone the long-press is text selection, and the swipe already
 * owns the menu.
 *
 * The rows used to tell the two apart by viewport width (`MOBILE_VIEWPORT_MEDIA_QUERY`).
 * That shut out a mouse in a narrow window: right-click did nothing there, a mouse cannot
 * swipe, so the menu could not be opened at all. The width says nothing about the input;
 * the event does, so the event decides:
 *
 *   1. `pointerType` — `contextmenu` is a `PointerEvent` in current engines; only "touch"
 *      is a long-press. A pen cannot swipe (the swipe listens to touch events), so a pen's
 *      long-press or barrel button keeps the menu.
 *   2. `sourceCapabilities.firesTouchEvents` (Chromium) when there is no pointer type.
 *   3. Otherwise (older engines, and the keyboard's menu key, whose event carries no
 *      pointer): the last `pointerdown` anywhere in the page, if it was a touch that went
 *      down within {@link TOUCH_LONG_PRESS_WINDOW_MS}. A long-press fires well inside that.
 */

/** How long after a touch `pointerdown` a pointer-less `contextmenu` still counts as touch. */
export const TOUCH_LONG_PRESS_WINDOW_MS = 1500;

export interface LastPointerDown {
	type: string;
	at: number;
}

const lastPointerDown: LastPointerDown = { type: "", at: 0 };

// Recorded for the whole page from the first import, so the long-press that follows a
// pointerdown is always preceded by its record. Capture phase: a row that stops the
// event's propagation must not hide it.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
	window.addEventListener(
		"pointerdown",
		(event: Event) => {
			const type = (event as Partial<PointerEvent>).pointerType;
			lastPointerDown.type = typeof type === "string" ? type : "";
			lastPointerDown.at = Date.now();
		},
		{ capture: true, passive: true },
	);
}

type ContextMenuSource = Event | { nativeEvent: Event };

/** Chromium's `UIEvent.sourceCapabilities`; absent elsewhere. */
interface SourceCapable {
	sourceCapabilities?: { firesTouchEvents?: unknown } | null;
}

/**
 * True when the `contextmenu` was a touch long-press, which the row menus leave to the
 * browser (and to the swipe). False for a mouse, a pen, a touchpad and the keyboard.
 */
export function isTouchContextMenu(
	source: ContextMenuSource,
	last: LastPointerDown = lastPointerDown,
	now: number = Date.now(),
): boolean {
	const native = "nativeEvent" in source ? source.nativeEvent : source;
	const pointerType = (native as Partial<PointerEvent>).pointerType;
	if (typeof pointerType === "string" && pointerType !== "") return pointerType === "touch";
	const touchSource = (native as SourceCapable).sourceCapabilities?.firesTouchEvents;
	if (typeof touchSource === "boolean") return touchSource;
	return last.type === "touch" && now - last.at < TOUCH_LONG_PRESS_WINDOW_MS;
}
