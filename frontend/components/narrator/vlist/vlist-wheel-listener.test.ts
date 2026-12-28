import { afterEach, expect, it, spyOn } from "bun:test";
import { listenWheelForLodStep } from "./vlist-wheel-listener";

type Listener = (event: { altKey: boolean }) => void;

/** Records the live listeners and how the last one of each type was registered. */
function target() {
	const live = new Map<string, { listener: Listener; passive?: boolean }>();
	return {
		live,
		addEventListener: (type: string, listener: Listener, options?: AddEventListenerOptions) => {
			live.set(type, { listener, passive: options?.passive });
		},
		removeEventListener: (type: string) => {
			live.delete(type);
		},
		fire: (type: string, altKey: boolean) => live.get(type)?.listener({ altKey }),
	};
}

const hadWindow = "window" in globalThis;
const originalWindow = globalThis.window;
afterEach(() => {
	if (hadWindow) globalThis.window = originalWindow;
	else Reflect.deleteProperty(globalThis, "window");
});

function listen(lodAltGesture = true) {
	const node = target();
	const win = target();
	globalThis.window = win as unknown as typeof globalThis.window;
	const seen: boolean[] = [];
	const stop = listenWheelForLodStep(
		node as unknown as HTMLElement,
		(event) => seen.push(event.altKey),
		lodAltGesture,
	);
	return { node, win, seen, stop, passive: () => node.live.get("wheel")?.passive };
}

it("a plain wheel never holds scrolling back; only a held Alt does", () => {
	const { node, win, seen, passive } = listen();
	expect(passive()).toBe(true);
	win.fire("keydown", true);
	expect(passive()).toBe(false);
	node.fire("wheel", true);
	expect(passive()).toBe(false);
	win.fire("keyup", false);
	expect(passive()).toBe(true);
	node.fire("wheel", false);
	expect(seen).toEqual([true, false]);
});

it("Alt pressed or released in another window is corrected by the next wheel", () => {
	const { node, passive } = listen();
	node.fire("wheel", true);
	expect(passive()).toBe(false);
	node.fire("wheel", false);
	expect(passive()).toBe(true);
});

it("the gesture turned off keeps Alt+wheel an ordinary scroll", () => {
	const { node, win, passive } = listen(false);
	expect([...win.live.keys()]).toEqual([]);
	node.fire("wheel", true);
	expect(passive()).toBe(true);
});

it("stopping removes every listener, in either mode", () => {
	const { node, win, stop } = listen();
	win.fire("keydown", true);
	const removed = spyOn(node, "removeEventListener");
	stop();
	expect(removed).toHaveBeenCalledTimes(1);
	expect([...node.live.keys(), ...win.live.keys()]).toEqual([]);
});
