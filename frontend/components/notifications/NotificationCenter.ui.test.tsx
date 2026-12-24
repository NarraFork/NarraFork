import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { HumanAttentionPage } from "@shared/human-attention";
import type { NotificationListPage, NotificationUnreadCounts } from "@shared/notification-center";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import type { KnowledgeSubmissionListItem, KnowledgeSubmissionOutcome } from "../../lib/api";
import { api } from "../../lib/api";
import { confirmAuthUser, setToken } from "../../lib/api/client";
import { narratorWSManager } from "../../lib/narrator-ws-manager";
import knowledgeEn from "../../locales/en/knowledge.json";
import narratorEn from "../../locales/en/narrator.json";
import navEn from "../../locales/en/nav.json";
import navZh from "../../locales/zh-CN/nav.json";
import { NotificationBell } from "./NotificationBell";
import { NotificationCenterDrawer } from "./NotificationCenterDrawer";

const i18n = createInstance();
await i18n.init({
	lng: "en",
	fallbackLng: "en",
	initImmediate: false,
	interpolation: { escapeValue: false },
	resources: {
		en: { nav: navEn, narrator: narratorEn, knowledge: knowledgeEn },
		"zh-CN": { nav: navZh },
	},
});

const DOM_GLOBAL_KEYS = [
	"window",
	"document",
	"navigator",
	"HTMLElement",
	"Element",
	"Node",
	"Event",
	"localStorage",
	"sessionStorage",
	"matchMedia",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"ResizeObserver",
	"MutationObserver",
	"IS_REACT_ACT_ENVIRONMENT",
] as const;

function installDom(): () => void {
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const key of DOM_GLOBAL_KEYS) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	}
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	const store = new Map<string, string>();
	const values: Record<string, unknown> = {
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		sessionStorage: {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => store.set(key, value),
			removeItem: (key: string) => store.delete(key),
			clear: () => store.clear(),
		},
		localStorage: {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => store.set(key, value),
			removeItem: (key: string) => store.delete(key),
			clear: () => store.clear(),
		},
		matchMedia: (query: string) => ({
			matches: false,
			media: query,
			addEventListener() {},
			removeEventListener() {},
			addListener() {},
			removeListener() {},
		}),
		getComputedStyle: () => ({ getPropertyValue: () => "", boxSizing: "border-box" }),
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		MutationObserver: class {
			observe() {}
			disconnect() {}
			takeRecords() {
				return [];
			}
		},
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const key of DOM_GLOBAL_KEYS) {
		Object.defineProperty(globalThis, key, {
			configurable: true,
			enumerable: previous.get(key)?.enumerable ?? true,
			writable: true,
			value: values[key],
		});
	}
	return () => {
		for (const key of [...DOM_GLOBAL_KEYS].reverse()) {
			const descriptor = previous.get(key);
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
}

async function settle() {
	await act(async () => {
		for (let turn = 0; turn < 4; turn++) {
			for (let i = 0; i < 6; i++) await Promise.resolve();
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

async function waitForDom(predicate: () => boolean, description: string) {
	const deadline = performance.now() + 2000;
	do {
		await settle();
		if (predicate()) return;
	} while (performance.now() < deadline);
	throw new Error(`Timed out waiting for ${description}`);
}

function sampleItem(overrides: Partial<NotificationListPage["items"][number]> = {}) {
	return {
		id: "n-chat",
		kind: "chat_message" as const,
		projectId: null,
		narratorId: null,
		title: "Alice",
		preview: "Hey there",
		link: { type: "chat_room" as const, roomId: "room-42" },
		sourceKey: "msg-42",
		groupKey: overrides.id ?? "n-chat",
		notificationIds: [overrides.id ?? "n-chat"],
		groupSize: 1,
		projectTitle: null,
		sourceState: "active" as const,
		createdAt: Date.now() - 60_000,
		readAt: null,
		...overrides,
	};
}

const originalAttention = api.getHumanAttention;
let attentionPayload: HumanAttentionPage = { items: [], nextCursor: null };
const originalUnread = api.getNotificationUnreadCounts;
const originalList = api.listNotifications;
const originalMarkRead = api.markNotificationsRead;
const originalReviewInbox = api.getKnowledgeReviewInboxCount;
const originalOutcomes = api.listMyKnowledgeSubmissionOutcomes;
const originalOutcomesUnread = api.getKnowledgeSubmissionOutcomesUnreadCount;
const originalMarkOutcomesRead = api.markKnowledgeSubmissionOutcomesRead;
const originalSubmissions = api.listKnowledgeSubmissions;

let restoreDom: (() => void) | null = null;
let queryClient: QueryClient | null = null;
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let navigations: unknown[] = [];
let listPayload: NotificationListPage = { items: [], nextCursor: null, asOf: 1234 };
let unreadPayload: NotificationUnreadCounts = {
	unreadConversations: 0,
	unreadActivities: 0,
	conversationsLowerBound: false,
	activitiesLowerBound: false,
};
let reviewInboxPayload = { count: 0, capped: false, limit: 100 };
let outcomePayload: KnowledgeSubmissionOutcome[] = [];
let submissionPayload: KnowledgeSubmissionListItem[] = [];

type TestRouter = ReturnType<typeof testRouter>;

function testRouter(path: string) {
	const rootRoute = createRootRoute({ component: () => null as never });
	return createRouter({
		routeTree: rootRoute,
		history: createMemoryHistory({ initialEntries: [path] }),
	});
}

async function renderWithProviders(ui: ReactNode, path = "/") {
	if (!root || !queryClient) throw new Error("harness missing");
	const router: TestRouter = testRouter(path);
	const originalNavigate = router.navigate.bind(router);
	router.navigate = (async (opts: never) => {
		navigations.push(opts);
		return originalNavigate(opts);
	}) as typeof router.navigate;
	await act(async () => {
		root?.render(
			<QueryClientProvider client={queryClient as QueryClient}>
				<I18nextProvider i18n={i18n}>
					<RouterContextProvider router={router}>
						<MantineProvider env="test">{ui}</MantineProvider>
					</RouterContextProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		);
	});
	await settle();
}

beforeEach(async () => {
	restoreDom = installDom();
	confirmAuthUser(setToken("fixture"), "owner");
	navigations = [];
	listPayload = { items: [], nextCursor: null, asOf: 1234 };
	unreadPayload = {
		unreadConversations: 0,
		unreadActivities: 0,
		conversationsLowerBound: false,
		activitiesLowerBound: false,
	};

	attentionPayload = { items: [], nextCursor: null };
	reviewInboxPayload = { count: 0, capped: false, limit: 100 };
	outcomePayload = [];
	submissionPayload = [];
	api.getHumanAttention = async () => attentionPayload;
	api.getNotificationUnreadCounts = async () => unreadPayload;
	api.listNotifications = async () => listPayload;
	api.markNotificationsRead = async (body) => ({
		updated: body.scope === "items" ? body.ids.length : 0,
	});
	api.getKnowledgeReviewInboxCount = async () => reviewInboxPayload;
	api.listMyKnowledgeSubmissionOutcomes = async () => outcomePayload;
	// Derived from the payload so a fixture that adds an unread row moves the bell with it.
	api.getKnowledgeSubmissionOutcomesUnreadCount = async () => ({
		count: outcomePayload.filter((row) => !row.authorReadAt).length,
		capped: false,
	});
	api.markKnowledgeSubmissionOutcomesRead = async (ids) => ({ updated: ids.length });
	api.listKnowledgeSubmissions = async (opts = {}) =>
		submissionPayload.filter((row) => !opts.status || row.status === opts.status);

	spyOn(narratorWSManager, "addListener").mockImplementation((() => ({
		_id: 1,
		_narratorIds: [],
		_kind: "list",
	})) as never);
	spyOn(narratorWSManager, "removeListener").mockImplementation((() => {}) as never);
	spyOn(narratorWSManager, "onConnectionChange").mockImplementation((() => () => {}) as never);

	queryClient = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0, staleTime: 0 },
			mutations: { retry: false },
		},
	});
	container = document.createElement("div") as HTMLDivElement;
	document.body.appendChild(container);
	root = createRoot(container);
	await settle();
});

afterEach(async () => {
	await settle();
	await act(async () => root?.unmount());
	await settle();
	container?.remove();
	queryClient?.clear();
	api.getHumanAttention = originalAttention;
	api.getNotificationUnreadCounts = originalUnread;
	api.listNotifications = originalList;
	api.markNotificationsRead = originalMarkRead;
	api.getKnowledgeReviewInboxCount = originalReviewInbox;
	api.listMyKnowledgeSubmissionOutcomes = originalOutcomes;
	api.getKnowledgeSubmissionOutcomesUnreadCount = originalOutcomesUnread;
	api.markKnowledgeSubmissionOutcomesRead = originalMarkOutcomesRead;
	api.listKnowledgeSubmissions = originalSubmissions;
	restoreDom?.();
	restoreDom = null;
});

function textOf(sel: string): string {
	return container?.querySelector(sel)?.textContent ?? "";
}

function pendingItem(id: string, question = false): HumanAttentionPage["items"][number] {
	return {
		id,
		kind: question ? "async_question" : "permission",
		source: question ? "question" : "permission",
		requestId: id,
		toolCallId: id,
		toolName: question ? "AskUserQuestion" : "Bash",
		narratorId: `owner-${id}`,
		narratorTitle: "Actual owner",
		parentNarratorId: null,
		rootNarratorId: null,
		createdAt: new Date().toISOString(),
		blocking: !question,
		canAct: false,
		summary: `Review ${id}`,
	};
}

async function clickElement(selector: string) {
	const element = document.querySelector<HTMLElement>(selector);
	expect(element).not.toBeNull();
	await act(async () => element?.click());
	await settle();
}

async function clickText(text: string) {
	const element = [...document.querySelectorAll("button")].find(
		(button) => button.textContent === text,
	);
	expect(element).toBeDefined();
	await act(async () => element?.click());
	await settle();
}

describe("new center integration", () => {
	test("the direct task shortcut always opens Tasks in the same drawer, even with no pending items", async () => {
		const openTasks: { current: (() => void) | null } = { current: null };
		const onOpen = mock(() => {});
		await renderWithProviders(<NotificationBell openTasks={openTasks} onOpen={onOpen} />);
		await act(async () => openTasks.current?.());
		await waitForDom(() => !!document.querySelector("[data-task-search]"), "task toolbar");
		expect(document.querySelector('input[type="search"], [data-task-filters]')).toBeNull();
		await clickElement("[data-task-search]");
		expect(document.querySelector('input[type="search"]')).not.toBeNull();
		expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
		expect(textOf('[role="tab"][aria-selected="true"]')).toBe(navEn.notificationTabAttention);
		expect(onOpen).toHaveBeenCalledTimes(1);
		await clickText(navEn.notificationTabActivity);
		expect(document.querySelector('[data-testid="notification-mark-all-read"]')).not.toBeNull();
	});
	test("pending authority wins over unread history, reuses rows and closes on actual owner navigation", async () => {
		attentionPayload = {
			items: [pendingItem("question", true), pendingItem("permission")],
			nextCursor: "more",
		};
		unreadPayload = {
			unreadConversations: 8,
			unreadActivities: 99,
			conversationsLowerBound: false,
			activitiesLowerBound: false,
		};
		await renderWithProviders(<NotificationBell />);
		expect(textOf('[data-testid="notification-bell-badge"]')).toContain("2+");
		expect(
			document.querySelector('[data-testid="notification-bell"]')?.getAttribute("aria-label"),
		).toContain("pending items");
		await clickElement('[data-testid="notification-bell"]');
		// The Drawer can render before its nested lazy inbox has committed.
		await waitForDom(() => !!document.querySelector("[data-attention-project]"), "pending project");
		expect(document.querySelectorAll("[data-attention-project]")).toHaveLength(1);
		expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
		expect(
			[...document.querySelectorAll("[data-attention-id]")].map((row) =>
				row.getAttribute("data-attention-id"),
			),
		).toEqual(["permission", "question"]);
		expect(document.querySelector('[data-testid="notification-mark-all-read"]')).toBeNull();
		expect(document.body.textContent).toContain(narratorEn.humanAttentionReadOnly);
		const owner = document.querySelector(
			'[data-attention-id="question"] [data-task-session]',
		) as HTMLElement;
		expect(owner.getAttribute("aria-label")).toContain(narratorEn.humanAttentionReadOnly);
		expect(
			document.querySelector('[data-attention-jump="permission"]')?.getAttribute("aria-label"),
		).toContain("Review permission");
		await act(async () => owner.click());
		await settle();
		expect(JSON.stringify(navigations)).toContain("owner-question");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	test("groups deduplicated project items across empty ACL pages and requires another batch after four", async () => {
		const project = { projectId: "project", projectName: "Atlas" };
		const first = { ...pendingItem("one"), ...project };
		const second = { ...pendingItem("two", true), ...project, canAct: true };
		const seen: (string | undefined)[] = [];
		api.getHumanAttention = async ({ cursor } = {}) => {
			seen.push(cursor);
			if (!cursor) return { items: [], nextCursor: "p2" };
			if (cursor === "p2") return { items: [first], nextCursor: "p3" };
			if (cursor === "p3") return { items: [], nextCursor: "p4" };
			if (cursor === "p4") return { items: [first, second], nextCursor: "p5" };
			return {
				items: [{ ...first, id: "new", projectId: "new", projectName: "Cloud" }],
				nextCursor: null,
			};
		};
		await renderWithProviders(
			<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />,
		);
		await waitForDom(
			() =>
				document.querySelector('[data-attention-project="project"]')?.textContent?.includes("2+") ??
				false,
			"project lower bound",
		);
		expect(seen).not.toContain("p5");
		await clickElement("[data-task-filter-toggle]");
		await clickText(navEn.attention.questions);
		expect(document.querySelector('[data-attention-project="project"]')?.textContent).toContain(
			second.summary,
		);
		await clickText(navEn.attention.waiting);
		expect(document.body.textContent).not.toContain(navEn.attention.noResults);
		await clickText(narratorEn.humanAttentionLoadMore);
		await waitForDom(
			() => !!document.body.textContent?.includes(navEn.attention.noResults),
			"final filtered empty state",
		);
		await clickText(navEn.attention.all);
		expect(document.querySelectorAll("[data-attention-project]")).toHaveLength(2);
		expect(document.body.textContent).not.toContain(navEn.attention.partial);
	});
	test("0+ pending lower bound opens loadable empty candidate page", async () => {
		attentionPayload = { items: [], nextCursor: "candidate-next" };
		await renderWithProviders(<NotificationBell />);
		expect(textOf('[data-testid="notification-bell-badge"]')).toContain("0+");
		await clickElement('[data-testid="notification-bell"]');
		expect(document.body.textContent).toContain(narratorEn.humanAttentionLoadMore);
		expect(document.body.textContent).not.toContain(narratorEn.humanAttentionEmpty);
	});

	test("both failed queries remain unknown and offer visible retries", async () => {
		api.getNotificationUnreadCounts = async () => {
			throw new Error("summary unavailable");
		};
		api.getHumanAttention = async () => {
			throw new Error("attention unavailable");
		};
		await renderWithProviders(<NotificationBell />);
		expect(textOf('[data-testid="notification-bell-badge"]')).toContain("?");
		await clickElement('[data-testid="notification-bell"]');
		expect(document.body.textContent).toContain(navEn.notificationCountUnknown);
		expect(document.body.textContent).toContain(narratorEn.humanAttentionLoadError);
		expect(document.body.textContent).not.toContain(narratorEn.humanAttentionEmpty);
	});

	test("a retained drawer adopts the latest initial tab on reopen", async () => {
		const view = (opened: boolean, initialTab: "activity" | "attention") => (
			<NotificationCenterDrawer opened={opened} initialTab={initialTab} onClose={() => {}} />
		);
		await renderWithProviders(view(true, "activity"));
		expect(document.querySelector('[data-testid="notification-mark-all-read"]')).not.toBeNull();
		await clickText(navEn.notificationTabAttention);
		expect(document.querySelector('[data-testid="notification-mark-all-read"]')).toBeNull();

		await renderWithProviders(view(false, "activity"));
		await renderWithProviders(view(true, "activity"));
		expect(document.querySelector('[data-testid="notification-mark-all-read"]')).not.toBeNull();
	});

	test("activity bulk read uses server boundary/current kind, preserves pending authority and shows errors", async () => {
		attentionPayload = { items: [pendingItem("still-pending")], nextCursor: null };
		listPayload = {
			items: [sampleItem({ kind: "permission_request", sourceState: "resolved" })],
			nextCursor: null,
			asOf: 777,
		};
		const calls: unknown[] = [];
		api.markNotificationsRead = async (body) => {
			calls.push(body);
			throw new Error("read failed");
		};
		await renderWithProviders(<NotificationCenterDrawer opened onClose={() => {}} />);
		await clickElement('[data-filter="permissions"]');
		await clickElement('[data-testid="notification-mark-all-read"]');
		expect(calls).toEqual([{ scope: "all", before: 777, kind: "permission_request" }]);
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			navEn.notificationMarkReadFailed,
		);
		await clickText(navEn.notificationTabAttention);
		expect(textOf("[data-task-session]")).toContain("Review still-pending");
		expect(document.querySelector('[data-testid="notification-mark-all-read"]')).toBeNull();
	});

	test("subagent notices show their full addressed text before opening the linked session", async () => {
		const body = `One explicit message\n${"A long line. ".repeat(24)}End of message.`;
		listPayload = {
			items: [
				sampleItem({
					kind: "subagent_message",
					preview: body,
					link: { type: "narrator", narratorId: "child" },
				}),
			],
			nextCursor: null,
			asOf: 1234,
		};
		unreadPayload = { ...unreadPayload, unreadActivities: 1, hasUnreadSubagentMessages: true };
		await renderWithProviders(<NotificationBell />);
		expect(
			document.querySelector('[data-testid="notification-bell"]')?.getAttribute("aria-label"),
		).toBe(navEn.notificationSubagentUnread);
		await clickElement('[data-testid="notification-bell"]');
		await clickElement('[data-filter="subagents"]');
		expect(textOf('[data-testid="notification-list-item"]')).toContain(body);
		expect(navigations).toHaveLength(0);
		await clickElement('[data-testid="notification-list-item"]');
		expect(JSON.stringify(navigations)).toContain("child");
	});

	test("activity empty candidate page keeps load more and requests the cursor", async () => {
		const cursors: unknown[] = [];
		api.listNotifications = async (params) => {
			cursors.push(params?.cursor);
			return params?.cursor
				? { items: [sampleItem()], nextCursor: null, asOf: 1234 }
				: { items: [], nextCursor: "next", asOf: 1234 };
		};
		await renderWithProviders(<NotificationCenterDrawer opened onClose={() => {}} />);
		expect(document.querySelector('[data-testid="notification-empty"]')).toBeNull();
		await clickText(navEn.notificationLoadMore);
		expect(cursors).toEqual([null, "next"]);
		expect(document.querySelectorAll('[data-testid="notification-list-item"]')).toHaveLength(1);
	});

	test("group activation acknowledges only captured IDs, navigates and closes despite read failure", async () => {
		const calls: unknown[] = [];
		let closes = 0;
		listPayload = {
			items: [sampleItem({ notificationIds: ["old-a", "old-b"], groupSize: 2 })],
			nextCursor: null,
			asOf: 1234,
		};
		api.markNotificationsRead = async (body) => {
			calls.push(body);
			throw new Error("read failed");
		};
		await renderWithProviders(<NotificationCenterDrawer opened onClose={() => closes++} />);
		expect(document.body.textContent).toContain("2 messages");
		await clickElement('[data-testid="notification-list-item"]');
		expect(calls).toEqual([{ scope: "items", ids: ["old-a", "old-b"] }]);
		expect(JSON.stringify(navigations)).toContain("room-42");
		expect(closes).toBe(1);
		expect(document.body.textContent).toContain(navEn.notificationMarkReadFailed);
	});

	test("read failure stays visible even after navigation unmounts the drawer", async () => {
		let rejectRead: (error: Error) => void = () => {};
		api.markNotificationsRead = () =>
			new Promise((_resolve, reject) => {
				rejectRead = reject;
			});
		listPayload = { items: [sampleItem()], nextCursor: null, asOf: 1234 };
		const toast = spyOn(notifications, "show").mockImplementation(() => "test-toast");
		try {
			await renderWithProviders(<NotificationBell />);
			await clickElement('[data-testid="notification-bell"]');
			await clickElement('[data-testid="notification-list-item"]');
			expect(document.querySelector('[role="dialog"]')).toBeNull();
			await act(async () => rejectRead(new Error("late read failure")));
			await settle();
			expect(toast).toHaveBeenCalledWith({
				color: "red",
				message: navEn.notificationMarkReadFailed,
			});
		} finally {
			toast.mockRestore();
		}
	});

	test("gone rows never reveal stale private context and remain markable without navigation", async () => {
		const calls: unknown[] = [];
		listPayload = {
			items: [
				sampleItem({
					sourceState: "gone",
					title: "secret",
					preview: "secret-body",
					projectTitle: "secret-project",
				}),
			],
			nextCursor: null,
			asOf: 1234,
		};
		api.markNotificationsRead = async (body) => {
			calls.push(body);
			return { updated: 1 };
		};
		await renderWithProviders(<NotificationCenterDrawer opened onClose={() => {}} />);
		expect(document.body.textContent).not.toContain("secret");
		await clickText(navEn.notificationMarkRead);
		expect(calls).toEqual([{ scope: "items", ids: ["n-chat"] }]);
		expect(navigations).toHaveLength(0);
	});

	test("English and Chinese notification keys stay symmetric", () => {
		const keys = (object: Record<string, unknown>) =>
			Object.keys(object)
				.filter((key) => key.startsWith("notification"))
				.sort();
		expect(keys(navEn)).toEqual(keys(navZh));
		expect(Object.keys(navEn.attention).sort()).toEqual(Object.keys(navZh.attention).sort());
		expect(Object.keys(navEn.attention.decision).sort()).toEqual(
			Object.keys(navZh.attention.decision).sort(),
		);
	});
});

describe("NotificationBell badge", () => {
	test("hides numeric badge when unread is zero", async () => {
		unreadPayload = {
			unreadConversations: 0,
			unreadActivities: 0,
			conversationsLowerBound: false,
			activitiesLowerBound: false,
		};
		await renderWithProviders(<NotificationBell />);
		expect(container?.querySelector('[data-testid="notification-bell"]')).not.toBeNull();
		expect(textOf('[data-testid="notification-bell-badge"]')).not.toContain("0");
	});

	test("permission activity cap does not turn an exact DM count into a lower bound", async () => {
		unreadPayload = {
			unreadConversations: 3,
			unreadActivities: 99,
			conversationsLowerBound: false,
			activitiesLowerBound: true,
		};
		await renderWithProviders(<NotificationBell />);
		expect(textOf('[data-testid="notification-bell-badge"]')).toContain("3");
		expect(textOf('[data-testid="notification-bell-badge"]')).not.toContain("3+");
		expect(
			document.querySelector('[data-testid="notification-bell"]')?.getAttribute("aria-label"),
		).toContain("3 unread conversations");
	});

	test("shows numeric badge under cap", async () => {
		unreadPayload = {
			unreadConversations: 7,
			unreadActivities: 25,
			conversationsLowerBound: false,
			activitiesLowerBound: false,
		};
		await renderWithProviders(<NotificationBell />);
		expect(textOf('[data-testid="notification-bell-badge"]')).toContain("7");
	});

	test("shows the knowledge review count when chat and attention are empty", async () => {
		reviewInboxPayload = { count: 2, capped: false, limit: 100 };
		await renderWithProviders(<NotificationBell />);
		expect(textOf('[data-testid="notification-bell-badge"]')).toContain("2");
		expect(
			document.querySelector('[data-testid="notification-bell"]')?.getAttribute("aria-label"),
		).toContain("2 knowledge review updates");
	});

	test("shows 99+ when lowerBound/capped", async () => {
		unreadPayload = {
			unreadConversations: 99,
			unreadActivities: 99,
			conversationsLowerBound: true,
			activitiesLowerBound: true,
		};
		await renderWithProviders(<NotificationBell />);
		expect(textOf('[data-testid="notification-bell-badge"]')).toContain("99+");
	});
});

describe("NotificationCenterDrawer", () => {
	test("activity lists knowledge review rows when the notification feed is empty", async () => {
		reviewInboxPayload = { count: 1, capped: false, limit: 100 };
		submissionPayload = [
			{
				id: "-T3FW1KB",
				draftId: "draft-1",
				entryId: "entry-1",
				collectionId: null,
				title: "classified title",
				submitterUserId: "author",
				baseRevisionId: null,
				proposedContent: "secret body",
				changeNote: "secret note",
				status: "pending",
				reviewerUserId: null,
				verdict: null,
				findingsJson: null,
				reviewedAt: null,
				mergedRevisionId: null,
				createdAt: new Date().toISOString(),
				entryTitle: "classified title",
				targetCollectionId: "col-1",
				collectionName: "secret collection",
				submitterUsername: "author",
				drifted: false,
			},
		];
		outcomePayload = [
			{
				id: "outcome-1",
				draftId: "draft-2",
				entryId: "entry-2",
				status: "changes_requested",
				verdict: "request_changes",
				findingsJson: [{ severity: "minor", message: "spell out the grant" }],
				reviewedAt: new Date().toISOString(),
				authorReadAt: null,
				createdAt: new Date().toISOString(),
			},
		];
		await renderWithProviders(<NotificationCenterDrawer opened onClose={() => {}} />);
		expect(document.body.textContent).toContain("1 submission is waiting for your review");
		expect(document.body.textContent).toContain("spell out the grant");
		expect(document.body.textContent).not.toContain("classified title");
		expect(document.body.textContent).not.toContain("secret body");
		expect(document.body.textContent).not.toContain("secret note");
		expect(container?.querySelector('[data-testid="notification-empty"]')).toBeNull();
	});

	test("reviewer and author knowledge rows open the request page (linked and standalone)", async () => {
		reviewInboxPayload = { count: 1, capped: false, limit: 100 };
		const base = {
			draftId: "draft-1",
			collectionId: null,
			title: null,
			submitterUserId: "author",
			baseRevisionId: null,
			proposedContent: "",
			changeNote: null,
			status: "pending" as const,
			reviewerUserId: null,
			verdict: null,
			findingsJson: null,
			reviewedAt: null,
			mergedRevisionId: null,
			createdAt: new Date().toISOString(),
			entryTitle: null,
			targetCollectionId: null,
			collectionName: null,
			submitterUsername: null,
			drifted: null,
		};
		submissionPayload = [
			{ ...base, id: "linked-sub", entryId: "entry-1" },
			{ ...base, id: "standalone-sub", entryId: null, collectionId: "col-1" },
		];
		outcomePayload = [
			{
				id: "author-sub",
				draftId: "draft-2",
				entryId: null,
				status: "changes_requested",
				verdict: "request_changes",
				findingsJson: null,
				reviewedAt: new Date().toISOString(),
				authorReadAt: null,
				createdAt: new Date().toISOString(),
			},
		];
		await renderWithProviders(<NotificationCenterDrawer opened onClose={() => {}} />);
		const click = async (selector: string) => {
			const el = container?.querySelector(selector) as HTMLElement;
			expect(el).not.toBeNull();
			await act(async () => {
				el.click();
			});
			await settle();
		};
		for (const id of ["linked-sub", "standalone-sub"]) {
			navigations = [];
			await click(`[data-testid="knowledge-review-notice"][data-submission-id="${id}"]`);
			expect(navigations).toEqual([
				{ to: "/knowledge/requests/$submissionId", params: { submissionId: id } },
			]);
		}
		navigations = [];
		await click('[data-testid="knowledge-review-outcome"][data-submission-id="author-sub"]');
		expect(navigations).toEqual([
			{ to: "/knowledge/requests/$submissionId", params: { submissionId: "author-sub" } },
		]);
		navigations = [];
		await click('[data-testid="knowledge-review-inbox"]');
		expect(navigations).toEqual([{ to: "/knowledge/review" }]);
	});

	test("activity empty state has source filters, not duplicate approval forms", async () => {
		listPayload = { items: [], nextCursor: null, asOf: 1234 };
		await renderWithProviders(<NotificationCenterDrawer opened onClose={() => {}} />);
		expect(textOf('[data-testid="notification-empty"]')).toContain("No notifications");
		expect(container?.querySelector('[data-testid="notification-filter-control"]')).not.toBeNull();
		expect(textOf('[data-testid="notification-mark-all-read"]')).toContain("Mark activity as read");
		expect(container?.innerHTML ?? "").not.toMatch(/Approve|Deny/i);
	});

	test("a notification for the open room marks it read and closes without navigating", async () => {
		const marked: string[] = [];
		api.markNotificationsRead = async (body) => {
			if (body.scope === "items") marked.push(...body.ids);
			return { updated: marked.length };
		};
		listPayload = { items: [sampleItem()], nextCursor: null, asOf: 1234 };
		let closed = false;
		await renderWithProviders(
			<NotificationCenterDrawer
				opened
				onClose={() => {
					closed = true;
				}}
			/>,
			"/messages?room=room-42",
		);
		await act(async () =>
			container?.querySelector<HTMLElement>('[data-testid="notification-list-item"]')?.click(),
		);
		await settle();
		expect(marked).toEqual(["n-chat"]);
		expect(closed).toBe(true);
		expect(navigations).toEqual([]);
	});

	test("gone rows gray and not navigable; chat rows navigate to /messages?room=", async () => {
		const markReadIds: string[] = [];
		api.markNotificationsRead = async (body) => {
			if (body.scope === "items") markReadIds.push(...body.ids);
			return { updated: body.scope === "items" ? body.ids.length : 0 };
		};
		listPayload = {
			items: [
				sampleItem({
					id: "gone-1",
					sourceState: "gone",
					title: "Expired perm",
					kind: "permission_request",
					link: { type: "narrator", narratorId: "nar-gone" },
				}),
				sampleItem({
					id: "chat-1",
					title: "Bob",
					link: { type: "chat_room", roomId: "room-99" },
				}),
			],
			nextCursor: null,
			asOf: 1234,
		};
		await renderWithProviders(<NotificationCenterDrawer opened onClose={() => {}} />);

		const rows = [...(container?.querySelectorAll('[data-testid="notification-list-item"]') ?? [])];
		expect(rows.length).toBe(2);
		const goneRow = rows.find((r) => r.getAttribute("data-notification-id") === "gone-1");
		const chatRow = rows.find((r) => r.getAttribute("data-notification-id") === "chat-1");
		expect(goneRow?.getAttribute("data-notification-gone")).toBe("true");
		expect(goneRow?.textContent ?? "").toContain("Source unavailable");

		await act(async () => {
			(goneRow as HTMLElement).click();
		});
		await settle();
		expect(navigations.length).toBe(0);
		expect(markReadIds).not.toContain("gone-1");

		await act(async () => {
			(chatRow as HTMLElement).click();
		});
		await settle();
		expect(markReadIds).toContain("chat-1");
		expect(JSON.stringify(navigations)).toContain("room-99");
		expect(JSON.stringify(navigations)).toContain("/messages");
	});

	test("permission rows navigate to narrators/:id when alive", async () => {
		listPayload = {
			items: [
				sampleItem({
					id: "perm-1",
					kind: "permission_request",
					title: "Need permission",
					link: { type: "narrator", narratorId: "nar-77" },
					sourceState: "active",
				}),
			],
			nextCursor: null,
			asOf: 1234,
		};
		await renderWithProviders(<NotificationCenterDrawer opened onClose={() => {}} />);
		const row = container?.querySelector('[data-testid="notification-list-item"]') as HTMLElement;
		await act(async () => {
			row.click();
		});
		await settle();
		expect(JSON.stringify(navigations)).toContain("nar-77");
		expect(JSON.stringify(navigations)).toContain("/narrators/");
	});
});
