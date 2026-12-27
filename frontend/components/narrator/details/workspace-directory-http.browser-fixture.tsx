/**
 * Browser fixture for changing a session's directory over plain HTTP: the REAL details
 * panel, or with `?view=dialog` the header's REAL device directory dialog. Hooks and the
 * API client are real too; the test's own server answers `/api/*`.
 */
import { MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { createInstance } from "i18next";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import common from "../../../locales/en/common.json";
import narrator from "../../../locales/en/narrator.json";
import { DeviceDirectoryDialog } from "../header/DeviceDirectoryDialog";
import { NarratorDetailsPanel } from "./NarratorDetailsPanel";

import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";

const dialog = new URLSearchParams(location.search).get("view") === "dialog";
const i18n = createInstance();
await i18n.init({
	lng: "en",
	fallbackLng: "en",
	defaultNS: "narrator",
	resources: { en: { narrator, common } },
	interpolation: { escapeValue: false },
});
const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});
const router = createRouter({
	history: createMemoryHistory(),
	routeTree: createRootRoute({
		component: () =>
			dialog ? (
				<DeviceDirectoryDialog
					narratorId="n1"
					deviceId="remote"
					deviceName="CloudStack"
					onClose={() => {}}
				/>
			) : (
				<NarratorDetailsPanel
					opened
					onClose={() => {}}
					narratorId="n1"
					narrator={{ id: "n1", type: "primary", status: "idle", defaultDeviceId: "remote" }}
					viewers={[]}
				/>
			),
	}),
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
	<I18nextProvider i18n={i18n}>
		<MantineProvider>
			<QueryClientProvider client={queryClient}>
				<Notifications />
				<RouterProvider router={router} />
			</QueryClientProvider>
		</MantineProvider>
	</I18nextProvider>,
);
