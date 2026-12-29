import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import type { RecentTab } from "../../hooks/recent-tabs-utils";
import {
	recentTabsFlatQueryKey,
	type RecentTabsInfiniteData,
	recentTabsSectionQueryKey,
} from "../../hooks/useRecentTabs";
import { userPreferencesQueryKey } from "../../hooks/useUserPreferences";
import { api } from "../../lib/api";
import { clearToken, confirmAuthUser, setToken } from "../../lib/api/client";
import { getRecentTabsScope } from "../../lib/recent-tabs-owner";
import commonEn from "../../locales/en/common.json";
import narratorEn from "../../locales/en/narrator.json";
import navEn from "../../locales/en/nav.json";
import { type RecentTabContextMenuEvent, recentTabMenuTarget } from "./recent-tab-menu-target";
import { RecentTabFolderHeader } from "./RecentTabFolderRows";
import { RecentTabList } from "./RecentTabs";

const i18n = i18next.createInstance();
await i18n.init({
	lng: "en",
	resources: { en: { common: commonEn, nav: navEn, narrator: narratorEn } },
	react: { useSuspense: false },
});

let root: Root;
let host: HTMLElement;
let client: QueryClient;
let restoreDom: () => void;

beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	if (typeof window.matchMedia !== "function") {
		Object.defineProperty(window, "matchMedia", {
			writable: true,
			value: (query: string) => ({
				matches: false,
				media: query,
				onchange: null,
				addListener() {},
				removeListener() {},
				addEventListener() {},
				removeEventListener() {},
				dispatchEvent: () => false,
			}),
		});
	}
	const storage = new Map<string, string>();
	const globals = {
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		KeyboardEvent: window.KeyboardEvent,
		MouseEvent: window.MouseEvent,
		Event: window.Event,
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		requestAnimationFrame: (cb: FrameRequestCallback) =>
			setTimeout(() => cb(Date.now()), 0) as unknown as number,
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const originals = Object.keys(globals).map(
		(key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
	);
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	restoreDom = () => {
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	confirmAuthUser(setToken("recent-tab-kb-ctx-token"), "recent-tab-kb-ctx-user");
	notifyManager.setScheduler(queueMicrotask);
	spyOn(api, "getUIPreferences").mockResolvedValue(
		{} as Awaited<ReturnType<typeof api.getUIPreferences>>,
	);
	spyOn(api, "getRecentTabsPage").mockResolvedValue({
		items: [],
		revision: 0,
		hasMore: false,
		nextCursor: undefined,
	});
	client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
	client.setQueryData(userPreferencesQueryKey("ui"), {});
	host = window.document.createElement("div");
	window.document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	notifyManager.setScheduler((callback) => setTimeout(callback, 0));
	mock.restore();
	clearToken();
	restoreDom();
});

function keyDownEvent(key: string, init: { shiftKey?: boolean } = {}) {
	return Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), {
		key,
		shiftKey: init.shiftKey ?? false,
	});
}

describe("RecentTabs keyboard context menu", () => {
	test("Shift+F10 and ContextMenu on a folder row invoke onContextMenu anchored to row rect", async () => {
		const folder: RecentTab = {
			type: "folder",
			id: "f1",
			title: "Backend",
			lastVisitedAt: 1,
		};
		const calls: Array<{ x: number; y: number; tab: RecentTab }> = [];
		const onContextMenu = (e: RecentTabContextMenuEvent, tab: RecentTab) => {
			const { x, y } = recentTabMenuTarget(e, tab);
			calls.push({ x, y, tab });
		};

		await act(async () => {
			root.render(
				<MantineProvider>
					<RecentTabFolderHeader
						folder={folder}
						members={[]}
						hidden={[]}
						display="expanded"
						active={false}
						onToggle={() => {}}
						onContextMenu={onContextMenu}
						t={(key) => key}
					/>
				</MantineProvider>,
			);
		});

		const row = host.querySelector<HTMLElement>('[data-tab-sort-id="folder:f1"]');
		const button = row?.querySelector<HTMLButtonElement>("button");
		expect(row).not.toBeNull();
		expect(button).not.toBeNull();
		row!.getBoundingClientRect = () =>
			({
				left: 10,
				top: 40,
				right: 210,
				bottom: 72,
				width: 200,
				height: 32,
				x: 10,
				y: 40,
				toJSON() {},
			}) as DOMRect;

		await act(async () => {
			button!.dispatchEvent(keyDownEvent("F10", { shiftKey: true }));
		});
		await act(async () => {
			button!.dispatchEvent(keyDownEvent("ContextMenu"));
		});

		expect(calls).toHaveLength(2);
		expect(calls[0]).toEqual({ x: 110, y: 72, tab: folder });
		expect(calls[1]).toEqual({ x: 110, y: 72, tab: folder });
	});

	test("Shift+F10 on a focused recent tab row opens TabContextMenu anchored to row rect", async () => {
		const scope = getRecentTabsScope();
		if (!scope) throw new Error("Missing test scope");
		const tabs: RecentTab[] = [
			{ type: "narrator", id: "n1", title: "Alpha Session", status: "idle", lastVisitedAt: 10 },
		];
		client.setQueryData<RecentTabsInfiniteData>(recentTabsSectionQueryKey(scope, "work"), {
			pages: [{ items: tabs, revision: 0, hasMore: false, nextCursor: undefined }],
			pageParams: [undefined],
		});
		client.setQueryData<RecentTabsInfiniteData>(recentTabsSectionQueryKey(scope, "projects"), {
			pages: [{ items: [], revision: 0, hasMore: false, nextCursor: undefined }],
			pageParams: [undefined],
		});
		client.setQueryData(recentTabsFlatQueryKey(scope), tabs);

		const router = createRouter({
			history: createMemoryHistory({ initialEntries: ["/"] }),
			routeTree: createRootRoute(),
		});

		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<I18nextProvider i18n={i18n}>
						<RouterContextProvider router={router}>
							<MantineProvider>
								<RecentTabList filter="narrator" />
							</MantineProvider>
						</RouterContextProvider>
					</I18nextProvider>
				</QueryClientProvider>,
			);
		});

		const row = host.querySelector<HTMLElement>('[data-tab-sort-id="narrator:n1"]');
		const navButton = row?.querySelector<HTMLElement>(".nf-nav-recent");
		expect(row).not.toBeNull();
		expect(navButton).not.toBeNull();
		row!.getBoundingClientRect = () =>
			({
				left: 12,
				top: 50,
				right: 212,
				bottom: 84,
				width: 200,
				height: 34,
				x: 12,
				y: 50,
				toJSON() {},
			}) as DOMRect;

		await act(async () => {
			navButton!.dispatchEvent(keyDownEvent("F10", { shiftKey: true }));
		});

		const menu = host.querySelector<HTMLElement>("[data-nav-keep-open]");
		expect(menu).not.toBeNull();
		expect(menu?.textContent).toContain(navEn.pinTab);
		expect(menu?.textContent).toContain(navEn.closeTab);
	});
});
