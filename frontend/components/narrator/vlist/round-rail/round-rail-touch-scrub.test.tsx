/**
 * round-rail-touch-scrub.test.tsx — 按住拖动轨道（触屏和鼠标）：实时预览、松手跳转。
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

/** linkedom 没有 innerWidth：右侧三分之一从 800 开始。 */
const WINDOW_WIDTH = 1200;

describe("RoundRail 按住拖动（DOM）", () => {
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
		(dom.window as unknown as { innerWidth: number }).innerWidth = WINDOW_WIDTH;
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
			options: {
				clientX?: number;
				pointerType?: string;
				pointerId?: number;
				button?: number;
				buttons?: number;
			} = {},
		) => {
			const event = Object.assign(new dom.window.Event(type, { bubbles: true, cancelable: true }), {
				pointerType: options.pointerType ?? "touch",
				pointerId: options.pointerId ?? 1,
				isPrimary: true,
				clientX: options.clientX ?? 10,
				clientY,
				button: options.button ?? 0,
				buttons: options.buttons ?? 1,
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

		// 浏览器在 pointerup 之后补发的 click：不弹列表、不再跳。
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

	it("拖进屏幕右侧三分之一再松手 → 取消；系统手势打断（pointercancel）→ 不跳", () => {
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
		// 离开轨道但还没到右侧三分之一：照样判定。
		pointer("pointermove", tickY(3), { clientX: 790 });
		expect(card()?.textContent).toContain("round-4-text");
		expect(card()?.getAttribute("data-round-hover-cancel")).toBeNull();
		pointer("pointermove", tickY(3), { clientX: 810 });
		expect(card()?.getAttribute("data-round-hover-cancel")).toBe("1");
		pointer("pointerup", tickY(3), { clientX: 810 });
		expect(jumped).toEqual([]);
		expect(card()).toBeNull();

		pointer("pointerdown", tickY(2), { pointerId: 2 });
		expect(card()?.textContent).toContain("round-3-text");
		pointer("pointercancel", tickY(2), { pointerId: 2 });
		expect(jumped).toEqual([]);
		expect(card()).toBeNull();

		act(() => root.unmount());
	});

	it("轻点直接跳到点的那一轮，不弹列表", () => {
		const { dom, container, root, railButton, tickY, pointer, card } = setup();
		const jumped: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={[1, 2, 3, 4, 5].map(round)}
					activeIndex={0}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
				/>,
			);
		});

		pointer("pointerdown", tickY(2));
		pointer("pointerup", tickY(2) + 2, { clientX: 12 });
		expect(jumped).toEqual(["m3"]);
		expect(card()).toBeNull();
		expect(railButton().getAttribute("data-round-rail-scrubbing")).toBeNull();

		// 浏览器补发的 click 不能再跳一次，也不弹列表。
		act(() => {
			railButton().dispatchEvent(
				Object.assign(new dom.window.Event("click", { bubbles: true }), {
					detail: 1,
					clientY: tickY(2),
				}),
			);
		});
		expect(container.querySelector("[role='listbox']")).toBeNull();
		expect(jumped).toEqual(["m3"]);

		act(() => root.unmount());
	});

	it("拖开再拖回原处松手：跳到手指下那一轮", () => {
		const { root, tickY, pointer } = setup();
		const jumped: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={[1, 2, 3, 4, 5].map(round)}
					activeIndex={0}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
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

	it("鼠标左键按住拖动与触屏一致：离开轨道继续判定，松手只跳一次；右键不算", () => {
		const { dom, root, railButton, tickY, pointer, card } = setup();
		const jumped: string[] = [];
		act(() => {
			root.render(
				<RoundRail
					rounds={[1, 2, 3, 4, 5].map(round)}
					activeIndex={0}
					onJumpToRound={(r) => jumped.push(r.messageId)}
					favorites={new Set()}
				/>,
			);
		});
		const mouse = { pointerType: "mouse" };
		pointer("pointerdown", tickY(1), { ...mouse, button: 2, buttons: 2 });
		expect(railButton().getAttribute("data-round-rail-scrubbing")).toBeNull();

		pointer("pointerdown", tickY(1), mouse);
		expect(railButton().getAttribute("data-round-rail-scrubbing")).toBe("1");
		pointer("pointermove", tickY(3), { ...mouse, clientX: 500 });
		expect(card()?.textContent).toContain("round-4-text");
		// 进过右侧三分之一又回来：以松手时的位置为准。
		pointer("pointermove", tickY(3), { ...mouse, clientX: 900 });
		expect(card()?.getAttribute("data-round-hover-cancel")).toBe("1");
		pointer("pointermove", tickY(4), { ...mouse, clientX: 500 });
		pointer("pointerup", tickY(4), { ...mouse, clientX: 500, buttons: 0 });
		act(() => {
			railButton().dispatchEvent(
				Object.assign(new dom.window.Event("click", { bubbles: true }), {
					detail: 1,
					clientY: tickY(4),
				}),
			);
		});
		expect(jumped).toEqual(["m5"]);
		act(() => root.unmount());
	});

	it("在别处按下的鼠标键没松开时划过轨道不出卡，松开后再移动才出", () => {
		const { root, tickY, pointer, card } = setup();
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
		pointer("pointermove", tickY(1), { pointerType: "mouse", buttons: 1 });
		expect(card()).toBeNull();
		pointer("pointermove", tickY(1), { pointerType: "mouse", buttons: 0 });
		expect(card()?.textContent).toContain("round-2-text");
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
