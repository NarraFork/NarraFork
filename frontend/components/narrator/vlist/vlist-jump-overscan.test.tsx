/**
 * vlist-jump-overscan.test.tsx — the mounted window during a scrollbar drag.
 *
 * A drag moves by more than a viewport per frame, so rows mounted outside the viewport
 * are thrown away before anyone sees them. These tests pin when the overscan band is
 * dropped and, more importantly, every way it comes back: a band that stays dropped
 * shows a blank strip on the next ordinary scroll.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { shellModule } from "./guard-source";
import { ITEM_OVERSCAN, JUMP_FILL_MS, useJumpOverscan } from "./vlist-jump-overscan";

const saved = new Map<string, PropertyDescriptor | undefined>();
let root: Root;
let hook: ReturnType<typeof useJumpOverscan>;
let renders = 0;
/** Pending timeouts, run by hand so no assertion depends on the machine's speed. */
let timers: Map<number, { callback: () => void; delay: number }>;

function setGlobal(key: string, value: unknown) {
	saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

function Probe({ scrollTop }: { scrollTop: number }) {
	hook = useJumpOverscan(scrollTop);
	renders++;
	return null;
}

async function at(scrollTop: number, jumpedTo?: number | null) {
	await act(async () => {
		if (jumpedTo !== undefined) hook.recordWindowMove(jumpedTo);
		root.render(<Probe scrollTop={scrollTop} />);
	});
}

async function runTimers() {
	await act(async () => {
		for (const [id, timer] of [...timers]) {
			timers.delete(id);
			timer.callback();
		}
	});
}

beforeEach(async () => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	setGlobal("window", window);
	setGlobal("document", window.document);
	setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = window.document.createElement("div");
	root = createRoot(container as unknown as Element);
	timers = new Map();
	let nextId = 0;
	const nativeSetTimeout = globalThis.setTimeout;
	setGlobal("setTimeout", (callback: () => void, delay: number) => {
		if (delay !== JUMP_FILL_MS) return nativeSetTimeout(callback, delay);
		timers.set(++nextId, { callback, delay });
		return nextId;
	});
	const nativeClearTimeout = globalThis.clearTimeout;
	setGlobal("clearTimeout", (id: number) => {
		if (!timers.delete(id)) nativeClearTimeout(id);
	});
	renders = 0;
	await at(0);
});

afterEach(async () => {
	await act(async () => root.unmount());
	for (const [key, descriptor] of saved) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	saved.clear();
});

test("a list that never jumped mounts the full band", () => {
	expect(hook.overscan).toBe(ITEM_OVERSCAN);
	expect(timers.size).toBe(0);
});

test("a jump mounts only the viewport, and the band follows once it rests", async () => {
	await at(5000, 5000);
	expect(hook.overscan).toBe(0);
	await runTimers();
	expect(hook.overscan).toBe(ITEM_OVERSCAN);
});

test("each jump of a drag restarts the wait instead of filling mid-drag", async () => {
	for (const top of [5000, 9000, 13_000]) {
		await at(top, top);
		expect(hook.overscan).toBe(0);
		expect(timers.size).toBe(1);
	}
	await runTimers();
	expect(hook.overscan).toBe(ITEM_OVERSCAN);
});

test("a fine scroll after a jump restores the band at once and leaves no timer behind", async () => {
	await at(5000, 5000);
	await at(5040, null);
	expect(hook.overscan).toBe(ITEM_OVERSCAN);
	expect(timers.size).toBe(0);
});

test("a programmatic move away from the landing position gets the full band by itself", async () => {
	await at(5000, 5000);
	// e.g. a deep-link jump or an anchor correction: nobody reported it here.
	await at(5200);
	expect(hook.overscan).toBe(ITEM_OVERSCAN);
});

test("ordinary window changes cost no extra render, and unmounting cancels the fill", async () => {
	const before = renders;
	await act(async () => hook.recordWindowMove(null));
	expect(renders).toBe(before);
	await at(5000, 5000);
	await act(async () => root.unmount());
	expect(timers.size).toBe(0);
});

test("the shell resolves the gate and the mounted window with the same overscan", () => {
	const shell = shellModule("PretextExactMessageList.tsx");
	// If they disagreed, every later frame would see a "changed" window and re-render.
	expect(shell).toContain("resolveVisibleWindow(exactLayout, scrollTop, viewportHeight, overscan)");
	expect(shell).toContain("const nextOverscan = jumped ? 0 : ITEM_OVERSCAN;");
	expect(shell).toContain("recordWindowMove(jumped ? settledTop : null);");
});
