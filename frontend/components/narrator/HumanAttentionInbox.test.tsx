import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { AsyncQuestion, HumanAttentionDetail } from "@frontend/types/narrator";
import { MantineProvider } from "@mantine/core";
import { canvasHref } from "@shared/canvas";
import type { HumanAttentionItem, HumanAttentionPage } from "@shared/human-attention";
import { type OutlineItem, serializeMarkdownOutline } from "@shared/outline";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { humanAttentionListKey, useHumanAttention } from "../../hooks/useHumanAttention";
import { api } from "../../lib/api";
import { ApiError, confirmAuthUser, setToken } from "../../lib/api/client";
import { narratorsApi } from "../../lib/api/narrators";
import { narratorWSManager } from "../../lib/narrator-ws-manager";
import { readSession, resetSessionStoreForTest, writeSession } from "../../lib/session-store";
import commonEn from "../../locales/en/common.json";
import dashboardEn from "../../locales/en/dashboard.json";
import narratorEn from "../../locales/en/narrator.json";
import navEn from "../../locales/en/nav.json";
import { DashboardSessions, useDashboardSessions } from "../dashboard/DashboardSessions";
import { NotificationCenterDrawer } from "../notifications/NotificationCenterDrawer";
import { InlinePermission } from "./permission/InlinePermission";
import { permissionDraftKey } from "./permission/permission-draft";
import { askDraftKey } from "./question/AskUserQuestionBanner";
import { HumanAttentionDecisionCard } from "./question/GlobalQuestionInbox";
import { SessionQuestionInbox } from "./question/SessionQuestionInbox";
import { PermEnterHintCtx } from "./tool-call/tool-call-contexts";

const i18n = createInstance();
await i18n.init({
	lng: "en",
	fallbackLng: "en",
	initImmediate: false,
	// Mirror frontend/lib/i18n.ts: React already escapes, so the app does not.
	// Escaping here would make interpolated paths (`/remote/original`) unmatchable.
	interpolation: { escapeValue: false },
	resources: { en: { narrator: narratorEn, dashboard: dashboardEn, common: commonEn, nav: navEn } },
});

function item(id: string, overrides: Partial<HumanAttentionItem> = {}): HumanAttentionItem {
	return {
		id: `permission:${id}`,
		kind: "permission",
		source: "permission",
		requestId: id,
		toolCallId: `call-${id}`,
		toolName: "Bash",
		narratorId: `owner-${id}`,
		narratorTitle: `Source ${id}`,
		parentNarratorId: null,
		rootNarratorId: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		blocking: true,
		canAct: true,
		summary: `Review ${id}`,
		...overrides,
	};
}
function question(row: HumanAttentionItem): AsyncQuestion {
	return {
		id: row.requestId,
		narratorId: row.narratorId,
		toolCallId: row.toolCallId,
		toolUseId: `use-${row.requestId}`,
		questions: [{ id: "notes", header: "Notes?", options: [] }],
		answers: null,
		status: "open",
		origin: "user_deferred",
		answerMessageId: null,
		decidedBy: null,
		decidedAt: null,
		createdAt: row.createdAt,
	};
}
function testRouter() {
	return createRouter({
		routeTree: createRootRoute(),
		history: createMemoryHistory({ initialEntries: ["/narrators/parent"] }),
	});
}
let router: ReturnType<typeof testRouter>;
let qc: QueryClient;
let root: Root;
let container: HTMLDivElement;
let restoreGlobals: () => void;
let listPage: HumanAttentionPage;
let details: Map<string, HumanAttentionDetail>;
let restorers: (() => void)[];
function track<T extends { mockRestore(): void }>(spy: T): T {
	restorers.push(() => spy.mockRestore());
	return spy;
}

beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	Object.defineProperty(window.document, "fonts", {
		configurable: true,
		value: { addEventListener() {}, removeEventListener() {} },
	});
	const values = new Map<string, string>();
	const sessionStorage = {
		get length() {
			return values.size;
		},
		key: (index: number) => [...values.keys()][index] ?? null,
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			values.set(key, value);
		},
		removeItem: (key: string) => {
			values.delete(key);
		},
		clear: () => values.clear(),
	};
	const globals = {
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		ShadowRoot: window.ShadowRoot,
		sessionStorage,
		localStorage: sessionStorage,
		matchMedia: (query: string) => ({
			matches: false,
			media: query,
			addEventListener() {},
			removeEventListener() {},
			addListener() {},
			removeListener() {},
		}),
		getComputedStyle: () => ({ getPropertyValue: () => "", boxSizing: "border-box" }),
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(cb, 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const descriptors = new Map(
		Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	);
	for (const [key, value] of Object.entries(globals))
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	restoreGlobals = () => {
		for (const [key, descriptor] of descriptors) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	resetSessionStoreForTest();
	confirmAuthUser(setToken("test-owner"), "owner");
	qc = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false }, mutations: { retry: false } },
	});
	qc.setQueryData(["settings"], { agent: {} });
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	listPage = { items: [], nextCursor: null };
	details = new Map();
	restorers = [];
	track(spyOn(api, "getGlobalQuestionPage").mockResolvedValue({ items: [], nextCursor: null }));
	track(
		spyOn(api, "listNotifications").mockResolvedValue({ items: [], nextCursor: null, asOf: 123 }),
	);
	track(
		spyOn(api, "getKnowledgeReviewInboxCount").mockResolvedValue({
			count: 0,
			capped: false,
			limit: 100,
		}),
	);
	track(
		spyOn(api, "getKnowledgeSubmissionOutcomesUnreadCount").mockResolvedValue({
			count: 0,
			capped: false,
		}),
	);
	track(spyOn(api, "listMyKnowledgeSubmissionOutcomes").mockResolvedValue([]));
	track(spyOn(api, "listKnowledgeSubmissions").mockResolvedValue([]));
	router = testRouter();
	track(spyOn(router, "navigate").mockResolvedValue(undefined));
	track(spyOn(api, "getHumanAttention").mockImplementation(async () => listPage));
	track(
		spyOn(api, "getHumanAttentionDetail").mockImplementation(async (id) => {
			const data = details.get(id);
			if (!data) throw new ApiError("Gone", 404);
			return data;
		}),
	);
});
afterEach(async () => {
	await act(async () => root.unmount());
	await settle();
	qc.clear();
	container.remove();
	for (const restore of restorers.reverse()) restore();
	resetSessionStoreForTest();
	restoreGlobals();
});
async function settle() {
	for (let n = 0; n < 3; n++)
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
}
async function render(node: ReactNode) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={qc}>
				<I18nextProvider i18n={i18n}>
					<RouterContextProvider router={router}>
						<MantineProvider env="test">{node}</MantineProvider>
					</RouterContextProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		),
	);
	await settle();
}
function button(label: string, within: ParentNode = document) {
	const buttons = [...within.querySelectorAll<HTMLButtonElement>("button")];
	const found =
		buttons.find((node) => node.textContent === label) ??
		buttons.find((node) => node.textContent?.includes(label));
	expect(found).toBeDefined();
	return found as HTMLButtonElement;
}
function row(id: string) {
	const found = [...document.querySelectorAll<HTMLElement>("[data-attention-id]")].find(
		(node) => node.getAttribute("data-attention-id") === id,
	);
	expect(found).toBeDefined();
	return found as HTMLElement;
}
async function click(label: string, within: ParentNode = document) {
	await act(async () => button(label, within).click());
	await settle();
}
async function openDrawer(onClose = () => {}) {
	// Do not race the first lazy module load against the pending-list query.
	await import("../notifications/AttentionInbox");
	await render(<NotificationCenterDrawer opened initialTab="attention" onClose={onClose} />);
}
async function startProject(projectId = "") {
	const start = document.querySelector<HTMLButtonElement>(`[data-attention-start="${projectId}"]`);
	expect(start).not.toBeNull();
	await act(async () => start?.click());
	await settle();
}
async function openProject(projectId = "") {
	await openDrawer();
	await startProject(projectId);
}
async function openFilters() {
	const toggle = document.querySelector<HTMLButtonElement>("[data-task-filter-toggle]");
	expect(toggle).not.toBeNull();
	await act(async () => toggle?.click());
	await settle();
	const filters = document.querySelector<HTMLElement>("[data-task-filters]");
	expect(filters).not.toBeNull();
	return filters as HTMLElement;
}
function addPermission(
	row: HumanAttentionItem,
	input: Record<string, unknown> = { command: "git diff --stat" },
) {
	listPage.items.push(row);
	details.set(row.id, {
		item: row,
		permission: {
			id: row.requestId,
			toolName: row.toolName,
			inputJson: input,
			ownerNarratorId: row.narratorId,
		},
	});
}

const draft = JSON.stringify({ selections: {}, customInputs: { notes: "Keep this answer" } });

test("question archives remain accessible but load only on demand when no decisions are pending", async () => {
	await openDrawer();
	expect(document.body.textContent).toContain(narratorEn.humanAttentionEmpty);
	expect(api.getGlobalQuestionPage).not.toHaveBeenCalled();
	for (const label of [
		narratorEn.asyncQuestionPendingGroup,
		narratorEn.asyncQuestionHistoryGroup,
	]) {
		expect(button(label).getAttribute("aria-expanded")).toBe("false");
		await click(label);
		expect(button(label).getAttribute("aria-expanded")).toBe("true");
	}
	expect(api.getGlobalQuestionPage).toHaveBeenCalledTimes(2);
});

test("the notification center retains projects and paginates pending and historical questions independently", async () => {
	addPermission(item("permission-remains"));
	const pending = {
		...question(item("pending-q")),
		status: "answered" as const,
		context: "Frozen context",
		narratorTitle: "Owner",
	};
	const page = track(
		spyOn(api, "getGlobalQuestionPage").mockImplementation(async (filter, cursor) => ({
			items: [
				{
					...pending,
					id: `${filter}-${cursor ?? "first"}`,
					resolution:
						filter === "history"
							? { answerMessageId: "m", note: "Handled", resolvedAt: "2026-01-01", actor: "agent" }
							: null,
				},
			],
			nextCursor: cursor ? null : "next",
		})),
	);
	await openDrawer();
	await click(narratorEn.asyncQuestionPendingGroup);
	const pendingGroup = document.querySelector('[data-question-group="pending"]') as Element;
	expect(pendingGroup.textContent).toContain("Frozen context");
	await click(narratorEn.humanAttentionLoadMore, pendingGroup);
	expect(page).toHaveBeenCalledWith("pending", "next");
	await click(narratorEn.asyncQuestionHistoryGroup);
	const historyGroup = document.querySelector('[data-question-group="history"]') as Element;
	expect(historyGroup.textContent).toContain("Handled");
	await click(narratorEn.humanAttentionLoadMore, historyGroup);
	expect(page).toHaveBeenCalledWith("history", "next");
	expect(document.querySelector("[data-attention-project]")?.textContent).toContain(
		"Review permission-remains",
	);
	expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
});

test("an unconfirmed or changed login cannot reuse global tasks, history, or an open round", async () => {
	const task = item("private-task");
	addPermission(task, { command: "private command" });
	const history = track(
		spyOn(api, "getGlobalQuestionPage").mockResolvedValue({
			items: [
				{
					...question(task),
					status: "answered",
					context: "Private history",
					narratorTitle: "Owner",
				},
			],
			nextCursor: null,
		}),
	);
	await openDrawer();
	await click(narratorEn.asyncQuestionHistoryGroup);
	expect(document.body.textContent).toContain("Private history");
	await startProject();
	expect(document.body.textContent).toContain("private command");
	const list = spyOn(api, "getHumanAttention").mockRejectedValue(new Error("offline"));
	history.mockRejectedValue(new Error("offline"));
	const before = list.mock.calls.length;
	// A cached profile is not evidence of the new credential, even if /auth/me fails.
	qc.setQueryData(["auth", "me"], { id: "owner", username: "old account" });
	let rejectMe!: (error: Error) => void;
	const me = track(
		spyOn(api, "me")
			.mockImplementationOnce(
				() =>
					new Promise((_, reject) => {
						rejectMe = reject;
					}),
			)
			.mockImplementationOnce(async () => {
				confirmAuthUser(setToken("new-login"), "other");
				return { id: "other" };
			}),
	);
	await act(async () => {
		setToken("new-login");
	});
	await settle();
	expect(
		document.querySelector("[data-attention-round], [data-attention-id], [data-question-group]"),
	).toBeNull();
	expect(list).toHaveBeenCalledTimes(before);
	expect(document.body.textContent).toContain(navEn.attention.verifyingAccount);
	await act(async () => rejectMe(new ApiError("private error", 404)));
	await settle();
	expect(list).toHaveBeenCalledTimes(before);
	expect(document.body.textContent).toContain(navEn.attention.accountError);
	for (const text of [
		"old account",
		"private error",
		"private command",
		"Private history",
		task.summary,
	])
		expect(document.body.textContent).not.toContain(text);
	await click(navEn.notificationRetry);
	expect(me).toHaveBeenCalledTimes(2);
	expect(document.body.textContent).not.toContain(navEn.attention.accountError);
	expect(document.body.textContent).toContain(narratorEn.humanAttentionLoadError);
	expect(document.body.textContent).not.toContain(task.summary);
	expect(document.body.textContent).not.toContain("private command");
	expect(button(narratorEn.asyncQuestionHistoryGroup).getAttribute("aria-expanded")).toBe("false");
	await click(narratorEn.asyncQuestionHistoryGroup);
	expect(history).toHaveBeenCalledTimes(2);
	expect(document.body.textContent).not.toContain("Private history");
});

describe("human attention global listener and pagination", () => {
	test("appears with no tabs/subscriptions, shares one listener, ignores automatic progress, reconnects and cleans up", async () => {
		const listener = track(spyOn(narratorWSManager, "addListener"));
		const remove = track(spyOn(narratorWSManager, "removeListener"));
		const subscriptions = track(spyOn(narratorWSManager, "subscribe"));
		const connection = track(spyOn(narratorWSManager, "onConnectionChange"));
		const list = spyOn(api, "getHumanAttention");
		function OtherMount() {
			useHumanAttention();
			return null;
		}
		await render(
			<>
				<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />
				<OtherMount />
			</>,
		);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(subscriptions).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain(narratorEn.humanAttentionEmpty);
		const before = list.mock.calls.length;
		listPage = { items: [item("outside-tabs")], nextCursor: null };
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
		);
		await settle();
		expect(document.querySelector("[data-attention-project]")?.textContent).toContain(
			"Review outside-tabs",
		);
		expect(list.mock.calls.length).toBe(before + 1);
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({
				type: "reflection_progress",
				narratorId: "not-subscribed",
			}),
		);
		await settle();
		expect(list.mock.calls.length).toBe(before + 1);
		for (const type of [
			"narrator_access_changed",
			"project_access_changed",
			"narrator_deleted",
			"project_deleted",
		]) {
			const calls = list.mock.calls.length;
			await act(async () => narratorWSManager.dispatchLocalFrame({ type, narratorId: "unknown" }));
			await settle();
			expect(list.mock.calls.length).toBe(calls + 1);
		}
		listPage = { items: [], nextCursor: null };
		await act(async () => connection.mock.calls[0][0](true, true));
		await settle();
		expect(document.body.textContent).toContain(narratorEn.humanAttentionEmpty);
		await render(null);
		expect(remove).toHaveBeenCalledTimes(1);
	});

	test("pages deduplicate by opaque ID and fetch details only for the selected decision", async () => {
		const child = item("same", { narratorId: "background-child" });
		const asyncRow = item("same", {
			id: "question:same",
			kind: "async_question",
			source: "question",
			narratorId: "parent",
			blocking: false,
		});
		addPermission(child);
		const list = spyOn(api, "getHumanAttention").mockImplementation(async (params) =>
			params?.cursor
				? { items: [child, asyncRow], nextCursor: null }
				: { items: [child], nextCursor: "next/opaque" },
		);
		const detail = spyOn(api, "getHumanAttentionDetail");
		await openDrawer();
		expect(list.mock.calls.at(-1)?.[0]?.cursor).toBe("next/opaque");
		expect(
			[...document.querySelectorAll<HTMLElement>("[data-attention-jump]")].map(
				(node) => node.dataset.attentionJump,
			),
		).toEqual([child.id, asyncRow.id]);
		expect(detail).not.toHaveBeenCalled();
		await click(navEn.attention.inspect, row(child.id));
		expect(detail).toHaveBeenCalledTimes(1);
		expect(detail.mock.calls[0][0]).toBe(child.id);
		expect(row(child.id).textContent).toContain("Decision owner: background-child");
	});

	test("a failed list retains an explicit retry and does not claim nothing is waiting", async () => {
		const list = spyOn(api, "getHumanAttention").mockRejectedValueOnce(new Error("network"));
		await openDrawer();
		expect(document.body.textContent).toContain(narratorEn.humanAttentionLoadError);
		expect(document.body.textContent).not.toContain(narratorEn.humanAttentionEmpty);
		list.mockResolvedValue({ items: [item("retry")], nextCursor: null });
		await click(narratorEn.humanAttentionRetry);
		expect(document.querySelector("[data-attention-project]")?.textContent).toContain(
			"Review retry",
		);
	});
});

describe("child async questions in the notification center", () => {
	test("project details navigate to the owner and the card answers only the child endpoint", async () => {
		const child = item("child-question", {
			id: "question:child-question",
			source: "question",
			kind: "async_question",
			toolName: "AskUserQuestion",
			narratorId: "actual-child",
			parentNarratorId: "parent",
			rootNarratorId: "parent",
			blocking: false,
		});
		const childQuestion = question(child);
		const parentQuestions = { items: [], openCount: 0, nextCursor: null };
		qc.setQueryData(["async-questions", "parent"], parentQuestions);
		const subscriptions = track(spyOn(narratorWSManager, "subscribe"));
		const fetchSpy = track(
			spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(Response.json({ error: "Child answer denied" }, { status: 403 }))
				.mockResolvedValueOnce(
					Response.json({ ok: true, question: { ...childQuestion, status: "answered" } }),
				),
		);
		listPage = { items: [child], nextCursor: null };
		details.set(child.id, { item: child, question: childQuestion });
		writeSession("ask-draft", askDraftKey(child.requestId), draft);
		const close = mock(() => {});
		await openDrawer(close);
		await click(child.summary, row(child.id));
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/narrators/$narratorId",
			params: { narratorId: "actual-child" },
		});
		expect(close).toHaveBeenCalledTimes(1);
		expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
		await render(null);
		await openProject();
		expect(row(child.id).textContent).toContain("Source child-question");
		expect(row(child.id).querySelector("textarea")?.value).toBe("Keep this answer");
		await click(narratorEn.submitAnswer, row(child.id));
		expect(row(child.id).textContent).toContain(narratorEn.humanAttentionSubmitFailed);
		expect(row(child.id).textContent).not.toContain("Child answer denied");
		expect(readSession("ask-draft", askDraftKey(child.toolCallId))).not.toBeNull();
		listPage = { items: [], nextCursor: null };
		await click(narratorEn.submitAnswer, row(child.id));
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		for (const [url, init] of fetchSpy.mock.calls) {
			expect(url).toBe("/api/narrators/actual-child/questions/child-question/answer");
			expect(init?.method).toBe("POST");
			expect(JSON.parse(String(init?.body))).toEqual({ answers: { notes: "Keep this answer" } });
		}
		expect(document.querySelector("[data-attention-id]")).toBeNull();
		expect(qc.getQueryData<typeof parentQuestions>(["async-questions", "parent"])).toEqual(
			parentQuestions,
		);
		expect(subscriptions).not.toHaveBeenCalled();
	});

	test("child detail ACL overrides the summary and prevents both answer and dismiss", async () => {
		const child = item("readonly-child", {
			id: "question:readonly-child",
			source: "question",
			kind: "async_question",
			toolName: "AskUserQuestion",
			narratorId: "readonly-child-owner",
			parentNarratorId: "parent",
			rootNarratorId: "parent",
			blocking: false,
		});
		listPage = { items: [child], nextCursor: null };
		details.set(child.id, { item: { ...child, canAct: false }, question: question(child) });
		const answer = track(spyOn(api, "answerAsyncQuestion"));
		const dismiss = track(spyOn(api, "dismissAsyncQuestion"));
		await openProject();
		expect(row(child.id).textContent).toContain(narratorEn.humanAttentionReadOnlyNotice);
		expect(row(child.id).querySelector("textarea")).toBeNull();
		expect(row(child.id).textContent).not.toContain(narratorEn.submitAnswer);
		expect(row(child.id).textContent).not.toContain(narratorEn.moreActions);
		await click(narratorEn.humanAttentionOpenSession, row(child.id));
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/narrators/$narratorId",
			params: { narratorId: "readonly-child-owner" },
		});
		expect(answer).not.toHaveBeenCalled();
		expect(dismiss).not.toHaveBeenCalled();
	});
});

describe("questions next to the composer", () => {
	const ask = item("ask", {
		id: "question:ask",
		source: "question",
		kind: "async_question",
		toolName: "AskUserQuestion",
		narratorId: "current",
		blocking: false,
	});

	test("a single open question shows the actual choices without a drawer or extra click", async () => {
		confirmAuthUser(setToken("session-owner"), "owner");
		await import("./question/GlobalQuestionInbox");
		listPage.items.push(ask);
		details.set(ask.id, {
			item: ask,
			question: {
				...question(ask),
				context: "Review this choice",
				questions: [
					{
						id: "db",
						header: "Storage",
						description: "Which database should we use?",
						options: [{ header: "SQLite" }, { header: "Postgres" }],
					},
				],
			},
		});
		await render(<SessionQuestionInbox narratorId={ask.narratorId} mobile={false} />);
		const entry = document.querySelector("[data-session-questions]") as HTMLElement;
		expect(entry.querySelectorAll("[data-session-question]")).toHaveLength(1);
		expect(entry.textContent).toContain("Which database should we use?");
		expect(button("SQLite", entry)).toBeDefined();
		expect(button("Postgres", entry)).toBeDefined();
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(api.getHumanAttentionDetail).toHaveBeenCalledTimes(1);
	});
	test("a hidden browser tab pauses reads but keeps the open full-screen question", async () => {
		listPage.items.push(ask);
		details.set(ask.id, { item: ask, question: question(ask) });
		await render(<SessionQuestionInbox narratorId={ask.narratorId} mobile />);
		const open = document.querySelector<HTMLButtonElement>(
			`[aria-label="${narratorEn.attentionBar.fullScreen}"]`,
		);
		if (!open) throw new Error("Missing full-screen control");
		await act(async () => open.click());
		await settle();
		const field = document.querySelector('[role="dialog"] textarea');
		expect(field).not.toBeNull();
		const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
		const turn = async (value: string) => {
			Object.defineProperty(document, "visibilityState", { configurable: true, value });
			await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
			await settle();
		};
		try {
			await turn("hidden");
			await turn("visible");
			expect(document.querySelector('[role="dialog"] textarea')).toBe(field);
		} finally {
			if (original) Object.defineProperty(document, "visibilityState", original);
			else Reflect.deleteProperty(document, "visibilityState");
		}
	});
	test("a list that lacks a source says so and offers a new read, never an empty state", async () => {
		listPage = { items: [], nextCursor: null, incomplete: true };
		await render(<SessionQuestionInbox narratorId={ask.narratorId} mobile />);
		const bar = document.querySelector("[data-session-questions]");
		expect(bar?.textContent).toContain(narratorEn.humanAttentionIncomplete);
		listPage = { items: [], nextCursor: null };
		await click(narratorEn.humanAttentionRetry);
		expect(document.querySelector("[data-session-questions]")).toBeNull();
	});
	test("reads one scoped page, then the selected detail; a confirmed answer invalidates without WS", async () => {
		confirmAuthUser(setToken("session-owner"), "owner");
		const extra = { ...ask, id: "question:extra", requestId: "extra", summary: "Second question" };
		const list = spyOn(api, "getHumanAttention").mockImplementation(async (params) =>
			params?.cursor ? { items: [ask, extra], nextCursor: null } : listPage,
		);
		listPage = {
			items: [
				item("approval", { narratorId: "different-session" }),
				{ ...ask, id: "other", narratorId: "other", summary: "Another session" },
				{ ...ask, id: "reader", canAct: false, summary: "Read only" },
				ask,
			],
			nextCursor: "next",
		};
		details.set(ask.id, { item: ask, question: question(ask) });
		details.set(extra.id, { item: extra, question: question(extra) });
		const answer = track(
			spyOn(api, "answerAsyncQuestion").mockImplementation(async () => {
				listPage = { items: [], nextCursor: null };
				return { ok: true, question: question(ask) };
			}),
		);
		const key = askDraftKey(ask.toolCallId);
		writeSession("ask-draft", key, draft);
		await render(<SessionQuestionInbox narratorId={ask.narratorId} mobile />);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(list).toHaveBeenCalledTimes(1);
		// Linkedom, unlike Chromium, does not mirror the initial defaultValue to value.
		const saved = document.querySelector<HTMLTextAreaElement>(
			"[data-session-question] [data-question-custom]",
		);
		expect(saved?.value || saved?.defaultValue).toBe("Keep this answer");
		const more = document.querySelector<HTMLButtonElement>(
			`[aria-label="${narratorEn.attentionBar.next}"]`,
		);
		if (!more) throw new Error("Missing pagination control");
		await act(async () => more.click());
		await settle();
		expect(list.mock.calls[1]?.[0]).toMatchObject({ narratorId: "current", cursor: "next" });
		expect(
			document.querySelector(`[aria-label="${narratorEn.attentionBar.items}"]`)?.textContent,
		).toBe("1/2");
		expect(document.querySelectorAll("[data-session-question]")).toHaveLength(1);
		expect(api.getHumanAttentionDetail).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).not.toContain("Another session");
		expect(document.body.textContent).not.toContain("Read only");
		await click(narratorEn.submitAnswer);
		expect(answer).toHaveBeenCalledWith(ask.narratorId, ask.requestId, {
			answers: { notes: "Keep this answer" },
		});
		expect(readSession("ask-draft", key)).toBeNull();
		expect(document.querySelector('[role="dialog"], [data-session-questions]')).toBeNull();
	});

	test("one decision at a time, with no preloading or simplified grants for approvals", async () => {
		const approval = item("approval", { narratorId: ask.narratorId });
		listPage.items.push(ask, approval);
		details.set(ask.id, { item: ask, question: question(ask) });
		await render(<SessionQuestionInbox narratorId={ask.narratorId} mobile />);
		const entry = document.querySelector("[data-session-questions]") as HTMLElement;
		expect(entry.querySelectorAll("[data-session-question]")).toHaveLength(1);
		expect(entry.textContent).toContain("1/2");
		expect(entry.textContent).toContain(approval.summary);
		expect(
			entry.querySelector("[data-session-question]")?.getAttribute("data-session-question"),
		).toBe(approval.id);
		expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
		const next = entry.querySelector<HTMLButtonElement>(
			`[aria-label="${narratorEn.attentionBar.next}"]`,
		);
		if (!next) throw new Error("Missing navigation");
		await act(async () => next.click());
		await settle();
		expect(entry.textContent).toContain("Notes?");
		expect(entry.textContent).not.toContain(approval.summary);
		expect(api.getHumanAttentionDetail).toHaveBeenCalledTimes(1);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	test("an unanswered card is selected explicitly, not silently replaced by a push or lost ACL", async () => {
		confirmAuthUser(setToken("active"), "alice");
		const other = {
			...ask,
			id: "question:other",
			requestId: "other",
			toolCallId: "other-call",
			summary: "Choose two",
		};
		listPage.items.push(ask, other);
		details.set(ask.id, { item: ask, question: question(ask) });
		details.set(other.id, {
			item: other,
			question: {
				...question(other),
				questions: [{ id: "two", header: "Second context", options: [] }],
			},
		});
		await render(<SessionQuestionInbox narratorId={ask.narratorId} mobile={false} />);
		const next = document.querySelector<HTMLButtonElement>(
			`[aria-label="${narratorEn.attentionBar.next}"]`,
		);
		if (!next) throw new Error("Missing navigation");
		await act(async () => next.click());
		await settle();
		expect(document.body.textContent).toContain("Second context");
		listPage = { items: [{ ...ask, blocking: true }, other], nextCursor: null };
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
		);
		await settle();
		expect(document.body.textContent).toContain("Second context");
		listPage = { items: [ask], nextCursor: null };
		details.delete(other.id);
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({
				type: "narrator_access_changed",
				narratorId: ask.narratorId,
			}),
		);
		await settle();
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(
			document.querySelector("[data-session-question]")?.getAttribute("data-session-question"),
		).toBe(ask.id);
		expect(document.body.textContent).not.toContain(other.summary);
		expect(document.body.textContent).not.toContain("Second context");
	});

	test("account changes drop the open card, summary cache and previous user's draft", async () => {
		setToken("unconfirmed");
		listPage.items.push(ask);
		details.set(ask.id, { item: ask, question: question(ask) });
		const list = spyOn(api, "getHumanAttention");
		await render(<SessionQuestionInbox narratorId={ask.narratorId} mobile={false} />);
		expect(list).not.toHaveBeenCalled();
		writeSession("ask-draft", askDraftKey(ask.toolCallId, "alice"), draft);
		await act(async () => confirmAuthUser(setToken("first"), "alice"));
		await settle();
		const field = () =>
			document.querySelector<HTMLInputElement>("[data-session-question] [data-question-custom]");
		expect(field()?.value || field()?.defaultValue).toBe("Keep this answer");
		await act(async () => {
			setToken("second");
		});
		expect(document.querySelector('[role="dialog"], [data-session-questions]')).toBeNull();
		await act(async () => confirmAuthUser(setToken("second"), "bob"));
		await settle();
		expect(list).toHaveBeenCalledTimes(2);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(field()?.value).toBe("");
		expect(readSession("ask-draft", askDraftKey(ask.toolCallId, "alice"))).toBe(draft);
	});
});

describe("canvas decisions", () => {
	const canvas = {
		canvasId: "design",
		narratorId: "designer",
		toolCallId: "design-call",
		toolUseId: "design-use",
	};
	const decision = item("palette", {
		id: "question:palette",
		source: "question",
		kind: "async_question",
		toolName: "GenUI",
		narratorId: "owner",
		messageId: "decision-message",
		assignmentVersion: 4,
		summary: "Choose the login palette",
		blocking: false,
		canvas,
	});
	const unavailable: HumanAttentionItem = {
		...decision,
		canvas: undefined,
		canvasUnavailable: true,
		summary: "",
		canAct: false,
	};
	const destination = {
		to: "/narrators/$narratorId",
		params: { narratorId: decision.narratorId },
		search: {
			canvas: canvasHref({ ...canvas, requestId: decision.requestId, assignmentVersion: 4 }),
			view: "monitor",
		},
	};

	test("task title jumps to the source message while the action opens the child resource on the parent", async () => {
		listPage.items.push(decision);
		const close = mock(() => {});
		await openDrawer(close);
		expect(document.querySelector("[data-attention-start]")).toBeNull();
		expect(row(decision.id).textContent).toContain(navEn.attention.handleCanvas);
		const navigate = spyOn(router, "navigate");
		for (let i = 0; i < 2; i++) {
			await click(decision.summary, row(decision.id));
			expect(navigate).toHaveBeenLastCalledWith({
				to: "/narrators/$narratorId",
				params: { narratorId: "owner" },
				hash: "msg-decision-message",
				state: { taskJumpId: expect.any(String) },
			});
		}
		expect(navigate.mock.calls[0][0].state).not.toEqual(navigate.mock.calls[1][0].state);
		expect(
			button(navEn.attention.handleCanvas, row(decision.id)).getAttribute("aria-label"),
		).toContain(decision.summary);
		await click(navEn.attention.handleCanvas, row(decision.id));
		expect(router.navigate).toHaveBeenCalledWith(destination);
		expect(close).toHaveBeenCalledTimes(3);
		expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
	});

	test("an unavailable canvas stays in the inbox without exposing or loading its source", async () => {
		listPage.items.push(decision);
		await openDrawer();
		expect(row(decision.id).textContent).toContain(decision.summary);
		listPage = { items: [unavailable], nextCursor: null };
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
		);
		await settle();
		expect(row(decision.id).textContent).toContain(navEn.attention.canvasUnavailable);
		expect(document.body.innerHTML).not.toContain(decision.summary);
		await click(navEn.attention.view, row(decision.id));
		expect(row(decision.id).textContent).toContain(navEn.attention.canvasUnavailableHint);
		expect(
			document.querySelector("[data-handle-canvas],[data-request-card],iframe,form"),
		).toBeNull();
		expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
		await click(narratorEn.humanAttentionOpenSession, row(decision.id));
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/narrators/$narratorId",
			params: { narratorId: "owner" },
			hash: "msg-decision-message",
			state: { taskJumpId: expect.any(String) },
		});
		listPage = { items: [decision], nextCursor: null };
		await click(navEn.notificationRetry, row(decision.id));
		expect(row(decision.id).textContent).toContain(navEn.attention.handleCanvas);
		expect(row(decision.id).textContent).not.toContain(navEn.attention.canvasUnavailableHint);
		expect(router.navigate).toHaveBeenCalledTimes(1);
	});

	test("an unavailable detail takes precedence over a stale inline form projection", async () => {
		listPage.items.push({ ...decision, canvas: undefined });
		details.set(decision.id, { item: unavailable });
		await openProject();
		expect(row(decision.id).textContent).toContain(navEn.attention.canvasUnavailableHint);
		expect(document.body.innerHTML).not.toContain(decision.summary);
		expect(document.querySelector("[data-handle-canvas],[data-request-card],iframe")).toBeNull();
		details.set(decision.id, { item: decision });
		await click(navEn.notificationRetry, row(decision.id));
		expect(row(decision.id).textContent).toContain(navEn.attention.handleCanvas);
		expect(document.querySelector("[data-request-card],iframe")).toBeNull();
	});

	test("the composer retains only its own unavailable requests and retries without a form", async () => {
		listPage.items.push(
			unavailable,
			{ ...unavailable, id: "question:other", narratorId: "other" },
			{ ...unavailable, id: "question:readonly", canvasUnavailable: undefined },
		);
		await render(<SessionQuestionInbox narratorId="owner" mobile />);
		const entry = document.querySelector("[data-session-questions]") as HTMLElement;
		expect(entry.querySelectorAll("[data-session-question]")).toHaveLength(1);
		expect(entry.textContent).toContain(navEn.attention.canvasUnavailable);
		expect(entry.querySelector("[aria-haspopup], [data-handle-canvas]")).toBeNull();
		listPage = { items: [decision], nextCursor: null };
		await click(navEn.notificationRetry, entry);
		expect(entry.textContent).toContain(navEn.attention.handleCanvas);
		expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
		expect(router.navigate).not.toHaveBeenCalled();
	});

	test("an incomplete assignment cannot silently open an unbound canvas", async () => {
		listPage.items.push({ ...decision, assignmentVersion: undefined });
		const close = mock(() => {});
		await openDrawer(close);
		expect(button(navEn.attention.handleCanvas, row(decision.id)).hasAttribute("disabled")).toBe(
			true,
		);
		await click(navEn.attention.handleCanvas, row(decision.id));
		expect(router.navigate).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();
	});

	test("a project round opens the child resource directly when it reaches a canvas decision", async () => {
		listPage.items.push(
			decision,
			item("later", {
				blocking: false,
				createdAt: "2026-01-02T00:00:00.000Z",
			}),
		);
		const close = mock(() => {});
		await openDrawer(close);
		await startProject();
		expect(document.querySelector("[data-attention-round]")).not.toBeNull();
		await click(navEn.attention.handleCanvas, row(decision.id));
		expect(router.navigate).toHaveBeenLastCalledWith(destination);
		expect(close).toHaveBeenCalledTimes(1);
		expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
		expect(document.querySelector("[data-request-card],iframe")).toBeNull();
	});

	test("a single canvas title opens without deciding; an answer elsewhere clears both projections", async () => {
		confirmAuthUser(setToken("canvas-owner"), "alice");
		listPage.items.push(decision);
		const answer = track(spyOn(api, "answerAsyncQuestion"));
		await render(
			<>
				<SessionQuestionInbox narratorId="owner" mobile />
				<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />
			</>,
		);
		const entry = document.querySelector("[data-session-questions]") as HTMLElement;
		expect(document.querySelectorAll("[data-handle-canvas]")).toHaveLength(2);
		expect(entry.textContent).toBe(decision.summary + navEn.attention.handleCanvas);
		expect(entry.querySelector("[aria-expanded]")).toBeNull();
		expect(entry.querySelector("[data-handle-canvas]")).toBe(button(decision.summary, entry));
		expect(row(decision.id).textContent).toContain(decision.summary);
		await click(decision.summary, entry);
		expect(router.navigate).toHaveBeenCalledTimes(1);
		expect(router.navigate).toHaveBeenCalledWith(destination);
		expect(document.querySelectorAll("[data-handle-canvas]")).toHaveLength(2);
		expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
		expect(answer).not.toHaveBeenCalled();
		listPage = { items: [], nextCursor: null };
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
		);
		await settle();
		expect(document.querySelector("[data-session-questions], [data-handle-canvas]")).toBeNull();
		expect(document.body.textContent).toContain(narratorEn.humanAttentionEmpty);
	});
});

describe("assigned GenUI requests", () => {
	// The protected card owns delivery. Exercise the inbox against its busy/receipt contract,
	// without a form runtime, network, or a preview window in this DOM harness.
	type Props = Parameters<typeof import("../gen-ui/GenUiRequestCard").GenUiRequestCard>[0];
	mock.module("../gen-ui/GenUiRequestCard", () => ({
		GenUiRequestCard: (props: Props) => {
			const [sent, setSent] = useState(false);
			if (props.outcomeOnly)
				return (
					<button type="button" onClick={() => props.onDecided?.("answered")}>
						Verified receipt
					</button>
				);
			if (props.pendingOnly)
				return sent ? (
					<>
						<button type="button" onClick={() => props.onDecided?.("dismissed")}>
							Late receipt
						</button>
						<button type="button" onClick={() => props.onBusyChange?.(false)}>
							Lost receipt
						</button>
						<button
							type="button"
							onClick={() => {
								props.onAnsweredElsewhere?.();
								props.onBusyChange?.(false);
							}}
						>
							Competing receipt
						</button>
					</>
				) : null;
			return (
				<div data-request-card="">
					{[props.narratorId, props.requestId, props.toolCallId, props.toolUseId].join("/")}
					<button
						type="button"
						onClick={() => {
							setSent(true);
							props.onBusyChange?.(true);
						}}
					>
						Start delivery
					</button>
					<button type="button" onClick={() => props.onBusyChange?.(false)}>
						No receipt
					</button>
					<button type="button" onClick={() => props.onDecided?.("answered")}>
						Saved receipt
					</button>
				</div>
			);
		},
	}));
	const form = item("form", {
		id: "question:form",
		kind: "async_question",
		source: "question",
		toolName: "GenUI",
		toolUseId: "original-tool",
		rootNarratorId: "parent",
		blocking: false,
	});

	beforeEach(async () => {
		await import("./question/GlobalQuestionInbox");
	});
	test("a scoped session shows the current form inline and hides its text before a late receipt", async () => {
		confirmAuthUser(setToken("test-session"), "owner");
		const list = spyOn(api, "getHumanAttention");
		const answer = track(spyOn(api, "answerAsyncQuestion"));
		const shortcut = mock(() => {});
		await render(
			// biome-ignore lint/a11y/noStaticElementInteractions: probe shortcut propagation to the composer
			<div onKeyDown={shortcut}>
				<SessionQuestionInbox narratorId={form.narratorId} mobile={false} />
				<textarea />
			</div>,
		);
		const composer = container.querySelector("textarea") as HTMLTextAreaElement;
		composer.value = "Unsent chat";
		expect(document.querySelector("[data-session-questions]")).toBeNull();
		expect(list.mock.calls[0]?.[0]).toMatchObject({ narratorId: form.narratorId, limit: 50 });
		listPage = { items: [form], nextCursor: null };
		details.set(form.id, { item: form });
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
		);
		await settle();
		const entry = container.querySelector("[data-session-questions]") as HTMLElement;
		expect(entry.querySelector("[data-request-card]")).not.toBeNull();
		expect(shortcut).not.toHaveBeenCalled();
		expect(container.querySelector("textarea")).toBe(composer);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(api.getHumanAttentionDetail).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-request-card]")?.textContent).toContain(
			"owner-form/form/call-form/original-tool",
		);
		const enter = new Event("keydown", { bubbles: true });
		Object.defineProperty(enter, "key", { value: "Enter" });
		await act(async () => button("Start delivery").dispatchEvent(enter));
		expect(shortcut).not.toHaveBeenCalled();
		await click("Start delivery");
		listPage = { items: [], nextCursor: null };
		details.delete(form.id);
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
		);
		await settle();
		expect(document.querySelector("[data-request-card]")).toBeNull();
		expect(document.body.textContent).not.toContain(form.summary);
		await click("Late receipt");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(document.querySelector("[data-session-questions]")).toBeNull();
		expect(container.querySelector("textarea")).toBe(composer);
		expect(composer?.value).toBe("Unsent chat");
		expect(answer).not.toHaveBeenCalled();
	});

	test.each([false, true])(
		"WS removal preserves the next form after verification=%s",
		async (lost) => {
			const rows = ["a", "b", "c"].map((id) => ({
				...form,
				id: `question:${id}`,
				requestId: id,
				toolCallId: `row-${id}`,
			}));
			listPage = { items: rows, nextCursor: null };
			for (const item of rows) details.set(item.id, { item });
			await render(<SessionQuestionInbox narratorId={form.narratorId} mobile={false} />);
			const next = container.querySelector<HTMLButtonElement>(
				`[aria-label="${narratorEn.attentionBar.next}"]`,
			);
			await act(async () => next?.click());
			await settle();
			expect(container.textContent).toContain("row-b");
			await click("Start delivery");
			listPage = { items: [rows[0], rows[2]], nextCursor: null };
			details.delete(rows[1].id);
			await act(async () =>
				narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
			);
			await settle();
			if (lost) await click("Lost receipt");
			await click(lost ? "Verified receipt" : "Late receipt");
			await settle();
			expect(container.textContent).toContain("row-c");
		},
	);

	test("a project loads a child form only after fresh authorization; GenUI approvals stay approvals", async () => {
		const approval = item("approval", { toolName: "GenUI" });
		addPermission(approval);
		listPage.items.push(form);
		details.set(form.id, { item: form });
		await openProject();
		expect(api.getHumanAttentionDetail).toHaveBeenCalledTimes(1);
		expect(row(approval.id).querySelector("fieldset")).not.toBeNull();
		expect(document.querySelector("[data-request-card]")).toBeNull();
		await click(navEn.attention.later);
		expect(row(form.id).textContent).toContain("owner-form/form/call-form/original-tool");
		details.delete(form.id);
		await act(async () => {
			await qc.invalidateQueries({ queryKey: ["human-attention", "detail", form.id] });
		});
		await settle();
		expect(row(form.id).textContent).toContain(narratorEn.humanAttentionGone);
		expect(document.querySelector("[data-request-card]")).toBeNull();
	});

	test("a notification keeps its form on failure and advances only on a saved receipt", async () => {
		const next = item("next", {
			id: "question:next",
			kind: "async_question",
			source: "question",
			toolName: "AskUserQuestion",
			blocking: false,
		});
		listPage.items.push(form, next);
		details.set(form.id, { item: form });
		details.set(next.id, { item: next, question: question(next) });
		const answer = track(spyOn(api, "answerAsyncQuestion"));
		await openDrawer();
		await click(navEn.attention.questions, await openFilters());
		await startProject();
		await click("Start delivery", row(form.id));
		expect(button(navEn.attention.later).hasAttribute("disabled")).toBe(true);
		await click("No receipt", row(form.id));
		expect(button(navEn.attention.later).hasAttribute("disabled")).toBe(false);
		expect(row(form.id).querySelector("[data-request-card]")).not.toBeNull();
		listPage = { items: [next], nextCursor: null };
		await click("Saved receipt", row(form.id));
		expect(row(next.id).textContent).toContain("Notes?");
		expect(answer).not.toHaveBeenCalled();
		await click(navEn.attention.previous);
		expect(document.querySelector("[data-attention-receipt]")?.textContent).toContain(
			narratorEn.genUi.request.answered,
		);
		expect(document.querySelector("[data-request-card]")).toBeNull();
	});

	async function removeDuringSubmission() {
		listPage.items.push(form);
		details.set(form.id, { item: form });
		await openProject();
		await click("Start delivery", row(form.id));
		listPage = { items: [], nextCursor: null };
		details.delete(form.id);
		await act(async () => {
			await qc.invalidateQueries({ queryKey: ["human-attention"] });
		});
		await settle();
		expect(document.querySelector("[data-request-card]")).toBeNull();
		expect(document.body.textContent).not.toContain("owner-form");
		expect(document.body.textContent).not.toContain(navEn.attention.end);
	}

	test("a competing receipt after live removal shows only the unsaved notice, without advancing", async () => {
		await removeDuringSubmission();
		await click("Competing receipt");
		expect(document.body.textContent).toContain(narratorEn.genUi.request.answeredElsewhere);
		expect(document.body.textContent).not.toContain(navEn.attention.changed);
		expect(document.body.textContent).not.toContain("owner-form");
		expect(document.querySelector("[data-request-card]")).toBeNull();
		await click(navEn.attention.next);
		expect(document.body.textContent).toContain("Handled: 0 · For later: 0");
		await click(navEn.attention.previous);
		expect(document.body.textContent).toContain(narratorEn.genUi.request.answeredElsewhere);
	});

	test("a WS removal hides the form immediately but does not mistake it for a receipt", async () => {
		await removeDuringSubmission();
		await click("Late receipt");
		expect(document.body.textContent).toContain("Handled: 1 · For later: 0");
		await click(navEn.attention.previous);
		const receipt = document.querySelector("[data-attention-receipt]");
		expect(receipt?.textContent).toContain(narratorEn.genUi.request.dismissed);
		expect(receipt?.textContent).not.toContain(navEn.attention.decision.dismiss);
	});

	test("remote builds substitute the assigned form with an inert unsupported notice", async () => {
		const { REMOTE_MODULE_REPLACEMENTS } = await import("../../build/remote-boundaries");
		expect(REMOTE_MODULE_REPLACEMENTS["components/gen-ui/GenUiRequestCard.tsx"]).toBe(
			"remote/plugin-boundary.tsx",
		);
		const { GenUiRequestCard } = await import("../../remote/plugin-boundary");
		await render(<GenUiRequestCard {...form} />);
		expect(document.querySelector("[data-remote-unsupported]")).not.toBeNull();
		expect(document.querySelector("iframe,button,form")).toBeNull();
	});
});

test("notification project runs a stable filtered round, replays receipts and resumes skipped drafts", async () => {
	const project = { projectId: "shop", projectName: "Cloud store" };
	const a = item("first", project);
	const b = item("second", project);
	const c = item("third", project);
	const outside = item("outside", { projectId: "customer", projectName: "Customer" });
	const plan = item("plan", { ...project, kind: "plan_approval", toolName: "ExitPlanMode" });
	for (const request of [a, b, c, outside, plan]) addPermission(request);
	writeSession(
		"permission-draft",
		permissionDraftKey(c),
		JSON.stringify({ feedback: "Still reviewing", editedPlan: null }),
	);
	const approve = track(
		spyOn(api, "approvePermission").mockImplementation(async (id) => {
			listPage = { items: listPage.items.filter((row) => row.requestId !== id), nextCursor: null };
			return { ok: true };
		}),
	);
	await openDrawer();
	expect(document.querySelector("[data-task-filters]")).toBeNull();
	const filters = await openFilters();
	const select = filters.querySelector("select") as HTMLSelectElement;
	Object.defineProperty(select, "value", { configurable: true, value: "shop" });
	await act(async () => select.dispatchEvent(new Event("change", { bubbles: true })));
	await settle();
	expect(document.querySelector('[data-attention-project="customer"]')).toBeNull();
	await click(navEn.attention.permission, filters);
	const group = document.querySelector('[data-attention-project="shop"]') as HTMLElement;
	expect(group.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
	expect(group.querySelectorAll("[data-attention-jump]")).toHaveLength(3);
	expect(group.textContent?.split(a.summary)).toHaveLength(2);
	expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
	await click(navEn.attention.inspect, row(b.id));
	expect(row(b.id).textContent).toContain("git diff --stat");
	expect(document.querySelectorAll("fieldset")).toHaveLength(1);
	await click(commonEn.allow, row(b.id));
	expect(approve).toHaveBeenCalledTimes(1);
	expect(row(c.id).textContent).toContain(c.summary);
	await click(navEn.attention.previous);
	expect(document.body.textContent).toContain(navEn.attention.decision.allow);
	expect(document.querySelector("fieldset")).toBeNull();
	await click(navEn.attention.next);
	await click(navEn.attention.later);
	expect(row(a.id).textContent).toContain(a.summary);
	await click(navEn.attention.back);
	expect(button(navEn.attention.permission, await openFilters()).getAttribute("aria-pressed")).toBe(
		"true",
	);
	expect(document.querySelectorAll("[data-attention-jump]")).toHaveLength(2);
	await click(navEn.attention.resume);
	await click(commonEn.allow, row(a.id));
	expect(document.body.textContent).toContain("Handled: 2 · For later: 1");
	expect(approve).toHaveBeenCalledTimes(2);
	await click(navEn.attention.revisit);
	expect(row(c.id).querySelector("textarea")?.value).toBe("Still reviewing");
	expect(approve).toHaveBeenCalledTimes(2);
});

test("pending authority removes revoked content, ignores arrivals and does not count other people's decisions", async () => {
	const project = { projectId: "store", projectName: "Store" };
	const a = item("active", project);
	const b = item("next", project);
	const c = item("z-last", project);
	addPermission(a, { command: "private decision" });
	addPermission(b);
	addPermission(c);
	const approve = track(spyOn(api, "approvePermission").mockResolvedValue({ ok: false }));
	await openProject(project.projectId);
	await click(commonEn.allow, row(a.id));
	expect(row(a.id).textContent).toContain(narratorEn.humanAttentionDecisionError);
	listPage = { items: [item("arrival", project), c], nextCursor: null };
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["human-attention", "list"] });
	});
	await settle();
	expect(document.body.textContent).not.toContain("private decision");
	expect(document.body.textContent).toContain(navEn.attention.changed);
	expect(document.body.textContent).toContain(navEn.attention.newItems);
	await click(navEn.attention.next);
	expect(row(c.id).textContent).toContain(c.summary);
	await click(navEn.attention.later);
	expect(document.body.textContent).toContain("Handled: 0 · For later: 1");
	expect(approve).toHaveBeenCalledTimes(1);
});

test("a delayed success uses the latest project membership and skips a withdrawn future card", async () => {
	const [a, b, c] = ["a", "b", "c"].map((id) =>
		item(id, { projectId: "base", projectName: "Base" }),
	);
	for (const request of [a, b, c]) addPermission(request);
	let resolve!: (result: { ok: true }) => void;
	const pending = new Promise<{ ok: true }>((done) => {
		resolve = done;
	});
	track(spyOn(api, "approvePermission").mockImplementation(() => pending));
	await openProject("base");
	await click(commonEn.allow, row(a.id));
	expect(button(navEn.attention.later).hasAttribute("disabled")).toBe(true);
	listPage = {
		items: [a, { ...b, projectId: "moved", projectName: "Moved" }, c],
		nextCursor: null,
	};
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["human-attention", "list"] });
	});
	await settle();
	await act(async () => resolve({ ok: true }));
	await settle();
	expect(row(c.id).textContent).toContain(c.summary);
	expect(document.querySelector(`[data-attention-id="${b.id}"]`)).toBeNull();
});
test("single-card actions distinguish reviewing later from releasing a blocking question", async () => {
	const ask = item("block", { toolName: "AskUserQuestion", kind: "blocking_question" });
	addPermission(ask, { questions: question(ask).questions, context: "Release date" });
	const permission = details.get(ask.id)?.permission;
	if (permission) permission.reflectionDeadline = Date.now() + 60_000;
	writeSession("ask-draft", askDraftKey(ask.toolCallId), draft);
	const defer = track(spyOn(api, "deferPermissionQuestion").mockResolvedValue({ ok: true }));
	await openProject();
	expect(row(ask.id).textContent).toContain("Auto-answer in");
	expect(row(ask.id).textContent).toContain("Release date");
	expect(row(ask.id).textContent).toContain(narratorEn.humanAttentionBlocking);
	expect(
		row(ask.id).querySelector(`[aria-label="${narratorEn.questionReflectionSettings}"]`),
	).toBeNull();
	expect(document.body.textContent).not.toContain(navEn.attention.previous);
	await click(navEn.attention.later);
	expect(defer).not.toHaveBeenCalled();
	expect(document.body.textContent?.split(navEn.attention.back)).toHaveLength(2);
	await click(navEn.attention.revisit);
	await click(narratorEn.moreActions);
	expect(
		[...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent),
	).toEqual([narratorEn.humanAttentionDefer, narratorEn.humanAttentionReflect, commonEn.deny]);
	await click(narratorEn.humanAttentionDefer);
	expect(defer).toHaveBeenCalledWith(ask.requestId);
	expect(readSession("ask-draft", askDraftKey(ask.toolCallId))).toBe(draft);
	expect(document.body.textContent).toContain("Handled: 1 · For later: 0");
});

test("notification pending panel reuses decision form, draft recovery and keyboard isolation without nested drawer", async () => {
	const child = item("notification-question", {
		source: "question",
		kind: "async_question",
		toolName: "AskUserQuestion",
		narratorId: "actual-child",
	});
	const value = question(child);
	listPage = { items: [child], nextCursor: null };
	details.set(child.id, { item: child, question: value });
	writeSession("ask-draft", askDraftKey(child.toolCallId), draft);
	let shortcutEvents = 0;
	let rejectAnswer: (error: Error) => void = () => {};
	const answer = track(
		spyOn(api, "answerAsyncQuestion").mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectAnswer = reject;
				}),
		),
	);
	await render(
		// Probe portal event propagation to the owning composer.
		<div onKeyDown={() => shortcutEvents++}>
			<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />
		</div>,
	);
	expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
	await startProject();
	const input = row(child.id).querySelector("textarea");
	expect(input?.value).toBe("Keep this answer");
	expect(row(child.id).textContent).not.toContain(narratorEn.asyncQuestionContextUnknown);
	const assertIsolated = async (target: Element) => {
		for (const value of ["Enter", "ArrowLeft", "ArrowRight"]) {
			const key = new Event("keydown", { bubbles: true });
			Object.defineProperty(key, "key", { value });
			await act(async () => target.dispatchEvent(key));
		}
		expect(shortcutEvents).toBe(0);
	};
	await assertIsolated(row(child.id));
	await assertIsolated(document.querySelector('[role="dialog"] button') as Element);
	await click(narratorEn.submitAnswer, row(child.id));
	expect(answer).toHaveBeenCalledWith("actual-child", child.requestId, {
		answers: { notes: "Keep this answer" },
	});
	await click(navEn.notificationTabActivity);
	await assertIsolated(
		document.querySelector('[data-testid="notification-filter-control"] button') as Element,
	);
	await assertIsolated(
		document.querySelector('[data-testid="notification-mark-all-read"]') as Element,
	);
	// Failure arrives while the pending panel is hidden; its mutation and draft owner must survive.
	track(
		spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
			question: value,
			canAct: true,
			supplements: [],
			nextCursor: null,
		}),
	);
	await act(async () => rejectAnswer(new Error("Retry answer")));
	await settle();
	await click(navEn.notificationTabAttention);
	expect(row(child.id).querySelector("textarea")).toBe(input);
	expect(input?.value).toBe("Keep this answer");
	expect(row(child.id).querySelectorAll('[role="alert"]')).toHaveLength(1);
	expect(row(child.id).textContent).toContain(narratorEn.humanAttentionSubmitFailed);
	expect(row(child.id).textContent).not.toContain("Retry answer");
	expect(row(child.id).textContent).not.toContain(narratorEn.humanAttentionRetry);
	expect(readSession("ask-draft", askDraftKey(child.toolCallId))).not.toBeNull();
	await assertIsolated(button(navEn.notificationTabActivity));
	// A failed authority read replaces the submission notice. Refresh never resends answers.
	spyOn(api, "getHumanAttentionDetail").mockRejectedValueOnce(new Error("lost connection"));
	await act(async () => {
		await qc.invalidateQueries({ queryKey: ["human-attention", "detail", child.id] });
	});
	await settle();
	expect(row(child.id).textContent).toContain(narratorEn.humanAttentionLoadError);
	expect(row(child.id).textContent).not.toContain(narratorEn.humanAttentionSubmitFailed);
	await click(narratorEn.humanAttentionRetry, row(child.id));
	expect(answer).toHaveBeenCalledTimes(1);
	expect(row(child.id).querySelector("textarea")).toBe(input);
	answer.mockResolvedValue({ ok: true, question: value });
	await click(narratorEn.submitAnswer, row(child.id));
	expect(answer).toHaveBeenCalledTimes(2);
	expect(answer.mock.calls[1]).toEqual(answer.mock.calls[0]);
	expect(readSession("ask-draft", askDraftKey(child.toolCallId))).toBeNull();
	expect(document.body.textContent).toContain(navEn.attention.end);
});

test("notification question stays editable and submits during a background authority refresh", async () => {
	const child = item("live-question", {
		source: "question",
		kind: "async_question",
		toolName: "AskUserQuestion",
		blocking: false,
	});
	const value = question(child);
	value.questions[0].options = [
		{ header: "Option A", description: "First choice" },
		{ header: "Option B", description: "Second choice" },
	];
	listPage = { items: [child], nextCursor: null };
	details.set(child.id, { item: child, question: value });
	writeSession("ask-draft", askDraftKey(child.toolCallId), draft);
	await openProject();
	const input = row(child.id).querySelector("textarea");
	const fieldset = row(child.id).querySelector("fieldset");
	expect(input?.value).toBe("Keep this answer");
	let finishRefresh: (detail: HumanAttentionDetail) => void = () => {};
	track(
		spyOn(api, "getHumanAttentionDetail").mockImplementation(
			() =>
				new Promise((resolve) => {
					finishRefresh = resolve;
				}),
		),
	);
	await act(async () => {
		void qc.invalidateQueries({ queryKey: ["human-attention"] });
	});
	await settle();
	expect(qc.isFetching({ queryKey: ["human-attention", "detail", child.id] })).toBe(1);
	expect(fieldset?.hasAttribute("disabled")).toBe(false);
	expect(row(child.id).querySelector("textarea")).toBe(input);
	expect(input?.value).toBe("Keep this answer");
	let finishAnswer: () => void = () => {};
	const answer = track(
		spyOn(api, "answerAsyncQuestion").mockImplementation(
			() =>
				new Promise((resolve) => {
					finishAnswer = () => resolve({ ok: true, question: value });
				}),
		),
	);
	await click(narratorEn.submitAnswer, row(child.id));
	expect(answer).toHaveBeenCalledWith(child.narratorId, child.requestId, {
		answers: { notes: "Keep this answer" },
	});
	// An actual submission still locks the form; a background read never does.
	expect(fieldset?.hasAttribute("disabled")).toBe(true);
	await act(async () => finishRefresh({ item: child, question: value }));
	await settle();
	expect(row(child.id).querySelector("textarea")).toBe(input);
	await act(async () => {
		finishAnswer();
	});
	await settle();
	await act(async () => finishRefresh({ item: child, question: value }));
	await settle();
	expect(document.body.textContent).toContain(navEn.attention.end);
	expect(document.body.contains(fieldset)).toBe(false);
});

test("notification tab switches retain the expanded plan editor and unsubmitted draft", async () => {
	const plan = item("tab-plan", { toolName: "ExitPlanMode", kind: "plan_approval" });
	addPermission(plan, { plan: "Original plan" });
	writeSession(
		"permission-draft",
		permissionDraftKey(plan),
		JSON.stringify({ feedback: "Unsubmitted feedback", editedPlan: "Unsubmitted edited plan" }),
	);
	await openProject();
	const expanded = row(plan.id);
	expect(expanded.textContent).toContain("Unsubmitted edited plan");
	const editor = button(narratorEn.planEditDone, expanded);
	await click(navEn.notificationTabActivity);
	await click(navEn.notificationTabAttention);
	expect(row(plan.id)).toBe(expanded);
	expect(button(narratorEn.planEditDone, row(plan.id))).toBe(editor);
	expect(row(plan.id).textContent).toContain("Unsubmitted edited plan");
	expect(readSession("permission-draft", permissionDraftKey(plan))).toContain(
		"Unsubmitted feedback",
	);
});

describe("approval drafts", () => {
	const card = (row: HumanAttentionItem) => (
		<HumanAttentionDecisionCard item={row} onBusyChange={() => {}} onDecided={() => {}} />
	);
	const feedback = () => {
		const input = document.querySelector<HTMLTextAreaElement>(
			"[data-testid=permission-feedback], [data-testid=outline-plan-feedback]",
		);
		if (!input) throw new Error("Missing approval feedback");
		return input;
	};
	async function editFeedback(value: string, input = feedback()) {
		// React's linkedom value watcher uses the legacy input path.
		Object.assign(input, { attachEvent() {}, detachEvent() {} });
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		await act(async () => {
			input.dispatchEvent(new Event("focusin", { bubbles: true }));
			set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
			input.dispatchEvent(new Event("keyup", { bubbles: true }));
		});
	}

	test("a remounted permission is scoped to the confirmed login, ledger row and workspace", async () => {
		const gate = item("shared", { toolCallId: "shared" });
		addPermission(gate);
		const permission = details.get(gate.id)?.permission;
		if (!permission) throw new Error("Missing permission");
		writeSession("permission-draft", gate.requestId, JSON.stringify({ feedback: "Anonymous" }));
		await render(<InlinePermission permission={permission} />);
		expect(feedback().value).toBe("");
		await editFeedback("Private review");
		const key = permissionDraftKey(gate);
		expect(readSession("permission-draft", key)).toContain("Private review");
		await render(card(gate));
		expect(feedback().value).toBe("Private review");
		for (const patch of [{ narratorId: "different" }, { toolCallId: "other" }])
			expect(permissionDraftKey({ ...gate, ...patch })).not.toBe(key);
		await render(null);
		confirmAuthUser(setToken("other-token"), "other");
		await render(card(gate));
		expect(feedback().value).toBe("");
		await editFeedback("Other review");
		await act(async () => confirmAuthUser(setToken("renewed"), "other"));
		await settle();
		expect(feedback().value).toBe("");
		await editFeedback("Renewed review");
		const transition = ["workspaceContextTransition", gate.narratorId];
		await act(async () => {
			qc.setQueryData(transition, true);
		});
		await settle();
		expect(feedback().value).toBe("");
		await editFeedback("While switching");
		expect(readSession("permission-draft", permissionDraftKey(gate))).toContain("Renewed review");
		await act(async () => {
			qc.setQueryData(transition, false);
			qc.setQueryData(["workspaceContext", gate.narratorId], {
				deviceId: "local",
				contextKey: "new",
				revision: 2,
			});
		});
		await settle();
		expect(feedback().value).toBe("");
		expect(readSession("permission-draft", key)).toContain("Private review");
	});

	test("one live plan across transcript, panel and inbox; only an acknowledged revision clears it", async () => {
		const plan = item("shared-plan", {
			toolName: "ExitPlanMode",
			kind: "plan_approval",
			toolCallId: "shared-plan",
		});
		addPermission(plan, { plan: "Original" });
		const permission = details.get(plan.id)?.permission;
		if (!permission) throw new Error("Missing plan");
		permission.planReflectionAvailable = true;
		const pending = Promise.withResolvers<{ ok: boolean }>();
		const approve = track(spyOn(api, "approvePermission").mockResolvedValue({ ok: false }));
		const decide = mock(async () => pending.promise);
		await render(
			<>
				<section id="original">
					<InlinePermission permission={permission} onDecision={decide} />
				</section>
				<section id="panel">
					<HumanAttentionDecisionCard
						item={plan}
						inSession
						onBusyChange={() => {}}
						onDecided={() => {}}
					/>
				</section>
				<section id="inbox">{card(plan)}</section>
			</>,
		);
		const original = document.getElementById("original")!;
		const panel = document.getElementById("panel")!;
		const inbox = document.getElementById("inbox")!;
		const field = (el: Element) =>
			el.querySelector<HTMLTextAreaElement>("[data-testid=permission-feedback]")!;
		await editFeedback("Check the rollout", field(original));
		expect(field(panel).value).toBe("Check the rollout");
		expect(field(inbox).value).toBe("Check the rollout");
		await click(narratorEn.planEdit, panel);
		await editFeedback("Revised", panel.querySelector<HTMLTextAreaElement>("textarea")!);
		expect(original.querySelector("textarea")?.value).toBe("Revised");
		expect(inbox.textContent).toContain("Revised");
		expect(inbox.textContent).not.toContain(narratorEn.planReflect);
		await click(narratorEn.acceptAndResetContext, inbox);
		await click(narratorEn.planExecuteWithoutRevision);
		expect(approve).toHaveBeenCalledWith(plan.requestId, {
			feedbackText: "Check the rollout",
			compactAfter: true,
			updatedPlan: "Revised",
		});
		expect(readSession("permission-draft", permissionDraftKey(plan))).toContain("Revised");
		await click(narratorEn.planEditDone, original);
		await click(narratorEn.planExecute, original);
		await click(narratorEn.planExecuteWithoutRevision);
		expect(decide).toHaveBeenCalledWith(
			plan.requestId,
			"allow",
			"Check the rollout",
			undefined,
			"Revised",
		);
		expect(field(original).hasAttribute("disabled")).toBe(true);
		expect(panel.querySelector("textarea")?.hasAttribute("disabled")).toBe(true);
		expect(readSession("permission-draft", permissionDraftKey(plan))).toContain("Revised");
		await act(async () => pending.resolve({ ok: true }));
		await settle();
		expect(readSession("permission-draft", permissionDraftKey(plan))).toBeNull();
		expect(field(inbox).value).toBe("");
	});

	test("starting a plan reflection does not consume feedback as a verdict", async () => {
		const plan = item("reflect", { toolName: "ExitPlanMode", kind: "plan_approval" });
		addPermission(plan, { plan: "Original" });
		const permission = details.get(plan.id)?.permission;
		if (!permission) throw new Error("Missing permission");
		permission.planReflectionAvailable = true;
		const reflect = track(spyOn(api, "reflectPlan").mockResolvedValue({ ok: true, started: true }));
		await render(card(plan));
		await editFeedback("Needs review");
		await click(narratorEn.planReflect);
		expect(reflect).toHaveBeenCalledWith(plan.requestId);
		expect(readSession("permission-draft", permissionDraftKey(plan))).toContain("Needs review");
	});

	test("pending approval preserves feedback, and late success cannot erase a newer edit", async () => {
		const gate = item("late", { toolCallId: "late" });
		addPermission(gate);
		const pending = Promise.withResolvers<{ ok: boolean }>();
		const approve = track(spyOn(api, "approvePermission").mockReturnValue(pending.promise));
		await render(card(gate));
		await editFeedback("Initial feedback");
		await click(commonEn.allow);
		const key = permissionDraftKey(gate);
		expect(approve.mock.calls[0]?.[1]?.feedbackText).toBe("Initial feedback");
		expect(readSession("permission-draft", key)).toContain("Initial feedback");
		const permission = details.get(gate.id)?.permission;
		if (!permission) throw new Error("Missing permission");
		await render(<InlinePermission permission={permission} />);
		await editFeedback("Newer feedback");
		await act(async () => pending.resolve({ ok: true }));
		await settle();
		expect(readSession("permission-draft", key)).toContain("Newer feedback");
	});

	test("outline feedback never reuses unowned or previous-login text; only success clears it", async () => {
		const plan = item("outline-feedback", {
			toolName: "ExitPlanMode",
			kind: "plan_approval",
			toolCallId: "outline-feedback",
		});
		addPermission(plan, {
			mode: "outline",
			_planRoot: {
				blockId: "b",
				spaceId: "s",
				pageId: "p",
				address: "s/b",
				title: "Plan",
				round: 1,
			},
			_planSeq: 3,
			_planBaseSeq: 0,
			_planDiff: { counts: { added: 1, removed: 0, text: 0, task: 0, moved: 0 } },
		});
		writeSession("permission-draft", `attention:${plan.id}`, "Anonymous");
		const decide = track(
			spyOn(api, "decideOutlinePlan")
				.mockRejectedValueOnce(new Error("offline"))
				.mockResolvedValueOnce({ ok: true, commit: null }),
		);
		await render(card(plan));
		expect(feedback().value).toBe("");
		await editFeedback("Private outline feedback");
		await render(null);
		await render(card(plan));
		expect(feedback().value).toBe("Private outline feedback");
		await act(async () => confirmAuthUser(setToken("other-token"), "other"));
		await settle();
		expect(feedback().value).toBe("");
		const permission = details.get(plan.id)?.permission;
		if (!permission) throw new Error("Missing outline plan");
		await render(
			<>
				{card(plan)}
				<section id="original">
					<InlinePermission permission={permission} />
				</section>
			</>,
		);
		await editFeedback("Revise the plan");
		const original = document.getElementById("original")!;
		expect(original.querySelector("textarea")?.value).toBe("Revise the plan");
		const key = permissionDraftKey(plan);
		await act(async () => {
			button(narratorEn.outlinePlan.return).click();
			button(narratorEn.outlinePlan.draft, original).click();
		});
		await settle();
		expect(decide).toHaveBeenCalledTimes(1);
		expect(decide.mock.calls[0]?.[1]).toMatchObject({
			seenSeq: 3,
			action: "return",
			feedback: "Revise the plan",
		});
		expect(readSession("permission-draft", key)).toContain("Revise the plan");
		await click(narratorEn.outlinePlan.return);
		expect(readSession("permission-draft", key)).toBeNull();
	});
});

describe("human attention decisions", () => {
	test("full plan editing, feedback and compactAfter use the original approval API; failure keeps row and draft", async () => {
		const plan = item("plan", { toolName: "ExitPlanMode", kind: "plan_approval" });
		addPermission(plan, { plan: "Original full plan\nReview every step" });
		writeSession(
			"permission-draft",
			permissionDraftKey(plan),
			JSON.stringify({ feedback: "Check rollout", editedPlan: "Edited full plan\nWith tests" }),
		);
		const approve = track(
			spyOn(api, "approvePermission").mockRejectedValue(new Error("connection interrupted")),
		);
		const invalidations = track(spyOn(qc, "invalidateQueries"));
		await openProject();
		expect(row(plan.id).textContent).toContain("Edited full plan");
		await click(narratorEn.planEditDone, row(plan.id));
		await click(narratorEn.acceptAndResetContext, row(plan.id));
		await click(narratorEn.planExecuteWithoutRevision);
		expect(approve).toHaveBeenCalledWith("plan", {
			feedbackText: "Check rollout",
			compactAfter: true,
			updatedPlan: "Edited full plan\nWith tests",
		});
		expect(row(plan.id).textContent).toContain(narratorEn.humanAttentionDecisionError);
		const key = permissionDraftKey(plan);
		expect(readSession("permission-draft", key)).toContain("Edited full plan");
		approve.mockResolvedValueOnce({ ok: true });
		await click(narratorEn.planExecute, row(plan.id));
		expect(approve).toHaveBeenCalledTimes(1);
		await click(narratorEn.planExecuteWithoutRevision);
		expect(approve).toHaveBeenCalledTimes(2);
		expect(readSession("permission-draft", key)).toBeNull();
		for (const key of [
			["human-attention"],
			["permissions", plan.narratorId],
			["async-questions", plan.narratorId],
			["narrators", plan.narratorId],
		]) {
			expect(
				invalidations.mock.calls.some(
					([filter]) => JSON.stringify(filter?.queryKey) === JSON.stringify(key),
				),
			).toBe(true);
		}
	});

	test("a plan body renders as markdown, while a command stays literal bytes", async () => {
		const plan = item("md-plan", { toolName: "ExitPlanMode", kind: "plan_approval" });
		const command = item("md-command");
		addPermission(plan, {
			plan: [
				"# 违规请求原文留存",
				"",
				"- **预览 + 下载**：点行弹详情",
				"- 放在异常事件页 ([a.tsx](frontend/a.tsx))",
				"",
				"| 字段 | 说明 |",
				"| --- | --- |",
				"| id | 主键 |",
			].join("\n"),
		});
		// A command is the literal bytes about to run: `**` is a glob and `#` starts a
		// comment, so markdown here would misrepresent what is being approved.
		addPermission(command, { command: "rm -rf **/*.tmp # cleanup" });
		await openProject();
		expect(row(command.id).querySelector("[data-md-body]")).toBeNull();
		expect(row(command.id).textContent).toContain("rm -rf **/*.tmp # cleanup");
		await click(navEn.attention.later);
		const planRow = row(plan.id);
		expect(planRow.querySelector("[data-md-body]")).not.toBeNull();
		expect(planRow.querySelector("h1")?.textContent).toContain("违规请求原文留存");
		expect(planRow.querySelector("strong")?.textContent).toBe("预览 + 下载");
		expect(planRow.querySelectorAll("li").length).toBe(2);
		expect(planRow.querySelector("table")).not.toBeNull();
		// Raw markdown syntax must be gone, not merely rendered alongside.
		expect(planRow.textContent).not.toContain("**预览");
		expect(planRow.textContent).not.toContain("# 违规");
		// No workspace here, so a relative file destination must not become a route.
		const fileLink = [...planRow.querySelectorAll("a")].find((node) =>
			node.textContent?.includes("a.tsx"),
		);
		expect(fileLink).toBeUndefined();
	});

	test("an outline plan reads in its format: background whole, details behind one line, quick folds", async () => {
		const plan = item("outline-plan", { toolName: "ExitPlanMode", kind: "plan_approval" });
		const node = (content: string, children: OutlineItem[] = [], task = true): OutlineItem => ({
			content,
			task: task ? { status: "todo", assignee: null } : null,
			props: {},
			children,
		});
		addPermission(plan, {
			mode: "outline",
			plan: serializeMarkdownOutline([
				node("Ship the importer", [
					node("The importer fails every night and is rerun by hand.", [], false),
					node("Phase 1", [
						node("Parse", [
							node("Read the CSV header first", [], false),
							node("Then stream the rows", [node("in batches of 500", [], false)], false),
						]),
						node("Validate"),
					]),
					node("Notable points", [node("Rollback is manual", [], false)], false),
				]),
			]),
			_planRoot: {
				blockId: "b",
				spaceId: "s",
				pageId: "p",
				address: "k/AbCdEfGh",
				title: "Ship the importer",
				round: 1,
			},
			_planSeq: 3,
			_planBaseSeq: 0,
			_planDiff: { counts: { added: 9, removed: 0, text: 0, task: 0, moved: 0 } },
		});
		await openProject();
		const tree = row(plan.id).querySelector("[data-testid=outline-plan-tree]");
		expect(tree).not.toBeNull();
		expect(row(plan.id).querySelector("[data-md-body]")).toBeNull();
		const at = (key: string) => tree?.querySelector(`[data-plan-row="${key}"]`) as HTMLElement;
		const rows = () =>
			[...(tree?.querySelectorAll("[data-plan-row]") ?? [])].map((r) =>
				r.getAttribute("data-plan-row"),
			);
		// The DOM here has no MouseEvent / KeyboardEvent: a bubbling Event with their fields.
		const fire = async (
			el: Element | null | undefined,
			type: string,
			fields: Record<string, unknown> = {},
		) => {
			const event = new Event(type, { bubbles: true, cancelable: true });
			for (const [name, value] of Object.entries(fields))
				Object.defineProperty(event, name, { value });
			await act(async () => {
				el?.dispatchEvent(event);
			});
		};
		const press = (el: Element | null | undefined, fields: Record<string, unknown> = {}) =>
			fire(el, "click", fields);
		// The title, the background whole (no arrow, no bullet), the points; the small point's
		// details are one preview line with how many more.
		expect(rows()).toEqual(["r", "r.0", "r.1", "r.1.0", "r.1.1", "r.2", "r.2.0"]);
		expect(at("r.0").getAttribute("data-plan-role")).toBe("background");
		expect(at("r.0").querySelector("[data-plan-toggle]")).toBeNull();
		expect(at("r.1.0").getAttribute("data-plan-open")).toBe("0");
		const preview = () => tree?.querySelector("[data-plan-preview]");
		expect(preview()?.querySelector("[data-plan-preview-text]")?.textContent).toBe(
			"Read the CSV header first…",
		);
		expect(preview()?.querySelector("[data-plan-preview-label]")?.textContent).toBe("1 more ▸");
		// The preview opens everything inside the small point, each detail with its children.
		await press(preview());
		expect(rows()).toEqual([
			"r",
			"r.0",
			"r.1",
			"r.1.0",
			"r.1.0.0",
			"r.1.0.1",
			"r.1.0.1.0",
			"r.1.1",
			"r.2",
			"r.2.0",
		]);
		expect(
			at("r.1.0").querySelector("[data-plan-subtree]")?.getAttribute("data-plan-subtree"),
		).toBe("collapse");
		// Its quick control collapses it back to one line.
		await press(at("r.1.0").querySelector("[data-plan-subtree]"));
		expect(rows()).toEqual(["r", "r.0", "r.1", "r.1.0", "r.1.1", "r.2", "r.2.0"]);
		// Alt+click on the big point's arrow: everything inside it; again: back.
		await press(at("r.1").querySelector("[data-plan-toggle]"), { altKey: true });
		expect(rows()).toContain("r.1.0.1.0");
		expect(at("r.1").getAttribute("data-plan-open")).toBe("1");
		await press(at("r.1").querySelector("[data-plan-toggle]"), { altKey: true });
		expect(rows()).not.toContain("r.1.0.0");
		// Alt+Enter on the arrow does the same from the keyboard.
		await fire(at("r.1").querySelector("[data-plan-toggle]"), "keydown", {
			key: "Enter",
			altKey: true,
		});
		expect(rows()).toContain("r.1.0.1.0");
		// The big point's quick control now collapses everything inside it.
		const quick = at("r.1").querySelector("[data-plan-subtree]");
		expect(quick?.getAttribute("data-plan-subtree")).toBe("collapse");
		await press(quick);
		expect(rows()).toEqual(["r", "r.0", "r.1", "r.1.0", "r.1.1", "r.2", "r.2.0"]);
		// A plain click on the arrow folds one node: the big point previews its first small point.
		await press(at("r.1").querySelector("[data-plan-toggle]"));
		expect(rows()).toEqual(["r", "r.0", "r.1", "r.2", "r.2.0"]);
		expect(preview()?.querySelector("[data-plan-preview-label]")?.textContent).toBe("1 more ▸");
		await click("Expand all", tree as ParentNode);
		expect(rows()).toHaveLength(10);
		await click("Collapse all", tree as ParentNode);
		expect(rows()).toEqual(["r", "r.0", "r.1", "r.1.0", "r.1.1", "r.2", "r.2.0"]);
	});

	test("an outline plan declared in any case reads as its outline, as on the card", async () => {
		const plan = item("outline-plan-mode", { toolName: "ExitPlanMode", kind: "plan_approval" });
		addPermission(plan, {
			mode: " Outline ",
			plan: serializeMarkdownOutline([
				{
					content: "Ship the importer",
					task: { status: "todo", assignee: null },
					props: {},
					children: [
						{ content: "Background.", task: null, props: {}, children: [] },
						{
							content: "Phase 1",
							task: { status: "todo", assignee: null },
							props: {},
							children: [],
						},
					],
				},
			]),
		});
		await openProject();
		expect(row(plan.id).querySelector("[data-testid=outline-plan-tree]")).not.toBeNull();
	});

	test("worktree approval names the action and shows the full literal directory", async () => {
		const remove = item("remove", { toolName: "RemoveWorktree" });
		const path = `/repo/.worktrees/${"x".repeat(100)} release  #1`;
		addPermission(remove, { path });
		const permission = details.get(remove.id)?.permission;
		if (!permission) throw new Error("Missing removal request");
		permission.decisionReason = `Delete worktree "${path}", including ignored files.`;
		await openProject();
		expect(row(remove.id).textContent).toContain(narratorEn.workspaceRemove);
		expect(row(remove.id).querySelector("pre")?.textContent).toBe(path);
		expect(row(remove.id).querySelector("fieldset")?.textContent).toContain(
			permission.decisionReason,
		);
		expect(button(commonEn.allow, row(remove.id))).toBeDefined();
	});

	test("team cleanup approval preserves the server-resolved target and impact across lines", async () => {
		const cleanup = item("team-cleanup", { toolName: "Team" });
		addPermission(cleanup, { action: "cleanup", item: "item-1" });
		const permission = details.get(cleanup.id)?.permission;
		if (!permission) throw new Error("Missing cleanup request");
		const reason = `Remove /repo/.worktrees/${"x".repeat(100)} release  #1\nRelocate 2 conversations.`;
		permission.decisionReason = reason;
		await openProject();
		const reasons = [...row(cleanup.id).querySelectorAll<HTMLElement>("fieldset [style]")];
		expect(
			reasons.some(
				(node) =>
					node.textContent === reason &&
					node.style.whiteSpace === "pre-wrap" &&
					node.style.overflowWrap === "anywhere",
			),
		).toBe(true);
		expect(button(commonEn.allow, row(cleanup.id))).toBeDefined();
	});

	test("a pending approval locks the card; denial on the next card keeps feedback and the frozen remote target", async () => {
		const one = item("one");
		const two = item("two");
		addPermission(one, { command: "git push origin feature" });
		addPermission(two, { command: "dangerous command" });
		const d = details.get(two.id);
		if (d?.permission) {
			d.permission.executionDeviceId = "frozen-remote";
			d.permission.executionCwd = "/remote/original";
			d.permission.suggestions = [
				{
					type: "danger_reflection",
					status: "awaiting_user",
					reason: "Needs confirmation",
					danger: {
						severity: "high",
						consequences: ["Deletes originals"],
						saferAlternatives: ["Backup first"],
					},
				},
			];
		}
		writeSession(
			"permission-draft",
			permissionDraftKey(two),
			JSON.stringify({ feedback: "Do not delete", editedPlan: null }),
		);
		let finish: (value: unknown) => void = () => {};
		const approve = track(
			spyOn(api, "approvePermission").mockImplementation(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			),
		);
		const deny = track(spyOn(api, "denyPermission").mockRejectedValue(new Error("offline")));
		await openProject();
		expect(row(one.id).textContent).not.toContain(narratorEn.executionTarget);
		expect(row(one.id).textContent).not.toContain("executionDeviceId");
		await click(commonEn.allow, row(one.id));
		expect(row(one.id).querySelector("fieldset")?.hasAttribute("disabled")).toBe(true);
		expect(button(navEn.attention.later).hasAttribute("disabled")).toBe(true);
		expect(document.body.textContent).not.toContain("frozen-remote");
		await act(async () => finish({ ok: true }));
		await settle();
		expect(approve).toHaveBeenCalledTimes(1);
		expect(row(two.id).querySelector("fieldset")?.hasAttribute("disabled")).toBe(false);
		expect(row(two.id).textContent).toContain("frozen-remote");
		expect(row(two.id).textContent).toContain("/remote/original");
		expect(row(two.id).textContent).toContain(narratorEn.humanAttentionDangerConsequences);
		expect(row(two.id).textContent).toContain("Deletes originals");
		expect(row(two.id).textContent).toContain(narratorEn.humanAttentionDangerAlternatives);
		expect(row(two.id).textContent).toContain("Backup first");
		expect(row(two.id).textContent).toContain(narratorEn.humanAttentionSeverity_high);
		// Labelled rows only: a serialized payload is unreadable exactly when a human
		// is deciding, so no branch may fall back to JSON.stringify.
		expect(row(two.id).textContent).not.toContain("saferAlternatives");
		expect(row(two.id).textContent).not.toContain("danger_reflection");
		// The mounted form owns the target block; the review context must not draw a
		// second identical one, which would read as two different routings.
		expect(row(two.id).textContent?.match(/frozen-remote/g)).toHaveLength(1);
		await click(commonEn.deny, row(two.id));
		expect(deny).toHaveBeenCalledWith("two", { feedbackText: "Do not delete" });
		expect(row(two.id).textContent).toContain(narratorEn.humanAttentionDecisionError);
		expect(readSession("permission-draft", permissionDraftKey(two))).toContain("Do not delete");
	});

	test("Write/Edit show full old/new input and task mutations; session link opens actual owner and never registers the inline Enter handler", async () => {
		const write = item("write", {
			toolName: "Write",
			narratorId: "child-owner",
			parentNarratorId: "parent",
		});
		const edit = item("edit", { toolName: "Edit", kind: "reflection" });
		addPermission(write, { file_path: "/remote/new.ts", content: "complete\nnew content" });
		addPermission(edit, {
			file_path: "spec://tasks.json",
			old_string: "old task",
			new_string: "new task",
		});
		const d = details.get(edit.id);
		if (d?.permission)
			d.permission.suggestions = [
				{
					type: "task_reflection",
					status: "awaiting_user",
					mutations: [{ text: "Remove protected task", status: "done" }],
					reason: "Missing completion evidence",
				},
			];
		const actions: unknown[] = [];
		await render(
			<PermEnterHintCtx.Provider
				value={{
					activePermissionId: "write",
					focusIndex: 0,
					setFocusIndex() {},
					setButtonCount: (n) => actions.push(n),
					setHasFeedback() {},
					registerActions: (a) => actions.push(a),
				}}
			>
				<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />
			</PermEnterHintCtx.Provider>,
		);
		await startProject();
		expect(row(edit.id).textContent).toContain("old task");
		expect(row(edit.id).textContent).toContain("new task");
		expect(row(edit.id).textContent).toContain("Missing completion evidence");
		expect(row(edit.id).textContent).toContain(narratorEn.humanAttentionTaskChanges);
		expect(row(edit.id).textContent).toContain("Remove protected task");
		expect(row(edit.id).textContent).not.toContain("task_reflection");
		expect(row(edit.id).textContent).not.toContain("awaiting_user");
		await click(navEn.attention.later);
		expect(row(write.id).textContent).toContain("new content");
		expect(row(write.id).textContent).toContain("/remote/new.ts");
		expect(actions).toHaveLength(0);
		expect(row(write.id).textContent).not.toContain("Review in panel");
		await click(narratorEn.humanAttentionOpenSession, row(write.id));
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/narrators/$narratorId",
			params: { narratorId: "child-owner" },
		});
	});

	test("read-only and oversized forms cannot submit, while the owner session remains reachable", async () => {
		const readonly = item("readonly", { canAct: false });
		const oversized = item("oversized");
		addPermission(readonly);
		addPermission(oversized);
		details.set(oversized.id, { item: oversized, tooLarge: true });
		const approve = track(spyOn(api, "approvePermission"));
		await openDrawer();
		await click(navEn.attention.view, row(readonly.id));
		expect(row(readonly.id).querySelector("textarea, fieldset button")).toBeNull();
		expect(row(readonly.id).textContent).toContain(narratorEn.humanAttentionReadOnlyNotice);
		await click(navEn.attention.later);
		expect(row(oversized.id).textContent).toContain(narratorEn.humanAttentionTooLarge);
		expect(row(oversized.id).querySelector("fieldset")).toBeNull();
		await click(narratorEn.humanAttentionOpenSession, row(oversized.id));
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/narrators/$narratorId",
			params: { narratorId: "owner-oversized" },
		});
		expect(approve).not.toHaveBeenCalled();
	});

	test("blocking answers and defer use permission identity; async retains annotations and legacy draft identity", async () => {
		const blocking = item("block", { toolName: "AskUserQuestion", kind: "blocking_question" });
		const asyncRow = item("async", {
			id: "question:async",
			source: "question",
			kind: "async_question",
			toolName: "AskUserQuestion",
			blocking: false,
		});
		addPermission(blocking, {
			questions: [
				{
					question: "notes",
					header: "Notes?",
					options: [{ label: "Ship it", description: "Commit the current result" }],
				},
			],
		});
		const asyncQuestion = {
			...question(asyncRow),
			annotations: { notes: { preview: "Existing preview", notes: "Existing annotation" } },
		};
		listPage.items.push(asyncRow);
		details.set(asyncRow.id, { item: asyncRow, question: asyncQuestion });
		writeSession("ask-draft", askDraftKey(blocking.toolCallId), draft);
		writeSession("ask-draft", askDraftKey(asyncRow.requestId), draft);
		const defer = track(
			spyOn(api, "deferPermissionQuestion").mockRejectedValue(new Error("retry defer")),
		);
		const approve = track(spyOn(api, "approvePermission").mockResolvedValue({ ok: true }));
		const answer = track(
			spyOn(api, "answerAsyncQuestion").mockRejectedValue(new Error("retry answer")),
		);
		await openProject();
		// The banner below IS the questions input. Echoing it as JSON above the real
		// form showed every label/description twice and leaked the wire shape.
		expect(row(blocking.id).textContent?.match(/Ship it/g)).toHaveLength(1);
		expect(row(blocking.id).textContent).not.toContain('"options"');
		expect(row(blocking.id).textContent).not.toContain('"header"');
		// A question routes nowhere, so no execution target is claimed for it.
		expect(row(blocking.id).textContent).not.toContain(narratorEn.executionTarget);
		await click(narratorEn.moreActions, row(blocking.id));
		await click(narratorEn.humanAttentionDefer);
		expect(defer).toHaveBeenCalledWith("block");
		expect(row(blocking.id).textContent).toContain(narratorEn.humanAttentionDecisionError);
		expect(readSession("ask-draft", askDraftKey(blocking.toolCallId))).not.toBeNull();
		await click(narratorEn.submitAnswer, row(blocking.id));
		expect(approve).toHaveBeenCalledWith("block", { answers: { "Notes?": "Keep this answer" } });
		expect(row(asyncRow.id).querySelector("textarea")?.value).toBe("Keep this answer");
		track(
			spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
				question: asyncQuestion,
				canAct: true,
				supplements: [],
				nextCursor: null,
			}),
		);
		await click(narratorEn.submitAnswer, row(asyncRow.id));
		expect(answer).toHaveBeenCalledWith(asyncRow.narratorId, "async", {
			answers: { notes: "Keep this answer" },
			annotations: asyncQuestion.annotations,
		});
		expect(readSession("ask-draft", askDraftKey(asyncRow.toolCallId))).not.toBeNull();
		await click(narratorEn.moreActions, row(asyncRow.id));
		expect(
			[...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent),
		).toEqual([narratorEn.asyncQuestionDismiss, narratorEn.asyncQuestionIgnore]);
	});

	test("404 detail and 409 decision refetch the authority without looping or optimistic removals", async () => {
		const gone = item("gone");
		addPermission(gone);
		const detail = spyOn(api, "getHumanAttentionDetail").mockRejectedValue(
			new ApiError("already handled", 404),
		);
		const list = spyOn(api, "getHumanAttention");
		await openDrawer();
		const before = list.mock.calls.length;
		await startProject();
		expect(detail).toHaveBeenCalledTimes(1);
		expect(list).toHaveBeenCalledTimes(before + 1);
		expect(row(gone.id).textContent).toContain(narratorEn.humanAttentionGone);
		detail.mockResolvedValue(details.get(gone.id) as HumanAttentionDetail);
		await click(narratorEn.humanAttentionRetry, row(gone.id));
		const approve = track(
			spyOn(api, "approvePermission").mockImplementation(async () => {
				listPage = { items: [], nextCursor: null };
				throw new ApiError("already decided", 409);
			}),
		);
		await click(commonEn.allow, row(gone.id));
		expect(approve).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-attention-id]")).toBeNull();
		expect(document.body.textContent).toContain(navEn.attention.changed);
	});
});

test("API encodes opaque identities/cursors and forwards the query AbortSignal", async () => {
	const signal = new AbortController().signal;
	const opaqueId = "permission:child/% request";
	const expectedDetail = { item: item("encoded") };
	const fetchSpy = track(
		spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(Response.json({ items: [], nextCursor: "opaque/next" }))
			.mockResolvedValueOnce(Response.json(expectedDetail)),
	);
	expect(
		await narratorsApi.getHumanAttention({ cursor: "cursor/+ value", limit: 17 }, signal),
	).toEqual({ items: [], nextCursor: "opaque/next" });
	expect(fetchSpy.mock.calls[0][0]).toBe(
		"/api/narrators/human-attention?cursor=cursor%2F%2B+value&limit=17",
	);
	expect(fetchSpy.mock.calls[0][1]?.signal).toBe(signal);
	expect(await narratorsApi.getHumanAttentionDetail(opaqueId, signal)).toEqual(expectedDetail);
	expect(fetchSpy.mock.calls[1][0]).toBe(
		`/api/narrators/human-attention/${encodeURIComponent(opaqueId)}`,
	);
	expect(fetchSpy.mock.calls[1][1]?.signal).toBe(signal);
});

test("a repeated empty ACL page stops automatic paging but keeps manual load more available", async () => {
	listPage = { items: [], nextCursor: "continue-acl-scan" };
	await openDrawer();
	expect(api.getHumanAttention).toHaveBeenCalledTimes(2);
	expect(document.body.textContent).not.toContain(narratorEn.humanAttentionEmpty);
	const next = item("beyond-acl-window");
	listPage = { items: [next], nextCursor: null };
	await click(narratorEn.humanAttentionLoadMore);
	expect(document.querySelector("[data-attention-project]")?.textContent).toContain(next.summary);
	expect(document.body.textContent).not.toContain(navEn.attention.partial);
});

test("detail failures offer retry, and ACL changes remove decision controls without relying on tabs", async () => {
	const permission = item("acl");
	addPermission(permission);
	spyOn(api, "getHumanAttentionDetail").mockRejectedValueOnce(new Error("network"));
	const approve = track(spyOn(api, "approvePermission"));
	await openProject();
	expect(row(permission.id).textContent).toContain(narratorEn.humanAttentionLoadError);
	await click(narratorEn.humanAttentionRetry, row(permission.id));
	expect(button(commonEn.allow, row(permission.id))).toBeDefined();
	const readOnly = { ...permission, canAct: false };
	listPage = { items: [readOnly], nextCursor: null };
	const old = details.get(permission.id) as HumanAttentionDetail;
	details.set(permission.id, { ...old, item: readOnly });
	await act(async () =>
		narratorWSManager.dispatchLocalFrame({
			type: "narrator_access_changed",
			narratorId: permission.narratorId,
		}),
	);
	await settle();
	expect(row(permission.id).querySelector("textarea")).toBeNull();
	expect(row(permission.id).textContent).toContain("do not have permission");
	expect(approve).not.toHaveBeenCalled();
});

test("a failed reflection from More actions keeps the card and its draft editable", async () => {
	const blocking = item("reflect", { toolName: "AskUserQuestion", kind: "blocking_question" });
	addPermission(blocking, { questions: question(blocking).questions });
	writeSession("ask-draft", askDraftKey(blocking.toolCallId), draft);
	const reflect = track(
		spyOn(api, "reflectQuestion").mockRejectedValue(new Error("reflection offline")),
	);
	await openProject();
	await click(narratorEn.moreActions, row(blocking.id));
	await click(narratorEn.humanAttentionReflect);
	expect(reflect).toHaveBeenCalledWith(blocking.requestId);
	expect(row(blocking.id).textContent).toContain(narratorEn.humanAttentionSubmitFailed);
	expect(row(blocking.id).querySelector("textarea")?.value).toBe("Keep this answer");
	expect(row(blocking.id).querySelector("fieldset")?.hasAttribute("disabled")).toBe(false);
	expect(readSession("ask-draft", askDraftKey(blocking.toolCallId))).not.toBeNull();
});

test("Dashboard uses summaries only and Open inbox opens notification center pending tab", async () => {
	addPermission(item("dashboard"));
	const narrators = track(
		spyOn(api, "listNarratorsPaginated").mockResolvedValue({
			items: [],
			nextCursor: null,
			hasMore: false,
		}),
	);
	const permissions = track(spyOn(api, "getPendingPermissions"));
	const detail = spyOn(api, "getHumanAttentionDetail");
	function Dashboard() {
		return <DashboardSessions data={useDashboardSessions()} />;
	}
	await render(<Dashboard />);
	// Live lists are status-filtered server-side; only the recent list is unfiltered.
	expect(narrators.mock.calls.map((call) => call[0]?.status ?? "all").sort()).toEqual([
		"all",
		"waiting",
		"working",
	]);
	expect(permissions).not.toHaveBeenCalled();
	expect(detail).not.toHaveBeenCalled();
	await click("Open inbox");
	expect(document.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe(
		navEn.notificationCenter,
	);
	expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
	expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
		navEn.notificationTabAttention,
	);
	expect(document.querySelector("[data-task-session]")?.textContent).toContain("Review dashboard");
	expect(row("permission:dashboard").querySelector("[data-attention-jump]")).not.toBeNull();
	expect(detail).not.toHaveBeenCalled();
	expect(
		qc.getQueriesData({ queryKey: humanAttentionListKey }).map(([, page]) => page),
	).toMatchObject([{ pages: [{ items: [{ id: "permission:dashboard" }] }] }]);
});

test("a change during the first empty session page replaces the in-flight read", async () => {
	const row = item("newly-open", {
		id: "question:newly-open",
		source: "question",
		kind: "async_question",
		toolName: "AskUserQuestion",
		blocking: false,
	});
	const stale = Promise.withResolvers<typeof listPage>();
	const list = spyOn(api, "getHumanAttention").mockImplementationOnce(() => stale.promise);
	await render(<SessionQuestionInbox narratorId={row.narratorId} mobile={false} />);
	expect(list).toHaveBeenCalledTimes(1);
	details.set(row.id, { item: row, question: question(row) });
	listPage = { items: [row], nextCursor: null };
	await act(async () => narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }));
	await act(async () => stale.resolve({ items: [], nextCursor: null }));
	await settle();
	expect(list).toHaveBeenCalledTimes(2);
	expect(
		container.querySelector("[data-session-question]")?.getAttribute("data-session-question"),
	).toBe(row.id);
});
