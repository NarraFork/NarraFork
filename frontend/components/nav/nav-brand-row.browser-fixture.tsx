/**
 * Browser fixture of the sidebar's brand row (`NavTopSection`): the real component in the app's
 * shell, with the sidebar as wide as a test asks and a workspace open, so `WorkspaceSwitcher`
 * shows its name. The test server answers the workspace list and the instance's branding (its
 * name, when a test renames it); every other read fails, which the row shows as it would (the
 * bell's unknown count).
 */
import "@mantine/core/styles.css";
import "../../styles/nav-collapsed.css";
import { AppShell, MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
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
import commonEn from "../../locales/en/common.json";
import navEn from "../../locales/en/nav.json";
import { NavTopSection } from "./NavTopSection";

const instance = i18next.createInstance();
await instance.use(initReactI18next).init({
	lng: "en",
	resources: { en: { common: commonEn, nav: navEn } },
	interpolation: { escapeValue: false },
	react: { useSuspense: false },
});

/** The sidebar's width (the app's: 180–480 px). */
let navWidth = 250;

function Shell() {
	return (
		<AppShell layout="alt" navbar={{ width: navWidth, breakpoint: "sm" }} padding="md">
			<AppShell.Navbar p="md" data-testid="navbar">
				<NavTopSection onToggleCollapsed={() => {}} statusBadges={null} />
			</AppShell.Navbar>
			<AppShell.Main>
				<Outlet />
			</AppShell.Main>
		</AppShell>
	);
}

const rootRoute = createRootRoute({ component: Shell });
const workspaceRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/narrators/workspace/$workspaceId",
	component: () => null,
});
const routeTree = rootRoute.addChildren([workspaceRoute]);

let root: Root | null = null;

export function ready(): boolean {
	return true;
}

/** Mount the shell on `workspaceId`'s page, the sidebar `sidebarWidth` wide. */
export function open(workspaceId: string, sidebarWidth: number): void {
	navWidth = sidebarWidth;
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [`/narrators/workspace/${workspaceId}`] }),
	});
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	root?.unmount();
	root = createRoot(document.getElementById("root") as HTMLElement);
	root.render(
		<I18nextProvider i18n={instance}>
			<QueryClientProvider client={queryClient}>
				<MantineProvider forceColorScheme="dark">
					<RouterProvider router={router} />
				</MantineProvider>
			</QueryClientProvider>
		</I18nextProvider>,
	);
}

interface Box {
	left: number;
	right: number;
	width: number;
}

function box(selector: string): Box | null {
	const el = document.querySelector(selector);
	if (!el) return null;
	const { left, right, width } = el.getBoundingClientRect();
	return { left, right, width };
}

/** Whether a click at the middle of `selector`'s box lands on it (nothing painted over it). */
function hittable(selector: string): boolean {
	const el = document.querySelector(selector);
	if (!el) return false;
	const { left, top, width, height } = el.getBoundingClientRect();
	const hit = document.elementFromPoint(left + width / 2, top + height / 2);
	return !!hit && (hit === el || el.contains(hit));
}

/** Where the row's items are, and whether the brand and the workspace's name fit their boxes. */
export function measure() {
	const title = document.querySelector<HTMLElement>(".nf-nav-brand .mantine-Title-root");
	const name = document.querySelector<HTMLElement>(".nf-workspace-switcher-title");
	return {
		navbar: box('[data-testid="navbar"]'),
		brand: box(".nf-nav-brand"),
		brandText: title?.textContent ?? null,
		brandTextWidth: title?.scrollWidth ?? null,
		brandTruncated: title ? title.scrollWidth > title.clientWidth : null,
		version: box("[data-nav-version]"),
		workspace: name ? box('button[aria-label="Workspaces"]') : null,
		workspaceNameTruncated: name ? name.scrollWidth > name.clientWidth : null,
		bell: box('[data-testid="notification-bell"]'),
		bellHittable: hittable('[data-testid="notification-bell"]'),
		workspaceHittable: hittable('button[aria-label="Workspaces"]'),
	};
}
