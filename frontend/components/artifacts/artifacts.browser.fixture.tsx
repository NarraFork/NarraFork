import "@mantine/core/styles.css";
import "@frontend/styles/nav-collapsed.css";
import { MobileNavContext } from "@frontend/components/nav/nav-render-context";
import { confirmAuthUser, setToken } from "@frontend/lib/api/client";
import { listenComposerAppend } from "@frontend/lib/composer-append-queue";
import { mantineTheme } from "@frontend/lib/mantine-theme";
import { readPublicShareToken } from "@frontend/lib/public-share-api";
import en from "@frontend/locales/en/artifacts.json";
import zh from "@frontend/locales/zh-CN/artifacts.json";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ArtifactsPage } from "./ArtifactsPage";
import { PublicArtifactPage } from "./PublicArtifactPage";

const params = new URLSearchParams(location.search);
const i18n = createInstance();
await i18n.init({
	lng: params.get("lang") || "en",
	interpolation: { escapeValue: false },
	resources: { en: { artifacts: en, nav: {} }, "zh-CN": { artifacts: zh, nav: {} } },
});
document.documentElement.lang = i18n.language;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const shareId = location.pathname.split("/shared/artifacts/")[1];
// The page might be opened in a browser that already has an authenticated session.
confirmAuthUser(setToken("fixture-private-token"), "author");
listenComposerAppend("session-one", (value) => sessionStorage.setItem("draft", value));
createRoot(document.getElementById("root")!).render(
	<I18nextProvider i18n={i18n}>
		<MantineProvider theme={mantineTheme} forceColorScheme={params.has("dark") ? "dark" : "light"}>
			{shareId ? (
				<PublicArtifactPage shareId={shareId} token={readPublicShareToken(location.hash)} />
			) : (
				<QueryClientProvider client={client}>
					<MobileNavContext.Provider value={{ opened: false, toggle: () => {} }}>
						<ArtifactsPage />
					</MobileNavContext.Provider>
				</QueryClientProvider>
			)}
		</MantineProvider>
	</I18nextProvider>,
);
