import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	asyncQuestionDetailKey,
	asyncQuestionsQueryKey,
	invalidateAsyncQuestionQueries,
	useApplyAsyncQuestionChange,
} from "@frontend/hooks/useAsyncQuestions";
import { invalidateHumanAttentionDecision } from "@frontend/hooks/useHumanAttention";
import { api } from "@frontend/lib/api";
import * as auth from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import type { AsyncQuestion } from "@frontend/types/narrator";
import { InfiniteQueryObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useNarratorAsyncQuestionSlots } from "./useNarratorAsyncQuestionSlots";

const narratorId = "slots-narrator";
const reader = { userId: "alice", generation: 3, hasToken: true };
function question(toolCallId: string, overrides: Partial<AsyncQuestion> = {}): AsyncQuestion {
	return {
		id: `q-${toolCallId}`,
		narratorId,
		toolCallId,
		toolUseId: "same-provider-id",
		questions: [],
		status: "open",
		origin: "agent_async",
		answerMessageId: null,
		decidedBy: null,
		decidedAt: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

let root: Root;
let client: QueryClient;
let state: ReturnType<typeof useNarratorAsyncQuestionSlots>;
let restoreGlobals: () => void;
let get: ReturnType<typeof spyOn<typeof api, "getAsyncQuestions">>;
let snapshot: ReturnType<typeof spyOn<typeof auth, "getAuthSnapshot">>;

let apply: ReturnType<typeof useApplyAsyncQuestionChange>;
function Probe({ ids, waits }: { ids: string[]; waits?: string[] }) {
	apply = useApplyAsyncQuestionChange(narratorId);
	state = useNarratorAsyncQuestionSlots(narratorId, ids, waits);
	return null;
}

beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	const globals = {
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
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
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	root = createRoot(document.createElement("div"));
	snapshot = spyOn(auth, "getAuthSnapshot").mockReturnValue(reader);
	get = spyOn(api, "getAsyncQuestions").mockImplementation(async (_id, params) => ({
		items: params?.toolCallIds?.map((pk) => question(pk)) ?? [],
		nextCursor: "never-follow",
		openCount: 10000,
	}));
});

afterEach(() => {
	act(() => root.unmount());
	client.clear();
	get.mockRestore();
	snapshot.mockRestore();
	restoreGlobals();
});

async function settle() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
}

async function render(ids: string[], waits?: string[]) {
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<Probe ids={ids} waits={waits} />
			</QueryClientProvider>,
		);
	});
	await settle();
}

describe("useNarratorAsyncQuestionSlots", () => {
	test("groups mounted rows by ledger identity, never follows cursors and only loads cache misses", async () => {
		await render([]);
		expect(get).not.toHaveBeenCalled();
		const ids = Array.from({ length: 33 }, (_, i) => `call-${i}`);
		await render([...ids, "call-1", ""]);
		expect(get.mock.calls.map((call) => call[1]?.toolCallIds)).toEqual([
			ids.slice(0, 32),
			ids.slice(32),
		]);
		expect(state.slots.size).toBe(33);
		expect(state.slots.get("call-0")?.question.id).toBe("q-call-0");
		expect(state.slots.get("call-0")?.readOnly).toBe(true);
		expect(state.slots.get("call-32")?.question.id).toBe("q-call-32");
		const previous = state.slots;
		await render(ids);
		expect(state.slots).toBe(previous);
		await render(["call-1", "new"]);
		expect([...state.slots.keys()]).toEqual(["call-1", "new"]);
		expect(get).toHaveBeenCalledTimes(3);
		expect(get.mock.calls[2][1]?.toolCallIds).toEqual(["new"]);
	});
	test("opened supersedes a late empty lookup for just its ledger row in a shared batch", async () => {
		const before = Promise.withResolvers<Awaited<ReturnType<typeof api.getAsyncQuestions>>>();
		get.mockImplementationOnce(() => before.promise);
		await render(["a", "neighbor"]);
		const push = { narratorId, id: "q-a", toolCallId: "a" };
		await act(async () => {
			apply("opened", { ...push, narratorId: "child" });
			apply("opened", { ...push, id: "q-offscreen", toolCallId: "offscreen" });
		});
		expect(get).toHaveBeenCalledTimes(1);
		await act(async () => {
			// The list stream and the open panel can deliver the same frame together.
			apply("opened", push);
			apply("opened", push);
		});
		await settle();
		expect(get.mock.calls.map((call) => call[1]?.toolCallIds)).toEqual([["a", "neighbor"], ["a"]]);
		expect(get.mock.calls[0][2]?.aborted).toBe(false);
		expect(state.slots.get("a")?.question.id).toBe("q-a");
		before.resolve({ items: [question("neighbor")], nextCursor: "not-followed", openCount: 1 });
		await settle();
		expect([...state.slots.keys()]).toEqual(["a", "neighbor"]);
		expect(get).toHaveBeenCalledTimes(2);
	});

	for (const status of ["answered", "withdrawn"] as const) {
		test(`${status} supersedes pre-decision reads, including a late first detail`, async () => {
			const before = Promise.withResolvers<Awaited<ReturnType<typeof api.getAsyncQuestions>>>();
			const beforeDetail =
				Promise.withResolvers<Awaited<ReturnType<typeof api.getAsyncQuestionDetail>>>();
			const decided = question("a", { status });
			get.mockImplementationOnce(() => before.promise);
			get.mockResolvedValueOnce({ items: [decided], nextCursor: null, openCount: 0 });
			await render(["a"]);
			let reads = 0;
			// Detail uses an infinite query and its transport does not consume the signal.
			const detail = new InfiniteQueryObserver(client, {
				queryKey: asyncQuestionDetailKey(narratorId, decided.id, reader.userId, reader.generation),
				initialPageParam: undefined,
				getNextPageParam: () => undefined,
				queryFn: async () =>
					++reads === 1 ? beforeDetail.promise : { question: decided, supplements: [] },
			});
			const unsubscribe = detail.subscribe(() => {});
			try {
				await act(async () =>
					apply(status, { id: decided.id, narratorId, status, toolCallId: "a" }),
				);
				await settle();
				expect(get.mock.calls[0][2]?.aborted).toBe(true);
				expect(state.slots.get("a")?.question.status).toBe(status);
				before.resolve({
					items: [{ ...question("a"), canAct: true }],
					nextCursor: null,
					openCount: 1,
				});
				beforeDetail.resolve({ question: question("a"), canAct: true, supplements: [] });
				await settle();
				expect(reads).toBe(2);
				expect(detail.getCurrentResult().data?.pages[0].question.status).toBe(status);
				expect(state.slots.get("a")?.question.status).toBe(status);
			} finally {
				unsubscribe();
			}
		});
	}

	test("an inbox decision without a socket echo replaces the pending owner lookup", async () => {
		const before = Promise.withResolvers<Awaited<ReturnType<typeof api.getAsyncQuestions>>>();
		get.mockImplementationOnce(() => before.promise);
		get.mockResolvedValueOnce({
			items: [question("a", { status: "answered" })],
			nextCursor: null,
			openCount: 0,
		});
		await render(["a", "neighbor"]);
		await act(async () => {
			await invalidateHumanAttentionDecision(client, {
				id: "question:q-a",
				kind: "async_question",
				source: "question",
				requestId: "q-a",
				toolCallId: "a",
				toolName: "AskUserQuestion",
				narratorId,
				narratorTitle: null,
				parentNarratorId: "parent",
				rootNarratorId: null,
				createdAt: question("a").createdAt,
				blocking: false,
				canAct: true,
				summary: "h",
			});
		});
		before.resolve({ items: [], openCount: 0, nextCursor: null });
		await settle();
		expect(get.mock.calls.map((call) => call[1]?.toolCallIds)).toEqual([["a", "neighbor"], ["a"]]);
		expect(state.slots.get("a")?.question.status).toBe("answered");
	});

	test("reconnection supersedes pre-disconnect reads, without fetching unmounted rows", async () => {
		const connection = spyOn(narratorWSManager, "onConnectionChange");
		try {
			const before = Promise.withResolvers<Awaited<ReturnType<typeof api.getAsyncQuestions>>>();
			get.mockImplementationOnce(() => before.promise);
			await render(["a", "gone"]);
			const onChange = connection.mock.calls[0][0];
			onChange(false, false);
			await render(["a"]);
			await act(async () => onChange(true, true));
			before.resolve({ items: [], openCount: 0, nextCursor: null });
			await settle();
			expect(get.mock.calls.map((call) => call[1]?.toolCallIds)).toEqual([["a", "gone"], ["a"]]);
			expect(state.slots.get("a")?.question.id).toBe("q-a");
		} finally {
			connection.mockRestore();
		}
	});

	test("filters wrong owners, honors read-only results and refreshes decisions in place", async () => {
		get.mockResolvedValueOnce({
			items: [
				question("outside"),
				question("foreign", { narratorId: "other" }),
				{ ...question("a"), canAct: false },
			],
			openCount: 0,
			nextCursor: null,
		});
		await render(["a", "foreign"]);
		expect([...state.slots.keys()]).toEqual(["a"]);
		expect(state.slots.get("a")?.readOnly).toBe(true);
		get.mockResolvedValueOnce({
			items: [question("a", { status: "answered" }), question("foreign", { status: "withdrawn" })],
			openCount: 0,
			nextCursor: null,
		});
		await act(async () => {
			await invalidateAsyncQuestionQueries(client, narratorId);
		});
		await settle();
		expect(state.slots.get("a")?.question.status).toBe("answered");
		expect(state.slots.get("foreign")?.question.status).toBe("withdrawn");
	});
	test("a row copied by an edit hosts the question that still names its original, and follows it", async () => {
		const copied = { visibleToolCallId: "copy", canAct: true };
		get.mockResolvedValueOnce({
			items: [{ ...question("original"), ...copied }],
			openCount: 1,
			nextCursor: null,
		});
		await render(["copy"]);
		expect([...state.slots.keys()]).toEqual(["copy"]);
		expect(state.slots.get("copy")).toMatchObject({
			question: { toolCallId: "original" },
			readOnly: false,
		});
		get.mockResolvedValueOnce({
			items: [{ ...question("original", { status: "answered" }), ...copied }],
			openCount: 0,
			nextCursor: null,
		});
		// The push knows only the original row.
		await act(async () => {
			await invalidateAsyncQuestionQueries(client, narratorId, {
				id: "q-original",
				toolCallId: "original",
			});
		});
		await settle();
		expect(state.slots.get("copy")?.question.status).toBe("answered");
	});
	test("drops stale actions after error or identity change, and allows explicit retry", async () => {
		await render(["a"]);
		get.mockRejectedValueOnce(new Error("permission lost"));
		await act(async () => {
			await client.invalidateQueries({ queryKey: asyncQuestionsQueryKey(narratorId) });
		});
		await settle();
		expect(state.slots.size).toBe(0);
		await act(async () => state.failures.get("a")?.());
		await settle();
		expect(state.slots.size).toBe(1);
		snapshot.mockReturnValue({ ...reader, userId: null, hasToken: false, generation: 4 });
		await render(["a"]);
		expect(state.slots.size).toBe(0);
		expect(get).toHaveBeenCalledTimes(3);
	});
	test("keeps one batch alive for a remaining row, cancels it after the last unmount", async () => {
		const pending = Promise.withResolvers<Awaited<ReturnType<typeof api.getAsyncQuestions>>>();
		get.mockImplementationOnce(() => pending.promise);
		await render(["one", "two"]);
		const signal = get.mock.calls[0][2];
		await render(["two"]);
		expect(signal?.aborted).toBe(false);
		await render([]);
		expect(signal?.aborted).toBe(true);
		pending.resolve({ items: [question("one"), question("two")], openCount: 2, nextCursor: null });
		await settle();
		expect(state.slots.size).toBe(0);
	});

	test("a read-only Ask takes precedence over a legacy wait for the same record", async () => {
		get.mockImplementation(async (_id, params) => ({
			items: [params?.toolCallIds ? { ...question("a"), canAct: false } : question("a")],
			openCount: 1,
			nextCursor: null,
		}));
		await render(["a"], ["q-a"]);
		expect(state.slots.size).toBe(1);
		expect(state.slots.get("a")).toMatchObject({ question: { id: "q-a" }, readOnly: true });
	});

	test("an old live wait cannot replace an empty exact lookup with a writable Ask", async () => {
		get.mockImplementation(async (_id, params) => ({
			items: params?.toolCallIds ? [] : [question("a")],
			openCount: 1,
			nextCursor: null,
		}));
		await render(["a"], ["q-a"]);
		expect(state.slots.size).toBe(0);
	});

	test("a live legacy wait can request one bounded page without an original Ask", async () => {
		get.mockResolvedValueOnce({
			items: [question("a"), question("b")],
			openCount: 2,
			nextCursor: "ignored",
		});
		await render([], ["q-a"]);
		expect([...state.slots]).toEqual([["a", { question: question("a"), readOnly: false }]]);
		expect(get.mock.calls.map((call) => call[1])).toEqual([{ filter: "open", limit: 32 }]);
	});
});
