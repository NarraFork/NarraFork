import "@mantine/core/styles.css";
import { RenderLodCtx } from "@frontend/components/narrator/lod/RenderLodCtx";
import { notifyPluginThemeChanged } from "@frontend/components/plugins/host-presentation";
import { clearToken, setToken } from "@frontend/lib/api/client";
import { mantineTheme } from "@frontend/lib/mantine-theme";
import { MantineProvider, v8CssVariablesResolver } from "@mantine/core";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createInstance } from "i18next";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { GenUICard } from "./GenUICard";
import { PreviewHost } from "./PreviewHost";
import { fileReference } from "./test-fixtures";

const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const i18n = createInstance();
await i18n.init({
	lng: "en",
	interpolation: { escapeValue: false },
	resources: {
		en: {
			narrator: {
				genUi: {
					title: "UI",
					currentFiles: "Current files",
					open: "Open preview",
					reload: "Refresh from files",
					loading: "Building files",
					loadFailed: "Build failed",
					renderFailed: "Render failed",
					staticPreview: "Shared preview unavailable",
					untrustedPreview:
						"Do not preview secret files or enter passwords or tokens; code may navigate away.",
					navigationStopped: "Preview navigated away; a request may already have been sent.",
					historyUnavailable: "Current files · history rollback unavailable",
					run: "Run",
					notRunning: "Not running",
					expand: "Expand",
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
setToken("fixture-private-token");

function Fixture() {
	const [scheme, setScheme] = useState<"light" | "dark">("dark");
	const [mounted, setMounted] = useState(true);
	const [shared, setShared] = useState(false);
	const [shownAt, setShownAt] = useState<string | undefined>(undefined);
	const [waiting, setWaiting] = useState(false);
	const [login, setLogin] = useState(0);
	Object.assign(window, {
		previewFixture: {
			theme: setScheme,
			mount: setMounted,
			share: setShared,
			show: setShownAt,
			back: () => router.history.back(),
			wait: setWaiting,
			logout: clearToken,
			// After login the host reloads the private conversation. switchAccount alone leaves stale rows mounted.
			login: () => setLogin(setToken("fixture-private-token")),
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
	return (
		<I18nextProvider i18n={i18n}>
			<MantineProvider
				theme={mantineTheme}
				cssVariablesResolver={v8CssVariablesResolver}
				forceColorScheme={scheme}
			>
				<RouterContextProvider router={router}>
					<RenderLodCtx.Provider value={{ lod: 5, interactive: !shared }}>
						<div style={{ height: "100dvh" }}>
							<PreviewHost narratorId="narrator/id" enabled={!shared}>
								{mounted && (
									<GenUICard
										key={login}
										narratorId="narrator/id"
										file={fileReference}
										inline={
											waiting ? { live: false, formToolUseId: fileReference.toolUseId } : undefined
										}
										publicSummary={shared}
										appShownAt={shownAt}
										height={shownAt ? 400 : 88}
									/>
								)}
							</PreviewHost>
						</div>
					</RenderLodCtx.Provider>
				</RouterContextProvider>
			</MantineProvider>
		</I18nextProvider>
	);
}
createRoot(document.getElementById("root") as HTMLElement).render(<Fixture />);
