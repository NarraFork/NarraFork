/**
 * Dockview panel adapters for the unified narrator surface.
 *
 * Each adapter maps a dockview panel (`params.panelType`) to an existing
 * NarraFork component:
 *   - chat     → NarratorPanel (primary)
 *   - terminal → NarratorTerminal (with a header bar)
 *   - details  → NarratorDetailsPanel (inline) — props from dock context
 *   - spec     → SpecPanel
 *   - git      → GitPanel (resolves the narrator workspace)
 *   - browser  → BrowserPanel — session info from dock context
 *
 * Tool panels take their cross-panel state from NarratorDockContext (published
 * by the chat panel), so they can live as dockview siblings of chat.
 */

import {
	ActionIcon,
	Badge,
	Box,
	Button,
	Center,
	Group,
	Loader,
	Stack,
	Text,
	Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { FileReferenceEditorSelection, FileTarget } from "@shared/file-reference";
import {
	IconChartDots,
	IconFileText,
	IconFlask,
	IconFolder,
	IconGitBranch,
	IconHierarchy,
	IconInfoCircle,
	IconMessages,
	IconNotebook,
	IconRobot,
	IconSearch,
	IconSitemap,
	IconTerminal2,
	IconTextSize,
	IconTimeline,
	IconWorldWww,
	IconX,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import type { IDockviewPanelHeaderProps, IDockviewPanelProps } from "dockview-react";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useNarrator } from "../../../hooks/useNarrator";
import { addSubagentRecentTab, shouldAddSubagentRecentTab } from "../../../hooks/useRecentTabs";
import { useNarratorCurrentTask } from "../../../hooks/useTaskBoard";
import { useUserPreferences } from "../../../hooks/useUserPreferences";
import { NARRATOR_STATUS_COLORS } from "../../../lib/constants";
import { lazyWithRetry } from "../../../lib/lazy-with-retry";
import { useRecentTabsScope } from "../../../lib/recent-tabs-owner";
import type { PluginDockPanelProps } from "../../plugins/types";
import {
	teamWaitingCount,
	useTeamSession,
	useTeamSessionState,
} from "../../teams/team-session-context";
import { FileReferenceScopeProvider } from "../composer/FileReferenceScope";
import {
	FilePanelNavigationProvider,
	type FilePanelOpener,
	useFilePanelSourceOpener,
} from "../file-panel/file-panel-navigation";
import {
	DockviewNarratorPanelVisibilityProvider,
	useDockviewPanelVisible,
} from "../narrator-panel-visibility";
import { usePanelHeaderControls } from "../panels/panel-header-controls";
import {
	type FilePanelParams,
	filePanelBaseName,
	filePanelResourceId,
	type KnowledgePanelParams,
	type NarratorBoundPanelParams,
	type SubagentPanelParams,
	type TeamItemPanelParams,
	type TeamPanelParams,
} from "../panels/panel-kind";
import { usePanelCompact, usePanelGeometryReady, usePanelHeaderDrag } from "../panels/shared";
import { fitTeamAttentionHeight, fitWidePanelHeight } from "../panels/tool-placement";
import { toolEditReferenceKey } from "../tool-call/tool-edit-reference";
import type { NarratorDockPanelType } from "./dock-panel-types";
import { FocusChatSlot } from "./FocusChatHost";
import { NarratorDockContext, useNarratorDockContext } from "./NarratorDockContext";
import { OutlineDockPanel } from "./OutlineDockPanel";

const NarratorTerminal = lazy(() =>
	import("../../terminal/NarratorTerminal").then((m) => ({ default: m.NarratorTerminal })),
);
const NarratorPanel = lazyWithRetry(() =>
	import("../NarratorPanel").then((m) => ({ default: m.NarratorPanel })),
);
const NarratorDetailsPanel = lazy(() =>
	import("../details/NarratorDetailsPanel").then((m) => ({ default: m.NarratorDetailsPanel })),
);
const BackgroundTasksPanel = lazy(() =>
	import("../background/BackgroundTasksDrawer").then((m) => ({ default: m.BackgroundTasksPanel })),
);
const BrowserPanel = lazy(() =>
	import("../browser/BrowserPanel").then((m) => ({ default: m.BrowserPanel })),
);
// Deliberately lazy: the panel mounts a same-origin iframe whose editor bundle is tens of
// megabytes, so it must never join the first-screen graph.
const DrawioPanel = lazy(() =>
	import("../drawio/DrawioPanel").then((m) => ({ default: m.DrawioPanel })),
);
const SpecPanel = lazy(() => import("../spec/SpecPanel").then((m) => ({ default: m.SpecPanel })));
const AppearancePanel = lazy(() =>
	import("../AppearancePanel").then((m) => ({ default: m.AppearancePanel })),
);
const NarratorSearchPanel = lazy(() =>
	import("../NarratorSearchPanel").then((m) => ({ default: m.NarratorSearchPanel })),
);
const NarratorUserChatPanel = lazy(() =>
	import("../../chat/NarratorUserChatPanel").then((m) => ({ default: m.NarratorUserChatPanel })),
);
const GitPanel = lazy(() => import("../../git/GitPanel").then((m) => ({ default: m.GitPanel })));
const FileTreePanel = lazy(() =>
	import("../file-tree/FileTreePanel").then((m) => ({ default: m.FileTreePanel })),
);
const NarratorTimelinePanel = lazy(() =>
	import("../timeline/NarratorTimelinePanel").then((m) => ({ default: m.NarratorTimelinePanel })),
);
const CommunicationTopologyPanel = lazy(() =>
	import("../communication/CommunicationTopologyPanel").then((m) => ({
		default: m.CommunicationTopologyPanel,
	})),
);
// Both dock and drawer defer the same editor / binary-preview entry.
const FilePanelContent = lazy(() =>
	import("../file-panel/FilePanelContent").then((m) => ({ default: m.FilePanelContent })),
);
const ToolEditFileViewer = lazy(() =>
	import("../tool-call/ToolEditFileViewer").then((m) => ({ default: m.ToolEditFileViewer })),
);
const KnowledgeEntryPanelContent = lazy(() =>
	import("../knowledge/KnowledgeEntryPanelContent").then((m) => ({
		default: m.KnowledgeEntryPanelContent,
	})),
);
// A coordinator's team panels: one lazy chunk, never fetched for an ordinary session.
const loadTeamPanels = () => import("../../teams/TeamSessionPanels");
const TeamAttentionPanelContent = lazy(() =>
	loadTeamPanels().then((m) => ({ default: m.TeamAttentionPanelContent })),
);
const TeamWorkPanelContent = lazy(() =>
	loadTeamPanels().then((m) => ({ default: m.TeamWorkPanelContent })),
);
const TeamActivityPanelContent = lazy(() =>
	loadTeamPanels().then((m) => ({ default: m.TeamActivityPanelContent })),
);
const TeamItemPanelContent = lazy(() =>
	loadTeamPanels().then((m) => ({ default: m.TeamItemPanelContent })),
);
const LazyPluginDockPanel = lazy(() =>
	import("../../plugins/PluginDockPanel").then((m) => ({ default: m.PluginDockPanel })),
);
// TEMPORARY streaming harness — lazy so it is never fetched unless opened.
// Removed together with `../mock/` (see its README-REMOVAL.md).
const MockStreamPanel = lazy(() =>
	import("../mock/MockStreamPanel").then((m) => ({ default: m.MockStreamPanel })),
);

function LazyPanelBoundary({ children }: { children: React.ReactNode }) {
	return (
		<Suspense
			fallback={
				<Center h="100%">
					<Loader size="sm" />
				</Center>
			}
		>
			{children}
		</Suspense>
	);
}

function PluginDockPanel(props: PluginDockPanelProps) {
	return (
		<LazyPanelBoundary>
			<LazyPluginDockPanel {...props} />
		</LazyPanelBoundary>
	);
}

/**
 * Shared header bar for tool panels — the SINGLE title bar for a docked panel.
 * Layout: [grip icon] [title …flex…] [actions] [× close].
 *
 * Panels render chromeless (no own title bar) inside the dock; their small
 * header controls (badges, save/reload) are hoisted here via `actions` so every
 * docked panel shares one uniform header. Full toolbars (terminal tabs, spec
 * file tabs) stay as the panel's content top row, not here.
 */
export function ToolPanelHeader({
	title,
	icon,
	actions,
	onPointerDown,
	onClose,
}: {
	title: string;
	icon?: React.ReactNode;
	actions?: React.ReactNode;
	onPointerDown: (e: React.PointerEvent) => void;
	onClose: () => void;
}) {
	const controls = usePanelHeaderControls();
	return (
		<Group
			gap="xs"
			px="md"
			py="xs"
			wrap="nowrap"
			className="nf-panel-header"
			onPointerDown={(e) => {
				// Don't start a drag when the pointer lands on an interactive
				// element (e.g. the close button), so its click is not swallowed.
				const el = e.target as HTMLElement;
				if (el.closest("button, a, input, select, textarea, [role='button']")) return;
				onPointerDown(e);
			}}
			style={{
				flexShrink: 0,
				borderBottom: "1px solid var(--mantine-color-default-border)",
				cursor: "grab",
			}}
		>
			{icon ? <Box style={{ display: "flex", flexShrink: 0 }}>{icon}</Box> : null}
			<Text size="sm" fw={600} truncate style={{ flex: 1 }}>
				{title}
			</Text>
			{/* `nodrag` on the interactive parts, matching the pointerdown guard above but
			    for React Flow: when this header is a detached canvas node's dragHandle,
			    RF's drag filter is purely class-based and would otherwise start a node
			    drag from a button, since the button is a descendant of the handle. */}
			{actions ? (
				<Group className="nodrag" gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
					{actions}
				</Group>
			) : null}
			{controls?.pinAction}
			<Tooltip label="Close" withinPortal>
				<ActionIcon className="nodrag" size="sm" variant="subtle" color="gray" onClick={onClose}>
					<IconX size={16} />
				</ActionIcon>
			</Tooltip>
		</Group>
	);
}

/** Wrap tool-panel content with the shared header + a flex column layout. */
export function ToolPanelShell({
	title,
	icon,
	actions,
	props,
	subjectId,
	detachKind,
	resourceId,
	beforeDrag,
	children,
}: {
	title: string;
	icon?: React.ReactNode;
	actions?: React.ReactNode;
	// Params-agnostic on purpose: the shell only touches `api` (drag + close), and
	// secondary panels carry different param shapes (narrator-bound, file, …).
	// biome-ignore lint/suspicious/noExplicitAny: shell is params-agnostic
	props: IDockviewPanelProps<any>;
	subjectId: string;
	/**
	 * The panel's kind, stamped onto header drags so a consumer can rebuild this
	 * panel elsewhere — the story-network canvas uses it to tear the panel out into
	 * its own node. Omit for panels that must not be detached.
	 */
	detachKind?: string;
	/** Resource identity for multi-instance kinds (subagent id, file path). */
	resourceId?: string;
	/** Guard custom pointer drags before a different surface can recreate the panel. */
	beforeDrag?: () => boolean;
	children: React.ReactNode;
}) {
	const onPointerDown = usePanelHeaderDrag(
		props,
		subjectId,
		"tool",
		detachKind
			? {
					toolKind: detachKind,
					...(resourceId ? { resourceId } : {}),
					...(detachKind === "file" && props.params.largeFileConfirmed === true
						? { largeFileConfirmed: true }
						: {}),
				}
			: undefined,
	);
	const close = useCallback(() => props.api.close(), [props.api]);
	const guardedPointerDown = useCallback(
		(event: React.PointerEvent) => {
			if (beforeDrag && !beforeDrag()) return;
			onPointerDown(event);
		},
		[beforeDrag, onPointerDown],
	);
	return (
		<Box style={{ height: "100%", display: "flex", flexDirection: "column", overflow: "hidden" }}>
			<ToolPanelHeader
				title={title}
				icon={icon}
				actions={actions}
				onPointerDown={guardedPointerDown}
				onClose={close}
			/>
			<Box style={{ flex: 1, minHeight: 0, overflow: "auto" }}>{children}</Box>
		</Box>
	);
}

// ── Chat (primary) ──
function ChatDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const dock = useNarratorDockContext();
	// Identity ALWAYS comes from the live page context, never serialized params.
	const narratorId = dock?.narratorId ?? (props.params as { narratorId?: string }).narratorId ?? "";
	const { ref: compactRef, compact } = usePanelCompact();
	const { ref, geometryReady } = usePanelGeometryReady(compactRef);
	const onHeaderPointerDown = usePanelHeaderDrag(props, narratorId);
	const { data: narratorData } = useNarrator(narratorId);
	// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON entity
	const narratorTitle = (narratorData as any)?.title as string | undefined;

	useLayoutEffect(() => {
		const title = narratorTitle?.trim();
		if (title && title !== props.api.title) props.api.setTitle(title);
	}, [narratorTitle, props.api]);

	return (
		<Box ref={ref} style={{ height: "100%", overflow: "hidden" }}>
			<FocusChatSlot compact={compact} onHeaderPointerDown={onHeaderPointerDown}>
				{geometryReady && (
					<LazyPanelBoundary>
						<NarratorPanel
							key={narratorId}
							narratorId={narratorId}
							compact={compact}
							onHeaderPointerDown={onHeaderPointerDown}
							onViewSubagentSession={dock?.openSubagentPanel}
							highlightMessageId={dock?.highlightMessageId}
							onBack={dock?.onBack ?? undefined}
							onMinimize={dock?.onMinimize ?? undefined}
						/>
					</LazyPanelBoundary>
				)}
			</FocusChatSlot>
		</Box>
	);
}

export interface SubagentSessionPanelContentProps {
	subagentNarratorId: string;
	compact: boolean;
	onClose: () => void;
	/** Window hosts navigate without closing their OS window. Recents remain shared. */
	onOpenStandalonePage?: (narratorId: string) => void;
	onHeaderPointerDown?: (event: React.PointerEvent) => void;
	onViewSubagentSession?: (narratorId: string, messageId?: string) => void;
	onTitleChange?: (title: string) => void;
	/** Host navigation only; the child must not inherit parent state publishers. */
	onOpenFilePanel?: FilePanelOpener;
	/**
	 * Scroll to and flash this message on mount — set when the panel was opened from
	 * a row that points at one specific thing this child said.
	 *
	 * Paired with `highlightRequestId` so a repeat click on an already-open panel
	 * jumps again without remounting the session or discarding its loaded history.
	 */
	highlightMessageId?: string;
	highlightRequestId?: string;
}

/** Full child-narrator session rendered inside a secondary dock panel. */
export function SubagentSessionPanelContent({
	subagentNarratorId,
	compact,
	onClose,
	onOpenStandalonePage,
	onHeaderPointerDown,
	onViewSubagentSession,
	onTitleChange,
	onOpenFilePanel,
	highlightMessageId,
	highlightRequestId,
}: SubagentSessionPanelContentProps) {
	const navigate = useNavigate();
	const { data: narrator } = useNarrator(subagentNarratorId);
	const recentTabsScope = useRecentTabsScope();
	const { data: userPrefs, isLoading: userPrefsLoading } = useUserPreferences();
	// biome-ignore lint/suspicious/noExplicitAny: dynamic narrator entity
	const narratorData = narrator as any;
	const title = (narratorData?.title as string | undefined)?.trim() || "Subagent";
	const traits = Array.isArray(narratorData?.traits) ? (narratorData.traits as string[]) : [];

	useLayoutEffect(() => {
		onTitleChange?.(title);
	}, [onTitleChange, title]);

	const openStandalone = useCallback(() => {
		if (
			shouldAddSubagentRecentTab({
				isLoading: userPrefsLoading,
				addSubagentToRecentTabs: userPrefs?.addSubagentToRecentTabs,
			})
		) {
			addSubagentRecentTab(
				{
					id: subagentNarratorId,
					parentNarratorId: narratorData?.parentNarratorId,
					title,
					cwd: narratorData?.cwd,
					status: narratorData?.status,
					isScheduled: traits.includes("scheduled"),
				},
				recentTabsScope,
			);
		}
		if (onOpenStandalonePage) {
			onOpenStandalonePage(subagentNarratorId);
			return;
		}
		onClose();
		navigate({
			to: "/narrators/$narratorId",
			params: { narratorId: subagentNarratorId },
		});
	}, [
		navigate,
		narratorData,
		onClose,
		onOpenStandalonePage,
		recentTabsScope,
		subagentNarratorId,
		title,
		traits,
		userPrefs?.addSubagentToRecentTabs,
		userPrefsLoading,
	]);

	return (
		<NarratorDockContext.Provider value={null}>
			<FilePanelNavigationProvider value={onOpenFilePanel}>
				<LazyPanelBoundary>
					<NarratorPanel
						key={subagentNarratorId}
						highlightRequestId={highlightRequestId}
						narratorId={subagentNarratorId}
						narrator={narrator}
						compact={compact}
						onClose={onClose}
						onHeaderPointerDown={onHeaderPointerDown}
						onOpenStandalonePage={openStandalone}
						onViewSubagentSession={onViewSubagentSession}
						highlightMessageId={highlightMessageId}
					/>
				</LazyPanelBoundary>
			</FilePanelNavigationProvider>
		</NarratorDockContext.Provider>
	);
}

/**
 * Exported so a detached canvas node can reuse this adapter verbatim. Rendering
 * `SubagentSessionPanelContent` directly there would silently drop the header
 * drag wiring below (`onHeaderPointerDown` is optional on that component), leaving
 * a detached subagent panel with no way to be moved or dragged back into a dock.
 */
export function SubagentDockPanel(props: IDockviewPanelProps<SubagentPanelParams>) {
	const hostDock = useNarratorDockContext();
	const openFilePanel = useFilePanelSourceOpener(
		hostDock?.openFilePanel,
		props.api.id,
		props.params.subagentNarratorId,
	);
	const { ref, compact } = usePanelCompact();
	const close = useCallback(() => props.api.close(), [props.api]);
	const onHeaderPointerDown = usePanelHeaderDrag(props, props.params.subagentNarratorId, "tool", {
		toolKind: "subagent",
		// Multi-instance: the child narrator is this panel's resource identity.
		resourceId: props.params.subagentNarratorId,
	});
	const handleTitleChange = useCallback(
		(title: string) => {
			if (title !== props.api.title) props.api.setTitle(title);
		},
		[props.api],
	);

	return (
		<Box ref={ref} style={{ height: "100%", overflow: "hidden" }}>
			<SubagentSessionPanelContent
				subagentNarratorId={props.params.subagentNarratorId}
				compact={compact}
				onClose={close}
				onHeaderPointerDown={onHeaderPointerDown}
				onViewSubagentSession={hostDock?.openSubagentPanel}
				onOpenFilePanel={openFilePanel}
				onTitleChange={handleTitleChange}
				highlightMessageId={props.params.highlightMessageId}
				highlightRequestId={props.params.highlightRequestId}
			/>
		</Box>
	);
}

// ── Terminal ──
export function TerminalDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const visible = useDockviewPanelVisible(props.api);
	const { t } = useTranslation("terminal");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;
	const close = useCallback(() => props.api.close(), [props.api]);

	// Sync Dockview tab title with localization
	useLayoutEffect(() => {
		const title = t("terminal");
		if (title && title !== props.api.title) {
			props.api.setTitle(title);
		}
	}, [t, props.api]);

	const sendToChat = useCallback((text: string) => dock?.appendChatInput(text), [dock]);

	return (
		<ToolPanelShell
			title={t("terminal")}
			icon={<IconTerminal2 size={16} color="var(--mantine-color-dimmed)" />}
			props={props}
			subjectId="__terminal__"
			detachKind="terminal"
		>
			<Suspense
				fallback={
					<Center h="100%">
						<Loader size="sm" />
					</Center>
				}
			>
				<NarratorTerminal
					narratorId={narratorId}
					visible={visible}
					onSendToChat={sendToChat}
					onExit={close}
				/>
			</Suspense>
		</ToolPanelShell>
	);
}

// ── Details ──
export function DetailsDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	const detailsProps = dock?.detailsProps;
	const close = useCallback(() => props.api.close(), [props.api]);
	const title = t("details.title");
	const icon = <IconInfoCircle size={16} color="var(--mantine-color-dimmed)" />;

	// Sync Dockview tab title with localization
	useLayoutEffect(() => {
		const titleValue = t("details.title");
		if (titleValue && titleValue !== props.api.title) {
			props.api.setTitle(titleValue);
		}
	}, [t, props.api]);

	// Status badge is a small control → hoisted into the shell header. The
	// narrator comes from the published details props (same source the panel uses).
	// biome-ignore lint/suspicious/noExplicitAny: dynamic narrator entity
	const status = (detailsProps?.narrator as any)?.status as string | undefined;
	const statusLabel = status
		? ((): string => {
				const key = `status_${status}`;
				const translated = t(key);
				return translated === key ? status : translated;
			})()
		: null;
	const actions = statusLabel ? (
		<Badge size="xs" color={NARRATOR_STATUS_COLORS[status ?? ""] ?? "gray"} variant="light">
			{statusLabel}
		</Badge>
	) : undefined;

	if (!detailsProps) {
		return (
			<ToolPanelShell title={title} icon={icon} props={props} subjectId="__details__">
				<Center h="100%">
					<Loader size="sm" />
				</Center>
			</ToolPanelShell>
		);
	}
	return (
		<ToolPanelShell
			title={title}
			icon={icon}
			actions={actions}
			props={props}
			subjectId="__details__"
		>
			<LazyPanelBoundary>
				<NarratorDetailsPanel
					{...detailsProps}
					opened
					onClose={close}
					displayMode="inline"
					chromeless
				/>
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── Spec ──
export function SpecDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");
	const { t: tOutline } = useTranslation("outline");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;
	const close = useCallback(() => props.api.close(), [props.api]);
	// Panels stay mounted while another tab is shown (`defaultRenderer="always"`): the task board
	// must know, so what it marks as seen was really on screen (outline P2 PR 9b).
	const visible = useDockviewPanelVisible(props.api);
	// A session whose tasks live in the outline shows its task board here (outline P2 PR 5).
	const backend = useNarratorCurrentTask(narratorId).data?.backend;
	const panelTitle = backend === "outline" ? tOutline("board.title") : t("spec.title");

	// Sync Dockview tab title with localization
	useLayoutEffect(() => {
		if (panelTitle && panelTitle !== props.api.title) {
			props.api.setTitle(panelTitle);
		}
	}, [panelTitle, props.api]);

	return (
		<ToolPanelShell
			title={panelTitle}
			icon={<IconNotebook size={16} color="var(--mantine-color-indigo-4)" />}
			props={props}
			subjectId="__spec__"
			detachKind="spec"
		>
			<LazyPanelBoundary>
				<SpecPanel narratorId={narratorId} onClose={close} chromeless visible={visible} />
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── Git ──
export function GitDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("git");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;
	const icon = <IconGitBranch size={16} color="var(--mantine-color-dimmed)" />;

	// Sync Dockview tab title with localization
	useLayoutEffect(() => {
		const title = t("panel.title");
		if (title && title !== props.api.title) {
			props.api.setTitle(title);
		}
	}, [t, props.api]);

	if (!narratorId) {
		return (
			<ToolPanelShell
				title={t("panel.title")}
				icon={icon}
				props={props}
				subjectId="__git__"
				detachKind="git"
			>
				<Center h="100%">
					<Text size="sm" c="dimmed">
						{t("workspace.error")}
					</Text>
				</Center>
			</ToolPanelShell>
		);
	}
	return (
		<ToolPanelShell
			title={t("panel.title")}
			icon={icon}
			props={props}
			subjectId="__git__"
			detachKind="git"
		>
			<LazyPanelBoundary>
				<GitPanel narratorId={narratorId} />
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── Browser ──
export function BrowserDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;

	// Sync Dockview tab title with localization
	useLayoutEffect(() => {
		const title = t("browser.title");
		if (title && title !== props.api.title) {
			props.api.setTitle(title);
		}
	}, [t, props.api]);

	// Session count is a small control → hoisted into the shell header.
	const count = dock?.browserInfo.sessionCount ?? 0;
	const actions =
		count > 0 ? (
			<Badge size="xs" variant="light" color="teal" circle>
				{count}
			</Badge>
		) : undefined;
	return (
		<ToolPanelShell
			title={t("browser.title")}
			icon={<IconWorldWww size={16} color="var(--mantine-color-teal-5)" />}
			actions={actions}
			props={props}
			subjectId="__browser__"
			detachKind="browser"
		>
			<LazyPanelBoundary>
				<BrowserPanel
					narratorId={narratorId}
					sessionCount={dock?.browserInfo.sessionCount}
					visualChange={dock?.browserInfo.visualChange}
					chromeless
				/>
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

export function DrawioDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;

	useLayoutEffect(() => {
		const title = t("drawio.title");
		if (title && title !== props.api.title) {
			props.api.setTitle(title);
		}
	}, [t, props.api]);

	// The canvas a panel shows is per-panel, not global: two tabs may sit on two
	// different diagrams, so the subject id comes from this panel's own params.
	const [sessionId, setSessionId] = useState<string | null>(props.params.drawioSessionId ?? null);
	useEffect(() => {
		setSessionId(props.params.drawioSessionId ?? null);
	}, [props.params.drawioSessionId]);

	const handleSelectSession = useCallback(
		(nextSessionId: string) => {
			setSessionId(nextSessionId);
			props.api.updateParameters({ drawioSessionId: nextSessionId });
		},
		[props.api],
	);

	const handleSessionClosed = useCallback(
		(closedId: string) => {
			setSessionId((current) => {
				if (current !== closedId) return current;
				props.api.updateParameters({ drawioSessionId: undefined });
				return null;
			});
		},
		[props.api],
	);

	return (
		<ToolPanelShell
			title={t("drawio.title")}
			icon={<IconChartDots size={16} color="var(--mantine-color-grape-5)" />}
			props={props}
			subjectId={sessionId ?? "__drawio__"}
			detachKind="drawio"
		>
			<LazyPanelBoundary>
				<DrawioPanel
					narratorId={narratorId}
					sessionId={sessionId}
					onSelectSession={handleSelectSession}
					onSessionClosed={handleSessionClosed}
					chromeless
				/>
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── Background tasks ──
export function TasksDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;
	const icon = <IconRobot size={16} color="var(--mantine-color-dimmed)" />;

	// Sync Dockview tab title with localization
	useLayoutEffect(() => {
		const title = t("backgroundTasks.title");
		if (title && title !== props.api.title) {
			props.api.setTitle(title);
		}
	}, [t, props.api]);

	return (
		<ToolPanelShell
			title={t("backgroundTasks.title")}
			icon={icon}
			props={props}
			subjectId="__tasks__"
			detachKind="tasks"
		>
			<LazyPanelBoundary>
				<BackgroundTasksPanel narratorId={narratorId} chromeless />
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── Search ──
export function SearchDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;

	// Sync Dockview tab title with localization
	useLayoutEffect(() => {
		const title = t("search.title");
		if (title && title !== props.api.title) {
			props.api.setTitle(title);
		}
	}, [t, props.api]);

	return (
		<ToolPanelShell
			title={t("search.title")}
			icon={<IconSearch size={16} color="var(--mantine-color-dimmed)" />}
			props={props}
			subjectId="__search__"
			detachKind="search"
		>
			<LazyPanelBoundary>
				<NarratorSearchPanel narratorId={narratorId} />
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── User chat (human discussion room beside this narrator) ──
export function UserChatDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("chat");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;

	useLayoutEffect(() => {
		const title = t("panelTitle");
		if (title && title !== props.api.title) props.api.setTitle(title);
	}, [t, props.api]);

	return (
		<ToolPanelShell
			title={t("panelTitle")}
			icon={<IconMessages size={16} color="var(--mantine-color-blue-4)" />}
			props={props}
			subjectId="__userchat__"
			detachKind="userchat"
		>
			<DockviewNarratorPanelVisibilityProvider api={props.api}>
				<LazyPanelBoundary>
					<NarratorUserChatPanel narratorId={narratorId} />
				</LazyPanelBoundary>
			</DockviewNarratorPanelVisibilityProvider>
		</ToolPanelShell>
	);
}

// ── Communication (the current domain and its explicit neighbours) ──
export function CommunicationDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	const narratorId = dock?.narratorId ?? props.params.narratorId;
	// A coordinator's own session shows its whole team (team scope).
	const teamSession = useTeamSession();
	const team = teamSession?.teamId === narratorId ? teamSession : null;
	const navigate = useNavigate();
	const openNarrator = useCallback(
		(id: string) => void navigate({ to: "/narrators/$narratorId", params: { narratorId: id } }),
		[navigate],
	);

	useLayoutEffect(() => {
		const title = t("communicationTitle");
		if (title && title !== props.api.title) props.api.setTitle(title);
	}, [t, props.api]);

	return (
		<ToolPanelShell
			title={t("communicationTitle")}
			icon={<IconSitemap size={16} color="var(--mantine-color-dimmed)" />}
			props={props}
			subjectId="__communication__"
		>
			<LazyPanelBoundary>
				<DockviewNarratorPanelVisibilityProvider api={props.api}>
					<CommunicationTopologyPanel
						key={team ? `team:${team.projectId}:${team.teamId}` : narratorId}
						scope={
							team
								? { kind: "team", projectId: team.projectId, teamId: team.teamId }
								: { kind: "narrator", narratorId }
						}
						onOpenNarrator={team ? dock?.openSubagentPanel : openNarrator}
					/>
				</DockviewNarratorPanelVisibilityProvider>
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── Appearance (live transcript typography) ──
export function AppearanceDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");

	useLayoutEffect(() => {
		const title = t("appearance.title");
		if (title && title !== props.api.title) props.api.setTitle(title);
	}, [t, props.api]);

	return (
		<ToolPanelShell
			title={t("appearance.title")}
			icon={<IconTextSize size={16} color="var(--mantine-color-dimmed)" />}
			props={props}
			subjectId="__appearance__"
			detachKind="appearance"
		>
			<LazyPanelBoundary>
				<AppearancePanel />
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── Timeline (per-turn lanes of this agent and its subagents) ──
export function TimelineDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;

	useLayoutEffect(() => {
		const title = t("timeline.title");
		if (title && title !== props.api.title) props.api.setTitle(title);
	}, [t, props.api]);

	// The group is sized to its content (one lane needs far less than five) until the
	// reader drags the divider; from then on their height is kept.
	const fitRef = useRef<{ applied: number | null; userSized: boolean }>({
		applied: null,
		userSized: false,
	});
	useEffect(() => {
		// Compare group to group height: the event reports the panel body, which excludes
		// the tab strip that the fitted size includes. A whole-dock resize also moves the
		// group, so only a change while the dock itself kept its height counts as a drag.
		let dockHeight = props.containerApi.height;
		const disposable = props.api.onDidDimensionsChange(() => {
			const fit = fitRef.current;
			const dockNow = props.containerApi.height;
			const dockResized = Math.abs(dockNow - dockHeight) > 1;
			dockHeight = dockNow;
			if (dockResized || fit.applied === null) return;
			if (Math.abs(props.api.group.height - fit.applied) > 4) fit.userSized = true;
		});
		return () => disposable.dispose();
	}, [props.api, props.containerApi]);
	const bodyRef = useRef<HTMLDivElement>(null);
	const fitToContent = useCallback(
		(contentHeight: number) => {
			const fit = fitRef.current;
			// Only a group stacked in the dock's vertical split can be resized this way.
			if (fit.userSized || props.api.location.type !== "grid") return;
			const body = bodyRef.current;
			if (!body) return;
			const groupHeight = props.api.group.height;
			// Everything in the group that is not the scrollable body: tab strip + panel header.
			const chrome = Math.max(0, groupHeight - body.getBoundingClientRect().height);
			const target = fitWidePanelHeight(contentHeight, chrome, props.containerApi.height);
			if (Math.abs(target - groupHeight) <= 4) {
				fit.applied = target;
				return;
			}
			fit.applied = target;
			props.api.group.api.setSize({ height: target });
		},
		[props.api, props.containerApi],
	);

	return (
		<ToolPanelShell
			title={t("timeline.title")}
			icon={<IconTimeline size={16} color="var(--mantine-color-cyan-5)" />}
			props={props}
			subjectId="__timeline__"
			detachKind="timeline"
		>
			<Box ref={bodyRef} style={{ height: "100%" }}>
				<LazyPanelBoundary>
					<NarratorTimelinePanel narratorId={narratorId} onContentHeight={fitToContent} />
				</LazyPanelBoundary>
			</Box>
		</ToolPanelShell>
	);
}

// ── Mock stream harness (TEMPORARY, see ../mock/README-REMOVAL.md) ──
export function MockDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;

	// Title is hard-coded (not i18n) like the rest of this debug surface.
	useLayoutEffect(() => {
		if (props.api.title !== "Mock stream") props.api.setTitle("Mock stream");
	}, [props.api]);

	return (
		<ToolPanelShell
			title="Mock stream"
			icon={<IconFlask size={16} color="var(--mantine-color-dimmed)" />}
			props={props}
			subjectId="__mock__"
		>
			<LazyPanelBoundary>
				<MockStreamPanel narratorId={narratorId} />
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

/**
 * Dockview exposes no cancellable panel-removal event: onWillMutateLayout is
 * notification-only. Its tabs, keyboard close and our surfaces use api.close().
 * Guard that shared entry point and restore it when the panel unmounts.
 *
 * Native dragstart capture is also required: onWillDrag* depends on Dockview's
 * optional advanced DnD service. Cancel BEFORE Dockview installs transfer data
 * and iframe shields (a canceled native drag does not emit dragend to clean up).
 * Block at drag START, not at close after the destination already recreated it.
 */
export function bindFilePanelExitGuard(
	{ api, containerApi }: Pick<IDockviewPanelProps<FilePanelParams>, "api" | "containerApi">,
	canExit: () => boolean,
): () => void {
	const originalClose = api.close;
	const guardedClose = () => {
		if (canExit()) originalClose.call(api);
	};
	api.close = guardedClose;
	const cancel = (event: Event) => {
		if (event.defaultPrevented || canExit()) return;
		event.preventDefault();
		event.stopImmediatePropagation();
	};
	const panelDrag = containerApi.onWillDragPanel((event) => {
		if (event.panel.id === api.id) cancel(event.nativeEvent);
	});
	const groupDrag = containerApi.onWillDragGroup((event) => {
		if (event.group.id === api.group.id) cancel(event.nativeEvent);
	});
	const doc = api.getWindow().document;
	const nativeDrag = (event: DragEvent) => {
		const target = event.target as Element | null;
		if (!target?.closest) return;
		const tab = target.closest(".dv-tab");
		if (tab) {
			const ownTab = containerApi.getPanel(api.id)?.view.tab.element;
			if (ownTab && tab.contains(ownTab)) cancel(event);
			return;
		}
		// Empty header space / tab-group grips can move the entire group. Query
		// this group's actual header so another surface's tabs remain draggable.
		const header = api.group.element.querySelector(".dv-tabs-and-actions-container");
		if (header?.contains(target)) cancel(event);
	};
	doc.addEventListener("dragstart", nativeDrag, true);
	return () => {
		if (api.close === guardedClose) api.close = originalClose;
		panelDrag.dispose();
		groupDrag.dispose();
		doc.removeEventListener("dragstart", nativeDrag, true);
	};
}

// Each mounted panel keeps its own last publication as its ownership token.
// Metadata refreshes and cleanup may only replace that token, never another panel's.
export function useFilePanelSelectionPublisher() {
	const dock = useNarratorDockContext();
	const dockRef = useRef(dock);
	dockRef.current = dock;
	const narratorId = dock?.narratorId;
	const publishedSelectionRef = useRef<FileReferenceEditorSelection | null>(null);
	return useCallback(
		(next: FileReferenceEditorSelection | null, takeOwnership = false) => {
			const current = dockRef.current;
			if (current?.narratorId !== narratorId) return;
			if (
				(next && takeOwnership) ||
				current?.fileReferenceSelection === publishedSelectionRef.current
			) {
				publishedSelectionRef.current = next;
				current?.setFileReferenceSelection?.(next);
			}
		},
		[narratorId],
	);
}

// ── File editor / binary preview (multi-instance, one panel per path) ──
export function FileDockPanel(props: IDockviewPanelProps<FilePanelParams>) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	// File identity is a RESOURCE, so the path comes from params (several file panels
	// coexist). Host identity is different: on a focus surface the live context is the
	// source of truth, while workspace/detached surfaces carry it in params.
	const {
		filePath,
		fileName,
		deviceId = "local",
		selection,
		highlightRequestId,
		referenceOrigin,
		toolEdit,
	} = props.params;
	const hostNarratorId = dock?.narratorId ?? props.params.hostNarratorId;
	const fileNarratorId = props.params.fileNarratorId ?? toolEdit?.narratorId ?? hostNarratorId;
	const openFilePanel = dock?.openFilePanel;
	const openFileTarget = useCallback(
		(target: FileTarget) =>
			openFilePanel?.(target.path, undefined, {
				...target,
				fileNarratorId,
				referenceOrigin: true,
			}),
		[openFilePanel, fileNarratorId],
	);
	// Selections still belong to the receiving chat, not the file-operation session.
	const publishSelection = useFilePanelSelectionPublisher();
	const title = fileName?.trim() || filePanelBaseName(filePath) || t("fileViewer.title");
	const [editorDirty, setEditorDirty] = useState(false);
	const dirtyRef = useRef(false);
	const onDirtyChange = useCallback((dirty: boolean) => {
		// Synchronous ref keeps close/drag guards current before React rerenders.
		dirtyRef.current = dirty;
		setEditorDirty(dirty);
	}, []);
	const canExit = useCallback(() => {
		if (!dirtyRef.current) return true;
		notifications.show({
			color: "yellow",
			message: t("fileEditor.unsavedBlockExit"),
			autoClose: 5000,
		});
		return false;
	}, [t]);
	useLayoutEffect(
		() => bindFilePanelExitGuard({ api: props.api, containerApi: props.containerApi }, canExit),
		[props.api, props.containerApi, canExit],
	);
	const displayTitle = toolEdit ? `${title} · Edit` : editorDirty ? `${title} *` : title;

	useLayoutEffect(() => {
		if (!hostNarratorId || props.params.hostNarratorId === hostNarratorId) return;
		// Hydrate focus layouts saved before file editing recorded ownership, so the
		// editor has its workspace scope on restore and future drags retain it.
		props.api.updateParameters({ ...props.params, hostNarratorId });
	}, [hostNarratorId, props.api, props.params]);

	useLayoutEffect(() => {
		if (displayTitle !== props.api.title) props.api.setTitle(displayTitle);
	}, [displayTitle, props.api]);

	if (!filePath) {
		return (
			<ToolPanelShell
				title={t("fileViewer.title")}
				icon={<IconFileText size={16} color="var(--mantine-color-dimmed)" />}
				props={props}
				subjectId="__file__"
			>
				<Center h="100%">
					<Text size="sm" c="dimmed">
						{t("fileViewer.noFile")}
					</Text>
				</Center>
			</ToolPanelShell>
		);
	}

	return (
		<ToolPanelShell
			title={displayTitle}
			icon={<IconFileText size={16} color="var(--mantine-color-dimmed)" />}
			props={props}
			subjectId={`__file__:${filePath}`}
			detachKind="file"
			beforeDrag={canExit}
			// Multi-instance: the path is what identifies WHICH file viewer this is, so
			// a torn-out panel can be rebuilt pointing at the same file.
			resourceId={filePanelResourceId(
				filePath,
				deviceId,
				referenceOrigin,
				toolEdit,
				props.params.fileNarratorId,
			)}
		>
			<FileReferenceScopeProvider
				value={{
					narratorId: fileNarratorId,
					openFile: openFilePanel ? openFileTarget : undefined,
					addReference: dock?.addFileReference,
					setSelection: publishSelection,
				}}
			>
				<LazyPanelBoundary>
					{toolEdit ? (
						<ToolEditFileViewer
							key={toolEditReferenceKey(toolEdit)}
							reference={toolEdit}
							filePath={filePath}
							navigationRequestId={highlightRequestId}
						/>
					) : (
						<DockviewNarratorPanelVisibilityProvider api={props.api}>
							<FilePanelContent
								filePath={filePath}
								narratorId={fileNarratorId}
								deviceId={deviceId}
								referenceOrigin={referenceOrigin}
								selection={selection}
								navigationRequestId={highlightRequestId}
								onDirtyChange={onDirtyChange}
								onOpenFileTarget={openFilePanel ? openFileTarget : undefined}
								confirmed={props.params.largeFileConfirmed}
								onConfirm={() => props.api.updateParameters({ largeFileConfirmed: true })}
							/>
						</DockviewNarratorPanelVisibilityProvider>
					)}
				</LazyPanelBoundary>
			</FileReferenceScopeProvider>
		</ToolPanelShell>
	);
}

// ── File tree (singleton browser of the narrator's cwd) ──
export function FileTreeDockPanel(props: IDockviewPanelProps<NarratorBoundPanelParams>) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	// Live context is the source of truth (see ChatDockPanel note).
	const narratorId = dock?.narratorId ?? props.params.narratorId;
	const openFilePanel = dock?.openFilePanel;

	useLayoutEffect(() => {
		const title = t("fileTree.title");
		if (title && title !== props.api.title) props.api.setTitle(title);
	}, [t, props.api]);

	const handleOpenFile = useCallback(
		(absolutePath: string, fileName: string) => {
			// Routed through the dock's existing multi-instance file viewer rather than a
			// viewer of our own: re-opening the same path must focus the panel that is
			// already showing it, and that dedup lives in `openFilePanel`.
			openFilePanel?.(absolutePath, fileName, {
				sourcePanelId: props.api.id,
				fileNarratorId: narratorId,
				deviceId: "local",
			});
		},
		[openFilePanel, props.api.id, narratorId],
	);

	// The tree's row menu offers "reference in the composer" only when a composer for THIS
	// narrator is reachable. In the dock it is: the chat panel registers `addFileReference`
	// here, the same bridge the file editor's quote action uses. A tree torn into its own
	// window has no dock, so the scope stays empty and the entry is hidden rather than dead.
	const referenceScope = useMemo(
		() => ({ narratorId, addReference: dock?.addFileReference ?? undefined }),
		[dock?.addFileReference, narratorId],
	);

	return (
		<ToolPanelShell
			title={t("fileTree.title")}
			icon={<IconFolder size={16} color="var(--mantine-color-dimmed)" />}
			props={props}
			subjectId="__filetree__"
			detachKind="filetree"
		>
			<LazyPanelBoundary>
				<FileReferenceScopeProvider value={referenceScope}>
					<FileTreePanel narratorId={narratorId} onOpenFile={handleOpenFile} />
				</FileReferenceScopeProvider>
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── Knowledge entry (multi-instance, one panel per entry) ──
export function KnowledgeDockPanel(props: IDockviewPanelProps<KnowledgePanelParams>) {
	const { t } = useTranslation("knowledge");
	const { entryId, scope } = props.params;

	const close = useCallback(() => props.api.close(), [props.api]);

	useLayoutEffect(() => {
		// Title will be updated by the content component once loaded; start generic.
		const fallback = t("panel.title");
		if (!props.api.title || props.api.title === "Knowledge") props.api.setTitle(fallback);
	}, [t, props.api]);

	if (!entryId) {
		return (
			<ToolPanelShell
				title={t("panel.title")}
				icon={<IconNotebook size={16} color="var(--mantine-color-dimmed)" />}
				props={props}
				subjectId="__knowledge__"
			>
				<Center h="100%">
					<Text size="sm" c="dimmed">
						{t("panel.notFound")}
					</Text>
				</Center>
			</ToolPanelShell>
		);
	}

	return (
		<ToolPanelShell
			title={t("panel.title")}
			icon={<IconNotebook size={16} color="var(--mantine-color-dimmed)" />}
			props={props}
			subjectId={`__knowledge__:${entryId}`}
			detachKind="knowledge"
			resourceId={entryId}
		>
			<LazyPanelBoundary>
				<KnowledgeEntryPanelContent key={entryId} entryId={entryId} scope={scope} onClose={close} />
			</LazyPanelBoundary>
		</ToolPanelShell>
	);
}

// ── Team panels (a coordinator's own session page, under `TeamSessionProvider`) ──

/** Rendered outside a team (it was disbanded, or a stale layout): one line and a close button. */
function TeamPanelGone({ props }: { props: IDockviewPanelProps }) {
	const { t } = useTranslation("narrator");
	return (
		<Center h="100%" p="md">
			<Stack gap="xs" align="center">
				<Text size="sm" c="dimmed" ta="center" data-testid="team-panel-gone">
					{t("teamSession.notTeam")}
				</Text>
				<Button size="xs" variant="default" onClick={() => props.api.close()}>
					{t("teamSession.close")}
				</Button>
			</Stack>
		</Center>
	);
}

/** Keep a dockview tab's title in step with a translated, counted title. */
function useTabTitle(api: IDockviewPanelProps["api"], title: string) {
	useLayoutEffect(() => {
		if (title && title !== api.title) api.setTitle(title);
	}, [api, title]);
}

/** Open a work item or a session from a team panel: both stay on this page, in the dock. */
function useTeamPanelActions() {
	const dock = useNarratorDockContext();
	return {
		onOpenItem: useCallback(
			(itemId: string, options?: { revising?: boolean }) =>
				dock?.openTeamItemPanel?.(itemId, options),
			[dock],
		),
		onOpenSession: dock?.openSubagentPanel,
	};
}

/**
 * A team panel's frame: no title row of its own. The dock tab already names the panel (with its
 * count) and closes it, and a team panel has nothing to put in a header (it is never detached
 * to another surface), so a ToolPanelShell header would only repeat the tab. `scroll`: the
 * content scrolls in the frame (a work item scrolls its own body and keeps its bar fixed).
 */
function TeamPanelFrame({
	scroll = true,
	children,
}: {
	scroll?: boolean;
	children: React.ReactNode;
}) {
	return (
		<Box
			data-testid="team-panel-frame"
			style={{ height: "100%", display: "flex", flexDirection: "column", overflow: "hidden" }}
		>
			<Box
				data-team-panel-scroller={scroll ? "" : undefined}
				style={{ flex: 1, minHeight: 0, overflow: scroll ? "auto" : "hidden" }}
			>
				{children}
			</Box>
		</Box>
	);
}

export function TeamAttentionDockPanel(props: IDockviewPanelProps<TeamPanelParams>) {
	const { t } = useTranslation("narrator");
	const visible = useDockviewPanelVisible(props.api);
	const session = useTeamSession();
	const count = teamWaitingCount(useTeamSessionState()?.summary);
	const title = count > 0 ? t("teamSession.attentionCount", { count }) : t("teamSession.attention");
	useTabTitle(props.api, title);
	const actions = useTeamPanelActions();
	const contentRef = useRef<HTMLDivElement>(null);
	// Opened above the list: fit the group to the cards once, at most 40% of the surface.
	const { api, params } = props;
	const fit = params.fitHeight === true;
	const dock = useNarratorDockContext();
	const onSettled = useCallback(() => {
		if (!fit) return;
		requestAnimationFrame(() => {
			const content = contentRef.current;
			const scroller = content?.parentElement;
			if (!content || !scroller || !api.group) return;
			// The chrome is the tab strip: the group's height less the scrolling box.
			const chrome = api.group.height - scroller.clientHeight;
			const height = fitTeamAttentionHeight(
				content.scrollHeight,
				chrome,
				dock?.apiRef.current?.height ?? 0,
			);
			api.group.api.setSize({ height });
			api.updateParameters({ fitHeight: undefined });
		});
	}, [fit, api, dock]);
	return (
		<TeamPanelFrame>
			{session ? (
				<div ref={contentRef}>
					<LazyPanelBoundary>
						<TeamAttentionPanelContent visible={visible} onSettled={onSettled} {...actions} />
					</LazyPanelBoundary>
				</div>
			) : (
				<TeamPanelGone props={props} />
			)}
		</TeamPanelFrame>
	);
}

export function TeamWorkDockPanel(props: IDockviewPanelProps<TeamPanelParams>) {
	const { t } = useTranslation("narrator");
	const visible = useDockviewPanelVisible(props.api);
	const session = useTeamSession();
	const summary = useTeamSessionState()?.summary;
	const open = summary
		? summary.columnCounts.queued + summary.columnCounts.in_progress + summary.columnCounts.review
		: 0;
	const title = open > 0 ? t("teamSession.workCount", { count: open }) : t("teamSession.work");
	useTabTitle(props.api, title);
	const { onOpenItem } = useTeamPanelActions();
	return (
		<TeamPanelFrame>
			{session ? (
				<LazyPanelBoundary>
					<TeamWorkPanelContent visible={visible} onOpenItem={onOpenItem} />
				</LazyPanelBoundary>
			) : (
				<TeamPanelGone props={props} />
			)}
		</TeamPanelFrame>
	);
}

export function TeamActivityDockPanel(props: IDockviewPanelProps<TeamPanelParams>) {
	const { t } = useTranslation("narrator");
	const visible = useDockviewPanelVisible(props.api);
	const session = useTeamSession();
	useTabTitle(props.api, t("teamSession.activity"));
	return (
		<TeamPanelFrame>
			{session ? (
				<LazyPanelBoundary>
					<TeamActivityPanelContent visible={visible} />
				</LazyPanelBoundary>
			) : (
				<TeamPanelGone props={props} />
			)}
		</TeamPanelFrame>
	);
}

export function TeamItemDockPanel(props: IDockviewPanelProps<TeamItemPanelParams>) {
	const { t } = useTranslation("narrator");
	const visible = useDockviewPanelVisible(props.api);
	const session = useTeamSession();
	const { itemId, revising, revisingRequestId } = props.params;
	const [title, setTitle] = useState("");
	useTabTitle(props.api, title || t("teamSession.item"));
	const actions = useTeamPanelActions();
	return (
		<TeamPanelFrame scroll={false}>
			{session && itemId ? (
				<LazyPanelBoundary>
					<TeamItemPanelContent
						key={itemId}
						itemId={itemId}
						revising={revising}
						revisingRequestId={revisingRequestId}
						visible={visible}
						onTitleChange={setTitle}
						{...actions}
					/>
				</LazyPanelBoundary>
			) : (
				<TeamPanelGone props={props} />
			)}
		</TeamPanelFrame>
	);
}

/** Component registry passed to <DockviewSurface components={...} />. */
export const narratorDockComponents: Record<
	NarratorDockPanelType,
	// biome-ignore lint/suspicious/noExplicitAny: dockview panel registry is heterogeneous
	React.FunctionComponent<IDockviewPanelProps<any>>
> = {
	chat: ChatDockPanel,
	terminal: TerminalDockPanel,
	details: DetailsDockPanel,
	spec: SpecDockPanel,
	git: GitDockPanel,
	browser: BrowserDockPanel,
	drawio: DrawioDockPanel,
	tasks: TasksDockPanel,
	search: SearchDockPanel,
	userchat: UserChatDockPanel,
	appearance: AppearanceDockPanel,
	timeline: TimelineDockPanel,
	communication: CommunicationDockPanel,
	subagent: SubagentDockPanel,
	filetree: FileTreeDockPanel,
	file: FileDockPanel,
	knowledge: KnowledgeDockPanel,
	outline: OutlineDockPanel,
	"team-attention": TeamAttentionDockPanel,
	"team-work": TeamWorkDockPanel,
	"team-activity": TeamActivityDockPanel,
	"team-item": TeamItemDockPanel,
	plugin: PluginDockPanel,
	// TEMPORARY (see ../mock/README-REMOVAL.md).
	mock: MockDockPanel,
};

/**
 * Close-less tab for the chat panel. The chat panel is the cluster's
 * protagonist and must never be closed (focus-page rule), so its dockview tab
 * renders the title only — no close action. Tool panels keep the default tab
 * (with close).
 */
function ChatTab(props: IDockviewPanelHeaderProps) {
	const [title, setTitle] = useState(props.api.title ?? "");
	useEffect(() => {
		const d = props.api.onDidTitleChange(() => setTitle(props.api.title ?? ""));
		return () => d.dispose();
	}, [props.api]);
	return (
		<Box px="sm" style={{ display: "flex", alignItems: "center", height: "100%" }}>
			<Text size="xs" fw={600} truncate>
				{title}
			</Text>
		</Box>
	);
}

/** Per-panel tab renderers for the focus dock (chat = close-less). */
export const narratorDockTabComponents: Record<
	string,
	React.FunctionComponent<IDockviewPanelHeaderProps>
> = {
	chat: ChatTab,
};
