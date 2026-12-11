/**
 * draw.io 画布面板。
 *
 * 生命周期（顺序是有意的，每一步都依赖前一步）：
 *
 *   1. 挂载 → 探测编辑器入口（`probeEditorAssets`）。缺失就只显示指引，绝不渲染一个
 *      永远空白、还占住面板的 iframe。
 *   2. 拉 `GET …/:sid` 拿 XML 与 `localRevision`，作为唯一的写入基线。
 *   3. iframe `onLoad` 之后**等编辑器发 `init`**。不能一 `onLoad` 就发 `load`：
 *      `onLoad` 只代表文档加载完，编辑器脚本可能还没挂上消息监听。
 *   4. 收到 `init`（以及 `configure`）→ 发配置 → 发 `load`。
 *   5. `autosave` → 600ms 去抖 → `POST state { baseRevision, xml }`。
 *      200 → 更新基线与 revision；409 → **丢掉本地这份**、重载服务端 XML、顶部提示。
 *   6. WS `drawio_session_changed` → 无 pending 编辑时重载 XML 并高亮 `changedCellIds`。
 *   7. 选中变化 → 800ms 去抖 → `PATCH selection`（失败静默）。
 *
 * 关于第 6 步的高亮：**采用降级方案**（顶部提示「N 个元素已更新」）。drawio embed
 * 协议没有「按 cell id 描边」的动作，能做的只有 `select`（改变用户的选中，会和
 * 第 7 步的选中回传打架），或者往 iframe 里注入脚本（跨文档、依赖编辑器内部 API，
 * 一次编辑器升级就会静默失效）。在 iframe 上盖一层 `pointer-events: none` 的 SVG
 * 更不可行：坐标在编辑器自己的变换空间里（缩放/平移/滚动都在里面），面板无法可靠
 * 地把 cell id 映射到屏幕坐标——那会做出一个「点了没反应但看起来很确定」的假高亮。
 */

import { Alert, Box, Button, Center, Group, Loader, Stack, Text, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { DrawioSelection, DrawioSessionState } from "@shared/drawio";
import { DRAWIO_EMPTY_XML, DRAWIO_WS_SESSION_CHANGED } from "@shared/drawio";
import { IconAlertTriangle, IconExternalLink, IconInfoCircle, IconPlus } from "@tabler/icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	type DrawioRemoteChangeEvent,
	useCloseDrawioSession,
	useCreateDrawioSession,
	useDrawioSessions,
	useDrawioVersionSummaries,
	useRestoreDrawioVersion,
} from "../../../hooks/useDrawioSessions";
import { ApiError } from "../../../lib/api";
import { drawioApi } from "../../../lib/api/drawio";
import { DrawioVersionsMenu } from "./DrawioVersionsMenu";
import {
	buildEditorUrl,
	DRAWIO_I18N,
	DRAWIO_INIT_TIMEOUT_MS,
	probeEditorAssets,
} from "./drawio-embed";
import {
	buildConfigureMessage,
	buildLoadMessage,
	createDebouncer,
	DRAWIO_AUTOSAVE_DEBOUNCE_MS,
	DRAWIO_SELECTION_DEBOUNCE_MS,
	decideAfterAutosave,
	decideOnRemoteChange,
	parseEmbedMessage,
	serializeEmbedCommand,
} from "./drawio-session-sync";

export interface DrawioPanelProps {
	narratorId: string;
	/**
	 * 当前会话。`null` / 省略 → 空态（列出会话并允许新建）。
	 *
	 * 为什么由调用方给而不是面板自己选：面板在 dock 里是「已经存在的一个 tab」，
	 * 由打开它的动作（工具栏、自动打开、工具卡跳转）决定看哪一个会话。移动端抽屉
	 * 没有这个概念，所以它不传。
	 */
	sessionId?: string | null;
	/** 选中会话（空态点列表项）。 */
	onSelectSession?: (sessionId: string) => void;
	/** 面板自身的关闭动作（dock tab / drawer）。 */
	onRequestClose?: () => void;
	/** 关掉某个会话后回传，供宿主把 sessionId 置空。 */
	onSessionClosed?: (sessionId: string) => void;
	/** 由构建目标决定：远程构建下画布不可用（需要同源编辑器）。 */
	unsupportedReason?: string;
	/**
	 * 宿主是 dock tab 或移动端抽屉：面板始终可见，不需要收起/展开的外壳。
	 *
	 * 与 BrowserPanel 同名同义——两处的调用方是同一批注册面（dock 与抽屉），
	 * 用同一个词能让「这里该传什么」在两边读起来一致。
	 */
	chromeless?: boolean;
}

/** 编辑器就绪前的状态机；`ready` 之后才允许发消息。 */
type EditorPhase = "probing" | "missing" | "loading" | "ready" | "timeout";

export function DrawioPanel({
	narratorId,
	sessionId = null,
	onSelectSession,
	onRequestClose,
	onSessionClosed,
	unsupportedReason,
	chromeless = false,
}: DrawioPanelProps) {
	const { t, i18n } = useTranslation("narrator");
	const iframeRef = useRef<HTMLIFrameElement | null>(null);

	const [phase, setPhase] = useState<EditorPhase>("probing");
	const [conflictNotice, setConflictNotice] = useState(false);
	const [updateNotice, setUpdateNotice] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	/**
	 * 写入基线：只有服务端确认过的 revision 在这里。
	 * ref 而不是 state —— 去抖里的写入回调读它时必须是**最新**的值，而 state 捕获
	 * 的是那一次渲染的旧值（连续两次 autosave 会拿同一个 baseRevision 写出 409）。
	 */
	const revisionRef = useRef(0);
	/** 有已发出或未发出的编辑。远端变更在它为 true 时不得重载。 */
	const pendingRef = useRef(false);
	/** 已由本面板写入、但服务端广播还没回来的 xml：区分「自己的回声」与真正的远端改动。 */
	const inflightXmlRef = useRef<string | null>(null);

	/**
	 * 远端变更处理器的间接引用。
	 *
	 * 处理器要用 `refetchState`（hook 的返回值），而 hook 又要接收这个处理器——
	 * 直接引用是「先用后声明」，放进依赖又会因为闭包身份变化让 WS 监听反复重订阅。
	 * 用 ref 转发把两者都解开。
	 */
	const remoteChangeHandlerRef = useRef<(change: DrawioRemoteChangeEvent) => void>(() => {});

	const {
		sessions,
		sessionsLoading,
		sessionsError,
		state,
		stateLoading,
		stateError,
		refetchState,
	} = useDrawioSessions({
		narratorId,
		sessionId,
		// 通过 ref 转发：处理函数依赖 `refetchState`（hook 的返回值），直接引用会形成
		// 先声明后使用的循环，而把它放进依赖又会让 WS 监听反复重订阅。
		onRemoteChange: (change) => remoteChangeHandlerRef.current(change),
	});

	const createSession = useCreateDrawioSession(narratorId);
	const closeSession = useCloseDrawioSession(narratorId);
	const restoreVersion = useRestoreDrawioVersion(narratorId);
	const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null);
	const [versionsOpened, setVersionsOpened] = useState(false);
	const versions = useDrawioVersionSummaries(narratorId, sessionId, versionsOpened);

	/** 向同源编辑器 iframe 发送 JSON 字符串命令。 */
	const postToEditor = useCallback((command: Record<string, unknown>) => {
		const frame = iframeRef.current;
		if (!frame?.contentWindow || typeof window === "undefined") return;
		frame.contentWindow.postMessage(serializeEmbedCommand(command), window.location.origin);
	}, []);

	/** 把一份 XML 推给编辑器（编辑器已就绪时才有意义）。 */
	const pushLoad = useCallback(
		(xml: string) => {
			postToEditor(buildLoadMessage(xml));
		},
		[postToEditor],
	);

	/** 提交一次 XML 回传。 */
	const submitXml = useCallback(
		async (xml: string) => {
			if (!sessionId) return;
			pendingRef.current = true;
			inflightXmlRef.current = xml;
			setSaving(true);
			try {
				const outcome = await drawioApi.updateDrawioState(narratorId, sessionId, {
					baseRevision: revisionRef.current,
					xml,
				});
				const decision = decideAfterAutosave(outcome);
				if (decision.action === "apply-local") {
					revisionRef.current = decision.revision;
					pendingRef.current = false;
					inflightXmlRef.current = null;
					setConflictNotice(false);
					return;
				}
				// 409：放弃本地这一份。用户的手改不必保留——服务端已有更新的一份，
				// 合并两份 mxfile 会得到谁都不认识的文档。
				pendingRef.current = false;
				inflightXmlRef.current = null;
				setConflictNotice(true);
				await refetchState();
			} catch (writeError) {
				pendingRef.current = false;
				inflightXmlRef.current = null;
				if (writeError instanceof ApiError && writeError.status === 413) {
					setError(t(DRAWIO_I18N.tooLarge));
					return;
				}
				setError(writeError instanceof Error ? writeError.message : String(writeError));
			} finally {
				setSaving(false);
			}
		},
		[narratorId, sessionId, refetchState, t],
	);

	/** autosave 去抖：600ms。 */
	const autosaveDebouncer = useMemo(
		() =>
			createDebouncer<[string]>(DRAWIO_AUTOSAVE_DEBOUNCE_MS, (xml) => {
				void submitXml(xml);
			}),
		[submitXml],
	);

	/** selection 去抖：800ms，失败静默（它不参与并发校验）。 */
	const selectionDebouncer = useMemo(
		() =>
			createDebouncer<[string[]]>(DRAWIO_SELECTION_DEBOUNCE_MS, (cellIds) => {
				if (!sessionId) return;
				void drawioApi.updateDrawioSelection(narratorId, sessionId, cellIds).catch(() => {});
			}),
		[narratorId, sessionId],
	);

	// 卸载/换会话：把窗口内的最后一次编辑发出去，再丢掉去抖计时器。
	useEffect(() => {
		return () => {
			autosaveDebouncer.flush();
			autosaveDebouncer.cancel();
			selectionDebouncer.cancel();
		};
	}, [autosaveDebouncer, selectionDebouncer]);

	/** 远端变更：按 pending / revision 决定重载与提示。 */
	const handleRemoteChange = useCallback(
		(change: {
			sessionId: string;
			revision: number;
			updatedBy: string;
			changedCellIds?: string[];
		}) => {
			if (change.sessionId !== sessionId) return;
			const decision = decideOnRemoteChange({
				incoming: change,
				localRevision: revisionRef.current,
				pendingEdit: pendingRef.current,
			});
			if (decision.action === "reload") {
				// 自己那次写入的广播：本地已经是这份内容，重载只会打断光标。
				if (decision.updatedBy === "user" && inflightXmlRef.current !== null) return;
				autosaveDebouncer.cancel();
				revisionRef.current = decision.revision;
				setConflictNotice(false);
				void refetchState();
				if (decision.highlight) {
					// 降级展示：见文件头部关于描边的说明。
					setUpdateNotice(
						decision.changedCellIds.length === 1
							? t(DRAWIO_I18N.remoteUpdateNoticeOne)
							: t(DRAWIO_I18N.remoteUpdateNotice, {
									count: decision.changedCellIds.length,
								}),
					);
				}
				return;
			}
			if (decision.action === "resync") {
				// 服务端落后于本地基线：本地的 revision 不再成立，重新拉一次。
				autosaveDebouncer.cancel();
				void refetchState();
			}
		},
		[sessionId, refetchState, autosaveDebouncer, t],
	);
	remoteChangeHandlerRef.current = handleRemoteChange;

	// 服务端状态到达（或重取）→ 更新基线并把 XML 灌回编辑器。
	useEffect(() => {
		if (!state) return;
		revisionRef.current = state.revision;
		if (phase === "ready") pushLoad(state.xml);
	}, [state, phase, pushLoad]);

	// 资源探测：只在挂载时做一次。
	useEffect(() => {
		if (unsupportedReason) return;
		let cancelled = false;
		const controller = new AbortController();
		void probeEditorAssets(controller.signal).then((available) => {
			if (cancelled) return;
			setPhase(available ? "loading" : "missing");
		});
		return () => {
			cancelled = true;
			controller.abort();
		};
	}, [unsupportedReason]);

	const iframeMounted = Boolean(sessionId) && !(stateLoading && !state) && !(stateError && !state);

	// 卸载 iframe（切回空态或重进错误态）时重置编辑器就绪态，避免下次挂载时误判已就绪。
	useEffect(() => {
		if (!iframeMounted && (phase === "ready" || phase === "timeout")) {
			setPhase("loading");
		}
	}, [iframeMounted, phase]);

	// `init` 超时：仅在 iframe 实际挂载时计时，避免空态下停留 10s 被误判为资源缺失。
	useEffect(() => {
		if (phase !== "loading" || !iframeMounted) return;
		const timer = setTimeout(() => setPhase("timeout"), DRAWIO_INIT_TIMEOUT_MS);
		return () => clearTimeout(timer);
	}, [phase, iframeMounted]);

	// 入站消息：同时校验 origin 与 source，避免第三方 iframe 冒充编辑器。
	useEffect(() => {
		if (phase !== "loading" && phase !== "ready") return;
		const onMessage = (event: MessageEvent) => {
			if (typeof window !== "undefined" && event.origin !== window.location.origin) return;
			const frame = iframeRef.current;
			if (!frame || event.source !== frame.contentWindow) return;
			const message = parseEmbedMessage(event.data);
			switch (message.kind) {
				case "init":
					setPhase("ready");
					postToEditor(buildConfigureMessage());
					// `init` 之后才允许 load；此刻 state 可能还没到，下面的
					// pushLoad effect 会在它到达时补发。
					if (state) pushLoad(state.xml);
					return;
				case "configure":
					postToEditor(buildConfigureMessage());
					return;
				case "save":
				case "autosave":
					autosaveDebouncer(message.xml);
					return;
				case "event": {
					// 选中变化：drawio 用 `event: "select"` 上报 `selectedCellIds` 之类字段。
					// 字段名随编辑器版本浮动，所以宽松地取——取不到就不发，绝不猜。
					if (message.name !== "select") return;
					const ids = readSelectedIds(message.data);
					if (ids) selectionDebouncer(ids);
					return;
				}
				default:
					return;
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [phase, state, postToEditor, pushLoad, autosaveDebouncer, selectionDebouncer]);

	const handleCreate = useCallback(async () => {
		setError(null);
		try {
			const summary = await createSession.mutateAsync({});
			onSelectSession?.(summary.id);
		} catch (createError) {
			setError(createError instanceof Error ? createError.message : String(createError));
			notifications.show({
				color: "red",
				title: t(DRAWIO_I18N.createFailed),
				message: createError instanceof Error ? createError.message : String(createError),
			});
		}
	}, [createSession, onSelectSession, t]);

	const handleRestore = useCallback(
		async (versionId: string) => {
			if (!sessionId) return;
			setRestoringVersionId(versionId);
			setError(null);
			try {
				await restoreVersion.mutateAsync({ sessionId, versionId });
				await refetchState();
				notifications.show({
					color: "green",
					message: t(DRAWIO_I18N.versionsRestored),
				});
			} catch (restoreError) {
				const message = restoreError instanceof Error ? restoreError.message : String(restoreError);
				setError(message);
				notifications.show({
					color: "red",
					title: t(DRAWIO_I18N.restoreFailed),
					message,
				});
			} finally {
				setRestoringVersionId(null);
			}
		},
		[restoreVersion, refetchState, sessionId, t],
	);

	const handleCloseSession = useCallback(async () => {
		if (!sessionId) return;
		try {
			await closeSession.mutateAsync(sessionId);
			onSessionClosed?.(sessionId);
			onRequestClose?.();
		} catch (closeError) {
			notifications.show({
				color: "red",
				title: t(DRAWIO_I18N.closeFailed),
				message: closeError instanceof Error ? closeError.message : String(closeError),
			});
		}
	}, [closeSession, sessionId, onRequestClose, onSessionClosed, t]);

	const editorUrl = useMemo(() => {
		const dark =
			typeof document !== "undefined" &&
			document.documentElement.getAttribute("data-mantine-color-scheme") === "dark";
		return buildEditorUrl({ language: i18n.language, dark });
	}, [i18n.language]);

	// ── 不可用（远程构建）────────────────────────────────────────────────────
	if (unsupportedReason) {
		return (
			<Center h="100%" p="md">
				<Alert color="gray" icon={<IconInfoCircle size={16} />} title={t(DRAWIO_I18N.title)}>
					{unsupportedReason}
				</Alert>
			</Center>
		);
	}

	// ── 资源缺失 ─────────────────────────────────────────────────────────────
	if (phase === "missing" || phase === "timeout") {
		return (
			<Center h="100%" p="md">
				<Stack gap="xs" maw={460}>
					<Alert
						color="yellow"
						icon={<IconAlertTriangle size={16} />}
						title={t(DRAWIO_I18N.assetsMissingTitle)}
					>
						<Stack gap={6}>
							<Text size="sm">{t(DRAWIO_I18N.assetsMissingBody)}</Text>
							<Text size="xs" c="dimmed">
								{t(DRAWIO_I18N.assetsMissingHint)}
							</Text>
						</Stack>
					</Alert>
				</Stack>
			</Center>
		);
	}

	// ── 空态 ─────────────────────────────────────────────────────────────────
	if (!sessionId) {
		return (
			<Box style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0 }}>
				<Center style={{ flex: 1, minHeight: 0 }} p="md">
					<Stack gap="sm" align="center" maw={420}>
						<Text size="sm" fw={600}>
							{t(DRAWIO_I18N.emptyTitle)}
						</Text>
						<Text size="xs" c="dimmed" ta="center">
							{t(DRAWIO_I18N.emptyBody)}
						</Text>
						<Button
							size="xs"
							leftSection={<IconPlus size={14} />}
							loading={createSession.isPending}
							onClick={() => void handleCreate()}
						>
							{t(DRAWIO_I18N.newSession)}
						</Button>
						{sessionsError ? (
							<Text size="xs" c="red">
								{sessionsError.message}
							</Text>
						) : null}
						{sessionsLoading ? (
							<Loader size="xs" />
						) : sessions.length > 0 ? (
							<Stack gap={4} w="100%">
								{sessions.map((session) => (
									<Button
										key={session.id}
										variant="light"
										size="xs"
										fullWidth
										justify="space-between"
										onClick={() => onSelectSession?.(session.id)}
									>
										<Text size="xs" truncate>
											{session.title}
										</Text>
										<Text size="xs" c="dimmed">
											r{session.revision}
										</Text>
									</Button>
								))}
							</Stack>
						) : null}
					</Stack>
				</Center>
			</Box>
		);
	}

	// ── 加载 / 错误 ──────────────────────────────────────────────────────────
	if (stateLoading && !state) {
		return (
			<Center h="100%">
				<Loader size="sm" />
			</Center>
		);
	}
	if (stateError && !state) {
		return (
			<Center h="100%" p="md">
				<Stack gap="xs" align="center">
					<Text size="sm" c="red">
						{t(DRAWIO_I18N.loadFailed)}
					</Text>
					<Text size="xs" c="dimmed">
						{stateError.message}
					</Text>
					<Button size="xs" variant="light" onClick={() => void refetchState()}>
						{t(DRAWIO_I18N.loadFailed)}
					</Button>
				</Stack>
			</Center>
		);
	}

	return (
		<Box
			style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0 }}
			data-drawio-surface={chromeless ? "panel" : "embedded"}
		>
			{/* 工具栏：新建 / 导入提示 / 导出提示 / 版本 / 关闭 */}
			<Group
				px="xs"
				py={4}
				gap={4}
				wrap="nowrap"
				style={{ borderBottom: "1px solid var(--mantine-color-default-border)", flex: "0 0 auto" }}
			>
				<Tooltip label={t(DRAWIO_I18N.toolbarNew)}>
					<Button
						size="compact-xs"
						variant="subtle"
						leftSection={<IconPlus size={14} />}
						loading={createSession.isPending}
						onClick={() => void handleCreate()}
					>
						{t(DRAWIO_I18N.toolbarNew)}
					</Button>
				</Tooltip>
				{/* 导入与导出都走 agent 动作：面板不能自己生成 PNG（需要无头渲染），
				    也不该解析上传的文件——一句话说清入口在哪里即可。 */}
				<Tooltip label={t(DRAWIO_I18N.toolbarImportHint)} multiline w={260}>
					<Button size="compact-xs" variant="subtle" leftSection={<IconExternalLink size={14} />}>
						{t(DRAWIO_I18N.toolbarImportHint)}
					</Button>
				</Tooltip>
				<Tooltip label={t(DRAWIO_I18N.toolbarExportHint)} multiline w={260}>
					<Button size="compact-xs" variant="subtle">
						{t(DRAWIO_I18N.toolbarExportHint)}
					</Button>
				</Tooltip>
				<Box style={{ flex: 1 }} />
				{saving ? <Loader size={12} /> : null}
				<Box onMouseEnter={() => setVersionsOpened(true)}>
					<DrawioVersionsMenu
						versions={versions.versions}
						loading={versions.loading}
						error={versions.error}
						restoringVersionId={restoringVersionId}
						onRestore={(versionId) => void handleRestore(versionId)}
					/>
				</Box>
				<Tooltip label={t(DRAWIO_I18N.toolbarClose)}>
					<Button
						size="compact-xs"
						variant="subtle"
						color="red"
						loading={closeSession.isPending}
						onClick={() => void handleCloseSession()}
					>
						{t(DRAWIO_I18N.toolbarClose)}
					</Button>
				</Tooltip>
			</Group>

			{/* 冲突提示条：409 之后出现，下一次成功写入或重载会清掉。 */}
			{conflictNotice ? (
				<Alert color="orange" variant="light" py={6} radius={0}>
					<Text size="xs">{t(DRAWIO_I18N.conflictNotice)}</Text>
				</Alert>
			) : null}
			{updateNotice ? (
				<Alert
					color="blue"
					variant="light"
					py={6}
					radius={0}
					withCloseButton
					onClose={() => setUpdateNotice(null)}
				>
					<Text size="xs">{updateNotice}</Text>
				</Alert>
			) : null}
			{error ? (
				<Alert
					color="red"
					variant="light"
					py={6}
					radius={0}
					withCloseButton
					onClose={() => setError(null)}
				>
					<Text size="xs">{error}</Text>
				</Alert>
			) : null}

			<Box style={{ flex: 1, minHeight: 0, position: "relative" }}>
				{phase === "ready" ? null : (
					<Center style={{ position: "absolute", inset: 0, zIndex: 1, pointerEvents: "none" }}>
						<Loader size="sm" />
					</Center>
				)}
				<iframe
					ref={iframeRef}
					title={t(DRAWIO_I18N.title)}
					src={editorUrl}
					style={{ width: "100%", height: "100%", border: 0, display: "block" }}
					sandbox="allow-scripts allow-same-origin allow-popups allow-forms allow-downloads"
				/>
			</Box>
		</Box>
	);
}

/**
 * 从 `select` 事件里取选中的 cell id。
 *
 * draw.io 的字段名在版本之间变过（`selectedCellIds` / `selectedCellId` /
 * `data.selected`），所以按已知形状逐个试，取不到就返回 null——宁可不发，也不要
 * 发一个编造的 id 让 agent 迷惑。
 */
function readSelectedIds(data: Record<string, unknown>): string[] | null {
	const candidates = [data.selectedCellIds, data.selectedId, data.selected];
	for (const candidate of candidates) {
		if (typeof candidate === "string") return candidate ? [candidate] : [];
		if (Array.isArray(candidate)) {
			return candidate.filter((id): id is string => typeof id === "string" && id.length > 0);
		}
	}
	return null;
}

/** 面板需要一个初始 XML 时（新建空画布）的兜底，与共享常量保持一致。 */
export const DRAWIO_DEFAULT_XML = DRAWIO_EMPTY_XML;

/** 供宿主判断某个状态是否「已存在当前会话」；`DrawioSessionState` 的窄化在这里收口。 */
export function isSameSession(
	state: DrawioSessionState | undefined,
	sessionId: string | null,
): boolean {
	return !!state && !!sessionId && state.id === sessionId;
}

/**
 * WS 事件名在面板侧的唯一引用点。
 *
 * 面板本身通过 `useDrawioSessions` 的 `onRemoteChange` 收到已经判别过的事件，
 * 这个常量导出给同一目录下的测试与宿主使用，避免各处硬编码字符串。
 */
export const DRAWIO_PANEL_WS_TYPE = DRAWIO_WS_SESSION_CHANGED;

/** 选中回传的载荷形状（与共享契约对齐，供宿主复用）。 */
export type DrawioSelectionPayload = DrawioSelection;
