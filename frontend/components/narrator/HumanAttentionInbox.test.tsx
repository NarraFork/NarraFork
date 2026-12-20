import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { AsyncQuestion, HumanAttentionDetail } from "@frontend/types/narrator";
import { MantineProvider } from "@mantine/core";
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
import {
	groupHumanAttentionByScope,
	humanAttentionListKey,
	loadedHumanAttentionItems,
	useHumanAttention,
} from "../../hooks/useHumanAttention";
import { api } from "../../lib/api";
import { ApiError } from "../../lib/api/client";
import { narratorsApi } from "../../lib/api/narrators";
import { narratorWSManager } from "../../lib/narrator-ws-manager";
import { readSession, resetSessionStoreForTest, writeSession } from "../../lib/session-store";
import commonEn from "../../locales/en/common.json";
import dashboardEn from "../../locales/en/dashboard.json";
import narratorEn from "../../locales/en/narrator.json";
import navEn from "../../locales/en/nav.json";
import { DashboardSessions, useDashboardSessions } from "../dashboard/DashboardSessions";
import { NotificationCenterDrawer } from "../notifications/NotificationCenterDrawer";
import {
	HumanAttentionInboxButton,
	HumanAttentionInboxDrawer,
} from "./question/GlobalQuestionInbox";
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
	const found = [...within.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
		node.textContent?.includes(label),
	);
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
async function openDrawer() {
	await render(<HumanAttentionInboxDrawer opened onClose={() => {}} currentNarratorId="parent" />);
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

for (const state of ["empty", "pending", "history"] as const) {
	test(`the inbox remains neutrally accessible with only ${state} questions`, async () => {
		const stored = {
			...question(item("archive-question")),
			status: "answered" as const,
			context: "Stored context",
			narratorTitle: "Owner",
			resolution:
				state === "history"
					? { answerMessageId: "m", note: "Handled", actor: "agent", resolvedAt: "2026-01-01" }
					: null,
		};
		track(
			spyOn(api, "getGlobalQuestionPage").mockImplementation(async (filter) => ({
				items: filter === state ? [stored] : [],
				nextCursor: null,
			})),
		);
		await render(<HumanAttentionInboxButton currentNarratorId="parent" />);
		const entry = button(narratorEn.humanAttentionTitle);
		expect(entry.getAttribute("aria-label")).toBe(narratorEn.humanAttentionTitle);
		expect(entry.getAttribute("data-variant")).toBe("subtle");
		expect(entry.textContent).not.toContain("pending");
		expect(entry.textContent).not.toContain("waiting");
		await click(narratorEn.humanAttentionTitle);
		expect(document.querySelector('[data-question-group="open"]')).not.toBeNull();
		expect(document.querySelector('[data-question-group="pending"]')).not.toBeNull();
		expect(document.querySelector('[data-question-group="history"]')).not.toBeNull();
		if (state === "history") await click(narratorEn.asyncQuestionHistoryGroup);
		if (state !== "empty")
			expect(document.querySelector(`[data-question-group="${state}"]`)?.textContent).toContain(
				"Stored context",
			);
	});
}

test("the shared drawer retains other attention items and paginates pending and historical questions independently", async () => {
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
	expect(row("permission:permission-remains")).toBeDefined();
	expect(document.querySelector('[data-question-group="open"]')?.textContent).toBe(
		narratorEn.asyncQuestionOpenGroup,
	);
	const pendingGroup = document.querySelector('[data-question-group="pending"]') as Element;
	expect(pendingGroup.textContent).toContain("Frozen context");
	await click(narratorEn.humanAttentionLoadMore, pendingGroup);
	expect(page).toHaveBeenCalledWith("pending", "next");
	await click(narratorEn.asyncQuestionHistoryGroup);
	const historyGroup = document.querySelector('[data-question-group="history"]') as Element;
	expect(historyGroup.textContent).toContain("Handled");
	await click(narratorEn.humanAttentionLoadMore, historyGroup);
	expect(page).toHaveBeenCalledWith("history", "next");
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
				<HumanAttentionInboxButton currentNarratorId="parent" />
				<OtherMount />
			</>,
		);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(subscriptions).not.toHaveBeenCalled();
		expect(document.querySelector("button")?.textContent).toBe(narratorEn.humanAttentionTitle);
		const before = list.mock.calls.length;
		listPage = { items: [item("outside-tabs")], nextCursor: null };
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
		);
		await settle();
		expect(document.querySelector("button")?.textContent).toContain("1 pending");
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
		expect(document.querySelector("button")?.textContent).toBe(narratorEn.humanAttentionTitle);
		await render(null);
		expect(remove).toHaveBeenCalledTimes(1);
	});

	test("omits the zero-valued current-session count", async () => {
		listPage = { items: [item("outside")], nextCursor: null };
		await render(<HumanAttentionInboxButton currentNarratorId="parent" />);
		const text = document.querySelector("button")?.textContent ?? "";
		expect(text).toContain("Other sessions 1");
		expect(text).not.toContain("Current session");
	});

	test("omits the zero-valued other-session count", async () => {
		listPage = { items: [item("inside", { narratorId: "parent" })], nextCursor: null };
		await render(<HumanAttentionInboxButton currentNarratorId="parent" />);
		const text = document.querySelector("button")?.textContent ?? "";
		expect(text).toContain("Current session 1");
		expect(text).not.toContain("Other sessions");
	});

	test("shows both non-zero session counts without extra separators", async () => {
		listPage = {
			items: [item("inside", { narratorId: "parent" }), item("outside")],
			nextCursor: null,
		};
		await render(<HumanAttentionInboxButton currentNarratorId="parent" />);
		const text = document.querySelector("button")?.textContent ?? "";
		expect(text).toContain("Current session 1 · Other sessions 1");
	});

	test("groups background children by root without losing distinct question/permission identities; lazy loads pages and details", async () => {
		const child = item("same", {
			narratorId: "background-child",
			parentNarratorId: "intermediate",
			rootNarratorId: "parent",
		});
		const asyncRow = item("same", {
			id: "question:same",
			kind: "async_question",
			source: "question",
			narratorId: "parent",
			blocking: false,
		});
		const other = item("other");
		addPermission(child);
		listPage = { items: [asyncRow, child], nextCursor: "next/opaque" };
		details.set(asyncRow.id, { item: asyncRow, question: question(asyncRow) });
		const list = spyOn(api, "getHumanAttention").mockImplementation(async (params) =>
			params?.cursor ? { items: [other], nextCursor: null } : listPage,
		);
		const detail = spyOn(api, "getHumanAttentionDetail");
		await openDrawer();
		expect(document.body.textContent).toContain("2+");
		expect(detail).not.toHaveBeenCalled();
		expect(
			[...document.querySelectorAll('[data-attention-scope="current"] [data-attention-id]')].map(
				(node) => node.getAttribute("data-attention-id"),
			),
		).toEqual([child.id, asyncRow.id]);
		await click("Review decision", row(child.id));
		expect(detail).toHaveBeenCalledTimes(1);
		expect(detail.mock.calls[0][0]).toBe(child.id);
		expect(row(child.id).textContent).toContain("Decision owner: background-child");
		await click(narratorEn.humanAttentionOpenSession, row(child.id));
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/narrators/$narratorId",
			params: { narratorId: "background-child" },
		});
		await click("Load more");
		expect(list.mock.calls.at(-1)?.[0]?.cursor).toBe("next/opaque");
		expect(row(other.id).closest('[data-attention-scope="others"]')).not.toBeNull();
		expect(document.body.textContent).not.toContain("2+");
		expect(detail).toHaveBeenCalledTimes(1);
		expect(groupHumanAttentionByScope([child, asyncRow, other], "parent").current).toHaveLength(2);
		expect(
			loadedHumanAttentionItems([
				{ items: [child, asyncRow], nextCursor: "a" },
				{ items: [child, other], nextCursor: null },
			]),
		).toHaveLength(3);
	});

	test("a failed list retains an explicit retry and does not claim nothing is waiting", async () => {
		const list = spyOn(api, "getHumanAttention").mockRejectedValueOnce(new Error("network"));
		await render(<HumanAttentionInboxButton />);
		expect(document.body.textContent).toContain("Could not load human decisions");
		list.mockResolvedValue({ items: [item("retry")], nextCursor: null });
		await click("Could not load human decisions");
		expect(row("permission:retry")).toBeDefined();
	});
});

describe("child async questions from the parent attention entry", () => {
	test("global notification opens child question from parent, navigates to owner and answers only the child endpoint", async () => {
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
		await render(<HumanAttentionInboxButton currentNarratorId="parent" />);
		expect(document.querySelector("button")?.textContent).toBe(narratorEn.humanAttentionTitle);
		listPage = { items: [child], nextCursor: null };
		details.set(child.id, { item: child, question: childQuestion });
		writeSession("ask-draft", child.requestId, draft);
		await act(async () =>
			narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" }),
		);
		await settle();
		expect(document.body.textContent).toContain("1 pending");
		await click("pending");
		expect(row(child.id).closest('[data-attention-scope="current"]')).not.toBeNull();
		await click(narratorEn.humanAttentionOpenSession, row(child.id));
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/narrators/$narratorId",
			params: { narratorId: "actual-child" },
		});
		expect(document.querySelector("[data-attention-id]")).toBeNull();
		await click("pending");
		await click("Review decision", row(child.id));
		expect(row(child.id).textContent).toContain("Decision owner: actual-child");
		expect(row(child.id).querySelector("textarea")?.value).toBe("Keep this answer");
		await click(narratorEn.submitAnswer, row(child.id));
		expect(row(child.id).textContent).toContain(narratorEn.humanAttentionSubmitFailed);
		expect(row(child.id).textContent).not.toContain("Child answer denied");
		expect(readSession("ask-draft", child.toolCallId)).not.toBeNull();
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

	test("child detail ACL wins over parent grouping and prevents both answer and dismiss", async () => {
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
		await render(<HumanAttentionInboxButton currentNarratorId="parent" />);
		await click("pending");
		await click("Review decision", row(child.id));
		expect(row(child.id).textContent).toContain("do not have permission");
		expect(row(child.id).querySelector("textarea")).toBeNull();
		expect(row(child.id).textContent).not.toContain(narratorEn.submitAnswer);
		expect(row(child.id).textContent).not.toContain(narratorEn.asyncQuestionDismiss);
		await click(narratorEn.humanAttentionOpenSession, row(child.id));
		expect(router.navigate).toHaveBeenCalledWith({
			to: "/narrators/$narratorId",
			params: { narratorId: "readonly-child-owner" },
		});
		expect(answer).not.toHaveBeenCalled();
		expect(dismiss).not.toHaveBeenCalled();
	});
});

describe("assigned GenUI requests", () => {
	// The protected card owns delivery. Exercise the inbox against its busy/receipt contract,
	// without a form runtime, network, or a preview window in this DOM harness.
	type Props = Parameters<typeof import("../gen-ui/GenUiRequestCard").GenUiRequestCard>[0];
	mock.module("../gen-ui/GenUiRequestCard", () => ({
		GenUiRequestCard: (props: Props) => {
			const [sent, setSent] = useState(false);
			if (props.pendingOnly)
				return sent ? (
					<button type="button" onClick={() => props.onDecided?.("dismissed")}>
						Late receipt
					</button>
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

	test("a session expands a child form only after fresh authorization; GenUI approvals stay approvals", async () => {
		const approval = item("approval", { toolName: "GenUI" });
		addPermission(approval);
		listPage.items.push(form);
		details.set(form.id, { item: form });
		await openDrawer();
		expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
		expect(row(form.id).closest('[data-attention-scope="current"]')).not.toBeNull();
		await click(narratorEn.humanAttentionReview, row(approval.id));
		expect(row(approval.id).querySelector("fieldset")).not.toBeNull();
		expect(document.querySelector("[data-request-card]")).toBeNull();
		await click(narratorEn.humanAttentionReview, row(form.id));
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
		await render(<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />);
		await click(navEn.attention.questions);
		await click(navEn.attention.other);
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

	test("a WS removal hides the form immediately but does not mistake it for a receipt", async () => {
		listPage.items.push(form);
		details.set(form.id, { item: form });
		await render(<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />);
		await click(navEn.attention.other);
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
		c.requestId,
		JSON.stringify({ feedback: "Still reviewing", editedPlan: null }),
	);
	const approve = track(
		spyOn(api, "approvePermission").mockImplementation(async (id) => {
			listPage = { items: listPage.items.filter((row) => row.requestId !== id), nextCursor: null };
			return { ok: true };
		}),
	);
	await render(<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />);
	await click(navEn.attention.permission);
	const group = document.querySelector('[data-attention-project="shop"]') as HTMLElement;
	await click(navEn.attention.details, group);
	expect(group.querySelectorAll("[data-attention-jump]")).toHaveLength(3);
	expect(group.textContent?.split(a.summary)).toHaveLength(2);
	expect(api.getHumanAttentionDetail).not.toHaveBeenCalled();
	await click(b.summary, group);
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
	expect(button(navEn.attention.permission).getAttribute("aria-pressed")).toBe("true");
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
	await render(<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />);
	await click("Store");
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
	await render(<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />);
	await click("Base");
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
	writeSession("ask-draft", ask.toolCallId, draft);
	const defer = track(spyOn(api, "deferPermissionQuestion").mockResolvedValue({ ok: true }));
	await render(<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />);
	await click(navEn.attention.other);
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
	expect(readSession("ask-draft", ask.toolCallId)).toBe(draft);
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
	writeSession("ask-draft", child.toolCallId, draft);
	let shortcutEvents = 0;
	let rejectAnswer: (error: Error) => void = () => {};
	track(
		spyOn(api, "listNotifications").mockResolvedValue({ items: [], nextCursor: null, asOf: 123 }),
	);
	const answer = track(
		spyOn(api, "answerAsyncQuestion").mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectAnswer = reject;
				}),
		),
	);
	await render(
		// biome-ignore lint/a11y/noStaticElementInteractions: Probe portal event propagation to the owning composer.
		<div onKeyDown={() => shortcutEvents++}>
			<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />
		</div>,
	);
	expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
	await click(navEn.attention.other);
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
	await act(async () => rejectAnswer(new Error("Retry answer")));
	await settle();
	await click(navEn.notificationTabAttention);
	expect(row(child.id).querySelector("textarea")).toBe(input);
	expect(input?.value).toBe("Keep this answer");
	expect(row(child.id).querySelectorAll('[role="alert"]')).toHaveLength(1);
	expect(row(child.id).textContent).toContain(narratorEn.humanAttentionSubmitFailed);
	expect(row(child.id).textContent).not.toContain("Retry answer");
	expect(row(child.id).textContent).not.toContain(narratorEn.humanAttentionRetry);
	expect(readSession("ask-draft", child.toolCallId)).not.toBeNull();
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
	expect(readSession("ask-draft", child.toolCallId)).toBeNull();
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
	writeSession("ask-draft", child.toolCallId, draft);
	track(
		spyOn(api, "listNotifications").mockResolvedValue({ items: [], nextCursor: null, asOf: 123 }),
	);
	await render(<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />);
	await click(navEn.attention.other);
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
		plan.requestId,
		JSON.stringify({ feedback: "Unsubmitted feedback", editedPlan: "Unsubmitted edited plan" }),
	);
	track(
		spyOn(api, "listNotifications").mockResolvedValue({ items: [], nextCursor: null, asOf: 123 }),
	);
	await render(<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />);
	await click(navEn.attention.other);
	const expanded = row(plan.id);
	expect(expanded.textContent).toContain("Unsubmitted edited plan");
	const editor = button(narratorEn.planEditDone, expanded);
	await click(navEn.notificationTabActivity);
	await click(navEn.notificationTabAttention);
	expect(row(plan.id)).toBe(expanded);
	expect(button(narratorEn.planEditDone, row(plan.id))).toBe(editor);
	expect(row(plan.id).textContent).toContain("Unsubmitted edited plan");
	expect(readSession("permission-draft", plan.requestId)).toContain("Unsubmitted feedback");
});

describe("human attention decisions", () => {
	test("full plan editing, feedback and compactAfter use the original approval API; failure keeps row and draft", async () => {
		const plan = item("plan", { toolName: "ExitPlanMode", kind: "plan_approval" });
		addPermission(plan, { plan: "Original full plan\nReview every step" });
		writeSession(
			"permission-draft",
			plan.requestId,
			JSON.stringify({ feedback: "Check rollout", editedPlan: "Edited full plan\nWith tests" }),
		);
		const approve = track(
			spyOn(api, "approvePermission").mockRejectedValue(new Error("connection interrupted")),
		);
		const invalidations = track(spyOn(qc, "invalidateQueries"));
		await openDrawer();
		await click("Review decision", row(plan.id));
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
		expect(readSession("permission-draft", "plan")).not.toBeNull();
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
		await openDrawer();
		await click("Review decision", row(plan.id));
		await click("Review decision", row(command.id));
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
		expect(row(command.id).querySelector("[data-md-body]")).toBeNull();
		expect(row(command.id).textContent).toContain("rm -rf **/*.tmp # cleanup");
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
		await openDrawer();
		await click("Review decision", row(plan.id));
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
		await openDrawer();
		await click("Review decision", row(plan.id));
		expect(row(plan.id).querySelector("[data-testid=outline-plan-tree]")).not.toBeNull();
	});

	test("worktree approval names the action and shows the full literal directory", async () => {
		const remove = item("remove", { toolName: "RemoveWorktree" });
		const path = `/repo/.worktrees/${"x".repeat(100)} release  #1`;
		addPermission(remove, { path });
		const permission = details.get(remove.id)?.permission;
		if (!permission) throw new Error("Missing removal request");
		permission.decisionReason = `Delete worktree "${path}", including ignored files.`;
		await openDrawer();
		await click("Review decision", row(remove.id));
		expect(row(remove.id).textContent).toContain(narratorEn.workspaceRemove);
		expect(row(remove.id).querySelector("pre")?.textContent).toBe(path);
		expect(row(remove.id).querySelector("fieldset")?.textContent).toContain(
			permission.decisionReason,
		);
		expect(button(commonEn.allow, row(remove.id))).toBeDefined();
	});

	test("team cleanup approval preserves the server-resolved target and impact across lines", async () => {
		const cleanup = item("team-cleanup", { toolName: "Team" });
		addPermission(cleanup, { action: "cleanup", itemId: "item-1" });
		const permission = details.get(cleanup.id)?.permission;
		if (!permission) throw new Error("Missing cleanup request");
		const reason = `Remove /repo/.worktrees/${"x".repeat(100)} release  #1\nRelocate 2 conversations.`;
		permission.decisionReason = reason;
		await openDrawer();
		await click("Review decision", row(cleanup.id));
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

	test("each item stays independently busy and denial preserves feedback and frozen remote target", async () => {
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
			two.requestId,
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
		await openDrawer();
		await click("Review decision", row(one.id));
		await click("Review decision", row(two.id));
		await click(commonEn.allow, row(one.id));
		expect(row(one.id).querySelector("fieldset")?.hasAttribute("disabled")).toBe(true);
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
		// No captured device → no target block at all, rather than a wall of nulls.
		expect(row(one.id).textContent).not.toContain(narratorEn.executionTarget);
		expect(row(one.id).textContent).not.toContain("executionDeviceId");
		await click(commonEn.deny, row(two.id));
		expect(deny).toHaveBeenCalledWith("two", { feedbackText: "Do not delete" });
		expect(row(two.id).textContent).toContain(narratorEn.humanAttentionDecisionError);
		expect(readSession("permission-draft", two.requestId)).toContain("Do not delete");
		await act(async () => finish({ ok: true }));
		await settle();
		expect(approve).toHaveBeenCalledTimes(1);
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
				<HumanAttentionInboxDrawer opened onClose={() => {}} currentNarratorId="parent" />
			</PermEnterHintCtx.Provider>,
		);
		await click("Review decision", row(write.id));
		await click("Review decision", row(edit.id));
		expect(row(write.id).textContent).toContain("new content");
		expect(row(write.id).textContent).toContain("/remote/new.ts");
		expect(row(edit.id).textContent).toContain("old task");
		expect(row(edit.id).textContent).toContain("new task");
		expect(row(edit.id).textContent).toContain("Missing completion evidence");
		expect(row(edit.id).textContent).toContain(narratorEn.humanAttentionTaskChanges);
		expect(row(edit.id).textContent).toContain("Remove protected task");
		expect(row(edit.id).textContent).not.toContain("task_reflection");
		expect(row(edit.id).textContent).not.toContain("awaiting_user");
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
		await click("Review decision", row(readonly.id));
		await click("Review decision", row(oversized.id));
		expect(row(readonly.id).querySelector("textarea")).toBeNull();
		expect(row(readonly.id).textContent).toContain("do not have permission");
		expect(row(oversized.id).textContent).toContain("too large");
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
		writeSession("ask-draft", blocking.toolCallId, draft);
		writeSession("ask-draft", asyncRow.requestId, draft);
		const defer = track(
			spyOn(api, "deferPermissionQuestion").mockRejectedValue(new Error("retry defer")),
		);
		const approve = track(spyOn(api, "approvePermission").mockResolvedValue({ ok: true }));
		const answer = track(
			spyOn(api, "answerAsyncQuestion").mockRejectedValue(new Error("retry answer")),
		);
		await openDrawer();
		await click("Review decision", row(blocking.id));
		await click("Review decision", row(asyncRow.id));
		expect(row(asyncRow.id).querySelector("textarea")?.value).toBe("Keep this answer");
		// The banner below IS the questions input. Echoing it as JSON above the real
		// form showed every label/description twice and leaked the wire shape.
		expect(row(blocking.id).textContent?.match(/Ship it/g)).toHaveLength(1);
		expect(row(blocking.id).textContent).not.toContain('"options"');
		expect(row(blocking.id).textContent).not.toContain('"header"');
		// A question routes nowhere, so no execution target is claimed for it.
		expect(row(blocking.id).textContent).not.toContain(narratorEn.executionTarget);
		await click(narratorEn.deferQuestion, row(blocking.id));
		expect(defer).toHaveBeenCalledWith("block");
		expect(readSession("ask-draft", blocking.toolCallId)).not.toBeNull();
		await click(narratorEn.submitAnswer, row(blocking.id));
		expect(approve).toHaveBeenCalledWith("block", { answers: { "Notes?": "Keep this answer" } });
		await click(narratorEn.submitAnswer, row(asyncRow.id));
		expect(answer).toHaveBeenCalledWith(asyncRow.narratorId, "async", {
			answers: { notes: "Keep this answer" },
			annotations: asyncQuestion.annotations,
		});
		expect(readSession("ask-draft", asyncRow.toolCallId)).not.toBeNull();
		expect(row(asyncRow.id).textContent).not.toContain(narratorEn.deferQuestion);
	});

	test("404 detail and 409 decision refetch the authority without looping or optimistic removals", async () => {
		const gone = item("gone");
		addPermission(gone);
		const detail = spyOn(api, "getHumanAttentionDetail").mockRejectedValue(
			new ApiError("already handled", 404),
		);
		const list = spyOn(api, "getHumanAttention");
		await openDrawer();
		await click("Review decision", row(gone.id));
		expect(detail).toHaveBeenCalledTimes(1);
		expect(list.mock.calls.length).toBeLessThanOrEqual(3);
		expect(row(gone.id).textContent).toContain("no longer visible");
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

test("an empty scanned page with a next cursor stays loadable, rather than claiming an empty inbox", async () => {
	const next = item("beyond-acl-window");
	spyOn(api, "getHumanAttention").mockImplementation(async (params) =>
		params?.cursor
			? { items: [next], nextCursor: null }
			: { items: [], nextCursor: "continue-acl-scan" },
	);
	await render(<HumanAttentionInboxButton />);
	expect(document.body.textContent).toContain("0+");
	await click("pending");
	expect(document.body.textContent).not.toContain("Nothing waiting for a human decision");
	await click("Load more");
	expect(row(next.id)).toBeDefined();
});

test("detail failures offer retry, and ACL changes remove decision controls without relying on tabs", async () => {
	const permission = item("acl");
	addPermission(permission);
	spyOn(api, "getHumanAttentionDetail").mockRejectedValueOnce(new Error("network"));
	const approve = track(spyOn(api, "approvePermission"));
	await openDrawer();
	await click("Review decision", row(permission.id));
	expect(row(permission.id).textContent).toContain("Could not load");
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

test("a failed reflection keeps its draft and the session row keeps inline actions", async () => {
	const blocking = item("reflect", { toolName: "AskUserQuestion", kind: "blocking_question" });
	addPermission(blocking, { questions: question(blocking).questions });
	writeSession("ask-draft", blocking.toolCallId, draft);
	const reflect = track(
		spyOn(api, "reflectQuestion").mockRejectedValue(new Error("reflection offline")),
	);
	await openDrawer();
	await click("Review decision", row(blocking.id));
	await click(narratorEn.questionReflectionAnswer, row(blocking.id));
	expect(reflect).toHaveBeenCalledWith(blocking.requestId);
	expect(row(blocking.id).textContent).toContain(narratorEn.humanAttentionSubmitFailed);
	expect(row(blocking.id).textContent).not.toContain(narratorEn.moreActions);
	expect(
		row(blocking.id).querySelector(`[aria-label="${narratorEn.questionReflectionSettings}"]`),
	).not.toBeNull();
	expect(readSession("ask-draft", blocking.toolCallId)).not.toBeNull();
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
	expect(document.body.textContent).toContain("Notifications");
	expect(document.body.textContent).not.toContain("Human attention center");
	expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Pending");
	expect(document.querySelector("[data-attention-start]")?.textContent).toContain(
		"Review dashboard",
	);
	await click(navEn.attention.details);
	expect(row("permission:dashboard").querySelector("[data-attention-jump]")).not.toBeNull();
	expect(detail).not.toHaveBeenCalled();
	expect(qc.getQueryData(humanAttentionListKey)).toMatchObject({
		pages: [{ items: [{ id: "permission:dashboard" }] }],
	});
});
