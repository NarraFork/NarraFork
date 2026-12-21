import {
	type NarratorDockContextValue,
	useNarratorDockContext,
} from "@frontend/components/narrator/dock/NarratorDockContext";
import { uiPreviewPanelId } from "@frontend/components/narrator/panels/panel-kind";
import { onTokenChange } from "@frontend/lib/api/client";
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
	useState,
} from "react";
import { type PreviewIdentity, type PreviewTarget, previewIdentity } from "./preview-target";

const PreviewDrawer = lazy(() =>
	import("./PreviewSurface").then((module) => ({ default: module.PreviewDrawer })),
);

// A child session deliberately clears the host's general dock context. Only carry
// the preview opener across that boundary, never the host's chat or editor actions.
const ParentDock = createContext<Pick<
	NarratorDockContextValue,
	"openUiPreviewPanel" | "apiRef" | "narratorId"
> | null>(null);
export function PreviewDockBridge({ children }: { children: ReactNode }) {
	const { narratorId, openUiPreviewPanel, apiRef } = useNarratorDockContext() ?? {};
	const bridge = useMemo(
		() =>
			narratorId && apiRef && openUiPreviewPanel
				? { narratorId, openUiPreviewPanel, apiRef }
				: null,
		[narratorId, openUiPreviewPanel, apiRef],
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
export function usePreview(target: PreviewTarget) {
	const actions = useContext(Actions);
	useEffect(() => actions?.update?.(target), [actions, target]);
	return {
		open: actions ? () => actions.open(target) : undefined,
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
	const { openUiPreviewPanel, apiRef, narratorId: host } = dock ?? parent ?? {};
	const [drawer, setDrawer] = useState<PreviewTarget | null>(null);
	const drawerOpen = !!drawer;
	const closeDrawer = useCallback(() => setDrawer(null), []);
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
					p.narratorId === narratorId
				)
					panel.api.close();
			}
		},
		[apiRef, host, narratorId],
	);
	useLayoutEffect(() => {
		if (!enabled) closePanels();
		if (drawer && (!enabled || drawer.narratorId !== narratorId)) closeDrawer();
	}, [enabled, drawer, narratorId, closeDrawer, closePanels]);
	useEffect(() => (drawerOpen ? onTokenChange(closeDrawer) : undefined), [drawerOpen, closeDrawer]);
	const actions = useMemo<PreviewActions>(
		() => ({
			open(target) {
				if (target.narratorId !== narratorId) return;
				const { toolUseId, toolCallId } = target;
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
							if (!current || previewIdentity(current) !== previewIdentity(target)) return current;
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
		[narratorId, closePanels, openUiPreviewPanel, drawerOpen],
	);
	return (
		<Actions.Provider value={enabled ? actions : null}>
			{children}
			{enabled && drawer?.narratorId === narratorId && (
				<Suspense fallback={null}>
					<PreviewDrawer key={previewIdentity(drawer)} target={drawer} onClose={closeDrawer} />
				</Suspense>
			)}
		</Actions.Provider>
	);
}
