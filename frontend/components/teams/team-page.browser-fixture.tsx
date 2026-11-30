/**
 * Browser fixture of the team page (the redesign R): the real `TeamPageView` (header, 等你处理,
 * work list, activity, work item drawer) against the test server's team and narrator routes
 * (`team-page.browser.test.ts`), and the project page's teams section. The coordinator's
 * conversation is a stand-in whose composer takes the text the page asks to add (as the real
 * composer does): the narrator panel has its own browser suites. Live refresh rides the app's
 * own narrator socket. The shell carries the phone's menu buttons (inline and floating fallback)
 * as the app does, and is laid out by the app's own shell CSS (`safe-area.css`: the root names the
 * viewport height, AppShell.Main is the one vertical scroller; `wco.css` with the shell's WCO drag
 * strips), so the page's fit and its Window Controls Overlay title bar are measured as in the app.
 */
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "../../styles/nav-collapsed.css";
import "../../styles/safe-area.css";
import "../../styles/wco.css";
import { AppShell, MantineProvider } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createBrowserHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import i18next from "i18next";
import { useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { listenComposerAppend } from "../../lib/composer-append-queue";
import { narratorWSManager } from "../../lib/narrator-ws-manager";
import {
	APP_SHELL_CLASSNAME,
	APP_SHELL_MAIN_CLASSNAME,
	APP_SHELL_MAIN_ID,
	installAuthenticatedAppShellRootLock,
} from "../../lib/safe-area";
import { WCO_ATTRIBUTE } from "../../lib/wco";
import narratorEn from "../../locales/en/narrator.json";
import navEn from "../../locales/en/nav.json";
import projectsEn from "../../locales/en/projects.json";
import narratorZh from "../../locales/zh-CN/narrator.json";
import navZh from "../../locales/zh-CN/nav.json";
import projectsZh from "../../locales/zh-CN/projects.json";
import { MobileNavFallback } from "../nav/MobileNavButton";
import { MobileNavContext } from "../nav/nav-render-context";
import { ProjectTeamCards } from "../project/ProjectTeamCards";
import { CreateTeamModal } from "./CreateTeamModal";
import { TeamPageView } from "./TeamPageView";

const instance = i18next.createInstance();
await instance.use(initReactI18next).init({
	lng: "en",
	// `narrator`: the coordinator's sharing panel in the members drawer (M1); `nav`: the menu button.
	resources: {
		en: { projects: projectsEn, narrator: narratorEn, nav: navEn },
		"zh-CN": { projects: projectsZh, narrator: narratorZh, nav: navZh },
	},
	interpolation: { escapeValue: false },
	react: { useSuspense: false },
});

let root: Root | null = null;
let queryClient: QueryClient | null = null;
let mounted: React.ReactNode = null;
let scheme: "light" | "dark" = "light";
/** The app sidebar's width (the real shell's navbar: 250–480 px, hidden on phones). */
let navWidth = 250;
const opened: string[] = [];
/** The phone drawer's toggle, as the app shell hands it to the menu buttons. */
const mobileNav = { opened: false, toggle: () => opened.push("menu") };
// The team communication drawer uses real browser Back without replacing the fixture page.
installAuthenticatedAppShellRootLock();
const router = createRouter({ routeTree: createRootRoute(), history: createBrowserHistory() });

function render(): void {
	if (!root || !queryClient) return;
	root.render(
		<I18nextProvider i18n={instance}>
			<QueryClientProvider client={queryClient}>
				<MantineProvider forceColorScheme={scheme}>
					<Notifications />
					{/* The app's shell: alt layout, a sidebar from the small breakpoint up, md padding. */}
					<AppShell
						className={APP_SHELL_CLASSNAME}
						layout="alt"
						header={{ height: 0 }}
						navbar={{ width: navWidth, breakpoint: "sm", collapsed: { mobile: true } }}
						padding="md"
					>
						<AppShell.Navbar data-testid="app-sidebar">
							<div style={{ padding: 12 }}>Sidebar</div>
						</AppShell.Navbar>
						<MobileNavContext.Provider value={mobileNav}>
							<AppShell.Main
								id={APP_SHELL_MAIN_ID}
								className={APP_SHELL_MAIN_CLASSNAME}
								data-testid="page-frame"
							>
								{/* The shell's WCO drag strips (AuthenticatedAppLayout), shown only under WCO. */}
								<div className="nf-wco-top-gap" aria-hidden />
								<div className="nf-wco-main-strip" aria-hidden data-testid="wco-main-strip" />
								<RouterContextProvider router={router}>{mounted}</RouterContextProvider>
							</AppShell.Main>
							<MobileNavFallback />
						</MobileNavContext.Provider>
					</AppShell>
				</MantineProvider>
			</QueryClientProvider>
		</I18nextProvider>,
	);
}

function mount(node: React.ReactNode): void {
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	root?.unmount();
	root = createRoot(document.getElementById("root") as HTMLElement);
	mounted = node;
	render();
}

export function ready(): boolean {
	return true;
}

/**
 * Emulate the installed PWA's Window Controls Overlay (what `installWcoTracking` publishes) with
 * the window buttons on `side`, or turn it off. Headless Chromium has no `env(titlebar-area-*)`,
 * so the overlay's height and the buttons' width are set the way the WCO browser suites set them.
 */
export function setWco(
	side: "left" | "right" | null,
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
	html.style.setProperty("--nf-wco-inset-right", side === "right" ? `${geometry.inset}px` : "0px");
	html.style.setProperty("--nf-wco-inset-left", side === "left" ? `${geometry.inset}px` : "0px");
	html.setAttribute(WCO_ATTRIBUTE, side);
}

/**
 * How far the document and the shell's main area can scroll vertically (0: the page fits), and
 * the page's box against the window.
 */
export function verticalFit(): {
	documentOverflow: number;
	mainOverflow: number;
	pageTop: number;
	pageBottom: number;
	windowHeight: number;
} {
	const scroller = document.scrollingElement as HTMLElement;
	const main = document.querySelector<HTMLElement>(".nf-app-shell-main");
	const page = document.querySelector("[data-testid=team-page]")?.getBoundingClientRect();
	return {
		documentOverflow: scroller.scrollHeight - scroller.clientHeight,
		mainOverflow: main ? main.scrollHeight - main.clientHeight : -1,
		pageTop: Math.round(page?.top ?? -1),
		pageBottom: Math.round(page?.bottom ?? -1),
		windowHeight: window.innerHeight,
	};
}

/**
 * Scroll the work column's list to its end, as a reader would, and report where its last row and
 * the list's own scrollport end (rounded), or null when the column is not drawn.
 */
export function scrollWorkToEnd(): { rows: number; lastBottom: number; listBottom: number } | null {
	const side = document.querySelector<HTMLElement>("[data-testid=team-side]");
	const viewport = side?.querySelector<HTMLElement>(".mantine-ScrollArea-viewport");
	if (!side || !viewport || viewport.getBoundingClientRect().height === 0) return null;
	viewport.scrollTop = viewport.scrollHeight;
	const rows = [...side.querySelectorAll<HTMLElement>("[data-testid=team-work-row]")].filter(
		(row) => row.getBoundingClientRect().height > 0,
	);
	const last = rows.at(-1);
	if (!last) return null;
	return {
		rows: rows.length,
		lastBottom: Math.round(last.getBoundingClientRect().bottom),
		listBottom: Math.round(viewport.getBoundingClientRect().bottom),
	};
}

/** The element's box (rounded), or null when it is missing or not drawn. */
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

/** The window-drag region every matching visible element declares (`drag`, `no-drag`, `none`). */
export function appRegions(selector: string): string[] {
	return [...document.querySelectorAll<HTMLElement>(selector)]
		.filter((element) => element.getBoundingClientRect().width > 0)
		.map((element) => getComputedStyle(element).getPropertyValue("-webkit-app-region"));
}

/**
 * The interactive controls (buttons, links) inside an element: their right and bottom edges, so a
 * test can tell none reaches under the window buttons.
 */
export function controlsIn(selector: string): { right: number; bottom: number; region: string }[] {
	const root = document.querySelector(selector);
	if (!root) return [];
	return [...root.querySelectorAll<HTMLElement>("button, a, [role=button]")]
		.filter((element) => element.getBoundingClientRect().width > 0)
		.map((element) => {
			const rect = element.getBoundingClientRect();
			return {
				right: Math.round(rect.right),
				bottom: Math.round(rect.bottom),
				region: getComputedStyle(element).getPropertyValue("-webkit-app-region"),
			};
		});
}

/** How many elements under `container` match `selector`. */
export function countIn(container: string, selector: string): number {
	return document.querySelector(container)?.querySelectorAll(selector).length ?? 0;
}

/** Whether the page's queries have all been asked and none is fetching. */
export function idle(): boolean {
	return (
		!!queryClient &&
		queryClient.isFetching() === 0 &&
		queryClient.getQueryCache().getAll().length > 0
	);
}

/** The coordinator's conversation stand-in: its composer takes appended text like the real one. */
function StandInConversation({ teamId }: { teamId: string }) {
	const [draft, setDraft] = useState("");
	useEffect(
		() => listenComposerAppend(teamId, (text) => setDraft((value) => value + text)),
		[teamId],
	);
	return (
		// Laid out like the narrator panel: the composer at the bottom.
		<div
			data-testid="conversation-stand-in"
			style={{
				padding: 16,
				height: "100%",
				boxSizing: "border-box",
				display: "flex",
				flexDirection: "column",
			}}
		>
			Coordinator conversation
			<textarea
				data-testid="composer-stand-in"
				aria-label="Message"
				value={draft}
				onChange={(event) => setDraft(event.currentTarget.value)}
				style={{ display: "block", marginTop: "auto", width: "100%", maxWidth: 360 }}
			/>
		</div>
	);
}

/** Mount the team page as a member or onlooker sees it (the token says who). */
export function openTeam(projectId: string, teamId: string, sidebarWidth = 250): void {
	narratorWSManager.connect();
	navWidth = sidebarWidth;
	mount(
		<TeamPageView
			projectId={projectId}
			teamId={teamId}
			conversation={<StandInConversation teamId={teamId} />}
			onOpenSession={(id) => opened.push(`session:${id}`)}
			onOpenCoordinatorSession={() => opened.push(`full:${teamId}`)}
			onBack={() => opened.push("back")}
			onDisbanded={(id) => opened.push(`disbanded:${id}`)}
		/>,
	);
}

/** Mount the project page's teams section. */
/** The project page's team cards with its 「新团队」 dialog (R2), as the project page wires them. */
function ProjectTeamsSection({ projectId, canCreate }: { projectId: string; canCreate: boolean }) {
	const [creating, setCreating] = useState(false);
	return (
		<div style={{ padding: 12 }}>
			<ProjectTeamCards
				projectId={projectId}
				canCreate={canCreate}
				onOpenTeam={(id) => opened.push(`team:${id}`)}
				onCreate={() => setCreating(true)}
			/>
			{creating && (
				<CreateTeamModal
					projectId={projectId}
					opened
					onClose={() => setCreating(false)}
					onCreated={(team) => {
						setCreating(false);
						opened.push(`team:${team.id}`);
					}}
				/>
			)}
		</div>
	);
}

export function openProjectTeams(projectId: string, canCreate: boolean): void {
	mount(<ProjectTeamsSection projectId={projectId} canCreate={canCreate} />);
}

export function setScheme(next: "light" | "dark"): void {
	scheme = next;
	render();
}

export async function setLanguage(lng: "en" | "zh-CN"): Promise<void> {
	await instance.changeLanguage(lng);
}

export function openedTargets(): string[] {
	return [...opened];
}

export function socketConnected(): boolean {
	return narratorWSManager.connected;
}

export function count(selector: string): number {
	return document.querySelectorAll(selector).length;
}

export function attr(selector: string, name: string): string | null {
	return document.querySelector(selector)?.getAttribute(name) ?? null;
}

export function text(selector: string): string | null {
	return document.querySelector(selector)?.textContent ?? null;
}

/** The text of every element the selector matches, in document order. */
export function texts(selector: string): string[] {
	return [...document.querySelectorAll(selector)].map((element) => element.textContent ?? "");
}

/** Whether the first element ends at or above where the second starts. */
export function above(first: string, second: string): boolean {
	const a = document.querySelector(first)?.getBoundingClientRect();
	const b = document.querySelector(second)?.getBoundingClientRect();
	return !!a && !!b && a.height > 0 && a.bottom <= b.top + 0.5;
}

/** How tall an element is drawn (0 when missing). */
export function height(selector: string): number {
	return document.querySelector(selector)?.getBoundingClientRect().height ?? 0;
}

/** The value of a text field. */
export function value(selector: string): string | null {
	return document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.value ?? null;
}

/** The work list group a row is in (`needsYou`, `inProgress`, `review`), or null. */
export function groupOf(itemId: string): string | null {
	const row = document.querySelector(`[data-testid=team-work-row][data-item-id="${itemId}"]`);
	const group = row?.closest<HTMLElement>("[data-testid^=team-group-]");
	return group?.dataset.testid?.replace("team-group-", "") ?? null;
}

/** Whether a visible element lies inside the viewport's width and the page does not scroll sideways. */
export function fitsWidth(selector: string): { found: boolean; inside: boolean; scrolls: boolean } {
	const element = [...document.querySelectorAll<HTMLElement>(selector)].find(
		(candidate) => candidate.getBoundingClientRect().width > 0,
	);
	const rect = element?.getBoundingClientRect();
	return {
		found: !!rect,
		inside: !!rect && rect.left >= -0.5 && rect.right <= window.innerWidth + 0.5,
		scrolls: document.documentElement.scrollWidth > window.innerWidth + 1,
	};
}

/** The page's background and text colours (the body Mantine paints). */
export function colors(): { scheme: string | null; background: string; color: string } {
	const style = getComputedStyle(document.body);
	return {
		scheme: document.documentElement.getAttribute("data-mantine-color-scheme"),
		background: style.backgroundColor,
		color: style.color,
	};
}

/**
 * Whether a tap at the centre of the (first visible) element would reach it, i.e. nothing such
 * as a floating button lies on top of it.
 */
export function tappable(selector: string): boolean {
	const element = [...document.querySelectorAll<HTMLElement>(selector)].find(
		(candidate) => candidate.getBoundingClientRect().width > 0,
	);
	if (!element) return false;
	const rect = element.getBoundingClientRect();
	const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
	return !!hit && element.contains(hit);
}

export function click(selector: string): boolean {
	const element = document.querySelector<HTMLElement>(selector);
	element?.click();
	return !!element;
}

export function type(selector: string, value: string): void {
	const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
	if (!input) throw new Error(`no ${selector}`);
	const prototype =
		input instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Mark the conversation's element, to tell later whether it is still the same node. */
export function markConversation(): void {
	const element = document.querySelector("[data-testid=conversation-stand-in]") as
		| (HTMLElement & { __mark?: number })
		| null;
	if (element) element.__mark = 1;
}

/** Whether the conversation is still the node `markConversation` marked (never remounted). */
export function conversationKept(): boolean {
	const element = document.querySelector("[data-testid=conversation-stand-in]") as
		| (HTMLElement & { __mark?: number })
		| null;
	return element?.__mark === 1;
}

/** The data-testid of the focused element, or null. */
export function focused(): string | null {
	return document.activeElement?.getAttribute("data-testid") ?? null;
}

/** The width (px) of the element a selector names (the first visible), or 0. */
export function widthOf(selector: string): number {
	const element = [...document.querySelectorAll<HTMLElement>(selector)].find(
		(candidate) => candidate.getBoundingClientRect().width > 0,
	);
	return element ? element.getBoundingClientRect().width : 0;
}

/** Whether the element a selector names is absent, hidden, or slid out of the viewport. */
export function gone(selector: string): boolean {
	const element = document.querySelector<HTMLElement>(selector);
	if (!element) return true;
	const style = getComputedStyle(element);
	const rect = element.getBoundingClientRect();
	return (
		style.display === "none" ||
		style.visibility === "hidden" ||
		Number(style.opacity) === 0 ||
		rect.width === 0 ||
		rect.left >= window.innerWidth - 1
	);
}
