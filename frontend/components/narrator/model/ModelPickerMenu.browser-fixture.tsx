import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import "@mantine/notifications/styles.css";
import { Notifications } from "@mantine/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import i18next from "i18next";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { setToken } from "../../../lib/api/client";
import common from "../../../locales/en/common.json";
import narrator from "../../../locales/en/narrator.json";
import narrators from "../../../locales/en/narrators.json";
import settings from "../../../locales/en/settings.json";
import { CreateNarratorLazyModal } from "../CreateNarratorLazyModal";
import { CreateNarratorModal } from "../CreateNarratorModal";
import { ModelPickerMenu } from "./ModelPickerMenu";

const router = createRouter({
	history: createMemoryHistory({ initialEntries: ["/"] }),
	routeTree: createRootRoute(),
});
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const params = new URLSearchParams(location.search);
const initialModel = params.get("initial") ?? undefined;
const Dialog = params.has("lazy") ? CreateNarratorLazyModal : CreateNarratorModal;
setToken("draft-test");
await i18next.init({
	lng: "en",
	resources: { en: { common, narrator, narrators, settings } },
	react: { useSuspense: false },
});
function Fixture() {
	const [opened, setOpened] = useState(true);
	// The home page row uses the picker without a form label.
	if (params.has("bare")) return <ModelPickerMenu value="one:falcon" onChange={() => {}} />;
	return (
		<Dialog
			opened={opened}
			initialCwd="/work"
			initialModel={initialModel}
			onClose={() => setOpened(false)}
		/>
	);
}
createRoot(document.getElementById("root")!).render(
	<MantineProvider>
		<Notifications autoClose={12000} />
		<I18nextProvider i18n={i18next}>
			<QueryClientProvider client={client}>
				<RouterContextProvider router={router}>
					<Fixture />
				</RouterContextProvider>
			</QueryClientProvider>
		</I18nextProvider>
	</MantineProvider>,
);
