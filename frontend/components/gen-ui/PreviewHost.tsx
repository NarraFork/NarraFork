import { ArtifactLinkHost } from "@frontend/components/artifacts/ArtifactLinkHost";
import {
	type NarratorDockContextValue,
	useNarratorDockContext,
} from "@frontend/components/narrator/dock/NarratorDockContext";
import { uiPreviewPanelId } from "@frontend/components/narrator/panels/panel-kind";
import { updateUiPreviewView } from "@frontend/components/narrator/panels/ui-preview";
import { getAuthSnapshot, onTokenChange } from "@frontend/lib/api/client";
import { notifications } from "@mantine/notifications";
import { isCanvasRef } from "@shared/canvas";
import {
	createContext,
	lazy,
	type ReactNode,
	Suspense,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { type PreviewWindowDescriptor, previewWindowSchema } from "../window/panel-window";
import {
	type CanvasHost,
	CanvasHostContext,
	resolveCanvasView,
	useCanvasHost,
} from "./canvas-navigation";
import { type PreviewIdentity, previewIdentity, type PreviewTarget } from "./preview-target";
import { useAutoOpenCanvas } from "./useAutoOpenCanvas";

const PreviewDrawer = lazy(() =>
	import("./PreviewSurface").then((module) => ({ default: module.PreviewDrawer })),
);

const PreviewWindow = lazy(() =>
	import("./PreviewWindow").then((module) => ({ default: module.PreviewWindow })),
);

// A child session deliberately clears the host's general dock context. Only carry
// preview navigation across that boundary, never the host's chat or editor actions.
const ParentDock = createContext<Pick<
	NarratorDockContextValue,
	| "openUiPreviewPanel"
	| "openSubagentPanel"
	| "apiRef"
	| "narratorId"
	| "ownsCanvasFocus"
	| "focusCanvasConversation"
> | null>(null);
export function PreviewDockBridge({ children }: { children: ReactNode }) {
	const {
		narratorId,
		openUiPreviewPanel,
		openSubagentPanel,
		apiRef,
		ownsCanvasFocus,
		focusCanvasConversation,
	} = useNarratorDockContext() ?? {};
	const bridge = useMemo(
		() =>
			narratorId && apiRef && openUiPreviewPanel
				? {
						narratorId,
						openUiPreviewPanel,
						openSubagentPanel,
						apiRef,
						ownsCanvasFocus,
						focusCanvasConversation,
					}
				: null,
		[
			narratorId,
			openUiPreviewPanel,
			openSubagentPanel,
			apiRef,
			ownsCanvasFocus,
			focusCanvasConversation,
		],
	);
	return <ParentDock.Provider value={bridge}>{children}</ParentDock.Provider>;
}

type PreviewActions = {
	open: (target: PreviewTarget) => void;
	dismiss: (identity: PreviewIdentity) => void;
	update?: (target: PreviewTarget) => void;
};
const Actions = createContext<PreviewActions | null>(null);

/** Rows publish changes, not lifetimes. Recycling a message never closes its panel. */
export function usePreview(target: PreviewTarget, shownFile = false) {
	const actions = useContext(Actions);
	const canvas = useContext(CanvasHostContext);
	useEffect(() => actions?.update?.(target), [actions, target]);
	return {
		open: actions
			? () => {
					if (shownFile && canvas && !target.canvasId && !target.formToolUseId) {
						const { narratorId, toolUseId, toolCallId } = target;
						return canvas.open({ narratorId, toolUseId, toolCallId });
					}
					actions.open(target);
				}
			: undefined,
		submitted: () => actions?.dismiss(target),
	};
}

export function useDismissEndedForm(narratorId?: string, toolUseId?: string, toolCallId = "") {
	const actions = useContext(Actions);
	useLayoutEffect(() => {
		if (narratorId && toolUseId && toolCallId)
			actions?.dismiss({ narratorId, toolUseId, toolCallId });
	}, [actions, narratorId, toolUseId, toolCallId]);
}

/** Desktop layout belongs entirely to the surrounding Dockview. Only a host without
 * a dock (phone, standalone chat) needs to hold its own drawer selection. */
export function PreviewHost({
	narratorId,
	enabled = true,
	children,
}: {
	narratorId: string;
	enabled?: boolean;
	children: ReactNode;
}) {
	const dock = useNarratorDockContext();
	const parent = useContext(ParentDock);
	const {
		openUiPreviewPanel,
		openSubagentPanel,
		apiRef,
		narratorId: host,
		ownsCanvasFocus,
		focusCanvasConversation,
	} = dock ?? parent ?? {};
	const [drawer, setDrawer] = useState<PreviewTarget | PreviewWindowDescriptor | null>(null);
	const drawerOpen = !!drawer;
	const closeDrawer = useCallback(() => setDrawer(null), []);
	const drawerCanvasId = drawer?.canvasId;
	const { t } = useTranslation("narrator");
	const resolving = useRef<AbortController | null>(null);
	useLayoutEffect(() => () => resolving.current?.abort(), [enabled, narratorId]);
	const canvas = useMemo<CanvasHost | null>(() => {
		if (!enabled) return null;
		return {
			narratorId,
			ownsFocus() {
				if (ownsCanvasFocus) return ownsCanvasFocus();
				if (!apiRef?.current) return !drawerOpen;
				const active = apiRef.current.activePanel?.params;
				if (active?.panelType === "subagent") return active.subagentNarratorId === narratorId;
				// Single-chat layouts strip narratorId on save. Only the live host, not a
				// child using its dock bridge, owns that primary chat.
				return active?.panelType === "chat" && host === narratorId;
			},
			refresh(source) {
				if (!source.canvasId) return false;
				const parsed = previewWindowSchema.safeParse({ ...source, panelType: "ui-preview" });
				if (!parsed.success) return false;
				if (host && apiRef?.current) {
					const params = { ...parsed.data, hostNarratorId: host };
					const existing = apiRef.current.getPanel(uiPreviewPanelId(params));
					if (!existing) return false;
					updateUiPreviewView(existing, params, true);
					return true;
				}
				if (drawerCanvasId !== source.canvasId) return false;
				setDrawer((current) =>
					current && !("kind" in current) && current.canvasId === source.canvasId
						? { ...current, ...source }
						: current,
				);
				return true;
			},
			open(link, background) {
				const parsed = previewWindowSchema.safeParse({
					...link,
					panelType: "ui-preview",
					conversationId: narratorId,
				});
				if (!parsed.success) return;
				const target = parsed.data;
				if (!background) resolving.current?.abort();
				const place = (view: PreviewWindowDescriptor) => {
					if (
						background &&
						host &&
						apiRef?.current?.getPanel(uiPreviewPanelId({ ...view, hostNarratorId: host }))
					)
						return;
					if (openUiPreviewPanel?.(view)) return;
					setDrawer((current) => (background && current ? current : view));
				};
				if (target.canvasId || background || !isCanvasRef(target)) return place(target);
				// Resolve old links *before* picking the tab key. Using the receipt first would
				// create a second copy even if its contents were later refreshed correctly.
				const owner = getAuthSnapshot();
				const controller = new AbortController();
				resolving.current = controller;
				const current = () => !controller.signal.aborted && getAuthSnapshot() === owner;
				void resolveCanvasView(
					target,
					AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
				)
					.then(({ canvasId }) => {
						if (current()) place(canvasId ? { ...target, canvasId } : target);
					})
					.catch(() => {
						if (current())
							notifications.show({ color: "red", message: t("genUi.viewUnavailable") });
					});
			},
			focus() {
				closeDrawer();
				if (focusCanvasConversation) focusCanvasConversation();
				else openSubagentPanel?.(narratorId);
			},
		};
	}, [
		enabled,
		narratorId,
		host,
		apiRef,
		openUiPreviewPanel,
		openSubagentPanel,
		closeDrawer,
		drawerCanvasId,
		drawerOpen,
		t,
		ownsCanvasFocus,
		focusCanvasConversation,
	]);
	useCanvasHost(canvas);
	useAutoOpenCanvas(canvas);
	const closePanels = useCallback(
		(identity?: PreviewIdentity) => {
			const api = apiRef?.current;
			if (!api || !host) return;
			if (identity) {
				const id = uiPreviewPanelId({ ...identity, panelType: "ui-preview", hostNarratorId: host });
				api.getPanel(id)?.api.close();
				return;
			}
			for (const panel of api.panels) {
				const p = panel.params;
				if (
					p?.panelType === "ui-preview" &&
					p.hostNarratorId === host &&
					(p.conversationId ?? p.narratorId) === narratorId
				)
					panel.api.close();
			}
		},
		[apiRef, host, narratorId],
	);
	const showDrawer = enabled && (drawer?.conversationId ?? drawer?.narratorId) === narratorId;
	useLayoutEffect(() => {
		if (!enabled) closePanels();
		if (drawer && !showDrawer) closeDrawer();
	}, [enabled, drawer, showDrawer, closeDrawer, closePanels]);
	useEffect(() => (drawerOpen ? onTokenChange(closeDrawer) : undefined), [drawerOpen, closeDrawer]);
	const actions = useMemo<PreviewActions>(
		() => ({
			open(target) {
				if (target.narratorId !== narratorId) return;
				const { toolUseId, toolCallId, canvasId } = target;
				if (canvasId && canvas) return canvas.open({ narratorId, toolUseId, toolCallId, canvasId });
				if (openUiPreviewPanel?.({ narratorId, toolUseId, toolCallId })) return;
				setDrawer(target);
			},
			dismiss(identity) {
				if (identity.narratorId !== narratorId) return;
				closePanels(identity);
				setDrawer((current) =>
					current && previewIdentity(current) === previewIdentity(identity) ? null : current,
				);
			},
			update: drawerOpen
				? (target) =>
						setDrawer((current) => {
							// A by-ID drawer owns its authorization and view context. A chat row may
							// only update a drawer opened directly from that row.
							if (
								!current ||
								!("kind" in current) ||
								previewIdentity(current) !== previewIdentity(target)
							)
								return current;
							if (current.formToolUseId && !target.formToolUseId) return null;
							if (current.kind === "request" || target.kind === "request") {
								if (
									current.kind !== "request" ||
									target.kind !== "request" ||
									current.requestId !== target.requestId
								)
									return null;
							}
							return target;
						})
				: undefined,
		}),
		[narratorId, closePanels, openUiPreviewPanel, drawerOpen, canvas],
	);
	return (
		<CanvasHostContext.Provider value={canvas}>
			<Actions.Provider value={enabled ? actions : null}>
				<ArtifactLinkHost enabled={enabled}>{children}</ArtifactLinkHost>
				{showDrawer && drawer && (
					<Suspense fallback={null}>
						<PreviewDrawer target={"kind" in drawer ? drawer : undefined} onClose={closeDrawer}>
							{!("kind" in drawer) && (
								<PreviewWindow
									key={previewIdentity(drawer)}
									descriptor={drawer}
									onClose={closeDrawer}
								/>
							)}
						</PreviewDrawer>
					</Suspense>
				)}
			</Actions.Provider>
		</CanvasHostContext.Provider>
	);
}
