import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { RecentTab } from "@frontend/hooks/recent-tabs-utils";
/**
 * Rows are one line and their details are a hover card, which touch cannot reach. These
 * tests hold the touch fallbacks: the row menu (left swipe) starts with the details, and
 * the clear button on the pinned divider does not wait for a hover.
 */
import { MOBILE_VIEWPORT_MEDIA_QUERY } from "@frontend/lib/responsive";
import { TOUCH_POINTER_MEDIA_QUERY, useMatchMedia } from "@frontend/lib/use-match-media";
import { MantineProvider } from "@mantine/core";
import {
	defaultScheduler,
	notifyManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { userPreferencesQueryKey } from "../../hooks/useUserPreferences";
import { confirmAuthUser, getAuthSnapshot } from "../../lib/api/client";
import { appearanceStore } from "../../lib/appearance-preference-store";
import commonEn from "../../locales/en/common.json";
import navEn from "../../locales/en/nav.json";
import navZh from "../../locales/zh-CN/nav.json";
import { createRecentTabHoverStore, RECENT_TAB_HOVER_SHOW_DELAY_MS } from "./recent-tab-hover";
import {
	type RecentTabCardActions,
	RecentTabDetailCard,
	useRecentTabHoverEnabled,
} from "./RecentTabDetailCard";
import { RecentTabPinDivider, TabContextMenu, type TabContextMenuProps } from "./RecentTabMenu";

const fixtureUser = "recent-tab-menu-fixture-user";
const fixtureToken = "recent-tab-menu-fixture-token";
const preferencesKey = () => userPreferencesQueryKey("ui");
const i18n = createInstance();
await i18n.init({
	lng: "en",
	fallbackLng: "en",
	initImmediate: false,
	interpolation: { escapeValue: false },
	resources: { en: { common: commonEn, nav: navEn }, "zh-CN": { nav: navZh } },
});

const DOM_KEYS = [
	"window",
	"document",
	"navigator",
	"HTMLElement",
	"Element",
	"Node",
	"Event",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"IS_REACT_ACT_ENVIRONMENT",
	"localStorage",
] as const;

let restoreDom: (() => void) | null = null;
let root: Root | null = null;
let container: HTMLElement | null = null;
let client: QueryClient;
const notificationTimers = new Map<ReturnType<typeof setTimeout>, () => void>();
const mediaQueries = new Map<
	string,
	{ matches: boolean; listeners: Set<(event: { matches: boolean }) => void> }
>();

function setMediaMatches(query: string, matches: boolean) {
	let media = mediaQueries.get(query);
	if (!media) {
		media = { matches, listeners: new Set() };
		mediaQueries.set(query, media);
	}
	media.matches = matches;
	for (const listener of media.listeners) listener({ matches });
}

beforeEach(() => {
	const previous = new Map(
		DOM_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	);
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	mediaQueries.clear();
	Object.assign(window, {
		innerWidth: 1200,
		innerHeight: 800,
		matchMedia: (query: string) => {
			let media = mediaQueries.get(query);
			if (!media) {
				media = { matches: false, listeners: new Set() };
				mediaQueries.set(query, media);
			}
			return {
				get matches() {
					return media.matches;
				},
				media: query,
				addEventListener(_name: string, listener: (event: { matches: boolean }) => void) {
					media.listeners.add(listener);
				},
				removeEventListener(_name: string, listener: (event: { matches: boolean }) => void) {
					media.listeners.delete(listener);
				},
			};
		},
	});
	const storage = new Map([["narrafork_token", fixtureToken]]);
	const values: Record<string, unknown> = {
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
		Event: window.Event,
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const key of DOM_KEYS) {
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value: values[key],
		});
	}
	appearanceStore.activate(null, true);
	restoreDom = () => {
		appearanceStore.activate(null, true);
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	// Keep asynchronous notifications owned by this DOM fixture, including on rerender.
	notifyManager.setScheduler((callback) => {
		const timer = setTimeout(() => {
			notificationTimers.delete(timer);
			callback();
		}, 0);
		notificationTimers.set(timer, callback);
	});
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(["health"], { platform: "windows" });
	confirmAuthUser(getAuthSnapshot().generation, fixtureUser);
	client.setQueryData(["auth", "me"], { id: fixtureUser });
	client.setQueryData(preferencesKey(), {});
	container = window.document.createElement("div");
	window.document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	try {
		await act(async () => {
			root?.unmount();
			await client.cancelQueries();
			client.clear();
			// Unmount cannot retract callbacks already captured by notifyManager.
			while (notificationTimers.size) {
				for (const [timer, callback] of [...notificationTimers]) {
					clearTimeout(timer);
					notificationTimers.delete(timer);
					callback();
				}
				await Promise.resolve();
			}
		});
	} finally {
		for (const timer of notificationTimers.keys()) clearTimeout(timer);
		notificationTimers.clear();
		notifyManager.setScheduler(defaultScheduler);
		root = null;
		container = null;
		restoreDom?.();
		restoreDom = null;
	}
});

async function render(ui: ReactNode) {
	await act(async () => {
		root?.render(
			<QueryClientProvider client={client}>
				<I18nextProvider i18n={i18n}>
					<MantineProvider env="test">{ui}</MantineProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		);
	});
}

const tab: RecentTab = {
	type: "narrator",
	id: "n1",
	title: "Investigate flaky test",
	subtitle: "/home/me/projects/narrafork/.worktrees/flaky",
	lastVisitedAt: 1,
	status: "working",
	activeTerminalCount: 2,
	activeBackgroundWorkCount: 1,
	viewerCount: 2,
	viewers: [
		{ userId: "u1", username: "alice", avatarColor: null, avatarImageId: null },
		{ userId: "u2", username: "bob", avatarColor: null, avatarImageId: null },
	],
};

function menuProps(overrides: Partial<TabContextMenuProps> = {}): TabContextMenuProps {
	const noop = () => {};
	return {
		x: 10,
		y: 10,
		onClose: noop,
		onMoveToTop: noop,
		onPin: noop,
		isPinned: false,
		onRemove: noop,
		onReveal: noop,
		canReveal: false,
		onNewNarratorHere: noop,
		canNewNarratorHere: false,
		onCopyCwd: noop,
		canCopyCwd: false,
		onOpenInWindow: noop,
		canOpenInWindow: false,
		onRename: noop,
		canRename: false,
		onArchive: noop,
		canArchive: false,
		isFirst: false,
		pinScope: "list",
		folder: null,
		onLeaveFolder: null,
		gitIdentityNarratorId: null,
		gitIdentityFolderId: null,
		t: (key: string) => key,
		...overrides,
	};
}

// Exercise the same responsive gate used by RecentTabList without mounting its
// unrelated router, drag/drop, pagination and websocket dependencies.
function ResponsiveHover({ store }: { store: ReturnType<typeof createRecentTabHoverStore> }) {
	const isTouch = useMatchMedia(TOUCH_POINTER_MEDIA_QUERY);
	const enabled = useRecentTabHoverEnabled(store, isTouch);
	const hover = enabled ? store : null;
	const [menuOpen, setMenuOpen] = useState(false);
	return (
		<>
			<button
				type="button"
				data-hover-row
				onPointerEnter={(event) => {
					if (event.pointerType === "mouse") {
						hover?.enter("narrator:n1", () => ({ top: 0, bottom: 20, left: 0, right: 200 }));
					}
				}}
				onContextMenu={(event) => {
					event.preventDefault();
					store.hide();
					setMenuOpen(true);
				}}
			>
				{tab.title}
			</button>
			{enabled && <RecentTabDetailCard store={store} tabs={[tab]} />}
			{menuOpen && <TabContextMenu {...menuProps({ detailsTab: enabled ? null : tab })} />}
		</>
	);
}

function hoverFixture() {
	let id = 0;
	const timers = new Map<number, () => void>();
	const store = createRecentTabHoverStore({
		setTimeout(callback) {
			const timer = ++id;
			timers.set(timer, callback);
			return timer;
		},
		clearTimeout(handle) {
			timers.delete(handle as number);
		},
	});
	return {
		store,
		timers,
		flush() {
			for (const [timer, callback] of [...timers]) {
				timers.delete(timer);
				callback();
			}
		},
	};
}

async function enterMouseRow() {
	await act(async () => {
		const event = new Event("pointerover", { bubbles: true });
		Object.assign(event, { pointerType: "mouse" });
		container?.querySelector("[data-hover-row]")?.dispatchEvent(event);
	});
}

function visibleDetails() {
	return container?.ownerDocument.querySelector('[data-recent-tab-details="narrator:n1"]');
}

describe("responsive recent-tab hover gate", () => {
	test("wide mouse viewports still show the hover details", async () => {
		const hover = hoverFixture();
		await render(<ResponsiveHover store={hover.store} />);
		await enterMouseRow();
		expect(hover.timers.size).toBe(1);
		await act(async () => hover.flush());
		expect(visibleDetails()).not.toBeNull();
	});

	test("narrow mouse viewports skip hover but keep details in the explicit row menu", async () => {
		setMediaMatches(MOBILE_VIEWPORT_MEDIA_QUERY, true);
		const hover = hoverFixture();
		await render(<ResponsiveHover store={hover.store} />);
		await enterMouseRow();
		expect(hover.timers.size).toBe(0);
		expect(hover.store.getSnapshot()).toBeNull();
		expect(visibleDetails()).toBeNull();
		await act(async () => {
			container
				?.querySelector("[data-hover-row]")
				?.dispatchEvent(new Event("contextmenu", { bubbles: true }));
		});
		expect(visibleDetails()?.textContent).toContain(tab.subtitle);
	});

	test("shrinking hides an open card immediately and widening does not revive it", async () => {
		const hover = hoverFixture();
		await render(<ResponsiveHover store={hover.store} />);
		await enterMouseRow();
		await act(async () => hover.flush());
		expect(visibleDetails()).not.toBeNull();
		await act(async () => setMediaMatches(MOBILE_VIEWPORT_MEDIA_QUERY, true));
		expect(visibleDetails()).toBeNull();
		expect(hover.store.getSnapshot()).toBeNull();
		await act(async () => setMediaMatches(MOBILE_VIEWPORT_MEDIA_QUERY, false));
		expect(visibleDetails()).toBeNull();
		await enterMouseRow();
		await act(async () => hover.flush());
		expect(visibleDetails()).not.toBeNull();
	});

	test("shrinking cancels a pending show timer even if widened before it would fire", async () => {
		const hover = hoverFixture();
		await render(<ResponsiveHover store={hover.store} />);
		await enterMouseRow();
		expect(hover.timers.size).toBe(1);
		await act(async () => setMediaMatches(MOBILE_VIEWPORT_MEDIA_QUERY, true));
		expect(hover.timers.size).toBe(0);
		await act(async () => setMediaMatches(MOBILE_VIEWPORT_MEDIA_QUERY, false));
		await act(async () => hover.flush());
		expect(hover.store.getSnapshot()).toBeNull();
		expect(visibleDetails()).toBeNull();
	});

	test("touch stays hover-free even in a wide viewport with a mouse event", async () => {
		setMediaMatches(TOUCH_POINTER_MEDIA_QUERY, true);
		const hover = hoverFixture();
		await render(<ResponsiveHover store={hover.store} />);
		await enterMouseRow();
		expect(hover.timers.size).toBe(0);
		expect(visibleDetails()).toBeNull();
	});
});

describe("touch access to the details a row no longer shows", () => {
	test("the touch menu starts with the full path, counts and viewers", async () => {
		await render(<TabContextMenu {...menuProps({ detailsTab: tab })} />);
		const details = container?.ownerDocument.querySelector(
			'[data-recent-tab-details="narrator:n1"]',
		);
		expect(details).not.toBeNull();
		const text = details?.textContent ?? "";
		expect(text).toContain("/home/me/projects/narrafork/.worktrees/flaky");
		expect(text).toContain(i18n.t("common:activeTerminals", { count: 2 }));
		expect(text).toContain(i18n.t("common:activeBackgroundTasks", { count: 1 }));
		expect(text).toContain(i18n.t("common:viewersWatching", { count: 2 }));
	});

	test("the mouse menu has no details header (the hover card covers it)", async () => {
		await render(<TabContextMenu {...menuProps({ detailsTab: null })} />);
		expect(container?.ownerDocument.querySelector("[data-recent-tab-details]")).toBeNull();
	});

	test("the clear button is always shown on touch", async () => {
		await render(
			<RecentTabPinDivider clearable onClear={() => {}} onNew={() => {}} touch t={(key) => key} />,
		);
		expect(container?.querySelector("[data-recent-tab-clear]")).not.toBeNull();
	});

	test("touch shows the new-session button too, and it opens the dialog", async () => {
		let opened = 0;
		await render(
			<RecentTabPinDivider
				clearable
				onClear={() => {}}
				onNew={() => opened++}
				touch
				t={(key) => key}
			/>,
		);
		const button = container?.querySelector("[data-recent-tab-new]") as HTMLElement | null;
		expect(button).not.toBeNull();
		expect(button?.getAttribute("aria-label")).toBe("newNarrator");
		await act(async () => button?.click());
		expect(opened).toBe(1);
	});

	test("the hover card offers the everyday actions, so a mouse user needs no right-click", async () => {
		const store = createRecentTabHoverStore();
		const calls: string[] = [];
		const record = (name: string) => (target: RecentTab) => calls.push(`${name}:${target.id}`);
		const actions: RecentTabCardActions = {
			onPin: record("pin"),
			onRename: record("rename"),
			onCopyCwd: record("copyCwd"),
			onOpenInWindow: record("openInWindow"),
			canOpenInWindow: () => true,
			onNewNarratorHere: record("newNarratorHere"),
			onArchive: record("archive"),
			onClose: record("close"),
		};
		await render(<RecentTabDetailCard store={store} tabs={[tab]} actions={actions} t={(k) => k} />);
		// Show it at once rather than waiting out the hover delay.
		store.enter("narrator:n1", () => ({ top: 0, bottom: 20, left: 0, right: 200 }));
		await act(async () => {
			await new Promise((r) => setTimeout(r, RECENT_TAB_HOVER_SHOW_DELAY_MS + 20));
		});
		const doc = container?.ownerDocument;
		const keys = [...(doc?.querySelectorAll("[data-card-action]") ?? [])].map((el) =>
			el.getAttribute("data-card-action"),
		);
		expect(keys).toEqual([
			"pin",
			"rename",
			"copyCwd",
			"openInWindow",
			"newNarratorHere",
			"archive",
			"close",
		]);
		await act(async () => {
			(doc?.querySelector('[data-card-action="rename"]') as HTMLElement | null)?.click();
		});
		expect(calls).toEqual(["rename:n1"]);
		// The action took over (a dialog here): the card is gone.
		expect(store.getSnapshot()).toBeNull();
	});

	test("a subagent's card leaves out rename and archive, which only sessions have", async () => {
		const store = createRecentTabHoverStore();
		const noop = () => {};
		const actions: RecentTabCardActions = {
			onPin: noop,
			onRename: noop,
			onCopyCwd: noop,
			onOpenInWindow: noop,
			canOpenInWindow: () => false,
			onNewNarratorHere: noop,
			onArchive: noop,
			onClose: noop,
		};
		const sub: RecentTab = { ...tab, type: "subagent", id: "s1" };
		await render(<RecentTabDetailCard store={store} tabs={[sub]} actions={actions} t={(k) => k} />);
		store.enter("subagent:s1", () => ({ top: 0, bottom: 20, left: 0, right: 200 }));
		await act(async () => {
			await new Promise((r) => setTimeout(r, RECENT_TAB_HOVER_SHOW_DELAY_MS + 20));
		});
		const keys = [...(container?.ownerDocument.querySelectorAll("[data-card-action]") ?? [])].map(
			(el) => el.getAttribute("data-card-action"),
		);
		expect(keys).toEqual(["pin", "copyCwd", "newNarratorHere", "close"]);
	});

	test("with a mouse, the clear button waits for a hover; nothing to clear shows none", async () => {
		await render(
			<RecentTabPinDivider
				clearable
				onClear={() => {}}
				onNew={() => {}}
				touch={false}
				t={(key) => key}
			/>,
		);
		expect(container?.querySelector("[data-recent-tab-pin-divider]")).not.toBeNull();
		expect(container?.querySelector("[data-recent-tab-clear]")).toBeNull();
		// 新建按钮留在 DOM 与 Tab 顺序里，只是隐藏并退出指针命中。
		const button = container?.querySelector("[data-recent-tab-new]") as HTMLElement | null;
		expect(button).not.toBeNull();
		expect(button?.style.opacity).toBe("0");
		expect(button?.style.pointerEvents).toBe("none");

		await render(
			<RecentTabPinDivider
				clearable={false}
				onClear={() => {}}
				onNew={() => {}}
				touch
				t={(key) => key}
			/>,
		);
		expect(container?.querySelector("[data-recent-tab-clear]")).toBeNull();
	});

	test("with a mouse, hovering the divider reveals the new-session button even with nothing to clear", async () => {
		await render(
			<RecentTabPinDivider
				clearable={false}
				onClear={() => {}}
				onNew={() => {}}
				touch={false}
				t={(key) => key}
			/>,
		);
		const button = () => container?.querySelector("[data-recent-tab-new]") as HTMLElement | null;
		expect(button()?.style.opacity).toBe("0");
		await act(async () => {
			const event = new Event("pointerover", { bubbles: true });
			Object.assign(event, { pointerType: "mouse" });
			container?.querySelector("[data-recent-tab-pin-divider]")?.dispatchEvent(event);
		});
		expect(button()?.style.opacity).toBe("1");
		expect(button()?.style.pointerEvents).not.toBe("none");
		expect(container?.querySelector("[data-recent-tab-clear]")).toBeNull();
	});

	test("focus moving inside the divider keeps the clear button mounted until focus leaves", async () => {
		await render(
			<RecentTabPinDivider
				clearable
				onClear={() => {}}
				onNew={() => {}}
				touch={false}
				t={(key) => key}
			/>,
		);
		const create = container?.querySelector("[data-recent-tab-new]");
		await act(async () => {
			create?.dispatchEvent(new Event("focusin", { bubbles: true }));
		});
		const clear = container?.querySelector("[data-recent-tab-clear]");
		expect(clear).toBeTruthy();
		await act(async () => {
			const blur = new Event("focusout", { bubbles: true });
			create?.dispatchEvent(Object.assign(blur, { relatedTarget: clear }));
		});
		expect(container?.querySelector("[data-recent-tab-clear]")).toBe(clear);
		await act(async () => {
			clear?.dispatchEvent(new Event("focusin", { bubbles: true }));
			const blur = new Event("focusout", { bubbles: true });
			clear?.dispatchEvent(Object.assign(blur, { relatedTarget: document.body }));
		});
		expect(container?.querySelector("[data-recent-tab-clear]")).toBeNull();
	});

	test("keyboard focus reveals the new-session button and opens the dialog without a hover", async () => {
		let opened = 0;
		await render(
			<RecentTabPinDivider
				clearable
				onClear={() => {}}
				onNew={() => opened++}
				touch={false}
				t={(key) => key}
			/>,
		);
		const button = container?.querySelector("[data-recent-tab-new]") as HTMLElement | null;
		expect(button?.style.opacity).toBe("0");
		await act(async () => {
			button?.dispatchEvent(new Event("focusin", { bubbles: true }));
		});
		expect(button?.style.opacity).toBe("1");
		expect(container?.querySelector("[data-recent-tab-clear]")).not.toBeNull();
		await act(async () => button?.click());
		expect(opened).toBe(1);
		await act(async () => {
			button?.dispatchEvent(new Event("focusout", { bubbles: true }));
		});
		expect(button?.style.opacity).toBe("0");
	});
});

describe("new session entry", () => {
	test("a session tab keeps the directory wording", async () => {
		await render(<TabContextMenu {...menuProps({ canNewNarratorHere: true })} />);
		const text = container?.ownerDocument.body.textContent ?? "";
		expect(text).toContain("newNarratorHere");
	});

	test("a folder shows its own wording: there is no directory to inherit", async () => {
		await render(
			<TabContextMenu
				{...menuProps({ canNewNarratorHere: true, newNarratorHereLabel: "newNarratorInFolder" })}
			/>,
		);
		const text = container?.ownerDocument.body.textContent ?? "";
		expect(text).toContain("newNarratorInFolder");
		expect(text).not.toContain("newNarratorHere");
	});
});

describe("move to folder entry", () => {
	test("a session tab offers moving it into a folder from the menu", async () => {
		let opened = 0;
		await render(<TabContextMenu {...menuProps({ onMoveToFolder: () => opened++ })} />);
		const button = [...(container?.ownerDocument.querySelectorAll("button") ?? [])].find((el) =>
			el.textContent?.includes("moveToFolder"),
		);
		expect(button).toBeDefined();
		await act(async () => button?.click());
		expect(opened).toBe(1);
	});

	test("a row that cannot join a folder has no entry", async () => {
		await render(<TabContextMenu {...menuProps({ onMoveToFolder: null })} />);
		expect(container?.ownerDocument.body.textContent ?? "").not.toContain("moveToFolder");
	});
});

describe("file reveal entry", () => {
	test.each([
		["macos", "en", navEn.revealInFinder, navEn.revealInExplorer],
		["macos", "zh-CN", navZh.revealInFinder, navZh.revealInExplorer],
		["windows", "en", navEn.revealInExplorer, navEn.revealInFinder],
		["windows", "zh-CN", navZh.revealInExplorer, navZh.revealInFinder],
		["linux", "en", navEn.revealInExplorer, navEn.revealInFinder],
		["linux", "zh-CN", navZh.revealInExplorer, navZh.revealInFinder],
	] as const)(
		"uses the platform-appropriate reveal label on %s (%s)",
		async (platform, lng, expected, unexpected) => {
			client.setQueryData(["health"], { platform });
			const tNav = i18n.getFixedT(lng, "nav");
			await render(<TabContextMenu {...menuProps({ canReveal: true, t: (key) => tNav(key) })} />);
			const text = container?.textContent ?? "";
			expect(text).toContain(expected);
			expect(text).not.toContain(unexpected);
		},
	);
});
