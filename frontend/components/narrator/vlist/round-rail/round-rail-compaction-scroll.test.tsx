/**
 * round-rail-compaction-scroll.test.tsx — 导航轨的压缩边界与长会话滚动。
 *
 * 两类失败都是静默的：压缩边界不画 → 读者看不出哪些轮已不在模型上下文里；
 * 轨道滚不动 / 不往前取 → 长会话里窗口外的轮永远点不到。
 */

import { afterEach, describe, expect, it } from "bun:test";
import type { NarratorRound, NarratorRoundsPage } from "@shared/narrator-rounds";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { RoundRail } from "./RoundRail";
import { placeRoundCompactions, roundIndexAtOrAfter, TICK_PITCH_PX } from "./round-rail-geometry";
import { combineRoundPages } from "./useNarratorRounds";

function round(seq: number): NarratorRound {
	return {
		seq,
		messageId: `m${seq}`,
		userText: `第 ${seq} 轮`,
		startedAt: seq * 1000,
		repliedAt: seq * 1000 + 500,
	};
}

describe("placeRoundCompactions", () => {
	it("压缩边界挂在它之后的第一轮上方；比最后一轮还新的挂在最后一根下方", () => {
		const rounds = [round(10), round(20), round(30)];
		const placement = placeRoundCompactions(rounds, [
			{ seq: 5 },
			{ seq: 15 },
			{ seq: 16 },
			{ seq: 35 },
		]);
		expect([...placement.beforeRound.keys()]).toEqual([10, 20]);
		expect(placement.beforeRound.get(20)?.map((c) => c.seq)).toEqual([15, 16]);
		expect(placement.afterLast.map((c) => c.seq)).toEqual([35]);
	});

	it("没有轮时全部算在末尾，没有压缩时为空", () => {
		expect(placeRoundCompactions([], [{ seq: 1 }]).afterLast).toHaveLength(1);
		const empty = placeRoundCompactions([round(1)], []);
		expect(empty.beforeRound.size).toBe(0);
		expect(empty.afterLast).toHaveLength(0);
	});
});

describe("roundIndexAtOrAfter", () => {
	it("按 seq 二分出窗口起点", () => {
		const rounds = [round(10), round(20), round(30)];
		expect(roundIndexAtOrAfter(rounds, 0)).toBe(0);
		expect(roundIndexAtOrAfter(rounds, 20)).toBe(1);
		expect(roundIndexAtOrAfter(rounds, 21)).toBe(2);
		expect(roundIndexAtOrAfter(rounds, Number.MAX_SAFE_INTEGER)).toBe(3);
	});
});

describe("combineRoundPages", () => {
	it("更早的页拼在前面，按 seq 去重；hasMore 取最早一页", () => {
		const newest: NarratorRoundsPage = {
			rounds: [round(30), round(40)],
			hasMore: true,
			compactions: [{ seq: 35, messageId: "c35", cleared: false }],
		};
		const older: NarratorRoundsPage = {
			rounds: [round(10), round(20), round(30)],
			hasMore: false,
			compactions: [{ seq: 15, messageId: "c15", cleared: true }],
		};
		const combined = combineRoundPages([older], newest);
		expect(combined.rounds.map((r) => r.seq)).toEqual([10, 20, 30, 40]);
		expect(combined.compactions.map((c) => c.seq)).toEqual([15, 35]);
		expect(combined.hasMore).toBe(false);
	});

	it("老服务端没有 compactions 字段 → 视为空", () => {
		const combined = combineRoundPages([{ rounds: [round(1)], hasMore: true }], {
			rounds: [round(2)],
			hasMore: true,
		});
		expect(combined.compactions).toEqual([]);
		expect(combined.hasMore).toBe(true);
	});
});

describe("RoundRail 压缩边界与滚轮滚动（DOM）", () => {
	const originalWindow = globalThis.window;
	const originalDocument = globalThis.document;
	const originalHTMLElement = globalThis.HTMLElement;
	const originalAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
		.IS_REACT_ACT_ENVIRONMENT;

	afterEach(() => {
		globalThis.window = originalWindow;
		globalThis.document = originalDocument;
		globalThis.HTMLElement = originalHTMLElement;
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originalAct;
	});

	function setup() {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
		globalThis.window = dom.window as unknown as Window & typeof globalThis;
		globalThis.document = dom.document as unknown as Document;
		globalThis.HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement;
		const container = dom.document.getElementById("root")!;
		return { dom, container, root: createRoot(container) };
	}

	function translateOf(container: Element): string {
		const strip = container.querySelector<HTMLElement>("span[style*='translateY']");
		return strip?.getAttribute("style")?.match(/translateY\(([^)]+)\)/)?.[1] ?? "";
	}

	it("压缩边界画在两根横条之间，最新的压缩画在最后一根下方", () => {
		const { container, root } = setup();
		act(() => {
			root.render(
				<RoundRail
					rounds={[round(10), round(20), round(30)]}
					activeIndex={2}
					onJumpToRound={() => {}}
					favorites={new Set()}
					compactions={[
						{ seq: 15, messageId: "c15", cleared: false },
						{ seq: 35, messageId: "c35", cleared: true },
					]}
				/>,
			);
		});
		const lines = [...container.querySelectorAll("[data-round-rail-compaction]")];
		expect(lines.map((line) => line.getAttribute("data-round-rail-compaction"))).toEqual([
			"compact",
			"cleared",
		]);
		// 第一条挂在第二根横条（seq 20）那一行的上沿，第二条挂在最后一行的下沿。
		expect(lines[0]!.getAttribute("style")).toContain("top:");
		expect(lines[1]!.getAttribute("style")).toContain("bottom:");
		act(() => root.unmount());
	});

	it("滚轮滚动轨道窗口；滚到已取范围顶部且还有更早的轮时往前取", () => {
		const { dom, container, root } = setup();
		const rounds = Array.from({ length: 60 }, (_, i) => round(i + 1));
		let loadOlderCalls = 0;
		const render = () =>
			root.render(
				<RoundRail
					rounds={rounds}
					activeIndex={rounds.length - 1}
					onJumpToRound={() => {}}
					favorites={new Set()}
					hasMore
					onLoadOlder={() => {
						loadOlderCalls += 1;
					}}
				/>,
			);
		act(render);
		const initial = translateOf(container);
		// 默认容量 24 根：窗口停在最新的轮（起点 36）。
		expect(initial).toBe(`${-36 * TICK_PITCH_PX}px`);
		expect(loadOlderCalls).toBe(0);

		const wheel = (deltaY: number, modifiers: { ctrlKey?: boolean; altKey?: boolean } = {}) => {
			const event = Object.assign(
				new dom.window.Event("wheel", { bubbles: true, cancelable: true }),
				{
					deltaY,
					deltaMode: 0,
					ctrlKey: false,
					metaKey: false,
					altKey: false,
					shiftKey: false,
					...modifiers,
				},
			);
			act(() => {
				container.querySelector("button[aria-haspopup='listbox']")!.dispatchEvent(event);
			});
			return event;
		};

		// 修饰键滚轮（缩放 / 细节层级）不劫持。
		expect(wheel(-100, { ctrlKey: true }).defaultPrevented).toBe(false);
		expect(wheel(-100, { altKey: true }).defaultPrevented).toBe(false);
		expect(translateOf(container)).toBe(initial);

		const event = wheel(-100);
		expect(event.defaultPrevented).toBe(true);
		expect(translateOf(container)).toBe(`${-32 * TICK_PITCH_PX}px`);

		for (let i = 0; i < 10; i++) wheel(-100);
		expect(translateOf(container)).toBe("0px");
		expect(loadOlderCalls).toBeGreaterThanOrEqual(1);

		wheel(100);
		expect(translateOf(container)).toBe(`${-4 * TICK_PITCH_PX}px`);
		act(() => root.unmount());
	});
});
