/**
 * round-rail-touch-scrub.test.tsx — 触屏按住拖动轨道：实时预览、松手跳转。
 *
 * 失败都是静默的：拖动不出卡 → 又回到「点开列表再滚」的割裂体验；松手不跳 /
 * 补发的 click 又弹列表 → 一次手势触发两件事；越界不翻页 → 长会话里窗口外的轮够不着。
 */

import { afterEach, describe, expect, it } from "bun:test";
import { NARRATOR_ROW_GUTTER_PX } from "@frontend/lib/narrator-content-column";
import type { NarratorRound } from "@shared/narrator-rounds";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { TICK_HEIGHT_PX, TICK_PITCH_PX } from "./round-rail-geometry";
import { RoundRail } from "./RoundRail";

function round(seq: number): NarratorRound {
	return {
		seq,
		messageId: `m${seq}`,
		userText: `round-${seq}-text`,
		replyPreview: `reply-${seq}`,
		startedAt: seq * 1000,
		repliedAt: seq * 1000 + 500,
	};
}

/** 轨道视口在屏幕上的位置（与真实布局同构：视口上下各留一个间隙）。 */
const VIEWPORT_TOP = 100;
const GAP = TICK_PITCH_PX - TICK_HEIGHT_PX;
const RAIL_RIGHT = NARRATOR_ROW_GUTTER_PX;

type Rect = {
	top: number;
	bottom: number;
	left: number;
	right: number;
	height: number;
	width: number;
};

function rect(top: number, height: number, left = 0, right = RAIL_RIGHT): Rect {
	return { top, bottom: top + height, left, right, height, width: right - left };
}

describe("RoundRail 触屏拖动（DOM）", () => {
	const originalWindow = globalThis.window;
	const originalDocument = globalThis.document;
	const originalHTMLElement = globalThis.HTMLElement;
	const originalRAF = globalThis.requestAnimationFrame;
	const originalAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
		.IS_REACT_ACT_ENVIRONMENT;

	afterEach(() => {
		globalThis.window = originalWindow;
		globalThis.document = originalDocument;
		globalThis.HTMLElement = originalHTMLElement;
		globalThis.requestAnimationFrame = originalRAF;
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originalAct;
	});

	function setup() {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
		globalThis.window = dom.window as unknown as Window & typeof globalThis;
		globalThis.document = dom.document as unknown as Document;
		globalThis.HTMLElement = dom.HTMLElement as unknown as typeof HTMLElement;
		const raf = (cb: FrameRequestCallback) => {
			cb(0);
			return 0;
		};
		globalThis.requestAnimationFrame = raf;
		(dom.window as unknown as { requestAnimationFrame: typeof raf }).requestAnimationFrame = raf;
		const container = dom.document.getElementById("root")!;
		// linkedom 没有 scrollIntoView / focus 的实现：列表打开时会把当前轮滚进视野并聚焦。
		const proto = dom.HTMLElement.prototype as unknown as {
			scrollIntoView?: () => void;
			focus?: () => void;
		};
		proto.scrollIntoView = () => {};
		if (typeof proto.focus !== "function") proto.focus = () => {};

		// 量尺寸：按当前 translateY 算出每根横条在屏幕上的位置。
		const strip = () => container.querySelector<HTMLElement>("span[style*='translateY']");
		const windowStart = () => {
			const value = strip()
				?.getAttribute("style")
				?.match(/translateY\(([^)]+)px\)/)?.[1];
			return value ? Math.round(-Number.parseFloat(value) / TICK_PITCH_PX) : 0;
		};
		(
			dom.HTMLElement.prototype as unknown as { getBoundingClientRect: () => Rect }
		).getBoundingClientRect = function (this: HTMLElement): Rect {
			const ticks = strip();
			if (!ticks) return rect(0, 0);
			const shown = ticks.children.length > 0 ? Math.min(24, ticks.children.length) : 0;
			if (this === ticks.parentElement) {
				return rect(VIEWPORT_TOP, GAP * 2 + shown * TICK_PITCH_PX - GAP);
			}
			if (this.parentElement === ticks) {
				const index = Array.prototype.indexOf.call(ticks.children, this);
				return rect(VIEWPORT_TOP + GAP + (index - windowStart()) * TICK_PITCH_PX, TICK_HEIGHT_PX);
			}
			if (this.tagName === "BUTTON" && this.hasAttribute("aria-haspopup")) {
				return rect(VIEWPORT_TOP - 8, 400);
			}
			return rect(0, 0, 0, 0);
		};

		const railButton = () =>
			container.querySelector<HTMLButtonElement>("button[aria-haspopup='listbox']")!;
		const tickY = (index: number) =>
			VIEWPORT_TOP + GAP + (index - windowStart()) * TICK_PITCH_PX + TICK_HEIGHT_PX / 2;
		const pointer = (
			type: string,
			clientY: number,
			options: { clientX?: number; pointerType?: string; pointerId?: number } = {},
		) => {
			const event = Object.assign(new dom.window.Event(type, { bubbles: true, cancelable: true }), {
				pointerType: options.pointerType ?? "touch",
				pointerId: options.pointerId ?? 1,
				isPrimary: true,
				clientX: options.clientX ?? 10,
				clientY,
				button: 0,
				buttons: 1,
			});
			act(() => {
				railButton().dispatchEvent(event);
			});
			return event;
		};
		const card = () => container.querySelector<HTMLElement>("[data-round-hover-card]");
		return {
			dom,
			container,
			root: createRoot(container),
			railButton,
			tickY,
			pointer,
			card,
			windowStart,
		};
	}

	it("按住出摘要卡，拖动换轮，松手跳到手指下的那一轮；补发的 click 不再弹列表", () => {
		const { dom, container, root, railButton, tickY, pointer, card } = setup();
		const rounds = [1, 2, 3, 4, 5].map(round);
		const jumped: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={rounds}
					activeIndex={0}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
					tapToOpen
				/>,
			);
		});

		pointer("pointerdown", tickY(2));
		expect(railButton().getAttribute("data-round-rail-scrubbing")).toBe("1");
		expect(card()?.textContent).toContain("round-3-text");
		// 拖动中卡片只是预览，不抢指针。
		expect(card()?.getAttribute("style")).toMatch(/pointer-events:\s*none/);

		pointer("pointermove", tickY(4));
		expect(card()?.textContent).toContain("round-5-text");
		expect(card()?.textContent).toContain("reply-5");
		expect(jumped).toEqual([]);

		pointer("pointerup", tickY(4));
		expect(jumped).toEqual(["m5"]);
		expect(card()).toBeNull();
		expect(railButton().getAttribute("data-round-rail-scrubbing")).toBeNull();

		// 浏览器在 pointerup 之后补发的 click：即便 tapToOpen 也不弹列表、不再跳。
		act(() => {
			railButton().dispatchEvent(
				Object.assign(new dom.window.Event("click", { bubbles: true }), {
					detail: 1,
					clientY: tickY(1),
				}),
			);
		});
		expect(container.querySelector("[role='listbox']")).toBeNull();
		expect(jumped).toEqual(["m5"]);

		act(() => root.unmount());
	});

	it("往右拖离轨道再松手 → 取消；系统手势打断（pointercancel）→ 不跳", () => {
		const { root, tickY, pointer, card } = setup();
		const rounds = [1, 2, 3, 4, 5].map(round);
		const jumped: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={rounds}
					activeIndex={0}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
				/>,
			);
		});

		pointer("pointerdown", tickY(1));
		pointer("pointermove", tickY(3), { clientX: RAIL_RIGHT + 200 });
		expect(card()?.getAttribute("data-round-hover-cancel")).toBe("1");
		pointer("pointerup", tickY(3), { clientX: RAIL_RIGHT + 200 });
		expect(jumped).toEqual([]);
		expect(card()).toBeNull();

		pointer("pointerdown", tickY(2), { pointerId: 2 });
		expect(card()?.textContent).toContain("round-3-text");
		pointer("pointercancel", tickY(2), { pointerId: 2 });
		expect(jumped).toEqual([]);
		expect(card()).toBeNull();

		act(() => root.unmount());
	});

	it("轻点（没动、很快抬起）不跳，补发的 click 照旧点开列表，触屏能在列表里收藏", () => {
		const { dom, container, root, railButton, tickY, pointer } = setup();
		const jumped: string[] = [];
		const toggled: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={[1, 2, 3, 4, 5].map(round)}
					activeIndex={0}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
					onToggleFavorite={(id) => toggled.push(id)}
					tapToOpen
				/>,
			);
		});

		pointer("pointerdown", tickY(2));
		pointer("pointerup", tickY(2) + 2, { clientX: 12 });
		expect(jumped).toEqual([]);
		expect(railButton().getAttribute("data-round-rail-scrubbing")).toBeNull();

		act(() => {
			railButton().dispatchEvent(
				Object.assign(new dom.window.Event("click", { bubbles: true }), {
					detail: 1,
					clientY: tickY(2),
				}),
			);
		});
		expect(container.querySelector("[role='listbox']")).not.toBeNull();
		expect(jumped).toEqual([]);

		const favorite = container.querySelector<HTMLButtonElement>("button[aria-pressed]");
		expect(favorite).not.toBeNull();
		act(() => {
			favorite?.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
		});
		expect(toggled.length).toBe(1);
		expect(jumped).toEqual([]);

		act(() => root.unmount());
	});

	it("拖开再拖回原处松手：仍按拖动处理，跳到手指下那一轮", () => {
		const { root, tickY, pointer } = setup();
		const jumped: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={[1, 2, 3, 4, 5].map(round)}
					activeIndex={0}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
					tapToOpen
				/>,
			);
		});
		pointer("pointerdown", tickY(2));
		pointer("pointermove", tickY(4));
		pointer("pointermove", tickY(2));
		pointer("pointerup", tickY(2));
		expect(jumped).toEqual(["m3"]);
		act(() => root.unmount());
	});

	it("拖得很短但预览已换轮：按拖动处理，松手跳转，不弹列表", () => {
		const { dom, container, root, railButton, tickY, pointer } = setup();
		const jumped: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={[1, 2, 3, 4, 5].map(round)}
					activeIndex={0}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
					tapToOpen
				/>,
			);
		});
		// 节距 10px：往下 6px 已越过中线，预览换到下一轮，但位移仍在轻点范围内。
		pointer("pointerdown", tickY(2));
		pointer("pointermove", tickY(2) + 6);
		pointer("pointerup", tickY(2) + 6);
		expect(jumped).toEqual(["m4"]);
		act(() => {
			railButton().dispatchEvent(
				Object.assign(new dom.window.Event("click", { bubbles: true }), {
					detail: 1,
					clientY: tickY(3),
				}),
			);
		});
		expect(container.querySelector("[role='listbox']")).toBeNull();
		act(() => root.unmount());
	});

	it("按在轨道下沿留白里静止轻点：翻不动页时仍是轻点，click 照旧弹列表", async () => {
		const { dom, container, root, railButton, tickY, pointer } = setup();
		const jumped: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={[1, 2, 3, 4, 5].map(round)}
					activeIndex={0}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
					tapToOpen
				/>,
			);
		});
		// 最后一根横条下方：越过视口下沿 4px（落在按钮的内边距里），5 轮全在窗口内、翻不动。
		const belowEdge = tickY(4) + TICK_HEIGHT_PX / 2 + GAP + 4;
		pointer("pointerdown", belowEdge);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 150));
		});
		pointer("pointerup", belowEdge);
		expect(jumped).toEqual([]);
		act(() => {
			railButton().dispatchEvent(
				Object.assign(new dom.window.Event("click", { bubbles: true }), {
					detail: 1,
					clientY: belowEdge,
				}),
			);
		});
		expect(container.querySelector("[role='listbox']")).not.toBeNull();
		expect(jumped).toEqual([]);
		act(() => root.unmount());
	});

	it("鼠标按下不进入拖动（桌面仍是悬停 + 点击）", () => {
		const { root, railButton, tickY, pointer } = setup();
		act(() => {
			root.render(
				<RoundRail
					rounds={[1, 2, 3].map(round)}
					activeIndex={0}
					onJumpToRound={() => {}}
					favorites={new Set()}
				/>,
			);
		});
		pointer("pointerdown", tickY(1), { pointerType: "mouse" });
		expect(railButton().getAttribute("data-round-rail-scrubbing")).toBeNull();
		act(() => root.unmount());
	});

	it("手指拖出窗口上沿 → 轨道窗口往前翻，松手跳到翻到的那一轮", async () => {
		const { root, pointer, tickY, card, windowStart } = setup();
		const rounds = Array.from({ length: 60 }, (_, i) => round(i + 1));
		const jumped: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={rounds}
					activeIndex={rounds.length - 1}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
				/>,
			);
		});
		// 默认容量 24 根：窗口停在最新的轮（起点 36）。
		expect(windowStart()).toBe(36);

		pointer("pointerdown", tickY(40));
		pointer("pointermove", VIEWPORT_TOP - 60);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 250));
		});
		expect(windowStart()).toBeLessThan(36);
		const shown = card()?.textContent ?? "";
		const shownSeq = Number(shown.match(/round-(\d+)-text/)?.[1]);
		expect(shownSeq).toBeLessThanOrEqual(36);

		pointer("pointerup", VIEWPORT_TOP - 60);
		expect(jumped).toEqual([`m${shownSeq}`]);
		act(() => root.unmount());
	});

	it("摘要卡用按窗口取来的长文本，没取到的轮退回短文本；出卡时报告这一屏", () => {
		const { root, tickY, pointer, card } = setup();
		const rounds = [1, 2, 3, 4, 5].map(round);
		const windows: number[][] = [];
		const getPreview = (r: NarratorRound) =>
			r.seq === 3
				? { seq: 3, messageId: "m3", userText: "long-user-3", replyPreview: "long-reply-3" }
				: undefined;
		act(() => {
			root.render(
				<RoundRail
					rounds={rounds}
					activeIndex={0}
					onJumpToRound={() => {}}
					favorites={new Set()}
					getPreview={getPreview}
					onPreviewWindow={(shown) => windows.push(shown.map((r) => r.seq))}
				/>,
			);
		});
		// 没出卡之前不取。
		expect(windows).toEqual([]);

		pointer("pointerdown", tickY(2));
		expect(card()?.textContent).toContain("long-user-3");
		expect(card()?.textContent).toContain("long-reply-3");
		expect(card()?.textContent).not.toContain("round-3-text");
		expect(windows[0]).toEqual([1, 2, 3, 4, 5]);

		pointer("pointermove", tickY(4));
		expect(card()?.textContent).toContain("round-5-text");
		expect(card()?.textContent).toContain("reply-5");

		pointer("pointercancel", tickY(4));
		act(() => root.unmount());
	});
});
