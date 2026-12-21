/** Exercise live cache reconciliation through the same hooks as the session and notification center. */
import { describe, expect, it, spyOn } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { api } from "../lib/api";
import { clearToken, confirmAuthUser, setToken } from "../lib/api/client";
import { clearFaviconAlert } from "../lib/favicon";
import { narratorWSManager } from "../lib/narrator-ws-manager";
import { updateAsyncQuestionAttention } from "../lib/notification";
import { getRecentTabsScope } from "../lib/recent-tabs-owner";
import type { AsyncQuestion } from "../types/narrator";
import {
	asyncQuestionsQueryKey,
	readAsyncQuestionPush,
	useAnswerAsyncQuestion,
	useApplyAsyncQuestionChange,
	useDismissAsyncQuestion,
} from "./useAsyncQuestions";
import { invalidateHumanAttentionDecision } from "./useHumanAttention";
import { type NarratorListWSEvent, useNarratorsListWS } from "./useNarratorWS";
import { useRecentTabsWS } from "./useRecentTabsWS";

const q = (id: string, overrides: Partial<AsyncQuestion> = {}): AsyncQuestion => ({
	id,
	narratorId: "n1",
	toolCallId: `call-${id}`,
	toolUseId: `tu-${id}`,
	questions: [{ id: "k", header: "h" }],
	answers: null,
	status: "open",
	origin: "agent_async",
	answerMessageId: null,
	decidedBy: null,
	decidedAt: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	...overrides,
});

const globalKey = ["async-questions", "all", "history"];
const page = (items: AsyncQuestion[]) => ({ items, nextCursor: null, openCount: items.length });

async function withHook<T>(
	useHook: () => T,
	check: (hook: () => T, qc: QueryClient) => Promise<void>,
) {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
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
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const previous = new Map(
		Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	);
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const generation = setToken("fixture-auth");
	confirmAuthUser(generation, "fixture-user");
	const connectionAuth = spyOn(narratorWSManager, "getConnectionAuthGeneration").mockReturnValue(
		generation,
	);
	const qc = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const container = document.createElement("div");
	const root = createRoot(container);
	let current: T;
	function Harness() {
		current = useHook();
		return null;
	}
	try {
		await act(async () =>
			root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness))),
		);
		await check(() => current, qc);
	} finally {
		// React Query batches observer notifications onto a timer; drain before removing
		// the DOM globals so a settled mutation cannot update React in the next test.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await act(async () => root.unmount());
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		qc.clear();
		connectionAuth.mockRestore();
		clearToken();
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

describe("async-question real hook caches", () => {
	it("ID-only frames invalidate all bounded pages and detail without replacing snapshots", async () => {
		await withHook(
			() => useApplyAsyncQuestionChange("n1"),
			async (hook, qc) => {
				qc.setQueryData(asyncQuestionsQueryKey("n1"), page([q("a")]));
				const olderKey = [...asyncQuestionsQueryKey("n1"), "older", "cursor"];
				qc.setQueryData(olderKey, { pages: [page([q("old")])], pageParams: ["cursor"] });
				const detailKey = ["async-question-detail", "n1", "a"];
				qc.setQueryData(detailKey, { question: q("a") });
				const push = readAsyncQuestionPush({
					questionId: "a",
					narratorId: "n1",
					status: "answered",
				});
				expect(push).not.toBeNull();
				if (!push) throw new Error("Missing question push");
				await act(async () => hook()("resolved", push));
				expect(qc.getQueryData<ReturnType<typeof page>>(asyncQuestionsQueryKey("n1"))).toEqual(
					page([q("a")]),
				);
				expect(qc.getQueryState(asyncQuestionsQueryKey("n1"))?.isInvalidated).toBe(true);
				expect(qc.getQueryState(olderKey)?.isInvalidated).toBe(true);
				expect(qc.getQueryState(detailKey)?.isInvalidated).toBe(true);
			},
		);
	});
	for (const change of [
		"opened",
		"answered",
		"dismissed",
		"withdrawn",
		"awaited",
		"await_ended",
		"resolved",
		"supplemented",
	] as const) {
		it(`${change} reconciles the narrator page and invalidates even a hidden global inbox`, async () => {
			await withHook(
				() => useApplyAsyncQuestionChange("n1"),
				async (hook, qc) => {
					qc.setQueryData(asyncQuestionsQueryKey("n1"), page(change === "opened" ? [] : [q("a")]));
					qc.setQueryData(globalKey, page(change === "opened" ? [] : [q("a")]));
					qc.setQueryData(["human-attention"], { pages: [{ items: [], nextCursor: null }] });
					await act(async () =>
						hook()(
							change,
							q("a", {
								awaited: change === "awaited",
								status:
									change === "answered" || change === "dismissed" || change === "withdrawn"
										? change
										: change === "resolved" || change === "supplemented"
											? "answered"
											: "open",
							}),
						),
					);
					const keep = ["opened", "awaited", "await_ended"].includes(change);
					expect(qc.getQueryData(asyncQuestionsQueryKey("n1"))).toMatchObject({
						openCount: keep ? 1 : 0,
					});
					expect(qc.getQueryState(globalKey)?.isInvalidated).toBe(true);
					expect(qc.getQueryState(["human-attention"])?.isInvalidated).toBe(true);
				},
			);
		});
	}

	for (const decision of ["answer", "dismiss"] as const) {
		it(`inline ${decision} invalidates both pages without waiting for a WS echo`, async () => {
			const apiMethod = decision === "answer" ? "answerAsyncQuestion" : "dismissAsyncQuestion";
			const apiSpy = spyOn(api, apiMethod).mockResolvedValue({
				ok: true,
				question: q("a", { status: "answered" }),
			});
			try {
				await withHook(
					() => ({ answer: useAnswerAsyncQuestion("n1"), dismiss: useDismissAsyncQuestion("n1") }),
					async (hook, qc) => {
						qc.setQueryData(asyncQuestionsQueryKey("n1"), page([q("a")]));
						qc.setQueryData(globalKey, page([q("a")]));
						qc.setQueryData(["human-attention"], { pages: [{ items: [], nextCursor: null }] });
						await act(async () => {
							if (decision === "answer")
								await hook().answer.mutateAsync({ questionId: "a", answers: { k: "yes" } });
							else await hook().dismiss.mutateAsync({ questionId: "a" });
						});
						expect(qc.getQueryState(asyncQuestionsQueryKey("n1"))?.isInvalidated).toBe(true);
						expect(qc.getQueryState(globalKey)?.isInvalidated).toBe(true);
						expect(qc.getQueryState(["human-attention"])?.isInvalidated).toBe(true);
					},
				);
			} finally {
				apiSpy.mockRestore();
			}
		});
	}
});

function useScopedRecentTabsWS(
	ids: string[],
	callback: (id: string, event: NarratorListWSEvent) => void,
) {
	const scope = getRecentTabsScope();
	if (!scope) throw Error("Missing async question fixture scope");
	useRecentTabsWS(scope, ids, callback);
}

// dispatchLocalFrame runs the manager's REAL listener filters. Capturing and calling
// a callback directly would miss the omitted event type that caused this regression.
for (const [name, useList] of [
	["narrator list", useNarratorsListWS],
	["recent tabs", useScopedRecentTabsWS],
] as const) {
	describe(`${name} actual async-question subscription`, () => {
		it("terminal frames clear the favicon through the real notification callback", async () => {
			const subscribe = spyOn(narratorWSManager, "subscribe").mockImplementation((ids, opts) => ({
				_id: 1,
				_narratorIds: ids,
				_kind: opts?.kind ?? "list",
			}));
			const unsubscribe = spyOn(narratorWSManager, "unsubscribe").mockImplementation(() => {});
			const connection = spyOn(narratorWSManager, "onConnectionChange").mockImplementation(
				() => () => {},
			);
			try {
				await withHook(
					() =>
						useList(["n1"], (id, event) => {
							if (event.type === "awaitedQuestion")
								updateAsyncQuestionAttention(id, event.questionId, event.awaited === true);
						}),
					async () => {
						Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
						Object.defineProperty(document, "visibilityState", {
							configurable: true,
							value: "hidden",
						});
						const favicon = document.createElement("link");
						favicon.rel = "icon";
						document.head.appendChild(favicon);
						try {
							for (const change of ["answered", "dismissed", "withdrawn", "await_ended"] as const) {
								await act(async () =>
									narratorWSManager.dispatchLocalFrame({
										type: "async_question_changed",
										narratorId: "n1",
										change: "awaited",
										question: q("a", { awaited: true }),
									}),
								);
								expect(decodeURIComponent(favicon.href)).toContain("#fdb500");
								// This is the ONLY terminal frame, just as the server sends it.
								await act(async () =>
									narratorWSManager.dispatchLocalFrame({
										type: "async_question_changed",
										narratorId: "n1",
										change,
										question: q("a", { awaited: false }),
									}),
								);
								expect(favicon.href.startsWith("data:image/svg+xml")).toBe(false);
							}
						} finally {
							clearFaviconAlert();
						}
					},
				);
			} finally {
				subscribe.mockRestore();
				unsubscribe.mockRestore();
				connection.mockRestore();
			}
		});

		for (const change of [
			"opened",
			"answered",
			"dismissed",
			"withdrawn",
			"awaited",
			"await_ended",
		] as const) {
			it(`delivers ${change} to cache reconciliation independently of urgency`, async () => {
				let handleId = 1;
				const subscribe = spyOn(narratorWSManager, "subscribe").mockImplementation((ids, opts) => ({
					_id: handleId++,
					_narratorIds: ids,
					_kind: opts?.kind ?? "list",
				}));
				const unsubscribe = spyOn(narratorWSManager, "unsubscribe").mockImplementation(() => {});
				const connection = spyOn(narratorWSManager, "onConnectionChange").mockImplementation(
					() => () => {},
				);
				const updates: NarratorListWSEvent[] = [];
				try {
					await withHook(
						() => useList(["n1"], (_id, event) => updates.push(event)),
						async (_hook, qc) => {
							qc.setQueryData(globalKey, page([]));
							await act(async () => {
								narratorWSManager.dispatchLocalFrame({
									type: "async_question_changed",
									narratorId: "outside",
									change,
									question: q("outside"),
								});
							});
							expect(qc.getQueryState(globalKey)?.isInvalidated).toBe(false);
							expect(updates).toEqual([]);
							await act(async () => {
								narratorWSManager.dispatchLocalFrame({
									type: "async_question_changed",
									narratorId: "n1",
									change,
									question: q("a", { awaited: change === "awaited" }),
								});
							});
							if (change === "opened") expect(updates).toEqual([]);
							else
								expect(updates).toEqual([
									{ type: "awaitedQuestion", awaited: change === "awaited", questionId: "a" },
								]);
							// An unopened narrator cache is not manufactured from a single WS frame.
							expect(qc.getQueryData(asyncQuestionsQueryKey("n1"))).toBeUndefined();
							expect(qc.getQueryState(globalKey)?.isInvalidated).toBe(true);
						},
					);
					updates.length = 0;
					narratorWSManager.dispatchLocalFrame({
						type: "async_question_changed",
						narratorId: "n1",
						change: "awaited",
						question: q("a"),
					});
					expect(updates).toEqual([]);
				} finally {
					subscribe.mockRestore();
					unsubscribe.mockRestore();
					connection.mockRestore();
				}
			});
		}
	});
}

it("a decision refreshes history and older session pages without a socket echo", async () => {
	const client = new QueryClient();
	const keys = [
		globalKey,
		["async-questions", "all", "pending"],
		[...asyncQuestionsQueryKey("n1"), "older", "cursor"],
		["async-question-detail", "n1", "a"],
		["human-attention", "list", "n1", "owner", 1],
	];
	for (const key of keys) client.setQueryData(key, { pages: [] });
	client.setQueryData(asyncQuestionsQueryKey("other"), page([]));
	await invalidateHumanAttentionDecision(client, {
		id: "question:a",
		kind: "async_question",
		source: "question",
		requestId: "a",
		toolCallId: "call-a",
		toolName: "AskUserQuestion",
		narratorId: "n1",
		narratorTitle: null,
		parentNarratorId: null,
		rootNarratorId: null,
		createdAt: q("a").createdAt,
		blocking: false,
		canAct: true,
		summary: "h",
	});
	for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
	expect(client.getQueryState(asyncQuestionsQueryKey("other"))?.isInvalidated).toBe(false);
	client.clear();
});
