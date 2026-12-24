import "@mantine/core/styles.css";
import "@frontend/styles/wco.css";
import { ImageViewerProvider } from "@frontend/components/common/ImageViewerProvider";
import { bindDockWcoControls } from "@frontend/components/dockview/dock-wco";
import { DockviewSurface } from "@frontend/components/dockview/DockviewSurface";
import {
	dockPanelId,
	NARRATOR_DOCK_COMPONENT,
} from "@frontend/components/narrator/dock/dock-panel-types";
import {
	NarratorDockProvider,
	useNarratorDockContext,
} from "@frontend/components/narrator/dock/NarratorDockContext";
import { RenderLodCtx } from "@frontend/components/narrator/lod/RenderLodCtx";
import { notifyPluginThemeChanged } from "@frontend/components/plugins/host-presentation";
import { clearToken, confirmAuthUser, setToken } from "@frontend/lib/api/client";
import { mantineTheme } from "@frontend/lib/mantine-theme";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import { MOBILE_VIEWPORT_MEDIA_QUERY } from "@frontend/lib/responsive";
import { useWcoTitlebarRows } from "@frontend/lib/wco-titlebar";
import { MantineProvider } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { GEN_UI_CARD_HEADER } from "@shared/gen-ui-files";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import type { DockviewApi } from "dockview-react";
import { createInstance } from "i18next";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { useOpenCanvas } from "./canvas-navigation";
import { GenUICard } from "./GenUICard";
import { PreviewHost } from "./PreviewHost";
import { UiPreviewDockPanel } from "./PreviewWindow";
import { fileReference } from "./test-fixtures";

const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const i18n = createInstance();
await i18n.init({
	lng: "en",
	interpolation: { escapeValue: false },
	resources: {
		en: {
			narrator: {
				genUi: {
					title: "UI",
					reload: "Refresh",
					viewConversation: "View conversation",
					offlineTitle: "Offline preview · {{title}}",
					loading: "Building files",
					loadFailed: "Build failed",
					renderFailed: "Render failed",
					staticPreview: "Shared preview unavailable",
					unavailable: "Preview unavailable",
					formEnded: "This form has closed",
					navigationStopped: "Preview navigated away; a request may already have been sent.",
					expand: "Open in sidebar",
					promptConfirm: "Send this to the chat? {{text}}",
					promptSend: "Send",
					linkConfirm: "Open {{url}}?",
					linkOpen: "Open",
					cancel: "Cancel",
					sendFailed: "Send failed",
					formFailed: "Answer failed",
					formConfirm: "Submit this answer? {{text}}",
				},
			},
		},
	},
});
function login() {
	const generation = setToken("fixture-private-token");
	confirmAuthUser(generation, "actor");
	return generation;
}
const initialGeneration = login();

const narratorId = "narrator-id";
// Keep the panel components stable while the virtual row updates or leaves the viewport.
const ChatContent = createContext<ReactNode>(null);
const components = {
	[NARRATOR_DOCK_COMPONENT.chat]: () => useContext(ChatContent),
	[NARRATOR_DOCK_COMPONENT["ui-preview"]]: UiPreviewDockPanel,
};

let dockApi: DockviewApi | undefined;

// Workspace temporary resources are single-panel floating groups without a tab strip.
function floatPreview() {
	const panel = dockApi?.activePanel;
	if (!dockApi || !panel || panel.params?.panelType !== "ui-preview")
		throw new Error("No active preview panel");
	dockApi.addFloatingGroup(panel);
	panel.group.header.hidden = true;
	return panel.api.location.type;
}

function DesktopDock() {
	const dock = useNarratorDockContext();
	const binding = useRef<ReturnType<typeof bindDockWcoControls>>(null);
	useEffect(
		() => () => {
			binding.current?.dispose();
			dockApi = undefined;
		},
		[],
	);
	if (!dock) throw new Error("Missing narrator dock provider");
	return (
		<DockviewSurface
			apiRef={dock.apiRef}
			components={components}
			defaultRenderer="always"
			surfaceId={`focus:${narratorId}`}
			onReady={(api) => {
				dockApi = api;
				const chat = api.addPanel({
					id: dockPanelId("chat"),
					component: NARRATOR_DOCK_COMPONENT.chat,
					// Restored single-session layouts take narratorId from their provider.
					params: { panelType: "chat" },
				});
				chat.group.header.hidden = true;
				binding.current = bindDockWcoControls(api, chat.id);
			}}
		/>
	);
}

// Outside the chat and its dock, just like the task center.
function TaskLauncher() {
	const openCanvas = useOpenCanvas();
	return (
		<button
			id="task-launcher"
			onClick={() =>
				openCanvas(
					{ narratorId: "creator", toolUseId: "prototype", toolCallId: "call1" },
					{ conversationId: narratorId, targetNarratorId: "designer" },
				)
			}
			hidden
		>
			Open task
		</button>
	);
}

function Fixture() {
	const mobile = useMediaQuery(MOBILE_VIEWPORT_MEDIA_QUERY);
	const titlebar = useWcoTitlebarRows(!mobile);
	const [scheme, setScheme] = useState<"light" | "dark">("dark");
	const [mounted, setMounted] = useState(true);
	const [other, setOther] = useState<typeof fileReference>();
	const [shared, setShared] = useState(false);
	const [shownAt, setShownAt] = useState<string | undefined>(undefined);
	const [display, setDisplay] = useState<"panel" | "link">();
	const [waiting, setWaiting] = useState<boolean | "ended">(false);
	const [generation, setGeneration] = useState(initialGeneration);
	Object.assign(window, {
		previewFixture: {
			theme: setScheme,
			mount: setMounted,
			other: setOther,
			floatPreview,
			activePanel: () => dockApi?.activePanel?.params?.panelType,
			previews: () =>
				dockApi?.panels
					.filter((panel) => panel.params?.panelType === "ui-preview")
					.map((panel) => ({ id: panel.id, ...panel.params })),
			share: setShared,
			show: setShownAt,
			display: setDisplay,
			emit: (frame: Record<string, unknown>) => narratorWSManager.dispatchLocalFrame(frame),
			back: () => router.history.back(),
			wait: setWaiting,
			logout: clearToken,
			// After login the host reloads the private conversation. switchAccount alone leaves stale rows mounted.
			login: () => setGeneration(login()),
			switchAccount: () => setToken("fixture-other-account"),
			tokens: (css: string) => {
				let style = document.getElementById("fixture-theme");
				if (!style) {
					style = document.createElement("style");
					style.id = "fixture-theme";
					document.head.appendChild(style);
				}
				style.textContent = css;
				notifyPluginThemeChanged();
			},
		},
	});
	const chat = (
		<PreviewHost narratorId={narratorId} enabled={!shared}>
			<div id="chat">
				{mounted && (
					<GenUICard
						key={generation}
						narratorId={narratorId}
						toolCallId={fileReference.toolCallId}
						file={waiting === "ended" ? null : fileReference}
						endedForm={waiting === "ended" ? { toolUseId: fileReference.toolUseId } : undefined}
						inline={
							waiting === true ? { live: false, formToolUseId: fileReference.toolUseId } : undefined
						}
						publicSummary={shared}
						appShownAt={shownAt}
						display={display}
						height={
							shared || waiting === "ended"
								? 88
								: waiting || (shownAt && !display)
									? 400
									: GEN_UI_CARD_HEADER
						}
					/>
				)}
				{other && (
					<div id="other-card">
						<GenUICard
							narratorId={narratorId}
							toolCallId={other.toolCallId}
							file={other}
							display={other.previewOnly ? "link" : undefined}
							publicSummary={shared}
							height={shared ? 88 : GEN_UI_CARD_HEADER}
						/>
					</div>
				)}
			</div>
		</PreviewHost>
	);
	return (
		<I18nextProvider i18n={i18n}>
			<MantineProvider theme={mantineTheme} forceColorScheme={scheme}>
				<RouterContextProvider router={router}>
					<QueryClientProvider client={client}>
						<ImageViewerProvider>
							<TaskLauncher />
							<RenderLodCtx.Provider value={{ lod: 5, interactive: !shared }}>
								<div ref={titlebar} data-nf-wco-titlebar style={{ height: "100dvh" }}>
									{mobile ? (
										chat
									) : (
										<NarratorDockProvider narratorId={narratorId}>
											<ChatContent.Provider value={chat}>
												<DesktopDock />
											</ChatContent.Provider>
										</NarratorDockProvider>
									)}
								</div>
							</RenderLodCtx.Provider>
						</ImageViewerProvider>
					</QueryClientProvider>
				</RouterContextProvider>
			</MantineProvider>
		</I18nextProvider>
	);
}
createRoot(document.getElementById("root") as HTMLElement).render(<Fixture />);
