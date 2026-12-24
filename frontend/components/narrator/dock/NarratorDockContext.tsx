/**
 * Page-level coordination context for the unified narrator dockview.
 *
 * In the dockview layout the chat panel and the tool panels (file modifications,
 * details, browser, terminal, git, spec) are *sibling* panels, not parent/child,
 * so they can no longer share state by prop-drilling. This context is the bridge:
 *
 *   - The chat panel (NarratorPanel) *publishes* the derived state that tool
 *     panels need (file-mod props, details props, browser session info).
 *   - Tool panels *subscribe* to that published state.
 *   - Imperative cross-panel actions (terminal → chat input, chat → terminal
 *     stdin) are registered as callbacks so either side can call the other
 *     without a shared React parent.
 *   - The chat toolbar *opens / closes / toggles* tool panels via the dockview
 *     api, without owning it.
 *
 * Everything is optional: outside a provider (workspace page) the publish hooks
 * are no-ops and NarratorPanel keeps its legacy prop-callback behaviour.
 */

import type { FileReference, FileReferenceEditorSelection } from "@shared/file-reference";
import type { DockviewApi } from "dockview-react";
import {
	createContext,
	type RefObject,
	useCallback,
	useContext,
	useMemo,
	useRef,
	useState,
} from "react";
import { useOutlineEnabledInCache } from "../../../hooks/useOutlineEnabled";
import {
	type OutlineOpener,
	OutlineOpenerProvider,
	type OutlineOpenOptions,
} from "../../../lib/outline-opener";
import {
	nextOutlinePanelId,
	normalizeOutlinePanelState,
	type OutlinePanelState,
} from "../../../lib/outline-panel";
import {
	type PluginUiHostSurface,
	PluginUiSurfaceProvider,
} from "../../plugins/PluginUiSurfaceContext";
import type { ScrollToMessageFn } from "../message/message-list-handle";
import type { NarratorDetailsPanelExternalProps } from "../narrator-panel-types";
import { attentionPanel, AttentionVisibility } from "../panels/attention";
import { focusMessagePanel } from "../panels/focus-message-panel";
import {
	type FileOpenOptions,
	type FilePanelParams,
	type KnowledgeEntryScope,
	type KnowledgePanelParams,
	messageHighlight,
	nextHighlightRequestId,
	type SubagentPanelParams,
	type TeamItemPanelParams,
	uiPreviewPanelId,
	type UiPreviewPanelParams,
} from "../panels/panel-kind";
import {
	resolveFileBrowserPosition,
	resolveTeamPanelPlacement,
	resolveToolPlacement,
	type TeamPanelPlacementKind,
	WIDE_TOOL_PANEL_TYPES,
} from "../panels/tool-placement";
import { normalizeUiPreviewPanelParams, updateUiPreviewView } from "../panels/ui-preview";
import {
	dockPanelId,
	fileDockPanelId,
	isNarratorToolPanelType,
	knowledgeDockPanelId,
	NARRATOR_DOCK_COMPONENT,
	NARRATOR_DOCK_DEFAULT_TITLE,
	type NarratorDockPanelParams,
	type NarratorToolPanelType,
	OUTLINE_DOCK_PANEL_PREFIX,
	resolveFilePanel,
	subagentDockPanelId,
	teamItemDockPanelId,
} from "./dock-panel-types";
import { findOutlinePanel, navigateOutlinePanel } from "./outline-dock";

export interface NarratorBrowserInfo {
	sessionCount: number;
	visualChange: { sessionId: string; seq: number } | null;
}

/** Imperative bridges registered by whichever panel owns the capability. */
interface NarratorDockBridges {
	/** Registered by the chat panel; called by the terminal to append to chat input. */
	appendChatInput: ((text: string) => void) | null;
	/** Registered by the chat panel; called by the search panel to jump to a message. */
	scrollToMessage: ScrollToMessageFn | null;
	/**
	 * Registered by the chat panel; called by the user-chat panel to SUBMIT text as
	 * a real user message.
	 *
	 * Deliberately the composer's own submit path rather than a direct REST call:
	 * that is where busy-narrator buffering, slash-command resolution and draft /
	 * attachment state live. Bypassing it would make a forward sent mid-turn start a
	 * new turn instead of queueing behind the current one.
	 */
	submitToNarrator: ((text: string) => void) | null;
	addFileReference: ((reference: FileReference) => void) | null;
}

export interface NarratorDockContextValue {
	narratorId: string;

	/**
	 * The surrounding host already displays this narrator's title, so the chat panel
	 * must not render its own title row (nor its edit / generate actions).
	 *
	 * Optional so the hand-built context values (workspace shards) keep their current
	 * behaviour by simply not setting it — none of them has an outer header to show
	 * the title.
	 *
	 * Deliberately NOT derived from `pluginSurface`: that flag identifies the host for
	 * PLUGINS, and using it to decide chat chrome would silently drop the title the
	 * moment a surface name is reused or renamed.
	 */
	hostOwnsTitle?: boolean;

	/**
	 * Message id to scroll to + highlight on open (from search-result / deep-link
	 * navigation, e.g. `/narrators/$id#msg-<id>`). Consumed by the chat panel and
	 * forwarded to the message list. Threaded through context because the dock
	 * surface sits between the route and NarratorPanel.
	 */
	highlightMessageId: string | undefined;

	/** Optional page-level navigation controls forwarded to the root chat panel. */
	onBack: (() => void) | null;
	onMinimize: (() => void) | null;

	/** Live dockview api ref (bound by the surface once ready). */
	apiRef: RefObject<DockviewApi | null>;

	/** Published by chat, read by the details panel. */
	detailsProps: NarratorDetailsPanelExternalProps | null;
	setDetailsProps: (props: NarratorDetailsPanelExternalProps | null) => void;

	/** Published by chat, read by the browser panel. */
	browserInfo: NarratorBrowserInfo;
	setBrowserInfo: (info: NarratorBrowserInfo) => void;

	/** Register the chat-input appender (returns an unregister fn). */
	registerAppendChatInput: (fn: (text: string) => void) => () => void;
	/** Append text to the chat input, if a chat panel is mounted. */
	appendChatInput: (text: string) => void;

	/** Register the message-jump handler (returns an unregister fn). */
	registerScrollToMessage: (fn: ScrollToMessageFn) => () => void;
	/**
	 * Scroll to + highlight a message in the chat panel.
	 *
	 * Optional because a surface may have no chat panel to jump to at all: a tool
	 * panel torn out onto the story-network canvas keeps working on its own, but
	 * "jump to this message" has nowhere to go once its source node is collapsed.
	 * Consumers must treat absence as "disable the control" rather than calling it
	 * through a `?.` that silently does nothing.
	 */
	scrollToMessage?: ScrollToMessageFn;

	/** Register the user-message submitter (returns an unregister fn). */
	registerSubmitToNarrator: (fn: (text: string) => void) => () => void;
	/** Submit text as a user message through the chat panel's composer path. */
	submitToNarrator: (text: string) => void;

	/** Tool panel types currently present in the layout (for toolbar active state). */
	openToolTypes: ReadonlySet<NarratorToolPanelType>;
	/** Recompute `openToolTypes` from the live layout (called on layout change). */
	refreshOpenToolTypes: () => void;
	/**
	 * Open (or focus) a tool panel next to chat. `inactive`: open it without bringing it to the
	 * front; `fitHeight` (「等你处理」 stacked above the list): fit its group to its content once.
	 */
	openToolPanel: (
		type: NarratorToolPanelType,
		options?: { inactive?: boolean; fitHeight?: boolean },
	) => void;
	/**
	 * Open (or focus) a child narrator session in the shared secondary area.
	 *
	 * `messageId` scrolls that session to (and flashes) one message — used by rows
	 * that report a specific thing the child said, such as an injection bubble. It is
	 * delivered as a panel PARAMETER rather than through the `scrollToMessage` bridge
	 * because the panel usually does not exist yet at click time, so there is nothing
	 * registered to call; the panel consumes it once mounted.
	 *
	 * Optional for the same reason as `scrollToMessage`: a detached canvas panel has
	 * no secondary area of its own, so when its source node is collapsed there is
	 * nowhere to put the session. Absence means "disable the control".
	 */
	openSubagentPanel?: (subagentNarratorId: string, messageId?: string, toolCallId?: string) => void;
	/**
	 * Open (or focus) a read-only file viewer for an absolute path. Multi-instance:
	 * one panel per path, keyed by a hash of the path (see `fileDockPanelId`).
	 */
	openFilePanel?: (filePath: string, fileName?: string, options?: FileOpenOptions) => void;
	/** Workspace overlays may own focus independently of the hidden Dockview grid. */
	ownsCanvasFocus?: () => boolean;
	focusCanvasConversation?: () => void;
	/** The authenticated editor publishes visibility, not just tab membership or focus. */
	attention?: {
		hostNarratorId: string;
		open: (narratorId: string) => void;
		visibility: AttentionVisibility;
	};
	/** Source may be a child; the dock, not the caller, supplies the owning host. */
	openUiPreviewPanel?: (
		identity: Omit<UiPreviewPanelParams, "panelType" | "hostNarratorId">,
	) => boolean;
	/** Selection metadata only; never copy an unsaved buffer into a saved-file reference. */
	fileReferenceSelection?: FileReferenceEditorSelection | null;
	setFileReferenceSelection?: (selection: FileReferenceEditorSelection | null) => void;
	registerAddFileReference?: (fn: (reference: FileReference) => void) => () => void;
	addFileReference?: (reference: FileReference) => void;
	/**
	 * Open (or focus) a knowledge entry viewer/editor panel. Multi-instance: one
	 * panel per entry, keyed by entryId. `scope` determines which hooks are used
	 * (global shared base vs personal library).
	 *
	 * Optional for the same reason as `openSubagentPanel`: a detached canvas panel
	 * has no secondary area, so absence means "disable the control".
	 */
	openKnowledgePanel?: (entryId: string, scope?: KnowledgeEntryScope) => void;
	/**
	 * Open (or focus) a work item of the coordinator's team (multi-instance, keyed by item id).
	 * `revising`: opened from a card's 要求修改, the text opens at once. Optional: only the
	 * session page's own dock has team panels (a detached or workspace host disables it).
	 */
	openTeamItemPanel?: (itemId: string, options?: { revising?: boolean }) => void;
	/**
	 * The coordinator's default team column: 「等你处理」 on top (fitted to its content, at most
	 * 40%), 「工作」 and 「动态」 below as tabs, 工作 in front. Open panels are kept and focused.
	 */
	openTeamPanels?: () => void;
	/** Close every team panel (the session stopped being a team). */
	closeTeamPanels?: () => void;
	/** Close a tool panel if present. */
	closeToolPanel: (type: NarratorToolPanelType) => void;
	/**
	 * Toggle a tool panel from the header toolbar.
	 *
	 * - Closed → open.
	 * - Open but not the active tab → focus it (bring that tab to the front).
	 * - Open and already the active tab → close.
	 *
	 * The middle case is load-bearing: tool panels stack as tabs beside chat, so
	 * "the panel is open" and "the reader is looking at it" are different states.
	 * Closing on the first click whenever the panel merely exists would yank a
	 * tab they were about to switch to.
	 */
	toggleToolPanel: (type: NarratorToolPanelType) => void;
}

/**
 * The raw context. Exported so alternative surfaces (e.g. the multi-narrator
 * workspace) can supply their own per-narrator `NarratorDockContextValue`
 * without going through `NarratorDockProvider` (which owns a single narrator's
 * dockview api). `NarratorPanel` and the tool-panel adapters read this via
 * `useNarratorDockContext()`.
 */
export const NarratorDockContext = createContext<NarratorDockContextValue | null>(null);

/** Provider that owns the shared state for one narrator dockview surface. */
export function NarratorDockProvider({
	narratorId,
	highlightMessageId,
	onBack = null,
	onMinimize = null,
	hostOwnsTitle = false,
	pluginSurface = "focus",
	children,
}: {
	narratorId: string;
	highlightMessageId?: string;
	onBack?: (() => void) | null;
	onMinimize?: (() => void) | null;
	/** See `hostOwnsTitle` on {@link NarratorDockContextValue}. */
	hostOwnsTitle?: boolean;
	/**
	 * Which host surface plugins should see. Defaults to `"focus"` (the narrator
	 * page).
	 */
	pluginSurface?: PluginUiHostSurface;
	children: React.ReactNode;
}) {
	const apiRef = useRef<DockviewApi | null>(null);
	const [fileReferenceSelection, setFileReferenceSelection] =
		useState<FileReferenceEditorSelection | null>(null);
	const [detailsProps, setDetailsProps] = useState<NarratorDetailsPanelExternalProps | null>(null);
	const [browserInfo, setBrowserInfo] = useState<NarratorBrowserInfo>({
		sessionCount: 0,
		visualChange: null,
	});
	const [openToolTypes, setOpenToolTypes] = useState<ReadonlySet<NarratorToolPanelType>>(
		() => new Set(),
	);

	const bridgesRef = useRef<NarratorDockBridges>({
		appendChatInput: null,
		scrollToMessage: null,
		submitToNarrator: null,
		addFileReference: null,
	});

	const refreshOpenToolTypes = useCallback(() => {
		const api = apiRef.current;
		if (!api) return;
		const next = new Set<NarratorToolPanelType>();
		for (const panel of api.panels) {
			const params = panel.params as NarratorDockPanelParams | undefined;
			if (params && isNarratorToolPanelType(params.panelType)) next.add(params.panelType);
		}
		// Layout events also fire for moves/resizes; only publish changed membership.
		setOpenToolTypes((previous) => {
			if (previous.size !== next.size) return next;
			for (const type of next) {
				if (!previous.has(type)) return next;
			}
			return previous;
		});
	}, []);

	const openToolPanel = useCallback(
		(type: NarratorToolPanelType, options: { inactive?: boolean; fitHeight?: boolean } = {}) => {
			const api = apiRef.current;
			if (!api) return;
			const id = dockPanelId(type);
			const existing = api.getPanel(id);
			if (existing) {
				if (!options.inactive) existing.api.setActive();
				return;
			}
			if (type === "team-attention" || type === "team-work" || type === "team-activity") {
				addTeamPanel(api, type, id, { panelType: type, narratorId }, options);
				return;
			}

			// A cluster keeps its chat panel as the protagonist and stacks every
			// resource panel (spec/terminal/browser/…) as tabs in ONE secondary
			// group beside it. Find that secondary group by locating any already-
			// open tool panel (panelType !== "chat").
			const existingTool = api.panels.find((p) => {
				const params = p.params as NarratorDockPanelParams | undefined;
				return (
					params && params.panelType !== "chat" && !WIDE_TOOL_PANEL_TYPES.has(params.panelType)
				);
			});
			const chatPanel = api.getPanel(dockPanelId("chat"));

			const params: NarratorDockPanelParams = {
				panelType: type,
				narratorId,
			};
			const placement = resolveToolPlacement({
				hasSecondaryGroup: !!existingTool?.group,
				hasChatPanel: !!chatPanel,
				surfaceWidth: api.width,
				surfaceHeight: api.height,
				wide: WIDE_TOOL_PANEL_TYPES.has(type),
			});

			if (placement.mode === "split-above" && chatPanel) {
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT[type],
					params,
					initialHeight: placement.initialHeight,
					position: { referencePanel: chatPanel.id, direction: "above" },
				});
				return;
			}

			if (placement.mode === "within-secondary" && existingTool?.group) {
				// Subsequent tool panels: add as a tab within the existing secondary
				// group (omitting direction defaults to "within").
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT[type],
					params,
					position: { referenceGroup: existingTool.group },
				});
				return;
			}

			if (placement.mode === "split-right" && chatPanel) {
				// First tool panel: open a new secondary group to the right of chat,
				// sized to ~1/3 of the surface so main:secondary ≈ 2:1.
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT[type],
					params,
					initialWidth: placement.initialWidth,
					position: { referencePanel: chatPanel.id, direction: "right" },
				});
				return;
			}

			// Defensive fallback (no chat panel present).
			api.addPanel<NarratorDockPanelParams>({
				id,
				component: NARRATOR_DOCK_COMPONENT[type],
				params,
			});
		},
		[narratorId],
	);

	const openSubagentPanel = useCallback(
		(subagentNarratorId: string, messageId?: string, toolCallId?: string) => {
			const api = apiRef.current;
			if (!api || !subagentNarratorId) return;
			// Communication bubbles can point back to the host, not only to children.
			// Never create a second copy of the primary session in the secondary area.
			if (subagentNarratorId === narratorId) {
				const primary = api.getPanel(dockPanelId("chat"));
				if (primary) {
					focusMessagePanel(api, primary, messageId, (id) => {
						if (toolCallId) bridgesRef.current.scrollToMessage?.(id, { toolCallId });
						else bridgesRef.current.scrollToMessage?.(id);
					});
				}
				return;
			}
			const id = subagentDockPanelId(subagentNarratorId);
			const params: SubagentPanelParams = {
				panelType: "subagent",
				subagentNarratorId,
				...messageHighlight(messageId, toolCallId),
			};
			const existing = api.getPanel(id);
			if (existing) {
				existing.api.setActive();
				if (messageId) existing.api.updateParameters(params);
				return;
			}

			const existingSecondary = api.panels.find((panel) => {
				const params = panel.params as NarratorDockPanelParams | undefined;
				return params?.panelType !== "chat" && !WIDE_TOOL_PANEL_TYPES.has(params?.panelType ?? "");
			});
			const chatPanel = api.getPanel(dockPanelId("chat"));
			const placement = resolveToolPlacement({
				hasSecondaryGroup: !!existingSecondary?.group,
				hasChatPanel: !!chatPanel,
				surfaceWidth: api.width,
			});

			if (placement.mode === "within-secondary" && existingSecondary?.group) {
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT.subagent,
					params,
					position: { referenceGroup: existingSecondary.group },
				});
				return;
			}

			if (placement.mode === "split-right" && chatPanel) {
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT.subagent,
					params,
					initialWidth: placement.initialWidth,
					position: { referencePanel: chatPanel.id, direction: "right" },
				});
				return;
			}

			api.addPanel<NarratorDockPanelParams>({
				id,
				component: NARRATOR_DOCK_COMPONENT.subagent,
				params,
			});
		},
		[narratorId],
	);

	// Same placement rule as the other secondary panels, but multi-instance: the
	// panel id is derived from the path, so re-opening the same file focuses the
	// existing viewer instead of stacking duplicates.
	const openFilePanel = useCallback(
		(filePath: string, fileName?: string, options: FileOpenOptions = {}) => {
			const api = apiRef.current;
			if (!api || !filePath) return;
			const deviceId = options.deviceId ?? "local";
			// Absent means the host's authority (legacy panels keep their existing ids).
			const fileNarratorId =
				options.fileNarratorId === narratorId ? undefined : options.fileNarratorId;
			const navigation = {
				deviceId,
				fileNarratorId,
				toolEdit: options.toolEdit,
				selection: options.selection,
				highlightRequestId: options.highlightRequestId ?? nextHighlightRequestId(),
			};
			const identity: FilePanelParams & { hostNarratorId: string } = {
				panelType: "file",
				hostNarratorId: narratorId,
				filePath,
				...navigation,
			};
			const { id, existing } = resolveFilePanel(
				api.panels,
				identity,
				fileDockPanelId(filePath, deviceId, options.toolEdit, fileNarratorId),
				"focus",
			);
			if (existing) {
				// Layouts written before file editing carried no host identity. Repair the
				// live panel when it is reopened so the edit action appears immediately and
				// the corrected params are available to later drags / persistence.
				const current = existing.params as FilePanelParams | undefined;
				existing.api.updateParameters({
					...current,
					panelType: "file",
					hostNarratorId: narratorId,
					filePath,
					...navigation,
					referenceOrigin: current?.referenceOrigin === true || options.referenceOrigin === true,
					...(fileName ? { fileName } : {}),
				});
				existing.api.setActive();
				return;
			}

			const existingSecondary = api.panels.find((panel) => {
				const panelParams = panel.params as NarratorDockPanelParams | undefined;
				return (
					panelParams?.panelType !== "chat" &&
					!WIDE_TOOL_PANEL_TYPES.has(panelParams?.panelType ?? "")
				);
			});
			const chatPanel = api.getPanel(dockPanelId("chat"));
			const params: NarratorDockPanelParams = {
				panelType: "file",
				hostNarratorId: narratorId,
				filePath,
				...navigation,
				referenceOrigin: options.referenceOrigin === true,
				...(fileName ? { fileName } : {}),
			};
			const browserPosition = resolveFileBrowserPosition(api, options.sourcePanelId);
			if (browserPosition) {
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT.file,
					params,
					position: browserPosition,
				});
				return;
			}
			const placement = resolveToolPlacement({
				hasSecondaryGroup: !!existingSecondary?.group,
				hasChatPanel: !!chatPanel,
				surfaceWidth: api.width,
			});

			if (placement.mode === "within-secondary" && existingSecondary?.group) {
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT.file,
					params,
					position: { referenceGroup: existingSecondary.group },
				});
				return;
			}

			if (placement.mode === "split-right" && chatPanel) {
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT.file,
					params,
					initialWidth: placement.initialWidth,
					position: { referencePanel: chatPanel.id, direction: "right" },
				});
				return;
			}

			api.addPanel<NarratorDockPanelParams>({
				id,
				component: NARRATOR_DOCK_COMPONENT.file,
				params,
			});
		},
		[narratorId],
	);

	// Same placement rule as the other multi-instance secondary panels (file,
	// subagent). The panel id is derived from the entryId (a nanoid, safe as-is).
	const openKnowledgePanel = useCallback(
		(entryId: string, scope: KnowledgeEntryScope = "global") => {
			const api = apiRef.current;
			if (!api || !entryId) return;
			const id = knowledgeDockPanelId(entryId);
			const existing = api.getPanel(id);
			if (existing) {
				existing.api.setActive();
				return;
			}

			const existingSecondary = api.panels.find((panel) => {
				const panelParams = panel.params as NarratorDockPanelParams | undefined;
				return (
					panelParams?.panelType !== "chat" &&
					!WIDE_TOOL_PANEL_TYPES.has(panelParams?.panelType ?? "")
				);
			});
			const chatPanel = api.getPanel(dockPanelId("chat"));
			const params: KnowledgePanelParams = { panelType: "knowledge", entryId, scope };
			const placement = resolveToolPlacement({
				hasSecondaryGroup: !!existingSecondary?.group,
				hasChatPanel: !!chatPanel,
				surfaceWidth: api.width,
			});

			if (placement.mode === "within-secondary" && existingSecondary?.group) {
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT.knowledge,
					params,
					position: { referenceGroup: existingSecondary.group },
				});
				return;
			}

			if (placement.mode === "split-right" && chatPanel) {
				api.addPanel<NarratorDockPanelParams>({
					id,
					component: NARRATOR_DOCK_COMPONENT.knowledge,
					params,
					initialWidth: placement.initialWidth,
					position: { referencePanel: chatPanel.id, direction: "right" },
				});
				return;
			}

			api.addPanel<NarratorDockPanelParams>({
				id,
				component: NARRATOR_DOCK_COMPONENT.knowledge,
				params,
			});
		},
		[],
	);

	const attention = useMemo(
		() => ({
			hostNarratorId: narratorId,
			visibility: new AttentionVisibility(),
			open(sessionId: string) {
				const api = apiRef.current;
				const request = attentionPanel(narratorId, sessionId);
				if (!api || !request) return;
				const existing = api.getPanel(request.id);
				if (existing) existing.api.setActive();
				else addSecondaryPanel(api, request, request.params);
			},
		}),
		[narratorId],
	);

	const openUiPreviewPanel = useCallback<
		NonNullable<NarratorDockContextValue["openUiPreviewPanel"]>
	>(
		(identity) => {
			const api = apiRef.current;
			if (!api) return false;
			const params = normalizeUiPreviewPanelParams({
				...identity,
				panelType: "ui-preview",
				hostNarratorId: narratorId,
			});
			if (!params) return false;
			const id = uiPreviewPanelId(params);
			const existing = api.getPanel(id);
			if (existing) {
				updateUiPreviewView(existing, params);
				existing.api.setActive();
			} else
				addSecondaryPanel(
					api,
					{
						id,
						component: NARRATOR_DOCK_COMPONENT["ui-preview"],
						title: NARRATOR_DOCK_DEFAULT_TITLE["ui-preview"],
					},
					params,
				);
			return true;
		},
		[narratorId],
	);

	// Outline panels: one per (space, page) unless a new one is asked for (Ctrl/Cmd-click);
	// an existing one is navigated there. Same placement as the other secondary panels. False
	// while no dock is mounted (the phone layout), so the session falls back to its drawer.
	const openOutlinePanel = useCallback(
		(request: OutlinePanelState, options: OutlineOpenOptions = {}): boolean => {
			const api = apiRef.current;
			if (!api) return false;
			const existing = options.newPanel ? undefined : findOutlinePanel(api.panels, request);
			if (existing) {
				navigateOutlinePanel(existing, request);
				existing.api.setActive();
				return true;
			}
			const id = nextOutlinePanelId(OUTLINE_DOCK_PANEL_PREFIX);
			// The place only: a known title names the tab, it is not stored with the panel.
			const params: NarratorDockPanelParams = {
				panelType: "outline",
				...normalizeOutlinePanelState(request),
			};
			const existingSecondary = api.panels.find((panel) => {
				const panelParams = panel.params as NarratorDockPanelParams | undefined;
				return (
					panelParams?.panelType !== "chat" &&
					!WIDE_TOOL_PANEL_TYPES.has(panelParams?.panelType ?? "")
				);
			});
			const chatPanel = api.getPanel(dockPanelId("chat"));
			const placement = resolveToolPlacement({
				hasSecondaryGroup: !!existingSecondary?.group,
				hasChatPanel: !!chatPanel,
				surfaceWidth: api.width,
			});
			const base = {
				id,
				component: NARRATOR_DOCK_COMPONENT.outline,
				params,
				...(request.title ? { title: request.title } : {}),
			};
			if (placement.mode === "within-secondary" && existingSecondary?.group) {
				api.addPanel<NarratorDockPanelParams>({
					...base,
					position: { referenceGroup: existingSecondary.group },
				});
			} else if (placement.mode === "split-right" && chatPanel) {
				api.addPanel<NarratorDockPanelParams>({
					...base,
					initialWidth: placement.initialWidth,
					position: { referencePanel: chatPanel.id, direction: "right" },
				});
			} else {
				api.addPanel<NarratorDockPanelParams>(base);
			}
			return true;
		},
		[],
	);
	const outlineEnabled = useOutlineEnabledInCache();
	const outlineOpener = useMemo<OutlineOpener | null>(
		() => (outlineEnabled ? { open: openOutlinePanel } : null),
		[outlineEnabled, openOutlinePanel],
	);

	const closeToolPanel = useCallback((type: NarratorToolPanelType) => {
		apiRef.current?.getPanel(dockPanelId(type))?.api.close();
	}, []);

	const openTeamItemPanel = useCallback((itemId: string, options: { revising?: boolean } = {}) => {
		const api = apiRef.current;
		if (!api || !itemId) return;
		const id = teamItemDockPanelId(itemId);
		const request: TeamItemPanelParams = {
			panelType: "team-item",
			itemId,
			...(options.revising ? { revising: true, revisingRequestId: nextHighlightRequestId() } : {}),
		};
		const existing = api.getPanel(id);
		if (existing) {
			if (options.revising) existing.api.updateParameters(request);
			existing.api.setActive();
			return;
		}
		addTeamPanel(api, "team-item", id, request);
	}, []);

	const openTeamPanels = useCallback(() => {
		const api = apiRef.current;
		if (!api) return;
		// In this order every placement lands as in the default column, whatever is open already.
		openToolPanel("team-work");
		openToolPanel("team-activity", { inactive: true });
		openToolPanel("team-attention", { fitHeight: true });
		api.getPanel(dockPanelId("team-work"))?.api.setActive();
	}, [openToolPanel]);

	const closeTeamPanels = useCallback(() => {
		const api = apiRef.current;
		if (!api) return;
		for (const panel of [...api.panels]) {
			const type = (panel.params as { panelType?: unknown } | undefined)?.panelType;
			if (typeof type === "string" && type.startsWith("team-")) panel.api.close();
		}
	}, []);

	const toggleToolPanel = useCallback(
		(type: NarratorToolPanelType) => {
			const existing = apiRef.current?.getPanel(dockPanelId(type));
			if (!existing) {
				openToolPanel(type);
				return;
			}
			// Open-but-not-front: reveal the existing tab instead of closing it.
			if (!existing.api.isActive) {
				existing.api.setActive();
				return;
			}
			closeToolPanel(type);
		},
		[openToolPanel, closeToolPanel],
	);

	const registerAddFileReference = useCallback((fn: (reference: FileReference) => void) => {
		bridgesRef.current.addFileReference = fn;
		return () => {
			if (bridgesRef.current.addFileReference === fn) bridgesRef.current.addFileReference = null;
		};
	}, []);
	const addFileReference = useCallback(
		(reference: FileReference) => bridgesRef.current.addFileReference?.(reference),
		[],
	);

	// These callback props (onBack, onMinimize) MUST keep stable references across
	// parent renders. The sole call site in routes/narrators/$narratorId.tsx wraps
	// each with useCallback, ensuring the context value below only rebuilds when
	// truly necessary (narratorId change, or local state changes). If a new call site is added without
	// useCallback, the entire context will re-create on every parent render.
	// Publishing details/file/browser state must not replace the chat/terminal
	// bridges. Their consumers register in effects; changing these identities
	// tears down and re-registers the same session during each responsive handoff.
	const bridgeCallbacks = useMemo<
		Pick<
			NarratorDockContextValue,
			| "registerAppendChatInput"
			| "appendChatInput"
			| "registerScrollToMessage"
			| "scrollToMessage"
			| "registerSubmitToNarrator"
			| "submitToNarrator"
		>
	>(
		() => ({
			registerAppendChatInput: (fn) => {
				bridgesRef.current.appendChatInput = fn;
				return () => {
					if (bridgesRef.current.appendChatInput === fn) bridgesRef.current.appendChatInput = null;
				};
			},
			appendChatInput: (text) => bridgesRef.current.appendChatInput?.(text),
			registerScrollToMessage: (fn) => {
				bridgesRef.current.scrollToMessage = fn;
				return () => {
					if (bridgesRef.current.scrollToMessage === fn) bridgesRef.current.scrollToMessage = null;
				};
			},
			scrollToMessage: (messageId, options) =>
				bridgesRef.current.scrollToMessage?.(messageId, options),
			registerSubmitToNarrator: (fn) => {
				bridgesRef.current.submitToNarrator = fn;
				return () => {
					if (bridgesRef.current.submitToNarrator === fn)
						bridgesRef.current.submitToNarrator = null;
				};
			},
			submitToNarrator: (text) => bridgesRef.current.submitToNarrator?.(text),
		}),
		[],
	);
	const value = useMemo<NarratorDockContextValue>(() => {
		return {
			narratorId,
			hostOwnsTitle,
			highlightMessageId,
			onBack,
			onMinimize,
			apiRef,
			fileReferenceSelection,
			setFileReferenceSelection,
			registerAddFileReference,
			addFileReference,
			detailsProps,
			setDetailsProps,
			browserInfo,
			setBrowserInfo,
			...bridgeCallbacks,
			openToolTypes,
			refreshOpenToolTypes,
			openToolPanel,
			openSubagentPanel,
			openFilePanel,
			attention,
			openUiPreviewPanel,
			openKnowledgePanel,
			openTeamItemPanel,
			openTeamPanels,
			closeTeamPanels,
			closeToolPanel,
			toggleToolPanel,
		};
	}, [
		bridgeCallbacks,
		narratorId,
		hostOwnsTitle,
		highlightMessageId,
		onBack,
		onMinimize,
		fileReferenceSelection,
		registerAddFileReference,
		addFileReference,
		detailsProps,
		browserInfo,
		openToolTypes,
		refreshOpenToolTypes,
		openToolPanel,
		openSubagentPanel,
		openFilePanel,
		attention,
		openUiPreviewPanel,
		openKnowledgePanel,
		openTeamItemPanel,
		openTeamPanels,
		closeTeamPanels,
		closeToolPanel,
		toggleToolPanel,
	]);

	const pluginHostContext = useMemo(
		() => ({ surface: pluginSurface, narratorId }),
		[pluginSurface, narratorId],
	);
	return (
		<PluginUiSurfaceProvider hostContext={pluginHostContext}>
			<NarratorDockContext.Provider value={value}>
				<OutlineOpenerProvider value={outlineOpener}>{children}</OutlineOpenerProvider>
			</NarratorDockContext.Provider>
		</PluginUiSurfaceProvider>
	);
}

/**
 * Add a team panel where `resolveTeamPanelPlacement` puts it; with no team panel to join, by the
 * ordinary tool rule (a column right of the chat, or a tab in the open tool column).
 */
function addTeamPanel(
	api: DockviewApi,
	kind: TeamPanelPlacementKind,
	id: string,
	params: NarratorDockPanelParams,
	options: { inactive?: boolean; fitHeight?: boolean } = {},
) {
	const placement = resolveTeamPanelPlacement({
		kind,
		panels: api.panels.map((panel) => ({
			id: panel.id,
			panelType: (panel.params as { panelType?: string } | undefined)?.panelType,
			groupId: panel.group.id,
		})),
		surfaceWidth: api.width,
		surfaceHeight: api.height,
	});
	const base = {
		id,
		component: NARRATOR_DOCK_COMPONENT[kind],
		inactive: options.inactive,
	};
	if (placement.mode === "within") {
		api.addPanel<NarratorDockPanelParams>({
			...base,
			params,
			position: { referencePanel: placement.referencePanelId, direction: "within" },
		});
		return;
	}
	if (placement.mode === "split") {
		api.addPanel<NarratorDockPanelParams>({
			...base,
			// Stacked above the list, 「等你处理」 fits its group to its content once.
			params:
				kind === "team-attention" && options.fitHeight
					? ({ ...params, fitHeight: true } as NarratorDockPanelParams)
					: params,
			initialWidth: placement.initialWidth,
			initialHeight: placement.initialHeight,
			position: { referencePanel: placement.referencePanelId, direction: placement.direction },
		});
		return;
	}
	addSecondaryPanel(api, base, params);
}

function addSecondaryPanel(
	api: DockviewApi,
	base: { id: string; component: string; title?: string; inactive?: boolean },
	params: NarratorDockPanelParams,
) {
	const existingTool = api.panels.find((panel) => {
		const panelParams = panel.params as NarratorDockPanelParams | undefined;
		return (
			panelParams &&
			panelParams.panelType !== "chat" &&
			!WIDE_TOOL_PANEL_TYPES.has(panelParams.panelType)
		);
	});
	const chatPanel = api.getPanel(dockPanelId("chat"));
	const general = resolveToolPlacement({
		hasSecondaryGroup: !!existingTool?.group,
		hasChatPanel: !!chatPanel,
		surfaceWidth: api.width,
	});
	if (general.mode === "within-secondary" && existingTool?.group) {
		api.addPanel<NarratorDockPanelParams>({
			...base,
			params,
			position: { referenceGroup: existingTool.group },
		});
		return;
	}
	if (general.mode === "split-right" && chatPanel) {
		api.addPanel<NarratorDockPanelParams>({
			...base,
			params,
			initialWidth: general.initialWidth,
			position: { referencePanel: chatPanel.id, direction: "right" },
		});
		return;
	}
	api.addPanel<NarratorDockPanelParams>({ ...base, params });
}

/** Access the dock context, or null when rendered outside a provider. */
export function useNarratorDockContext(): NarratorDockContextValue | null {
	return useContext(NarratorDockContext);
}
