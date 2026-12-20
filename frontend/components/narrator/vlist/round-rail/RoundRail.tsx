"use client";

/**
 * RoundRail.tsx — 轮次导航轨：会话里每一轮一根横条，点哪根跳哪轮。
 *
 * 这条轨道按「轮次序数」定位（每轮严格一格），数据来自后端全量轮次索引，
 *   与前端加载了多少消息无关 —— 这就是它能跳到很早就被窗口裁掉的轮的原因。
 *
 * 形态（按指针类型分流）：
 *   - 鼠标：划进轨道即出摘要卡（不用点），用户原话首行对准鼠标，贴边时避让；
 *   - 触屏 / 触控笔：按住轨道上下拖 = 鼠标悬停移动，实时出摘要卡（卡片放在手指
 *     上方，避开拇指）；松手跳到那一轮，往右拖离轨道再松手取消；拖出窗口上下沿
 *     持续翻页。轻点（没动、很快抬起）和鼠标点击同样处理：窄屏弹列表（收藏开关
 *     在列表里），宽屏点哪根跳哪根；
 *   - 键盘 / 辅助技术：激活轨道展开就地列表。
 *
 * DOM 边界：本文件属于 `render/` 之外的组件层，**量的是自己的视口尺寸**
 * （轨道可用高、横条中心坐标），不参与任何列表元素的高度模型 —— 与
 * `PretextExactMessageList` 外壳读自己 clientHeight 同一类，不受零测量铁律约束。
 */

import { NARRATOR_ROW_GUTTER_PX } from "@frontend/lib/narrator-content-column";
import type {
	NarratorRound,
	NarratorRoundCompaction,
	NarratorRoundPreview,
} from "@shared/narrator-rounds";
import { IconBookmark } from "@tabler/icons-react";
import * as React from "react";
import {
	isScrubCancelled,
	isScrubTap,
	nearestTickIndex,
	pickerCardTop,
	placeRoundCompactions,
	RAIL_EDGE_MARGIN,
	RAIL_LIST_MAX_HEIGHT_PX,
	railCapacity,
	railWindowStart,
	roundIndexAtOrAfter,
	SCRUB_CARD_GAP_PX,
	scrubCardTop,
	scrubEdgeDirection,
	scrubEdgeIntervalMs,
	TICK_HEIGHT_PX,
	TICK_PITCH_PX,
} from "./round-rail-geometry";

/** 指针离开轨道 / 摘要卡后多久收起（从轨道移到卡片的路上不闪断）。 */
const HOVER_CLOSE_DELAY_MS = 160;
/** 轨道 / 卡片上滚轮挪一根横条要累积的位移（滚轮一格约 100px → 4 根）。 */
const WHEEL_STEP_PX = 25;
/** 选择器列表离顶部多近时去取更早的轮。 */
const LIST_LOAD_OLDER_THRESHOLD_PX = 48;
/** 压缩边界横线的颜色：与压缩标记卡同色系，和灰色轮次横条一眼可分。 */
const COMPACTION_COLOR = "var(--mantine-color-yellow-6)";
/** 收藏轮的右侧小点直径（px）。 */
const FAVORITE_DOT_PX = 4;
/** 窄面板内还要扣除轨道和滚动条的空间。 */
const HOVER_CARD_MAX_WIDTH_PX = 360;
/** 量到卡片高度之前用的估计值（px）。 */
const HOVER_CARD_ESTIMATED_HEIGHT_PX = 120;
/** 触屏拖动松手后，浏览器紧跟着补发的 click 在这段时间内忽略（ms）。 */
const SCRUB_CLICK_SUPPRESS_MS = 600;
/** 摘要卡里原话 / 回复缩略最多显示几行（列表行仍是一行 / 两行）。 */
const PREVIEW_USER_TEXT_LINES = 4;
const PREVIEW_REPLY_LINES = 5;

export type RoundRailLabels = {
	/** 轨道整体的无障碍名（"轮次导航"）。 */
	rail: string;
	/** 标题提示里的轮数（"共 {count} 轮"）。 */
	railTitle: (count: number) => string;
	/** 尚未回复的轮。 */
	pendingReply: string;
	/** 收藏 / 取消收藏的无障碍名。 */
	favorite: string;
	unfavorite: string;
	/** 空态：这一轮的用户消息没有文本（纯附件）。 */
	emptyRound: string;
	/** 压缩边界（摘要）/ 清空边界的说明。 */
	compacted: string;
	cleared: string;
};

const DEFAULT_LABELS: RoundRailLabels = {
	rail: "Round timeline",
	railTitle: (count) => `${count} rounds`,
	pendingReply: "Waiting for reply…",
	favorite: "Bookmark this round",
	unfavorite: "Remove bookmark",
	emptyRound: "(no text)",
	compacted: "Context compacted",
	cleared: "Context cleared",
};

/** 时长：45s / 11m 45s / 1h 5m。缺任一端 → ""（不显示，而不是显示 0）。 */
export function formatRoundSpan(startedAt: number | null, repliedAt: number | null): string {
	if (typeof startedAt !== "number" || typeof repliedAt !== "number") return "";
	const span = repliedAt - startedAt;
	// 时钟回拨 / 后端给 0：显示「-3m」比不显示更让人困惑。
	if (span <= 0) return "";
	if (span < 1000) return "<1s";
	const totalSec = Math.round(span / 1000);
	if (totalSec < 60) return `${totalSec}s`;
	const minutes = Math.floor(totalSec / 60);
	const restSec = totalSec % 60;
	if (minutes < 60) return restSec > 0 ? `${minutes}m ${restSec}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const restMin = minutes % 60;
	return restMin > 0 ? `${hours}h ${restMin}m` : `${hours}h`;
}

/**
 * 卡片第二行：`时间 · 耗时 · token`（与 Vantaloom 的元信息行同构）。
 *
 * 时间取轮首的钟点（同一天只显示时:分，跨天带日期）—— 它回答「这是什么时候
 * 问的」，比「多久以前」更容易和日志、提交对上。
 * 缺哪段就不写哪段，绝不编数字。
 */
export function formatRoundMeta(round: NarratorRound, pendingLabel: string): string {
	const parts: string[] = [];
	const when = formatRoundClock(round.startedAt);
	if (when) parts.push(when);
	const span = formatRoundSpan(round.startedAt, round.repliedAt);
	if (span) parts.push(span);
	if (typeof round.tokens === "number" && round.tokens > 0) {
		parts.push(`${formatTokenCount(round.tokens)} token`);
	}
	// 还没回复：先写已有的（通常就是轮首时间），再补一句「还在等」。
	if (typeof round.repliedAt !== "number") {
		return parts.length > 0 ? `${parts.join(" · ")} · ${pendingLabel}` : pendingLabel;
	}
	return parts.join(" · ");
}

/** 轮首钟点：当天 → `14:05`，跨年 → `3/14 14:05`；缺时间 → ""。 */
export function formatRoundClock(startedAt: number | null | undefined): string {
	if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return "";
	const date = new Date(startedAt);
	if (Number.isNaN(date.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	const now = new Date();
	const sameDay =
		date.getFullYear() === now.getFullYear() &&
		date.getMonth() === now.getMonth() &&
		date.getDate() === now.getDate();
	if (sameDay) return clock;
	const sameYear = date.getFullYear() === now.getFullYear();
	const day = `${date.getMonth() + 1}/${date.getDate()}`;
	return sameYear ? `${day} ${clock}` : `${date.getFullYear()}/${day} ${clock}`;
}

/** 时长 + token 组成折叠条文案（"已处理 2m 14s · 12.3k token"）。 */
export function formatRoundSummary(round: NarratorRound, pendingLabel: string): string {
	const span = formatRoundSpan(round.startedAt, round.repliedAt);
	const tokens =
		typeof round.tokens === "number" && round.tokens > 0
			? `${formatTokenCount(round.tokens)} token`
			: "";
	const parts = [span, tokens].filter(Boolean);
	if (parts.length > 0) return parts.join(" · ");
	// 还没回复：给一句明确的进行中说明，而不是空白条目。
	return typeof round.repliedAt === "number" ? "" : pendingLabel;
}

/**
 * 1200 → 1.2k，12300 → 12.3k，34k → 34k，1500000 → 1.5M。<=0 → ""。
 *
 * 千位以内保留一位小数只在**整数部分不够窄**时才丢：`value < 100` 保一位
 * （1.2k / 12.3k），再大就连整数部分都挤了，取整（340k / 999k）。
 * 早先的阈值写成 `10`，于是 12.3k 被压成 12k —— 时间线那一行很短，一位小数
 * 恰是「这个数字大概多大」的唯一线索，不该丢。
 */
export function formatTokenCount(n: number | undefined): string {
	if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "";
	if (n < 1000) return String(Math.round(n));
	if (n < 1_000_000) {
		const value = n / 1000;
		return `${value < 100 ? value.toFixed(1) : Math.round(value)}k`;
	}
	const value = n / 1_000_000;
	return `${value < 100 ? value.toFixed(1) : Math.round(value)}M`;
}

const NO_COMPACTIONS: readonly NarratorRoundCompaction[] = [];

/** 已知轮数下，把「该不该显示导航轨」判出来：至少两轮才值得画。 */
export function shouldShowRoundRail(roundCount: number): boolean {
	return roundCount >= 2;
}

export function RoundRail({
	rounds,
	activeIndex,
	onJumpToRound,
	favorites,
	onToggleFavorite,
	labels: labelsProp,
	className,
	tapToOpen = false,
	compactions = NO_COMPACTIONS,
	hasMore = false,
	onLoadOlder,
	getPreview,
	onPreviewWindow,
}: {
	rounds: readonly NarratorRound[];
	/** 当前在看的轮（`resolveActiveRoundIndex` 的结果）；-1 = 还没判出。 */
	activeIndex: number;
	onJumpToRound: (round: NarratorRound) => void;
	/** 已收藏轮的 seq 集合（收藏横条右侧多一个点）。 */
	favorites: ReadonlySet<string>;
	onToggleFavorite?: (messageId: string) => void;
	labels?: Partial<RoundRailLabels>;
	className?: string;
	/**
	 * 窄屏：点轨道（鼠标点击或触屏轻点）弹滚动列表，而不是点哪根跳哪根。触屏按住拖动
	 * 不看它，一律实时预览、松手跳转；键盘激活总是弹列表。
	 */
	tapToOpen?: boolean;
	/** 压缩边界（seq 升序）：在所在位置的两根横条之间画一道黄线。 */
	compactions?: readonly NarratorRoundCompaction[];
	/** 还有更早的轮没取：窗口滚到顶 / 列表滚到顶时调 `onLoadOlder`。 */
	hasMore?: boolean;
	onLoadOlder?: () => void;
	/**
	 * 摘要卡用的长文本（按窗口另取，见 `useRoundPreviews`）；没有 → 用索引里的短文本。
	 */
	getPreview?: (round: NarratorRound) => NarratorRoundPreview | undefined;
	/** 悬停 / 拖动出摘要卡时，报告轨道这一屏有哪些轮，好让上层去取它们的长文本。 */
	onPreviewWindow?: (rounds: readonly NarratorRound[]) => void;
}) {
	const labels = React.useMemo<RoundRailLabels>(
		() => ({ ...DEFAULT_LABELS, ...labelsProp }),
		[labelsProp],
	);
	const containerRef = React.useRef<HTMLDivElement>(null);
	const railRef = React.useRef<HTMLButtonElement>(null);
	const viewportRef = React.useRef<HTMLSpanElement>(null);
	const pickerListRef = React.useRef<HTMLDivElement>(null);
	const tickRefs = React.useRef<Array<HTMLSpanElement | null>>([]);

	// 无悬停形态（触屏 / 极窄 / 键盘）：点开就地展开的列表。
	const [open, setOpen] = React.useState(false);
	const [hoverSeq, setHoverSeq] = React.useState<number | null>(null);
	// 拖动收尾（松手）时要读「此刻」悬停的是哪一轮，不能等下一次渲染。
	const hoverSeqRef = React.useRef<number | null>(null);
	hoverSeqRef.current = hoverSeq;
	const setScrubHover = React.useCallback((seq: number) => {
		hoverSeqRef.current = seq;
		setHoverSeq(seq);
	}, []);
	const hoverCardRef = React.useRef<HTMLDivElement>(null);
	// 同一刻度内只更新 top，不为每个像素重渲染轨道、重测卡片。
	const mouseYRef = React.useRef(0);
	const followMouseRef = React.useRef<(() => void) | null>(null);
	// 触屏拖动：按下的那根手指。`y` 是最新位置，越界翻页的定时器读它。
	const scrubRef = React.useRef<{
		pointerId: number;
		y: number;
		startX: number;
		startY: number;
		startedAt: number;
		/** 手指曾经离开按下点超过轻点范围、或预览换过轮：之后再回原处也不算轻点。 */
		moved: boolean;
		/** 按下时预览的那一轮；预览一旦换轮就是在拖，松手要跳，不能当轻点弹列表。 */
		startSeq: number | null;
	} | null>(null);
	const [scrubbing, setScrubbing] = React.useState(false);
	const [scrubCancel, setScrubCancel] = React.useState(false);
	const scrubEdgeTimerRef = React.useRef<number | null>(null);
	const suppressClickUntilRef = React.useRef(0);
	const [capacity, setCapacity] = React.useState(24);
	// 窗口起点按 **seq** 锚定而不是下标：往前翻页时旧轮插在数组头部，下标锚会让
	// 整列跳走，seq 锚原地不动。初值 MAX → 落在最后一页（最新的轮）。
	const [railStartSeq, setRailStartSeq] = React.useState(Number.MAX_SAFE_INTEGER);
	const closeTimerRef = React.useRef<number | null>(null);
	const wheelAccumRef = React.useRef(0);
	const wasOpenRef = React.useRef(false);

	const hasRounds = rounds.length > 0;
	const showRail = shouldShowRoundRail(rounds.length);

	// ── 可用高度 → 容量 ──
	// 观测外层 `[data-round-rail-bounds]`（滚动视口）的高度，而不是观测轨体自身：
	// 轨体垂直居中（`translateY(-50%)`），用 `bottom - rect.top` 观测自身会造成
	// 扩容 → `rect.top` 上移 → 可用高度变大的正反馈循环，也会在分屏下窗格溢出。
	React.useLayoutEffect(() => {
		if (!hasRounds) return;
		const bounds = containerRef.current?.closest<HTMLElement>("[data-round-rail-bounds]");
		const measure = () => {
			const available = bounds ? bounds.clientHeight : window.innerHeight;
			const next = railCapacity(available);
			setCapacity((current) => (current === next ? current : next));
		};
		measure();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
		if (observer && bounds) observer.observe(bounds);
		window.addEventListener("resize", measure);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [hasRounds]);

	// 指针在轨道上 / 列表开着时窗口不动，否则指针底下那根会换成别的轮。
	// 用滚轮手动翻过窗口后也不动，直到当前轮变了（读者滚了正文 / 跳了一轮）
	// 才重新跟随 —— 否则窗口刚滚上去就被当前轮拽回来。
	const [wheelFrozenAt, setWheelFrozenAt] = React.useState<number | null>(null);
	const frozen = hoverSeq !== null || open || wheelFrozenAt === activeIndex;
	const railStart = roundIndexAtOrAfter(rounds, railStartSeq);
	const nextStart = railWindowStart(
		railStart,
		frozen ? -1 : activeIndex,
		rounds.length,
		capacity,
		RAIL_EDGE_MARGIN,
	);
	const nextStartSeq = rounds[nextStart]?.seq;
	if (nextStartSeq !== undefined && nextStartSeq !== railStartSeq) {
		setRailStartSeq(nextStartSeq);
	}
	const maxStart = Math.max(0, rounds.length - capacity);

	const placement = React.useMemo(
		() => placeRoundCompactions(rounds, compactions),
		[rounds, compactions],
	);

	// 窗口顶到了已取范围的最早一轮，而后端还有更早的：往前取一页。
	// （`onLoadOlder` 自己去重：在途 / 没有更多时是空操作。）
	const atLoadedTop = rounds.length > 0 && nextStart === 0;
	React.useEffect(() => {
		if (atLoadedTop && hasMore) onLoadOlder?.();
	}, [atLoadedTop, hasMore, onLoadOlder]);

	// ── 滚轮：滚动轨道窗口（长会话里窗口外的轮靠它翻到） ──
	// 原生非 passive 监听：React 的 onWheel 是 passive，拦不住正文跟着滚。
	// 窗口和悬停的那一轮一起挪同样的格数 → 指针底下的横条位置不变、卡片换成新的轮；
	// 窗口到头挪不动时，只挪悬停（旧行为：在卡片上滚轮逐轮翻）。
	const wheelStateRef = React.useRef({
		start: 0,
		maxStart: 0,
		hoverIndex: -1,
		open: false,
		activeIndex: -1,
		capacity: 24,
	});
	const hoverIndexForWheel = hoverSeq === null ? -1 : rounds.findIndex((r) => r.seq === hoverSeq);
	wheelStateRef.current = {
		start: nextStart,
		maxStart,
		hoverIndex: hoverIndexForWheel,
		open,
		activeIndex,
		capacity,
	};
	const roundsRef = React.useRef(rounds);
	roundsRef.current = rounds;
	// biome-ignore lint/correctness/useExhaustiveDependencies: 轨道从「不足两轮」变成可见时容器才挂载，需重挂监听。
	React.useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		const onWheel = (event: WheelEvent) => {
			const state = wheelStateRef.current;
			// 选择器列表开着时它自己滚（原生 overflow），不劫持。
			if (state.open) return;
			// 极矮面板里的卡片滚动优先于换轮。
			const card = hoverCardRef.current;
			if (card && card.contains(event.target as Node) && card.scrollHeight > card.clientHeight)
				return;
			// 修饰键滚轮留给浏览器缩放 / 正文的细节层级切换。
			if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
			const list = roundsRef.current;
			if (state.maxStart <= 0 && state.hoverIndex < 0) return;
			event.preventDefault();
			const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY;
			wheelAccumRef.current += delta;
			const steps = Math.trunc(wheelAccumRef.current / WHEEL_STEP_PX);
			if (steps === 0) return;
			wheelAccumRef.current -= steps * WHEEL_STEP_PX;
			const start = Math.min(state.maxStart, Math.max(0, state.start + steps));
			const moved = start - state.start;
			if (moved !== 0) {
				const seq = list[start]?.seq;
				if (seq !== undefined) setRailStartSeq(seq);
				setWheelFrozenAt(state.activeIndex);
			}
			if (state.hoverIndex >= 0) {
				const shift = moved !== 0 ? moved : steps;
				const next = Math.min(list.length - 1, Math.max(0, state.hoverIndex + shift));
				const target = list[next];
				if (target) setHoverSeq(target.seq);
			}
		};
		container.addEventListener("wheel", onWheel, { passive: false });
		return () => container.removeEventListener("wheel", onWheel);
	}, [showRail]);

	const cancelHoverClose = React.useCallback(() => {
		if (closeTimerRef.current !== null) {
			window.clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
	}, []);
	const scheduleHoverClose = React.useCallback(() => {
		cancelHoverClose();
		closeTimerRef.current = window.setTimeout(() => {
			closeTimerRef.current = null;
			setHoverSeq(null);
		}, HOVER_CLOSE_DELAY_MS);
	}, [cancelHoverClose]);
	React.useEffect(() => cancelHoverClose, [cancelHoverClose]);

	const closePicker = React.useCallback((restoreFocus: boolean) => {
		setOpen(false);
		setHoverSeq(null);
		if (restoreFocus) {
			window.requestAnimationFrame(() => railRef.current?.focus({ preventScroll: true }));
		}
	}, []);

	React.useEffect(() => {
		if (!open && hoverSeq === null) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				closePicker(open);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, hoverSeq, closePicker]);

	// 打开选择器时一次性把当前轮滚进视野并移交焦点；不放到内联 ref 回调里，
	// 避免在弹层内点收藏触发重渲染时把滚动位置拉回当前轮。
	React.useEffect(() => {
		const prevOpen = wasOpenRef.current;
		wasOpenRef.current = open;
		if (!open || prevOpen) return;
		const list = pickerListRef.current;
		if (!list) return;
		const target =
			list.querySelector<HTMLButtonElement>("[data-round-card-active='1']") ??
			list.querySelector<HTMLButtonElement>("[data-round-card-select='1']");
		target?.scrollIntoView({ block: "center" });
		target?.focus();
	}, [open]);

	/** 指针 y → 窗口内哪一轮（只看露出的横条）。 */
	const nearestTickAt = React.useCallback(
		(clientY: number): number => {
			const viewport = viewportRef.current?.getBoundingClientRect();
			const centers = rounds.map((_, index) => {
				const rect = tickRefs.current[index]?.getBoundingClientRect();
				if (!rect) return Number.NaN;
				const center = rect.top + rect.height / 2;
				if (viewport && (center < viewport.top || center > viewport.bottom)) return Number.NaN;
				return center;
			});
			return nearestTickIndex(centers, clientY);
		},
		[rounds],
	);

	// ── 触屏拖动 ──
	const clearScrubEdgeTimer = React.useCallback(() => {
		if (scrubEdgeTimerRef.current !== null) {
			window.clearTimeout(scrubEdgeTimerRef.current);
			scrubEdgeTimerRef.current = null;
		}
	}, []);
	React.useEffect(() => clearScrubEdgeTimer, [clearScrubEdgeTimer]);

	// 拖动中的 touch 事件不能冒泡到消息列表：列表把「手指往下拖」当成用户在往上翻，
	// 会解除贴底跟随；取消的拖动又不滚动，贴底就再也回不来。只能挂原生监听，
	// React 的合成事件在根上才分发，拦不住列表挂在滚动容器上的原生监听。
	React.useEffect(() => {
		if (!showRail) return;
		const rail = railRef.current;
		if (!rail) return;
		const stopWhileScrubbing = (event: TouchEvent) => {
			if (scrubRef.current) event.stopPropagation();
		};
		rail.addEventListener("touchstart", stopWhileScrubbing, { passive: true });
		rail.addEventListener("touchmove", stopWhileScrubbing, { passive: true });
		rail.addEventListener("touchend", stopWhileScrubbing, { passive: true });
		return () => {
			rail.removeEventListener("touchstart", stopWhileScrubbing);
			rail.removeEventListener("touchmove", stopWhileScrubbing);
			rail.removeEventListener("touchend", stopWhileScrubbing);
		};
	}, [showRail]);

	/** 越界翻页一步：窗口挪一格，悬停落在窗口最靠边的那根上（就是手指正对着的边）。 */
	const scrubEdgeStep = React.useCallback(
		(direction: -1 | 1) => {
			const state = wheelStateRef.current;
			const list = roundsRef.current;
			const start = Math.min(state.maxStart, Math.max(0, state.start + direction));
			// 窗口真翻过页才算拖动；到头翻不动时，按在边沿留白里的静止轻点仍是轻点。
			if (start !== state.start && scrubRef.current) scrubRef.current.moved = true;
			if (start !== state.start) {
				const seq = list[start]?.seq;
				if (seq !== undefined) setRailStartSeq(seq);
				setWheelFrozenAt(state.activeIndex);
			}
			const shown = Math.min(state.capacity, list.length);
			const edgeIndex = direction < 0 ? start : start + shown - 1;
			const target = list[Math.min(list.length - 1, Math.max(0, edgeIndex))];
			if (target) setScrubHover(target.seq);
		},
		[setScrubHover],
	);

	// 普通函数而非 hook：定时器链只读 ref 和稳定的 `scrubEdgeStep`，旧闭包也不会读到过期状态。
	function scheduleScrubEdge() {
		if (scrubEdgeTimerRef.current !== null) return;
		const scrub = scrubRef.current;
		const rect = viewportRef.current?.getBoundingClientRect();
		if (!scrub || !rect) return;
		const direction = scrubEdgeDirection(scrub.y, rect.top, rect.bottom);
		if (direction === 0) return;
		const distance = direction < 0 ? rect.top - scrub.y : scrub.y - rect.bottom;
		scrubEdgeTimerRef.current = window.setTimeout(() => {
			scrubEdgeTimerRef.current = null;
			const current = scrubRef.current;
			const box = viewportRef.current?.getBoundingClientRect();
			if (!current || !box) return;
			const dir = scrubEdgeDirection(current.y, box.top, box.bottom);
			if (dir === 0) return;
			scrubEdgeStep(dir);
			scheduleScrubEdge();
		}, scrubEdgeIntervalMs(distance));
	}

	const updateScrub = (clientX: number, clientY: number) => {
		const scrub = scrubRef.current;
		if (!scrub) return;
		moveScrub(clientX, clientY);
		if (!isScrubTap(clientX - scrub.startX, clientY - scrub.startY, 0)) scrub.moved = true;
		if (scrub.startSeq !== null && hoverSeqRef.current !== scrub.startSeq) scrub.moved = true;
	};

	const moveScrub = (clientX: number, clientY: number) => {
		const scrub = scrubRef.current;
		if (!scrub) return;
		scrub.y = clientY;
		cancelHoverClose();
		const railRect = railRef.current?.getBoundingClientRect();
		setScrubCancel(railRect ? isScrubCancelled(clientX, railRect.right) : false);
		const rect = viewportRef.current?.getBoundingClientRect();
		const direction = rect ? scrubEdgeDirection(clientY, rect.top, rect.bottom) : 0;
		if (direction === 0) {
			clearScrubEdgeTimer();
			const tick = nearestTickAt(clientY);
			const round = tick >= 0 ? rounds[tick] : undefined;
			if (round) setScrubHover(round.seq);
			return;
		}
		// 手指刚越过边沿：先把悬停停在边上那根，之后由定时器按距离持续翻。
		if (scrubEdgeTimerRef.current === null) {
			const tick = nearestTickAt(clientY);
			const round = tick >= 0 ? rounds[tick] : undefined;
			if (round) setScrubHover(round.seq);
		}
		scheduleScrubEdge();
	};

	const finishScrub = (commit: boolean, clientX?: number, clientY?: number) => {
		const scrub = scrubRef.current;
		if (!scrub) return;
		scrubRef.current = null;
		clearScrubEdgeTimer();
		setScrubbing(false);
		setScrubCancel(false);
		// 轻点（没动、很快抬起）：不在这里跳，交给随后补发的 click —— 窄屏照旧点开列表
		//（收藏开关只在列表里），宽屏点哪根跳哪根。
		const tap =
			commit &&
			!scrub.moved &&
			clientX !== undefined &&
			clientY !== undefined &&
			isScrubTap(
				clientX - scrub.startX,
				clientY - scrub.startY,
				performance.now() - scrub.startedAt,
			);
		if (tap) {
			setHoverSeq(null);
			return;
		}
		// 触屏松手后浏览器还会补发一次 click：它不该再被当成「点轨道」。
		suppressClickUntilRef.current = performance.now() + SCRUB_CLICK_SUPPRESS_MS;
		const railRect = railRef.current?.getBoundingClientRect();
		const cancelled =
			!commit ||
			(railRect !== undefined &&
				clientX !== undefined &&
				isScrubCancelled(clientX, railRect.right));
		const seq = hoverSeqRef.current;
		const target = seq === null ? undefined : rounds.find((r) => r.seq === seq);
		if (cancelled || !target) {
			setHoverSeq(null);
			return;
		}
		jumpTo(target);
	};

	const shownTicks = Math.min(capacity, rounds.length);
	const railViewportHeight = shownTicks * TICK_PITCH_PX - (TICK_PITCH_PX - TICK_HEIGHT_PX);
	const hiddenAbove = nextStart > 0;
	const hiddenBelow = nextStart + shownTicks < rounds.length;
	const railMask =
		hiddenAbove || hiddenBelow
			? `linear-gradient(to bottom, ${
					hiddenAbove ? "transparent 0, black 12px" : "black 0"
				}, ${hiddenBelow ? "black calc(100% - 12px), transparent 100%" : "black 100%"})`
			: undefined;

	const jumpTo = (round: NarratorRound | undefined, restoreFocus = false) => {
		if (!round) return;
		const shouldRestore = restoreFocus || open;
		cancelHoverClose();
		setHoverSeq(null);
		setOpen(false);
		onJumpToRound(round);
		// 从弹层选中某一轮后，原焦点按钮会被卸载；把焦点无滚动地归还给导航轨，避免键盘焦点落空。
		// 弹层打开时导航轨是 visibility:hidden，同步 focus 会落空；等下一帧它重新可见再给。
		if (shouldRestore) {
			window.requestAnimationFrame(() => railRef.current?.focus({ preventScroll: true }));
		}
	};

	const hoverIndex = hoverSeq === null ? -1 : rounds.findIndex((r) => r.seq === hoverSeq);
	const shownHover = hoverIndex >= 0 ? rounds[hoverIndex] : undefined;
	const shownPreview = shownHover ? getPreview?.(shownHover) : undefined;
	const shownHoverCard = React.useMemo(
		() =>
			shownHover && shownPreview
				? {
						...shownHover,
						userText: shownPreview.userText || shownHover.userText,
						replyPreview: shownPreview.replyPreview ?? shownHover.replyPreview,
					}
				: shownHover,
		[shownHover, shownPreview],
	);

	// 摘要卡出来了：把这一屏的轮报给上层去取长文本（上层按 seq 去重，重复报无妨）。
	// 窗口在悬停中翻动（滚轮 / 拖到边缘）时，新的一屏也要报。
	const previewing = hoverSeq !== null && !open;
	React.useEffect(() => {
		if (!previewing || !onPreviewWindow) return;
		const windowRounds = rounds.slice(nextStart, nextStart + capacity);
		if (windowRounds.length > 0) onPreviewWindow(windowRounds);
	}, [previewing, onPreviewWindow, rounds, nextStart, capacity]);

	// 先按实际窗格定宽，再量折行后的高度。窗口缩放、分屏拖动和异步长文本都会改变它。
	React.useLayoutEffect(() => {
		const container = containerRef.current;
		const card = hoverCardRef.current;
		if (!shownHoverCard || open || !container || !card) return;
		const pane = container.closest<HTMLElement>("[data-round-rail-bounds]");
		const position = () => {
			const tick = tickRefs.current[hoverIndex];
			if (!tick) return;
			const zoom = container.currentCSSZoom || 1;
			const origin = container.getBoundingClientRect();
			const bounds = visibleBounds(container);
			const left = (railRef.current?.getBoundingClientRect().width ?? 0) / zoom + 6;
			const room = (bounds.right - origin.left) / zoom - left - 8;
			const width = Math.min(HOVER_CARD_MAX_WIDTH_PX, Math.max(0, room));
			const maxHeight = Math.max(0, (bounds.bottom - bounds.top) / zoom - 16);
			card.style.left = `${left}px`;
			card.style.width = `${width}px`;
			card.style.maxHeight = `${maxHeight}px`;
			// 只有卡片确实比面板高时才裁切，正常卡片保留阴影。
			card.style.overflowY = card.scrollHeight > card.clientHeight ? "auto" : "visible";
			// DOMRect 和 clientY 是视口坐标，绝对定位用容器内未缩放的 CSS 像素。
			const rect = card.getBoundingClientRect();
			const height = rect.height / zoom || HOVER_CARD_ESTIMATED_HEIGHT_PX;
			const min = (bounds.top - origin.top) / zoom + 8;
			const max = min + maxHeight;
			if (scrubbing) {
				const anchor = tick.getBoundingClientRect();
				const y = (anchor.top + anchor.height / 2 - origin.top) / zoom;
				card.style.top = `${scrubCardTop(y, height, SCRUB_CARD_GAP_PX, min, max)}px`;
				return;
			}
			// 实测首行旁的横条，偏移自动包含卡片上方可能出现的压缩说明。
			const mark = card.querySelector("[data-round-preview-anchor]")?.getBoundingClientRect();
			if (!mark) return;
			const offset = (mark.top + mark.height / 2 - rect.top) / zoom;
			followMouseRef.current = () => {
				const y = (mouseYRef.current - origin.top) / zoom;
				card.style.top = `${pickerCardTop(y, height, min, max, offset)}px`;
			};
			followMouseRef.current();
		};
		position();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
		observer?.observe(card);
		observer?.observe(container);
		if (pane) observer?.observe(pane);
		window.addEventListener("resize", position);
		return () => {
			followMouseRef.current = null;
			observer?.disconnect();
			window.removeEventListener("resize", position);
		};
	}, [shownHoverCard, hoverIndex, open, scrubbing]);

	if (!showRail) return null;

	return (
		<div ref={containerRef} className={className} style={{ position: "relative" }}>
			<button
				ref={railRef}
				type="button"
				aria-label={labels.rail}
				aria-expanded={open}
				aria-haspopup="listbox"
				title={hoverSeq === null ? labels.railTitle(rounds.length) : undefined}
				data-round-rail-scrubbing={scrubbing ? "1" : undefined}
				onPointerDown={(event) => {
					// 触屏 / 触控笔：按住即进入拖动预览（等价于鼠标划进轨道）。
					if (event.pointerType === "mouse" || open || !event.isPrimary) return;
					if (scrubRef.current) return;
					try {
						// 捕获指针：手指拖出这条细轨道（甚至拖到卡片上）也继续归它管。
						event.currentTarget.setPointerCapture?.(event.pointerId);
					} catch {
						// 某些环境（测试 DOM / 已松开的指针）不支持捕获：不影响拖动本身。
					}
					scrubRef.current = {
						pointerId: event.pointerId,
						y: event.clientY,
						startX: event.clientX,
						startY: event.clientY,
						startedAt: performance.now(),
						moved: false,
						startSeq: null,
					};
					setScrubbing(true);
					updateScrub(event.clientX, event.clientY);
					if (scrubRef.current) scrubRef.current.startSeq = hoverSeqRef.current;
				}}
				onPointerMove={(event) => {
					if (scrubRef.current) {
						if (scrubRef.current.pointerId === event.pointerId) {
							updateScrub(event.clientX, event.clientY);
						}
						return;
					}
					if (event.pointerType !== "mouse" || open) return;
					cancelHoverClose();
					mouseYRef.current = event.clientY;
					const tick = nearestTickAt(event.clientY);
					const round = tick >= 0 ? rounds[tick] : undefined;
					if (round?.seq === hoverSeq) followMouseRef.current?.();
					setHoverSeq(round ? round.seq : null);
				}}
				onPointerUp={(event) => {
					if (scrubRef.current?.pointerId !== event.pointerId) return;
					finishScrub(true, event.clientX, event.clientY);
				}}
				onPointerCancel={(event) => {
					// 系统手势接管（来电、边缘返回等）：不跳转。
					if (scrubRef.current?.pointerId === event.pointerId) finishScrub(false);
				}}
				onLostPointerCapture={(event) => {
					// 正常松手时 pointerup 已先收尾；走到这里说明捕获被意外夺走。
					if (scrubRef.current?.pointerId === event.pointerId) finishScrub(false);
				}}
				onContextMenu={(event) => {
					// 安卓长按会弹上下文菜单 / 选词，拖动中不要。
					if (scrubRef.current) event.preventDefault();
				}}
				onPointerLeave={(event) => {
					if (event.pointerType === "mouse") scheduleHoverClose();
				}}
				onClick={(event) => {
					// 触屏拖动已在松手时处理（跳转或取消），浏览器补发的 click 不再算一次点击。
					if (performance.now() < suppressClickUntilRef.current) {
						suppressClickUntilRef.current = 0;
						return;
					}
					// 触屏 / 窄屏，或键盘/辅助技术激活（`event.detail === 0` 且无指针坐标）：
					// 先走选择器弹层，绝不能把无坐标激活送进 `nearestTickAt(0)` 误跳第一根刻度。
					if (tapToOpen || event.detail === 0) {
						cancelHoverClose();
						setHoverSeq(null);
						setOpen((value) => !value);
						return;
					}
					// 桌面指针点击：点哪根跳哪轮，落点只认指针位置（不读 hover —— 它可能还是
					// 上一次渲染的值，快速移过来点会跳到上一个悬停的轮）。
					const tick = nearestTickAt(event.clientY);
					if (tick >= 0) {
						jumpTo(rounds[tick]);
						return;
					}
					// 点空档（横条之间）：桌面上不弹列表，交给 hover 兜底。
					if (shownHover) {
						jumpTo(shownHover);
						return;
					}
					setHoverSeq(null);
					setOpen((value) => !value);
				}}
				style={{
					display: "flex",
					flexDirection: "column",
					alignItems: "flex-start",
					// 最宽一行：左 3 + 当前轮 14 + 间隔 2 + 收藏点 4 + 右 1，不侵入正文。
					boxSizing: "border-box",
					width: NARRATOR_ROW_GUTTER_PX,
					padding: "8px 1px 8px 3px",
					border: "none",
					background: "transparent",
					cursor: "pointer",
					visibility: open ? "hidden" : "visible",
					// 在轨道上按住拖动是选轮，不是滚正文：禁掉浏览器的平移 / 缩放手势。
					touchAction: "none",
					userSelect: "none",
					WebkitUserSelect: "none",
					WebkitTouchCallout: "none",
					WebkitTapHighlightColor: "transparent",
				}}
			>
				<span
					ref={viewportRef}
					style={{
						display: "block",
						overflow: "hidden",
						height: railViewportHeight,
						// 上下各留一个空档：压缩线画在首根之上 / 末根之下时不被裁掉。
						// 空档正好是一个节距的间隙，露不出窗口外的横条。
						padding: `${TICK_PITCH_PX - TICK_HEIGHT_PX}px 0`,
						boxSizing: "content-box",
						maskImage: railMask,
						WebkitMaskImage: railMask,
					}}
				>
					<span
						style={{
							display: "flex",
							flexDirection: "column",
							alignItems: "flex-start",
							gap: TICK_PITCH_PX - TICK_HEIGHT_PX,
							transform: `translateY(${-nextStart * TICK_PITCH_PX}px)`,
							// 拖动中跟手：不做过渡，否则越界翻页时横条位置落后于手指。
							transition: scrubbing ? "none" : "transform 250ms ease",
						}}
					>
						{rounds.map((round, index) => {
							const active = index === activeIndex;
							const pointed = round.seq === hoverSeq;
							const favorited = favorites.has(round.messageId);
							const compactBefore = placement.beforeRound.get(round.seq);
							const compactAfter =
								index === rounds.length - 1 && placement.afterLast.length > 0
									? placement.afterLast
									: undefined;
							return (
								<span
									key={round.seq}
									ref={(element) => {
										tickRefs.current[index] = element;
									}}
									aria-hidden="true"
									style={{
										position: "relative",
										display: "flex",
										alignItems: "center",
										gap: 2,
										flexShrink: 0,
										// 行高钉死在横条高度：收藏圆点（更高）只往外溢出，不把后面的横条挤下去，
										// 否则窗口按固定节距算出的位置和实际露出的横条对不上。
										height: TICK_HEIGHT_PX,
									}}
								>
									{compactBefore ? <CompactionLine edge="top" items={compactBefore} /> : null}
									{compactAfter ? <CompactionLine edge="bottom" items={compactAfter} /> : null}
									<span
										style={{
											height: TICK_HEIGHT_PX,
											borderRadius: 999,
											width: active ? 14 : pointed ? 12 : 8,
											background: active
												? "var(--mantine-color-text)"
												: pointed
													? "var(--mantine-color-dimmed)"
													: "var(--mantine-color-dark-3)",
											opacity: active ? 0.85 : pointed ? 0.6 : 0.45,
											transition: "width 250ms ease, opacity 250ms ease",
										}}
									/>
									{favorited ? (
										<span
											style={{
												width: FAVORITE_DOT_PX,
												height: FAVORITE_DOT_PX,
												borderRadius: 999,
												background: "var(--mantine-color-text)",
												opacity: active ? 1 : 0.65,
											}}
										/>
									) : null}
								</span>
							);
						})}
					</span>
				</span>
			</button>

			{/* 悬停摘要卡：原话首行对准鼠标，触屏拖动时放在手指上方；点击跳转到该轮。 */}
			{shownHover && !open ? (
				<div
					key={shownHover.messageId}
					ref={hoverCardRef}
					data-round-hover-card=""
					data-round-hover-cancel={scrubCancel ? "1" : undefined}
					onPointerEnter={(event) => {
						if (event.pointerType === "mouse") cancelHoverClose();
					}}
					onPointerLeave={(event) => {
						if (event.pointerType === "mouse") scheduleHoverClose();
					}}
					style={{
						position: "absolute",
						overscrollBehavior: "contain",
						zIndex: 50,
						// 拖动中卡片只是预览，不接指针（捕获已在轨道上）；往右拖离轨道 = 将取消，卡片变淡。
						pointerEvents: scrubbing ? "none" : undefined,
						opacity: scrubCancel ? 0.45 : 1,
						transition: "opacity 120ms ease",
					}}
				>
					<RoundCard
						round={shownHoverCard ?? shownHover}
						compactedBefore={compactionLabel(placement.beforeRound.get(shownHover.seq), labels)}
						compactedAfter={
							hoverIndex === rounds.length - 1
								? compactionLabel(placement.afterLast, labels)
								: undefined
						}
						active={hoverIndex === activeIndex}
						ordinal={hoverIndex + 1}
						total={rounds.length}
						favorited={favorites.has(shownHover.messageId)}
						onSelect={() => jumpTo(shownHover)}
						onToggleFavorite={onToggleFavorite}
						labels={labels}
						variant="preview"
					/>
				</div>
			) : null}

			{open ? (
				<>
					<div
						style={{ position: "fixed", inset: 0, zIndex: 40 }}
						aria-hidden="true"
						onClick={() => closePicker(true)}
					/>
					<div
						ref={pickerListRef}
						role="listbox"
						aria-label={labels.rail}
						onScroll={(event) => {
							if (hasMore && event.currentTarget.scrollTop < LIST_LOAD_OLDER_THRESHOLD_PX) {
								onLoadOlder?.();
							}
						}}
						style={{
							position: "absolute",
							left: 6,
							top: "50%",
							transform: "translateY(-50%)",
							zIndex: 50,
							width: 300,
							maxWidth: "calc(100vw - 24px)",
							maxHeight: RAIL_LIST_MAX_HEIGHT_PX,
							overflowY: "auto",
							overflowX: "hidden",
							// 同卡片：列表也浮在正文上，必须不透明。
							background: "var(--mantine-color-body)",
							border: "1px solid var(--mantine-color-default-border)",
							borderRadius: 10,
							boxShadow: "0 10px 28px rgba(0, 0, 0, 0.32)",
							padding: 4,
							display: "grid",
							gridTemplateColumns: "minmax(0, 1fr)",
							gap: 1,
						}}
					>
						{rounds.map((round, index) => (
							<RoundCard
								key={round.seq}
								round={round}
								compactedBefore={compactionLabel(placement.beforeRound.get(round.seq), labels)}
								compactedAfter={
									index === rounds.length - 1
										? compactionLabel(placement.afterLast, labels)
										: undefined
								}
								active={index === activeIndex}
								ordinal={index + 1}
								total={rounds.length}
								favorited={favorites.has(round.messageId)}
								onSelect={() => jumpTo(round, true)}
								onToggleFavorite={onToggleFavorite}
								labels={labels}
							/>
						))}
					</div>
				</>
			) : null}
		</div>
	);
}

/** 单个轮次条目：原话（加粗）+ 时长/token + 收藏。避免嵌套 `<button>`，主操作与收藏按钮平级。 */
function RoundCardBody({
	round,
	active,
	ordinal,
	total,
	favorited,
	onSelect,
	onToggleFavorite,
	labels,
	variant = "row",
}: {
	round: NarratorRound;
	active: boolean;
	ordinal: number;
	total: number;
	favorited: boolean;
	onSelect?: () => void;
	onToggleFavorite?: (messageId: string) => void;
	labels: RoundRailLabels;
	/**
	 * `row`：列表里的一行，原话一行、回复两行，扫得快；
	 * `preview`：悬停 / 拖动时的摘要卡，原话与回复都多给几行，用来判断「是不是这一轮」。
	 */
	variant?: "row" | "preview";
}) {
	const summary = formatRoundMeta(round, labels.pendingReply);
	const preview = variant === "preview";
	const userTextStyle: React.CSSProperties = preview
		? {
				display: "-webkit-box",
				WebkitLineClamp: PREVIEW_USER_TEXT_LINES,
				WebkitBoxOrient: "vertical",
				overflow: "hidden",
				overflowWrap: "anywhere",
			}
		: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
	const bodyContent = (
		<>
			<span
				aria-hidden="true"
				data-round-preview-anchor={preview ? "" : undefined}
				style={{
					height: 2.5,
					flexShrink: 0,
					// 与原话同字号，横条中心落在首行的半行高处。
					...(preview && {
						alignSelf: "flex-start",
						fontSize: "var(--mantine-font-size-sm)",
						marginTop: "0.5lh",
						transform: "translateY(-50%)",
					}),
					borderRadius: 999,
					width: active ? 14 : 10,
					background: active ? "var(--mantine-color-text)" : "var(--mantine-color-dimmed)",
					opacity: active ? 0.85 : 0.4,
				}}
			/>
			<span
				style={{
					display: "flex",
					flexDirection: "column",
					gap: 2,
					minWidth: 0,
					flex: 1,
				}}
			>
				<span
					style={{
						fontWeight: 600,
						fontSize: "var(--mantine-font-size-sm)",
						...userTextStyle,
					}}
				>
					{round.userText || labels.emptyRound}
				</span>
				{/* 回复缩略：给出「AI 答了什么」的那一眼。列表里两行，摘要卡里多几行 —— 足够认出这一轮，仍不是用来读全文的。 */}
				{round.replyPreview ? (
					<span
						style={{
							fontSize: "var(--mantine-font-size-xs)",
							color: "var(--mantine-color-dimmed)",
							display: "-webkit-box",
							WebkitLineClamp: preview ? PREVIEW_REPLY_LINES : 2,
							WebkitBoxOrient: "vertical",
							overflow: "hidden",
							overflowWrap: "anywhere",
						}}
					>
						{round.replyPreview}
					</span>
				) : null}
				{summary ? (
					<span
						style={{
							fontSize: "var(--mantine-font-size-xs)",
							color: "var(--mantine-color-dimmed)",
							fontVariantNumeric: "tabular-nums",
							overflow: "hidden",
							textOverflow: "ellipsis",
							whiteSpace: "nowrap",
						}}
					>
						{summary}
					</span>
				) : null}
			</span>
		</>
	);
	return (
		<div
			style={{
				display: "flex",
				alignItems: "center",
				gap: 8,
				padding: "6px 8px",
				minWidth: 0,
				// ⚠️ 必须有**不透明**背景：卡片浮在正文之上，纯透明会让文字和下面的
				// 消息正文叠在一起完全看不清（实测就是这样）。`body` 是主题里
				// 不透明的那一档，`default` / `default-hover` 都带透明通道。
				background: "var(--mantine-color-body)",
				border: "1px solid var(--mantine-color-default-border)",
				borderRadius: 8,
				boxShadow: "0 6px 20px rgba(0, 0, 0, 0.28)",
				...(active ? { borderColor: "var(--mantine-color-text)" } : {}),
			}}
		>
			{onSelect ? (
				<button
					type="button"
					data-round-card-select="1"
					data-round-card-active={active ? "1" : undefined}
					onClick={onSelect}
					style={{
						display: "flex",
						alignItems: "center",
						gap: 8,
						flex: 1,
						minWidth: 0,
						padding: 0,
						border: "none",
						background: "transparent",
						color: "inherit",
						textAlign: "left",
						cursor: "pointer",
					}}
				>
					{bodyContent}
				</button>
			) : (
				<div
					style={{
						display: "flex",
						alignItems: "center",
						gap: 8,
						flex: 1,
						minWidth: 0,
					}}
				>
					{bodyContent}
				</div>
			)}
			{onToggleFavorite ? (
				<button
					type="button"
					aria-pressed={favorited}
					aria-label={favorited ? labels.unfavorite : labels.favorite}
					onClick={(event) => {
						// 行本身是跳转，收藏不能顺带触发它。
						event.stopPropagation();
						event.preventDefault();
						onToggleFavorite(round.messageId);
					}}
					onPointerDown={(event) => event.stopPropagation()}
					style={{
						display: "grid",
						placeItems: "center",
						width: 20,
						height: 20,
						flexShrink: 0,
						border: "none",
						background: "transparent",
						cursor: "pointer",
						padding: 0,
						color: favorited ? "var(--mantine-color-text)" : "var(--mantine-color-dimmed)",
					}}
				>
					<IconBookmark
						size={14}
						fill={favorited ? "currentColor" : "none"}
						strokeWidth={favorited ? 1.5 : 1.75}
					/>
				</button>
			) : null}
			<span
				style={{
					flexShrink: 0,
					fontSize: "var(--mantine-font-size-xs)",
					fontVariantNumeric: "tabular-nums",
					color: "var(--mantine-color-dimmed)",
				}}
				// span 不支持 aria-label（role 不对）；序号本身已可读，提示交给 title。
				title={`${ordinal} / ${total}`}
			>
				{ordinal}
			</span>
		</div>
	);
}

/** 单个轮次条目，前后可带压缩边界说明（与卡片同宽的一行黄字）。 */
export function RoundCard({
	compactedBefore,
	compactedAfter,
	...props
}: React.ComponentProps<typeof RoundCardBody> & {
	/** 这一轮之前有压缩边界：卡片上方一行说明。 */
	compactedBefore?: string;
	/** 这一轮之后（最后一轮）有压缩边界：卡片下方一行说明。 */
	compactedAfter?: string;
}) {
	const card = <RoundCardBody {...props} />;
	if (!compactedBefore && !compactedAfter) return card;
	return (
		<div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 1 }}>
			{compactedBefore ? <CompactionNote text={compactedBefore} /> : null}
			{card}
			{compactedAfter ? <CompactionNote text={compactedAfter} /> : null}
		</div>
	);
}

/** 压缩边界在卡片 / 列表里的一行说明：黄色横线 + 文案。 */
function CompactionNote({ text }: { text: string }) {
	return (
		<div
			data-round-compaction-note=""
			style={{
				display: "flex",
				alignItems: "center",
				gap: 6,
				padding: "3px 8px",
				fontSize: "var(--mantine-font-size-xs)",
				color: COMPACTION_COLOR,
				background: "var(--mantine-color-body)",
				borderRadius: 6,
			}}
		>
			<span
				aria-hidden="true"
				style={{ width: 14, height: 2, borderRadius: 999, background: COMPACTION_COLOR }}
			/>
			<span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
				{text}
			</span>
		</div>
	);
}

/** 轨道上两根横条之间的压缩边界：比横条宽一截的黄线，落在空档正中。 */
function CompactionLine({
	edge,
	items,
}: {
	edge: "top" | "bottom";
	items: readonly NarratorRoundCompaction[];
}) {
	const gap = TICK_PITCH_PX - TICK_HEIGHT_PX;
	const offset = -(gap / 2) - 1;
	return (
		<span
			data-round-rail-compaction={items.some((item) => !item.cleared) ? "compact" : "cleared"}
			style={{
				position: "absolute",
				left: -2,
				width: 18,
				height: 2,
				borderRadius: 999,
				background: COMPACTION_COLOR,
				opacity: 0.9,
				pointerEvents: "none",
				...(edge === "top" ? { top: offset } : { bottom: offset }),
			}}
		/>
	);
}

/** 一组压缩边界的说明文案：有一条是摘要就算「压缩」，全是清空才说「清空」。 */
function compactionLabel(
	items: readonly NarratorRoundCompaction[] | undefined,
	labels: RoundRailLabels,
): string | undefined {
	if (!items || items.length === 0) return undefined;
	return items.some((item) => !item.cleared) ? labels.compacted : labels.cleared;
}

/** 窗口与所有裁剪祖先的交集；轨道右边是卡片可用空间。 */
function visibleBounds(element: HTMLElement) {
	const bounds = { top: 0, bottom: window.innerHeight, right: window.innerWidth };
	if (typeof window.getComputedStyle !== "function") return bounds;
	for (
		let node = element.parentElement;
		node && node !== document.body;
		node = node.parentElement
	) {
		const style = window.getComputedStyle(node);
		const pane = node.hasAttribute("data-round-rail-bounds");
		const clipsY = pane || (style.overflowY && style.overflowY !== "visible");
		const clipsX = pane || (style.overflowX && style.overflowX !== "visible");
		if (!clipsY && !clipsX) continue;
		const rect = node.getBoundingClientRect();
		const zoom = node.currentCSSZoom || 1;
		if (clipsY) {
			const top = rect.top + node.clientTop * zoom;
			bounds.top = Math.max(bounds.top, top);
			bounds.bottom = Math.min(bounds.bottom, top + node.clientHeight * zoom);
		}
		if (clipsX)
			bounds.right = Math.min(
				bounds.right,
				rect.left + (node.clientLeft + node.clientWidth) * zoom,
			);
	}
	return bounds;
}
