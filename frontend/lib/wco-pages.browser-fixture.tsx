/**
 * Browser fixture of the full-bleed and sticky pages under the Window Controls Overlay: the real
 * `/messages` and `/settings` routes and the bot page (`BotChatPage`), inside the app's shell laid
 * out by its own CSS (`safe-area.css`: AppShell.Main is the one vertical scroller; `wco.css` with
 * the shell's two WCO drag strips above Main). The test server answers the few API reads they
 * make (`wco-pages.browser.test.ts`); `/settings` gets a tall stand-in page so it scrolls.
 */
import "@mantine/core/styles.css";
import "../styles/safe-area.css";
import "../styles/wco.css";
import { AppShell, MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	type AnyRoute,
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import i18next from "i18next";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { BotChatPage } from "../components/chat/BotChatPage";
import { ConfirmDialogProvider } from "../components/common/ConfirmDialogProvider";
import { ImageViewerProvider } from "../components/common/ImageViewerProvider";
import chatEn from "../locales/en/chat.json";
import commonEn from "../locales/en/common.json";
import narratorEn from "../locales/en/narrator.json";
import navEn from "../locales/en/nav.json";
import settingsEn from "../locales/en/settings.json";
import { Route as MessagesRouteImport } from "../routes/messages";
import { Route as SettingsRouteImport } from "../routes/settings";
import {
	APP_SHELL_CLASSNAME,
	APP_SHELL_MAIN_CLASSNAME,
	APP_SHELL_MAIN_ID,
	installAuthenticatedAppShellRootLock,
} from "./safe-area";
import { WCO_ATTRIBUTE } from "./wco";

const instance = i18next.createInstance();
await instance.use(initReactI18next).init({
	lng: "en",
	resources: {
		en: {
			chat: chatEn,
			common: commonEn,
			narrator: narratorEn,
			nav: navEn,
			settings: settingsEn,
		},
	},
	interpolation: { escapeValue: false },
	react: { useSuspense: false },
});

installAuthenticatedAppShellRootLock();

function Shell() {
	return (
		<AppShell
			className={APP_SHELL_CLASSNAME}
			layout="alt"
			header={{ height: 0 }}
			navbar={{ width: 250, breakpoint: "sm", collapsed: { mobile: true } }}
			padding="md"
		>
			<AppShell.Navbar>
				<div style={{ padding: 12 }}>Sidebar</div>
			</AppShell.Navbar>
			<AppShell.Main id={APP_SHELL_MAIN_ID} className={APP_SHELL_MAIN_CLASSNAME}>
				{/* The shell's WCO drag strips (AuthenticatedAppLayout), shown only under WCO. */}
				<div className="nf-wco-top-gap" aria-hidden />
				<div className="nf-wco-main-strip" aria-hidden />
				<Outlet />
			</AppShell.Main>
		</AppShell>
	);
}

const rootRoute = createRootRoute({ component: Shell });
// The generated route tree registers file routes the same way (routeTree.gen.ts).
const messagesRoute = MessagesRouteImport.update({
	id: "/messages",
	path: "/messages",
	getParentRoute: () => rootRoute,
} as never);
const settingsRoute = SettingsRouteImport.update({
	id: "/settings",
	path: "/settings",
	getParentRoute: () => rootRoute,
} as never);
const settingsPageRoute = createRoute({
	getParentRoute: () => settingsRoute as never,
	path: "/appearance",
	component: () => (
		<div data-testid="settings-tall" style={{ height: 3000 }}>
			Settings page
		</div>
	),
});
const botRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/bot",
	component: () => <BotChatPage narratorId="bot-1" title="Helper" onMonitor={() => {}} />,
});
const routeTree: AnyRoute = rootRoute.addChildren([
	messagesRoute as AnyRoute,
	(settingsRoute as AnyRoute).addChildren([settingsPageRoute as unknown as AnyRoute]),
	botRoute,
]);

let root: Root | null = null;

export function ready(): boolean {
	return true;
}

/** Mount the shell at `path` (a fresh router and query cache each time). */
export function open(path: string): void {
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	root?.unmount();
	root = createRoot(document.getElementById("root") as HTMLElement);
	root.render(
		<I18nextProvider i18n={instance}>
			<QueryClientProvider client={queryClient}>
				<MantineProvider forceColorScheme="dark">
					{/* The app's providers above every page (CoreProviders; the bot composer reads them). */}
					<ConfirmDialogProvider>
						<ImageViewerProvider>
							<RouterProvider router={router} />
						</ImageViewerProvider>
					</ConfirmDialogProvider>
				</MantineProvider>
			</QueryClientProvider>
		</I18nextProvider>,
	);
}

/** Emulate the overlay as the team page fixture does (`team-page.browser-fixture.tsx:setWco`). */
export function setWco(
	side: "right" | null,
	geometry: { height: number; inset: number } = { height: 33, inset: 138 },
): void {
	const html = document.documentElement;
	if (!side) {
		html.removeAttribute(WCO_ATTRIBUTE);
		for (const name of ["--nf-wco-strip-height", "--nf-wco-inset-right", "--nf-wco-inset-left"])
			html.style.removeProperty(name);
		return;
	}
	html.style.setProperty("--nf-wco-strip-height", `${geometry.height}px`);
	html.style.setProperty("--nf-wco-inset-right", `${geometry.inset}px`);
	html.style.setProperty("--nf-wco-inset-left", "0px");
	html.setAttribute(WCO_ATTRIBUTE, side);
}

export function count(selector: string): number {
	return document.querySelectorAll(selector).length;
}

/** How far AppShell.Main and the document can scroll vertically (0: the page fits). */
export function overflow(): { main: number; document: number } {
	const scroller = document.scrollingElement as HTMLElement;
	const main = document.querySelector<HTMLElement>(".nf-app-shell-main");
	return {
		main: main ? main.scrollHeight - main.clientHeight : -1,
		document: scroller.scrollHeight - scroller.clientHeight,
	};
}

export function scrollMain(top: number): void {
	const main = document.querySelector<HTMLElement>(".nf-app-shell-main");
	if (main) main.scrollTop = top;
}

/** The first drawn element's box (rounded), or null. */
export function box(
	selector: string,
): { top: number; bottom: number; left: number; right: number; height: number } | null {
	const element = [...document.querySelectorAll<HTMLElement>(selector)].find(
		(candidate) => candidate.getBoundingClientRect().height > 0,
	);
	if (!element) return null;
	const rect = element.getBoundingClientRect();
	return {
		top: Math.round(rect.top),
		bottom: Math.round(rect.bottom),
		left: Math.round(rect.left),
		right: Math.round(rect.right),
		height: Math.round(rect.height),
	};
}

/** Every title-bar row: its box, its marks and its window-drag region. */
export function titlebarRows(): {
	top: number;
	height: number;
	right: number;
	end: boolean;
	region: string;
}[] {
	return [...document.querySelectorAll<HTMLElement>("[data-nf-titlebar-row]")].map((row) => {
		const rect = row.getBoundingClientRect();
		return {
			top: Math.round(rect.top),
			height: Math.round(rect.height),
			right: Math.round(rect.right),
			end: row.hasAttribute("data-nf-titlebar-end"),
			region: getComputedStyle(row).getPropertyValue("-webkit-app-region"),
		};
	});
}

/** The right edges and regions of the controls inside title-bar rows. */
export function titlebarControls(): { right: number; region: string }[] {
	return [
		...document.querySelectorAll<HTMLElement>(
			"[data-nf-titlebar-row] :is(button, a, [role=button])",
		),
	]
		.filter((element) => element.getBoundingClientRect().width > 0)
		.map((element) => ({
			right: Math.round(element.getBoundingClientRect().right),
			region: getComputedStyle(element).getPropertyValue("-webkit-app-region"),
		}));
}
