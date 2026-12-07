/**
 * draw.io 画布的会话状态钩子。
 *
 * 数据面：React Query 负责 HTTP（列表 / 单会话 / 版本），WebSocket 负责「别处改了」
 * 的推送。两者都在这里收口，面板组件只读结果。
 *
 * 为什么订阅走 `narratorWSManager.addListener` 而不是 `NarratorPanel` 的 reducer：
 * 那个 reducer 承载整条时间线（消息、工具调用、状态），加三个 drawio 事件要动它的
 * 形状与全部快照比对逻辑；而这些事件只影响面板自己的状态。`addListener` 支持按
 * `types` 与 `narratorIds` 过滤，天然是这块的正确边界。
 */

import type {
	DrawioCreateSessionRequest,
	DrawioSessionState,
	DrawioSessionSummary,
	DrawioUpdatedBy,
	DrawioVersionSummary,
} from "@shared/drawio";
import {
	DRAWIO_WS_SESSION_CHANGED,
	DRAWIO_WS_SESSION_COUNT,
	DRAWIO_WS_SESSION_CREATED,
} from "@shared/drawio";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { drawioApi } from "../../../lib/api/drawio";
import { narratorWSManager } from "../../../lib/narrator-ws-manager";
import { shouldAutoOpen } from "../components/narrator/drawio/drawio-session-sync";

const DRAWIO_SESSIONS_GC_TIME_MS = 60_000;

/** 会话列表的查询键。WS 事件与写操作都失效这一族。 */
function sessionsKey(narratorId: string) {
	return ["drawio-sessions", narratorId] as const;
}

function sessionKey(narratorId: string, sessionId: string) {
	return ["drawio-session", narratorId, sessionId] as const;
}

function versionsKey(narratorId: string, sessionId: string) {
	return ["drawio-versions", narratorId, sessionId] as const;
}

/** 本 narrator 的会话摘要列表。 */
export function useDrawioSessionList(narratorId: string, enabled = true) {
	return useQuery({
		queryKey: sessionsKey(narratorId),
		queryFn: ({ signal }) => drawioApi.listDrawioSessions(narratorId, signal),
		enabled: !!narratorId && enabled,
		gcTime: DRAWIO_SESSIONS_GC_TIME_MS,
		retry: false,
	});
}

/**
 * 单会话的完整状态（含 XML）。
 *
 * `staleTime: 0` 是有意的：面板的 XML 基线必须是权威值，缓存命中会让「重载服务端
 * 版本」变成返回上一次的结果。调用方通过 `refetch` 显式刷新。
 */
export function useDrawioSessionState(narratorId: string, sessionId: string | null) {
	return useQuery({
		queryKey: sessionKey(narratorId, sessionId ?? ""),
		queryFn: ({ signal }) => drawioApi.getDrawioSession(narratorId, sessionId ?? "", signal),
		enabled: !!narratorId && !!sessionId,
		gcTime: DRAWIO_SESSIONS_GC_TIME_MS,
		staleTime: 0,
		retry: false,
	});
}

export function useDrawioVersions(narratorId: string, sessionId: string | null, enabled = true) {
	return useQuery({
		queryKey: versionsKey(narratorId, sessionId ?? ""),
		queryFn: ({ signal }) => drawioApi.listDrawioVersions(narratorId, sessionId ?? "", signal),
		enabled: !!narratorId && !!sessionId && enabled,
		gcTime: DRAWIO_SESSIONS_GC_TIME_MS,
		retry: false,
	});
}

export function useCreateDrawioSession(narratorId: string) {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (body: DrawioCreateSessionRequest = {}) =>
			drawioApi.createDrawioSession(narratorId, body),
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: sessionsKey(narratorId) });
		},
	});
}

/**
 * 恢复历史版本。
 *
 * 成功后同时失效两个键：状态（新 revision + 新 XML）与版本列表（恢复本身追加了
 * 一个新版本）。漏掉版本列表会让菜单一直少一条，直到用户手动刷新。
 */
export function useRestoreDrawioVersion(narratorId: string) {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ sessionId, versionId }: { sessionId: string; versionId: string }) =>
			drawioApi.restoreDrawioVersion(narratorId, sessionId, versionId),
		onSuccess: (_data, { sessionId }) => {
			void qc.invalidateQueries({ queryKey: sessionKey(narratorId, sessionId) });
			void qc.invalidateQueries({ queryKey: versionsKey(narratorId, sessionId) });
		},
	});
}

export function useCloseDrawioSession(narratorId: string) {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (sessionId: string) => drawioApi.closeDrawioSession(narratorId, sessionId),
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: sessionsKey(narratorId) });
		},
	});
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

/** 面板关心的三类事件，都在共享契约里冻结。 */
const DRAWIO_WS_TYPES = [
	DRAWIO_WS_SESSION_CREATED,
	DRAWIO_WS_SESSION_CHANGED,
	DRAWIO_WS_SESSION_COUNT,
];

/** 一次远端会话变更，按会话分发给订阅者。 */
export interface DrawioRemoteChangeEvent {
	narratorId: string;
	sessionId: string;
	revision: number;
	updatedBy: DrawioUpdatedBy;
	changedCellIds?: string[];
}

function readUpdatedBy(value: unknown): DrawioUpdatedBy {
	return value === "agent" || value === "user" || value === "restore" ? value : "agent";
}

function readStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const ids = value.filter((id): id is string => typeof id === "string" && id.length > 0);
	return ids.length > 0 ? ids : undefined;
}

/** `narratorWSManager` 回调拿到的原始帧 → 判别后的变更事件（不是则 null）。 */
function parseChangedFrame(data: Record<string, unknown>): DrawioRemoteChangeEvent | null {
	if (data.type !== DRAWIO_WS_SESSION_CHANGED) return null;
	const narratorId = typeof data.narratorId === "string" ? data.narratorId : "";
	const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
	const revision = typeof data.revision === "number" ? data.revision : Number.NaN;
	if (!narratorId || !sessionId || !Number.isFinite(revision)) return null;
	return {
		narratorId,
		sessionId,
		revision,
		updatedBy: readUpdatedBy(data.updatedBy),
		changedCellIds: readStringArray(data.changedCellIds),
	};
}

export interface UseDrawioSessionsOptions {
	narratorId: string;
	/** 当前面板正在看的会话；`null` 表示还没选。 */
	sessionId: string | null;
	/**
	 * 打开画布面板的方式。由调用方注入（focus dock 是 `dock.openToolPanel("drawio")`，
	 * 移动端是 drawer），因为「打开」这件事在两种宿主上不是同一个动作。
	 *
	 * 不传则关闭自动打开行为（例如独立窗口里，面板已经在显示）。
	 */
	openPanel?: () => void;
	/** 自动打开的总开关；能力检测（REMOTE_BUILD / 资源缺失）通过后由调用方置 true。 */
	autoOpenEnabled?: boolean;
	/** 一次远端变更，供面板决定是否重载与高亮。 */
	onRemoteChange?: (change: DrawioRemoteChangeEvent) => void;
	/** 会话数量变化（工具栏徽标）。 */
	onSessionCount?: (count: number) => void;
}

export interface UseDrawioSessionsResult {
	sessions: DrawioSessionSummary[];
	sessionsLoading: boolean;
	sessionsError: Error | null;
	/** 当前会话状态（可能来自缓存或未就绪）。 */
	state: DrawioSessionState | undefined;
	stateLoading: boolean;
	stateError: Error | null;
	/** 徽标用的会话数量（WS 推送优先，其次列表长度）。 */
	sessionCount: number;
	/** 强制重取当前会话（冲突重载用）。 */
	refetchState: () => Promise<unknown>;
	/** 会话被别处关闭 / 已消失时调用方据此清空选择。 */
	forgetSeenSession: (sessionId: string) => void;
}

/**
 * 面板的会话订阅 + 自动打开。
 *
 * 自动打开的一次性判据在 `shouldAutoOpen`：`seen` 集合在这里持有，重启（重新挂载）
 * 会清空——同一次页面会话内有效，刷新后允许再自动打开一次。这正是「用户关掉面板
 * 后不再弹回来」与「新会话出现时自动展示」两个要求的交点。
 */
export function useDrawioSessions(options: UseDrawioSessionsOptions): UseDrawioSessionsResult {
	const { narratorId, sessionId, openPanel, autoOpenEnabled = false } = options;
	const qc = useQueryClient();
	const list = useDrawioSessionList(narratorId, !!narratorId);
	const current = useDrawioSessionState(narratorId, sessionId);

	/** 已经自动打开过的 sessionId。ref 而非 state：它只参与判据，不参与渲染。 */
	const seenSessions = useRef<Set<string>>(new Set());
	/** WS 推送的数量覆盖列表长度（推送比列表重取快，且列表可能还没加载）。 */
	const [wsCount, setWsCount] = useState<number | null>(null);

	const openPanelRef = useRef(openPanel);
	openPanelRef.current = openPanel;
	const onRemoteChangeRef = useRef(options.onRemoteChange);
	onRemoteChangeRef.current = options.onRemoteChange;
	const onSessionCountRef = useRef(options.onSessionCount);
	onSessionCountRef.current = options.onSessionCount;

	const invalidateList = useCallback(() => {
		void qc.invalidateQueries({ queryKey: sessionsKey(narratorId) });
	}, [qc, narratorId]);

	useEffect(() => {
		if (!narratorId) return;
		const handle = narratorWSManager.addListener(
			{ narratorIds: [narratorId], types: DRAWIO_WS_TYPES },
			(data) => {
				if (data.type === DRAWIO_WS_SESSION_CREATED) {
					const createdSessionId = typeof data.sessionId === "string" ? data.sessionId : "";
					// 列表先刷新：即使不自动打开，会话列表也要出现新条目。
					invalidateList();
					if (
						autoOpenEnabled &&
						createdSessionId &&
						openPanelRef.current &&
						shouldAutoOpen(seenSessions.current, createdSessionId)
					) {
						seenSessions.current.add(createdSessionId);
						openPanelRef.current();
					}
					return;
				}
				if (data.type === DRAWIO_WS_SESSION_COUNT) {
					const count = typeof data.count === "number" ? data.count : null;
					if (count !== null) {
						setWsCount(count);
						onSessionCountRef.current?.(count);
					}
					return;
				}
				const change = parseChangedFrame(data);
				if (!change) return;
				// 会话内容变了：状态与列表的时间戳都过期。
				void qc.invalidateQueries({ queryKey: sessionsKey(narratorId) });
				onRemoteChangeRef.current?.(change);
			},
		);
		return () => narratorWSManager.removeListener(handle);
	}, [narratorId, autoOpenEnabled, invalidateList, qc]);

	/** 会话出现在列表里时也记一笔：否则列表先到、WS 后到时会被再打开一次。 */
	useEffect(() => {
		for (const session of list.data ?? []) seenSessions.current.add(session.id);
	}, [list.data]);

	const forgetSeenSession = useCallback((id: string) => {
		seenSessions.current.delete(id);
	}, []);

	const refetchState = useCallback(
		() =>
			sessionId
				? qc.invalidateQueries({ queryKey: sessionKey(narratorId, sessionId) })
				: Promise.resolve(),
		[qc, narratorId, sessionId],
	);

	const sessionCount = wsCount ?? list.data?.length ?? 0;

	return useMemo(
		() => ({
			sessions: list.data ?? [],
			sessionsLoading: list.isPending,
			sessionsError: (list.error as Error | null) ?? null,
			state: current.data,
			stateLoading: current.isPending,
			stateError: (current.error as Error | null) ?? null,
			sessionCount,
			refetchState,
			forgetSeenSession,
		}),
		[
			list.data,
			list.isPending,
			list.error,
			current.data,
			current.isPending,
			current.error,
			sessionCount,
			refetchState,
			forgetSeenSession,
		],
	);
}

/** 版本列表（菜单展开时才请求）。 */
export function useDrawioVersionSummaries(
	narratorId: string,
	sessionId: string | null,
	enabled: boolean,
): { versions: DrawioVersionSummary[]; loading: boolean; error: Error | null } {
	const query = useDrawioVersions(narratorId, sessionId, enabled);
	return {
		versions: query.data?.versions ?? [],
		loading: query.isPending && enabled,
		error: (query.error as Error | null) ?? null,
	};
}
