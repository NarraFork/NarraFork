/**
 * Browser fixture of the full-bleed and sticky pages under the Window Controls Overlay: the real
 * `/messages`, `/settings` and Outline (`/outline/$spaceId/$blockId`, its dock) routes and the bot
 * page (`BotChatPage`), inside the app's shell laid
 * out by its own CSS (`safe-area.css`: AppShell.Main is the one vertical scroller; `wco.css` with
 * the shell's two WCO drag strips above Main). The test server answers the few API reads they
 * make (`wco-pages.browser.test.ts`); `/settings` gets a tall stand-in page so it scrolls. The
 * shell hands the phone drawer's toggle to the menu buttons and carries the floating fallback, as
 * the app's does (`AuthenticatedAppLayout`), and its sidebar takes the width a test asks for.
 */
import "@mantine/core/styles.css";
import "dockview-react/dist/styles/dockview.css";
import "../components/dockview/theme.css";
import "../styles/nav-collapsed.css";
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
import { MobileNavFallback } from "../components/nav/MobileNavButton";
import { MobileNavContext } from "../components/nav/nav-render-context";
import { WSConnectionAlert } from "../components/WSConnectionAlert";
import chatEn from "../locales/en/chat.json";
import commonEn from "../locales/en/common.json";
import narratorEn from "../locales/en/narrator.json";
import navEn from "../locales/en/nav.json";
import outlineEn from "../locales/en/outline.json";
import settingsEn from "../locales/en/settings.json";
import { Route as MessagesRouteImport } from "../routes/messages";
import { Route as OutlineBlockRouteImport } from "../routes/outline/$spaceId/$blockId";
import { Route as SettingsRouteImport } from "../routes/settings";
import {
	APP_SHELL_CLASSNAME,
	APP_SHELL_MAIN_CLASSNAME,
	APP_SHELL_MAIN_ID,
	installAuthenticatedAppShellRootLock,
} from "./safe-area";
import { WCO_ATTRIBUTE } from "./wco";
import { removeWSStatus, setWSStatus } from "./ws-status";

const instance = i18next.createInstance();
await instance.use(initReactI18next).init({
	lng: "en",
	resources: {
		en: {
			chat: chatEn,
			common: commonEn,
			narrator: narratorEn,
			nav: navEn,
			outline: outlineEn,
			settings: settingsEn,
		},
	},
	interpolation: { escapeValue: false },
	react: { useSuspense: false },
});

installAuthenticatedAppShellRootLock();

/** The app sidebar's width (the real shell's navbar: 250–480 px, a drawer on phones). */
let navWidth = 250;
const navToggles: string[] = [];
/** The phone drawer's toggle, as the app shell hands it to the menu buttons. */
const mobileNav = { opened: false, toggle: () => navToggles.push("menu") };

function Shell() {
	return (
		<AppShell
			className={APP_SHELL_CLASSNAME}
			layout="alt"
			header={{ height: 0 }}
			navbar={{ width: navWidth, breakpoint: "sm", collapsed: { mobile: true } }}
			padding="md"
		>
			<AppShell.Navbar>
				<div style={{ padding: 12 }}>Sidebar</div>
			</AppShell.Navbar>
			<MobileNavContext.Provider value={mobileNav}>
				<AppShell.Main id={APP_SHELL_MAIN_ID} className={APP_SHELL_MAIN_CLASSNAME}>
					{/* The phone's floating menu button, for pages whose title row has none. */}
					<MobileNavFallback />
					{/* The shell's WCO drag strips (AuthenticatedAppLayout), shown only under WCO. */}
					<div className="nf-wco-top-gap" aria-hidden />
					<div className="nf-wco-main-strip" aria-hidden />
					<Outlet />
				</AppShell.Main>
				{/* The connection banner, last as in AuthenticatedAppLayout. */}
				<WSConnectionAlert />
			</MobileNavContext.Provider>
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
const outlineRoute = OutlineBlockRouteImport.update({
	id: "/outline/$spaceId/$blockId",
	path: "/outline/$spaceId/$blockId",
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
	outlineRoute as AnyRoute,
]);

let root: Root | null = null;

export function ready(): boolean {
	return true;
}

let history: ReturnType<typeof createMemoryHistory>;
export function back() {
	history.back();
}

/** Mount the shell at `path` (a fresh router and query cache each time). */
export function open(path: string, sidebarWidth = 250, previous?: string): void {
	navWidth = sidebarWidth;
	history = createMemoryHistory({ initialEntries: previous ? [previous, path] : [path] });
	const router = createRouter({ routeTree, history });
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

/**
 * The overlay's API as the browser exposes it, read by the docks (`dockview/dock-wco.ts`) for the
 * title bar's height; the pages read the attribute and the variables below.
 */
const overlay = Object.assign(new EventTarget(), {
	visible: false,
	rect: { x: 0, y: 0, width: 0, height: 0 },
	getTitlebarAreaRect() {
		return this.rect;
	},
});
Object.defineProperty(navigator, "windowControlsOverlay", { value: overlay, configurable: true });

/** Emulate the overlay: the window buttons on `side`, the strip `geometry.height` tall. */
export function setWco(
	side: "right" | null,
	geometry: { height: number; inset: number } = { height: 33, inset: 138 },
): void {
	const html = document.documentElement;
	overlay.visible = !!side;
	overlay.rect = side
		? { x: 0, y: 0, width: window.innerWidth - geometry.inset, height: geometry.height }
		: { x: 0, y: 0, width: 0, height: 0 };
	if (!side) {
		html.removeAttribute(WCO_ATTRIBUTE);
		for (const name of ["--nf-wco-strip-height", "--nf-wco-inset-right", "--nf-wco-inset-left"])
			html.style.removeProperty(name);
	} else {
		html.style.setProperty("--nf-wco-strip-height", `${geometry.height}px`);
		html.style.setProperty("--nf-wco-inset-right", `${geometry.inset}px`);
		html.style.setProperty("--nf-wco-inset-left", "0px");
		html.setAttribute(WCO_ATTRIBUTE, side);
	}
	overlay.dispatchEvent(new Event("geometrychange"));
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

/** Report the real-time connection as lost (shows the connection banner) or back. */
export function setConnectionLost(lost: boolean): void {
	if (lost) setWSStatus("fixture", { label: "Fixture", connected: false });
	else removeWSStatus("fixture");
}

/** Every menu button (inline or the floating fallback): whether a click at its centre reaches it. */
export function menuButtons(): { kind: string; right: number; reached: boolean }[] {
	return [
		...document.querySelectorAll<HTMLElement>(
			"[data-mobile-nav-button], [data-mobile-nav-fallback]",
		),
	]
		.filter((element) => element.getBoundingClientRect().width > 0)
		.map((element) => {
			const rect = element.getBoundingClientRect();
			const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
			return {
				kind: element.hasAttribute("data-mobile-nav-fallback") ? "fallback" : "inline",
				right: Math.round(rect.right),
				reached: !!hit && (element === hit || element.contains(hit)),
			};
		});
}

/** The connection banner's box, or null when it is not shown. */
export function connectionBanner(): {
	left: number;
	right: number;
	top: number;
	bottom: number;
} | null {
	const banner = document.querySelector<HTMLElement>("[data-ws-connection-alert]");
	if (!banner) return null;
	const rect = banner.getBoundingClientRect();
	return {
		left: Math.round(rect.left),
		right: Math.round(rect.right),
		top: rect.top,
		bottom: rect.bottom,
	};
}

/** How often the phone drawer's toggle was pressed. */
export function navToggleCount(): number {
	return navToggles.length;
}

/** The window-drag region that decides a point of `element`: its own, else its nearest ancestor's. */
function regionOf(element: Element): string {
	for (let node: Element | null = element; node; node = node.parentElement) {
		const region = getComputedStyle(node).getPropertyValue("-webkit-app-region").trim();
		if (region === "drag" || region === "no-drag") return region;
	}
	return "none";
}

/**
 * Every drawn control on the page (a title-bar root): its box, whether a click at its centre
 * reaches it, the drag region deciding that point, and whether it is in a title-bar row.
 */
export function pageControls(): {
	label: string;
	left: number;
	right: number;
	top: number;
	bottom: number;
	reached: boolean;
	region: string;
	inTitlebarRow: boolean;
}[] {
	const root = document.querySelector("[data-nf-wco-titlebar]");
	if (!root) return [];
	return [...root.querySelectorAll<HTMLElement>("button, a, input, textarea, [role=button]")]
		.filter((element) => {
			const rect = element.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0;
		})
		.map((element) => {
			const rect = element.getBoundingClientRect();
			const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
			return {
				label: (
					element.getAttribute("aria-label") ||
					element.textContent ||
					element.tagName
				).trim(),
				left: Math.round(rect.left),
				right: Math.round(rect.right),
				top: Math.round(rect.top),
				bottom: Math.round(rect.bottom),
				reached: !!hit && (element === hit || element.contains(hit)),
				region: regionOf(element),
				inTitlebarRow: !!element.closest("[data-nf-titlebar-row]"),
			};
		});
}

/** The band a title-bar page draws when its rows sit below the window buttons, or null. */
export function belowBand(): { height: number; region: string } | null {
	const root = document.querySelector<HTMLElement>("[data-nf-wco-titlebar]");
	if (!root) return null;
	const style = getComputedStyle(root, "::before");
	if (style.content === "none" || style.content === "normal") return null;
	return {
		height: Math.round(Number.parseFloat(style.height)),
		region: style.getPropertyValue("-webkit-app-region").trim(),
	};
}

/**
 * The Outline dock's tab strips with the tabs and close buttons in them: their boxes, marks, the
 * drag region deciding each point, and whether a click at a control's centre reaches it.
 */
export function dockStrips(): {
	top: number;
	left: number;
	right: number;
	height: number;
	row: boolean;
	end: boolean;
	below: boolean;
	voidRegion: string;
	voidUserDrag: string;
	tabs: {
		label: string;
		top: number;
		right: number;
		bottom: number;
		region: string;
		draggable: boolean;
		reached: boolean;
		active: boolean;
	}[];
}[] {
	const reached = (element: Element) => {
		const rect = element.getBoundingClientRect();
		const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
		return !!hit && (element === hit || element.contains(hit));
	};
	return [...document.querySelectorAll<HTMLElement>(".dv-tabs-and-actions-container")]
		.filter((strip) => strip.getBoundingClientRect().height > 0)
		.map((strip) => {
			const rect = strip.getBoundingClientRect();
			const blank = strip.querySelector(".dv-void-container");
			return {
				top: Math.round(rect.top),
				left: Math.round(rect.left),
				right: Math.round(rect.right),
				height: Math.round(rect.height),
				row: strip.hasAttribute("data-nf-titlebar-row"),
				end: strip.hasAttribute("data-nf-titlebar-end"),
				below: !!strip.closest("[data-nf-wco-below-controls]"),
				voidRegion: blank ? regionOf(blank) : "none",
				voidUserDrag: blank
					? getComputedStyle(blank).getPropertyValue("-webkit-user-drag").trim()
					: "",
				tabs: [...strip.querySelectorAll<HTMLElement>(".dv-tab")].map((tab) => {
					const box = tab.getBoundingClientRect();
					return {
						label: (tab.textContent ?? "").trim(),
						top: Math.round(box.top),
						right: Math.round(box.right),
						bottom: Math.round(box.bottom),
						region: regionOf(tab),
						draggable: tab.draggable,
						reached: reached(tab),
						active: tab.classList.contains("dv-active-tab"),
					};
				}),
			};
		});
}

/** The centre of the dock's `index`th tab (in document order), for a real mouse click there. */
export function tabCenter(index: number): { x: number; y: number } | null {
	const tab = document.querySelectorAll<HTMLElement>(".dv-tab")[index];
	if (!tab) return null;
	const rect = tab.getBoundingClientRect();
	return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

/** Whether the shell's own WCO drag strip above Main is drawn, and its height. */
export function shellStrip(): number {
	const strip = document.querySelector(".nf-wco-main-strip");
	return strip ? Math.round(strip.getBoundingClientRect().height) : 0;
}

/**
 * Each drawn dock panel's content layer (dockview renders it outside its group, positioned over
 * the group's content area) against that area: how far its top is off, in px (0: in place).
 */
export function overlayGaps(): number[] {
	const areas = [...document.querySelectorAll<HTMLElement>(".dv-content-container")]
		.map((element) => element.getBoundingClientRect())
		.filter((rect) => rect.height > 0);
	return [...document.querySelectorAll<HTMLElement>(".dv-render-overlay")]
		.filter(
			(layer) =>
				getComputedStyle(layer).visibility !== "hidden" && layer.getBoundingClientRect().height > 0,
		)
		.map((layer) => {
			const rect = layer.getBoundingClientRect();
			const area = areas.find(
				(candidate) =>
					Math.abs(candidate.left - rect.left) < 1 && Math.abs(candidate.width - rect.width) < 1,
			);
			return area ? Math.round(rect.top - area.top) : Number.NaN;
		});
}

/** The dock's tab-overflow buttons: box, drag region, and whether a click at the centre lands. */
export function overflowControls(): {
	top: number;
	right: number;
	bottom: number;
	region: string;
	reached: boolean;
}[] {
	return [...document.querySelectorAll<HTMLElement>(".dv-tabs-overflow-dropdown-root")]
		.filter((element) => element.getBoundingClientRect().width > 0)
		.map((element) => {
			const rect = element.getBoundingClientRect();
			const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
			return {
				top: Math.round(rect.top),
				right: Math.round(rect.right),
				bottom: Math.round(rect.bottom),
				region: regionOf(element),
				reached: !!hit && (element === hit || element.contains(hit)),
			};
		});
}

/** The centre of the dock's vertical sash nearest `x` (between two side-by-side groups). */
export function sashNear(x: number): { x: number; y: number } | null {
	const sashes = [...document.querySelectorAll<HTMLElement>(".dv-sash")]
		.map((sash) => sash.getBoundingClientRect())
		.filter((rect) => rect.width > 0 && rect.height > rect.width);
	sashes.sort((a, b) => Math.abs(a.left - x) - Math.abs(b.left - x));
	const sash = sashes[0];
	return sash ? { x: sash.left + sash.width / 2, y: sash.top + sash.height / 2 } : null;
}

/** The dock tab a click at (`x`, `y`) lands on: whether it is the active one, and its region. */
export function hitTab(x: number, y: number): { active: boolean; region: string } | null {
	const tab = document.elementFromPoint(x, y)?.closest<HTMLElement>(".dv-tab");
	return tab ? { active: tab.classList.contains("dv-active-tab"), region: regionOf(tab) } : null;
}
