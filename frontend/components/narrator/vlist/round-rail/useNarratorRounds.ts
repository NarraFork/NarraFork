"use client";

/**
 * useNarratorRounds.ts — 导航轨的数据钩子。
 *
 * 两条要求决定了形状：
 *   1. **列出整个会话的轮**，与前端加载了多少消息无关 —— 数据来自后端索引，
 *      不是从已加载消息里现拼。
 *   2. **新发的消息要立刻出现**，不能每条都重取索引 —— 会话进行中用户刚发一句，
 *      导航轨必须马上多一根横条。
 *
 * 做法与 Vantaloom 的 `buildTimelineRounds` 同源：索引给「历史上有哪些轮」，
 * 本地消息给「索引之后又多了哪些轮」，两者按 seq 归并去重。
 */

import { narratorRoundsApi } from "@frontend/lib/api/narrator-rounds";
import type {
	NarratorRound,
	NarratorRoundCompaction,
	NarratorRoundsPage,
} from "@shared/narrator-rounds";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";

/** 一次取多少轮。先取最近一页；轨道滚到顶再用 `loadOlder` 逐页往前取。 */
const ROUNDS_PAGE_SIZE = 200;

export const narratorRoundsQueryKey = (narratorId: string) =>
	["narrator-rounds", narratorId] as const;

/**
 * 稳定的空数组。
 *
 * ⚠️ 不能用 `?? []` 写字面量：那会在每次渲染产出一个**新引用**，而这个 hook 的
 * `rounds` 是下游 `useMemo` 的依赖（折叠配置 → 文档重建）。新引用 = 每帧都判定
 * 「变了」→ 重建 → 再渲染 → 又是新引用，直接撞 React #185（实测踩到过）。
 */
const EMPTY_ROUNDS: NarratorRound[] = [];
const EMPTY_COMPACTIONS: NarratorRoundCompaction[] = [];

/** 更早的页（`beforeSeq` 翻出来的），按会话隔离：换会话即作废。 */
type OlderPages = {
	narratorId: string;
	/** 从旧到新；每页内部已是 seq 升序。 */
	pages: NarratorRoundsPage[];
	loading: boolean;
};

/**
 * 「更早的页 + 最新一页」拼成整条轨道的数据（按 seq 去重、升序）。
 *
 * 最新一页由 React Query 管、会被 invalidate 重取；更早的页是本地累积的。
 * 两者在边界处可能重叠（新一轮挤动了页边界），所以按 seq 去重，最新一页优先。
 */
export function combineRoundPages(
	older: readonly NarratorRoundsPage[],
	newest: NarratorRoundsPage | undefined,
): { rounds: NarratorRound[]; compactions: NarratorRoundCompaction[]; hasMore: boolean } {
	const roundsBySeq = new Map<number, NarratorRound>();
	const compactionsBySeq = new Map<number, NarratorRoundCompaction>();
	for (const page of [...older, ...(newest ? [newest] : [])]) {
		for (const round of page.rounds) roundsBySeq.set(round.seq, round);
		for (const compaction of page.compactions ?? EMPTY_COMPACTIONS) {
			compactionsBySeq.set(compaction.seq, compaction);
		}
	}
	const oldestPage = older.length > 0 ? older[0] : newest;
	return {
		rounds: [...roundsBySeq.values()].sort((a, b) => a.seq - b.seq),
		compactions: [...compactionsBySeq.values()].sort((a, b) => a.seq - b.seq),
		hasMore: oldestPage?.hasMore ?? false,
	};
}

export interface UseNarratorRoundsOptions {
	/** 门控：聊天室 / 公开分享页 / 挂起态（suspended）必须传 false，绝不发无关请求。 */
	enabled?: boolean;
	/** 随首屏 `pretext-document` 搭便车带回的轮次索引，避免冷启动多一次 HTTP 请求。 */
	seedPage?: NarratorRoundsPage;
	/** 首屏 `pretext-document` 仍在加载时暂缓独立 `/rounds` 请求，等搭便车结果落地。 */
	waitForSeed?: boolean;
}

/**
 * 拉取轮次索引。
 *
 * `staleTime: Infinity` + 显式 invalidate：轮次集合只在「有新的一轮 / 编辑 / 删除 /
 * 回复收尾」时变，由调用方在合适时机 invalidate，比每次挂载都重取更省。
 */
export function useNarratorRounds(
	narratorId: string | undefined,
	options?: UseNarratorRoundsOptions,
) {
	const enabledFlag = options?.enabled ?? true;
	const seedPage = options?.seedPage;
	const waitForSeed = options?.waitForSeed === true;
	const seedUpdatedAt = React.useMemo(() => (seedPage ? Date.now() : undefined), [seedPage]);
	const queryEnabled =
		Boolean(narratorId) && enabledFlag && (!waitForSeed || seedPage !== undefined);

	const query = useQuery({
		queryKey: narratorRoundsQueryKey(narratorId ?? ""),
		queryFn: () => narratorRoundsApi.rounds(narratorId!, { limit: ROUNDS_PAGE_SIZE }),
		enabled: queryEnabled,
		initialData: seedPage,
		initialDataUpdatedAt: seedUpdatedAt,
		staleTime: Number.POSITIVE_INFINITY,
		// 索引取不到不该把轨道变成错误态：空轮次表让轨道自己隐藏。
		retry: false,
	});

	const [olderState, setOlderState] = React.useState<OlderPages>(() => ({
		narratorId: narratorId ?? "",
		pages: [],
		loading: false,
	}));
	const older = olderState.narratorId === (narratorId ?? "") ? olderState : undefined;
	const olderPages = older?.pages;

	const combined = React.useMemo(
		() => (olderPages && olderPages.length > 0 ? combineRoundPages(olderPages, query.data) : null),
		[olderPages, query.data],
	);

	const hasMore = combined ? combined.hasMore : (query.data?.hasMore ?? false);
	const oldestSeq = combined ? combined.rounds[0]?.seq : query.data?.rounds[0]?.seq;
	const loadingOlder = older?.loading === true;
	// 每次变更（加载 / 重取）递增；晚到的旧请求按代号丢弃。
	const olderGenerationRef = React.useRef(0);
	const loadOlder = React.useCallback(() => {
		if (!narratorId || !enabledFlag || !hasMore || loadingOlder) return;
		if (typeof oldestSeq !== "number") return;
		const id = narratorId;
		const generation = ++olderGenerationRef.current;
		setOlderState((current) => ({
			narratorId: id,
			pages: current.narratorId === id ? current.pages : [],
			loading: true,
		}));
		narratorRoundsApi.rounds(id, { beforeSeq: oldestSeq, limit: ROUNDS_PAGE_SIZE }).then(
			(page) => {
				if (generation !== olderGenerationRef.current) return;
				setOlderState((current) =>
					current.narratorId === id
						? { narratorId: id, pages: [page, ...current.pages], loading: false }
						: current,
				);
			},
			() => {
				if (generation !== olderGenerationRef.current) return;
				// 取不到就停在已有的轮上；下次滚到顶再试。
				setOlderState((current) =>
					current.narratorId === id ? { ...current, loading: false } : current,
				);
			},
		);
	}, [narratorId, enabledFlag, hasMore, loadingOlder, oldestSeq]);

	// 最新一页重取了（新一轮挤动页边界 / 回滚删了轮）→ 已累积的更早页可能缺一轮或多出
	// 已删的轮。从新的最新页边界往前重取同样多的轮，整体替换；取好之前先沿用旧页。
	const newestUpdatedAt = query.dataUpdatedAt;
	const lastNewestUpdatedAtRef = React.useRef(newestUpdatedAt);
	React.useEffect(() => {
		if (lastNewestUpdatedAtRef.current === newestUpdatedAt) return;
		lastNewestUpdatedAtRef.current = newestUpdatedAt;
		const pages = olderPages;
		const newest = query.data;
		if (!narratorId || !pages || pages.length === 0 || !newest) return;
		const id = narratorId;
		const generation = ++olderGenerationRef.current;
		const boundary = newest.rounds[0]?.seq;
		if (!newest.hasMore || typeof boundary !== "number") {
			setOlderState({ narratorId: id, pages: [], loading: false });
			return;
		}
		const wanted = pages.reduce((sum, page) => sum + page.rounds.length, 0);
		setOlderState((current) =>
			current.narratorId === id ? { ...current, loading: true } : current,
		);
		void (async () => {
			const refreshed: NarratorRoundsPage[] = [];
			let beforeSeq = boundary;
			let fetched = 0;
			try {
				while (fetched < wanted) {
					const page = await narratorRoundsApi.rounds(id, { beforeSeq, limit: ROUNDS_PAGE_SIZE });
					if (generation !== olderGenerationRef.current) return;
					refreshed.unshift(page);
					fetched += page.rounds.length;
					const first = page.rounds[0]?.seq;
					if (!page.hasMore || typeof first !== "number") break;
					beforeSeq = first;
				}
			} catch {
				if (generation !== olderGenerationRef.current) return;
				// 重取失败：丢掉可能过期的旧页，滚到顶时再按需取。
				setOlderState({ narratorId: id, pages: [], loading: false });
				return;
			}
			if (generation !== olderGenerationRef.current) return;
			setOlderState({ narratorId: id, pages: refreshed, loading: false });
		})();
	}, [newestUpdatedAt, narratorId, olderPages, query.data]);

	return {
		// 引用稳定的空值：见 EMPTY_ROUNDS 的说明。只有最新一页时直接透传查询结果。
		rounds: combined ? combined.rounds : (query.data?.rounds ?? EMPTY_ROUNDS),
		/** 已取到范围内的压缩边界（seq 升序）。 */
		compactions: combined ? combined.compactions : (query.data?.compactions ?? EMPTY_COMPACTIONS),
		/** 还有更早的轮没取（轨道滚到顶时调 `loadOlder`）。 */
		hasMore,
		loadOlder,
		loadingOlder,
		refetch: query.refetch,
		isLoading: query.isLoading,
	};
}

/**
 * 把「索引里的历史轮」与「本地已加载消息里新增的轮」合并。
 *
 * 为什么需要这一层：索引是快照，用户在这之后发的新一轮还不在里面。不合并的话
 * 导航轨会一直少最后一根，直到有人手动刷新 —— 而这正是读者最常看的那一轮。
 *
 * `local` 由调用方从已加载的消息序列切出来（用 `splitRoundSegments`），只带
 * `seq` / `startedAt` 等已加载信息；同 seq 时**索引优先**（它有回复时间）。
 */
export function mergeRounds(
	indexed: readonly NarratorRound[],
	local: readonly NarratorRound[],
): NarratorRound[] {
	if (local.length === 0) return [...indexed];
	const known = new Set(indexed.map((round) => round.seq));
	const extra = local.filter((round) => !known.has(round.seq));
	if (extra.length === 0) return [...indexed];
	// 按 seq 升序合并（索引本身已是升序）。
	return [...indexed, ...extra].sort((a, b) => a.seq - b.seq);
}

/**
 * 局部更新某一轮（拿到回复时间 / token 后）。返回新数组；没这一轮则原样返回。
 *
 * 用它而不是整表 refetch：一轮收尾时只要改它自己那一行，重取整个索引会让
 * 导航轨在滚动中闪一下。
 */
export function patchRound(
	rounds: readonly NarratorRound[],
	seq: number,
	patch: Partial<Omit<NarratorRound, "seq" | "messageId">>,
): NarratorRound[] {
	let changed = false;
	const next = rounds.map((round) => {
		if (round.seq !== seq) return round;
		changed = true;
		return { ...round, ...patch };
	});
	return changed ? next : [...rounds];
}

/** 记忆化版合并：索引与本地列表引用不变时不重算（轨道是每帧都要用的）。 */
export function useMergedRounds(
	indexed: readonly NarratorRound[],
	local: readonly NarratorRound[],
): NarratorRound[] {
	return React.useMemo(() => mergeRounds(indexed, local), [indexed, local]);
}
