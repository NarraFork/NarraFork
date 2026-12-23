import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { AsyncQuestion } from "@frontend/types/narrator";
import { MantineProvider } from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import { adaptSegment } from "@shared/pretext-layout/segment-adapter";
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
import {
	useAnswerAsyncQuestion,
	useApplyAsyncQuestionChange,
	useAsyncQuestions,
	useDismissAsyncQuestion,
} from "../../../hooks/useAsyncQuestions";
import { humanAttentionListKey } from "../../../hooks/useHumanAttention";
import {
	REVIEW_INBOX_COUNT_KEY,
	SUBMISSION_OUTCOMES_UNREAD_KEY,
} from "../../../hooks/useKnowledge";
import { api } from "../../../lib/api";
import { ApiError, confirmAuthUser, setToken } from "../../../lib/api/client";
import {
	flush,
	readSession,
	resetSessionStoreForTest,
	writeSession,
} from "../../../lib/session-store";
import { NotificationCenterDrawer } from "../../notifications/NotificationCenterDrawer";
import { installCanvasStub } from "../vlist/measure/test-canvas-stub";
import { QuestionEventAction } from "../vlist/QuestionEventAction";
import { VLIST_REGISTRY } from "../vlist/registry";
import { renderElement, resolveRenderExtra } from "../vlist/render-registry";
import { askDraftKey, AskUserQuestionBanner } from "./AskUserQuestionBanner";
import {
	type AsyncQuestionAnswerSnapshot,
	AsyncQuestionDetail,
	QuestionOutcome,
} from "./AsyncQuestionDetail";
import { checkQuestionResult, questionReceipt } from "./question-receipt";
import { hasQuestionDraft, useQuestionState } from "./question-state";
import { SessionAttentionContext } from "./session-attention-context";

const { usePermissionSlots, buildAsyncQuestionNode } =
	await import("../vlist/vlist-permission-bridge");
const { buildToolMetaIndex } = await import("../vlist/vlist-tool-meta");

import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import type { AsyncQuestionSlot, NarratorMsg } from "../narrator-panel-types";
import type { VListItem } from "../vlist/vlist-pipeline";

const questions = [{ id: "notes", header: "Notes?", options: [] }];
const deferredQuestion: AsyncQuestion = {
	id: "async-record-id",
	narratorId: "n1",
	toolCallId: "original-permission-id",
	toolUseId: "tool-use-id",
	questions,
	answers: null,
	status: "open",
	origin: "user_deferred",
	answerMessageId: null,
	decidedBy: null,
	decidedAt: null,
	createdAt: "2026-01-01T00:00:00.000Z",
};
function attentionItem(question: AsyncQuestion): HumanAttentionItem {
	return {
		id: `question:${question.id}`,
		kind: "async_question",
		source: "question",
		requestId: question.id,
		toolCallId: question.toolCallId,
		toolName: "AskUserQuestion",
		narratorId: question.narratorId,
		narratorTitle: "Session",
		parentNarratorId: null,
		rootNarratorId: null,
		createdAt: question.createdAt,
		blocking: question.awaited === true,
		canAct: true,
		summary: question.questions[0]?.header ?? "",
	};
}
const draft = JSON.stringify({
	selections: {},
	customInputs: { notes: "Keep this unfinished answer" },
});
const i18n = createInstance();
await i18n.init({ lng: "en", resources: {}, fallbackLng: "en", initImmediate: false });
let restoreGlobals: () => void;
let qc: QueryClient;
let root: Root;
let container: HTMLDivElement;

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
	confirmAuthUser(setToken("fixture"), "owner");
	qc = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false }, mutations: { retry: false } },
	});
	qc.setQueryData(["settings"], { agent: {} });
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	qc.clear();
	container.remove();
	resetSessionStoreForTest();
	restoreGlobals();
});

async function render(node: ReactNode) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={qc}>
				<I18nextProvider i18n={i18n}>
					<MantineProvider env="test">{node}</MantineProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		),
	);
}

function button(label: string) {
	const found = [...document.querySelectorAll("button")].find((item) =>
		item.textContent?.includes(label),
	);
	expect(found).toBeDefined();
	return found as HTMLButtonElement;
}

test("live Await question hosts one directly submittable menu using tool-call input", async () => {
	const detail = spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
		question: deferredQuestion,
		supplements: [],
		nextCursor: null,
		canAct: true,
	});
	const answer = spyOn(api, "answerAsyncQuestion").mockResolvedValue({
		ok: true,
		question: { ...deferredQuestion, status: "answered" },
	});
	writeSession("ask-draft", askDraftKey(deferredQuestion.toolCallId), draft);
	const wait = {
		id: "wait-call",
		toolUseId: "wait",
		toolName: "Await",
		status: "running",
		inputJson: { type: "question", id: deferredQuestion.id },
	};
	const tools = buildToolMetaIndex([
		rowWithElements({ id: "wait-message", seq: 9, toolCalls: [wait] }, [
			{ type: "tool_use", id: "wait", name: "Await", input: {} },
		]) as unknown as NarratorMsg,
	]);
	const asyncQuestions = new Map([
		[deferredQuestion.toolCallId, { question: deferredQuestion } satisfies AsyncQuestionSlot],
	]);
	const ask = {
		id: deferredQuestion.toolCallId,
		toolUseId: deferredQuestion.toolUseId,
		toolName: "AskUserQuestion",
		status: "success",
		inputJson: { questions, async: true, deferredByUser: true },
	};
	function card(tc: typeof wait | typeof ask): VListItem {
		const [spec] = adaptSegment(
			{ kind: "tool-run", sourceMessages: [], items: [{ blockIndex: 0, isSubagent: false, tc }] },
			{ lod: 5, resolveToolCategory: (name) => (name === "Await" ? "await" : "ask") },
		);
		const measured = VLIST_REGISTRY[spec.kind].measure(spec.data, 600, 5, spec.opts);
		expect(measured).toMatchObject({
			effectiveOpened: true,
			questionFrameHeight: expect.any(Number),
		});
		return { spec, measured };
	}
	function Harness({ renderItems }: { renderItems: VListItem[] }) {
		const slots = usePermissionSlots({ renderItems, tools, asyncQuestions });
		return (
			<>
				<div data-ask>{slots.get(`tool-${deferredQuestion.toolUseId}`)}</div>
				<div data-await>{slots.get("tool-wait")}</div>
			</>
		);
	}
	const restoreCanvas = installCanvasStub();
	try {
		const original = card(ask);
		const active = card(wait);
		const present = async (candidate: VListItem) => {
			await render(<Harness renderItems={[original, candidate]} />);
			for (let n = 0; n < 3; n++)
				await act(async () => {
					await new Promise((resolve) => setTimeout(resolve, 0));
				});
		};
		// A historical namesake must neither receive the form nor steal it from Ask.
		await present(card({ ...wait, id: "old-wait-call" }));
		expect(container.querySelector<HTMLTextAreaElement>("[data-ask] textarea")?.value).toBe(
			"Keep this unfinished answer",
		);
		expect(container.querySelector("[data-await] textarea")).toBeNull();
		await present(active);
		expect(container.querySelector("[data-ask] textarea")).toBeNull();
		expect(container.querySelector("[data-await] textarea")).not.toBeNull();
		expect(container.querySelectorAll("textarea")).toHaveLength(1);
		await act(async () => button("submitAnswer").click());
		expect(answer).toHaveBeenCalledWith("n1", deferredQuestion.id, {
			answers: { notes: "Keep this unfinished answer" },
		});
	} finally {
		restoreCanvas();
		detail.mockRestore();
		answer.mockRestore();
	}
});

test("answer previews bound private reads, cancel on unmount and forget a previous login", async () => {
	const gate = Promise.withResolvers<void>();
	const active: AbortSignal[] = [];
	const detail = spyOn(api, "getAsyncQuestionDetail").mockImplementation(
		async (_owner, id, _cursor, signal) => {
			if (!signal) throw new Error("Missing cancellation signal");
			active.push(signal);
			await gate.promise;
			return {
				question: {
					...deferredQuestion,
					id,
					status: "answered",
					answers: { notes: "Confirmed reply" },
				},
				canAct: false,
				supplements: [],
			};
		},
	);
	const node = (id: string) =>
		buildAsyncQuestionNode({
			question: { ...deferredQuestion, id, status: "answered" },
			readOnly: true,
		});
	try {
		await render(<>{Array.from({ length: 8 }, (_, i) => node(`receipt-${i}`))}</>);
		expect(active).toHaveLength(4);
		await render(null);
		expect(active.every((signal) => signal.aborted)).toBe(true);
		gate.resolve();
		await render(node("last"));
		await waitForDom(
			() => container.querySelector("[data-question-answer]")?.textContent === "Confirmed reply",
			"answer after previous window was cancelled",
		);
		expect(active).toHaveLength(5);
		await act(async () => {
			setToken("unconfirmed");
		});
		expect(container.textContent).not.toContain("Confirmed reply");
		expect(detail).toHaveBeenCalledTimes(5);
	} finally {
		gate.resolve();
		detail.mockRestore();
	}
});
test("async read-only detail maps colliding headers by canonical question ID", async () => {
	const detail = spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
		question: {
			...deferredQuestion,
			status: "answered",
			questions: [
				{ id: "q1", header: "q2", options: [] },
				{ id: "q2", header: "Second question", options: [] },
			],
			answers: { q1: "First canonical answer", q2: "Second canonical answer" },
		},
		supplements: [],
		nextCursor: null,
		canAct: false,
	});
	try {
		await render(<AsyncQuestionDetail narratorId="n1" questionId={deferredQuestion.id} />);
		for (let n = 0; n < 3; n++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		expect(container.textContent).toContain("First canonical answer");
		expect(container.textContent?.split("Second canonical answer")).toHaveLength(2);
		expect(container.querySelector("textarea")).toBeNull();
	} finally {
		detail.mockRestore();
	}
});

test("async submission uses frozen IDs and preserves its draft until successful retry", async () => {
	writeSession("ask-draft", askDraftKey("stable-call"), draft);
	const submissions: Record<string, string>[] = [];
	const editor = (
		<AskUserQuestionBanner
			narratorId="n1"
			requestId="record"
			draftId="stable-call"
			answerKey="id"
			questions={questions}
			onSubmit={async (_id, answers) => {
				submissions.push(answers);
				if (submissions.length === 1) throw new ApiError("invalid answer", 422);
				return { ok: true };
			}}
		/>
	);
	await render(editor);
	await act(async () => button("submitAnswer").click());
	expect(submissions).toEqual([{ notes: "Keep this unfinished answer" }]);
	expect(readSession("ask-draft", askDraftKey("stable-call"))).not.toBeNull();
	await render(null);
	await render(editor);
	expect(container.querySelector('[data-question-result="failed"]')).not.toBeNull();
	expect(container.querySelector("textarea")?.value).toBe("Keep this unfinished answer");
	await act(async () => button("submitAnswer").click());
	expect(submissions).toHaveLength(2);
	expect(container.querySelector('[data-question-result="success"]')).not.toBeNull();
	expect(readSession("ask-draft", askDraftKey("stable-call"))).toBeNull();
});

test("question detail preserves supplement draft and original answer on failure, then links retry to the current event", async () => {
	const question = {
		...deferredQuestion,
		status: "answered" as const,
		answers: { notes: "Original answer" },
		answerMessageId: "answer-1",
		resolution: null,
	};
	const detail = spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
		question,
		supplements: [],
		nextCursor: null,
	});
	const supplement = spyOn(api, "supplementAsyncQuestion").mockRejectedValue(
		new Error("supplement offline"),
	);
	writeSession("ask-draft", askDraftKey(`supplement:${question.id}`), "Corrected answer");
	try {
		await render(<AsyncQuestionDetail narratorId="n1" questionId={question.id} />);
		for (let n = 0; n < 3; n++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		await act(async () => button("asyncQuestionSendSupplement").click());
		for (let n = 0; n < 3; n++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		expect(readSession("ask-draft", askDraftKey(`supplement:${question.id}`))).toBe(
			"Corrected answer",
		);
		expect(container.textContent).toContain("Original answer");
		expect(container.textContent).toContain("supplement offline");
		supplement.mockResolvedValue({
			ok: true,
			question: { ...question, answerMessageId: "supplement-2" },
		});
		await act(async () => button("asyncQuestionSendSupplement").click());
		for (let n = 0; n < 3; n++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		expect(supplement).toHaveBeenCalledWith("n1", question.id, {
			text: "Corrected answer",
			answerMessageId: "answer-1",
		});
		expect(readSession("ask-draft", askDraftKey(`supplement:${question.id}`))).toBeNull();
	} finally {
		detail.mockRestore();
		supplement.mockRestore();
	}
});

test("a shared question reloads detail, permissions and supplement draft on login changes", async () => {
	const question = { ...deferredQuestion, status: "answered" as const, answers: { notes: "Done" } };
	const detail = spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
		question: { ...question, context: "First account" },
		supplements: [],
		nextCursor: null,
		canAct: true,
	});
	const key = askDraftKey(`supplement:${question.id}`);
	writeSession("ask-draft", key, "Unsent correction");
	try {
		await render(<AsyncQuestionDetail narratorId="n1" questionId={question.id} />);
		const correction = () =>
			document.querySelector<HTMLTextAreaElement>("[data-question-detail] textarea");
		await waitForDom(() => correction()?.value === "Unsent correction", "owner's draft");
		await act(async () => {
			setToken("changed");
		});
		expect(document.querySelector("[data-question-detail]")).toBeNull();
		detail.mockResolvedValue({
			question: { ...question, context: "New account" },
			supplements: [],
			nextCursor: null,
			canAct: true,
		});
		await act(async () => confirmAuthUser(setToken("changed"), "other"));
		await waitForDom(() => !!correction(), "other account's detail");
		expect(correction()?.value).toBe("");
		expect(container.textContent).toContain("New account");
		expect(container.textContent).not.toContain("First account");
		expect(readSession("ask-draft", key)).toBe("Unsent correction");
		detail.mockResolvedValue({ question, supplements: [], nextCursor: null, canAct: false });
		await act(async () => confirmAuthUser(setToken("other-renewed"), "other"));
		await waitForDom(() => !!document.querySelector("[data-question-detail]"), "new generation");
		expect(detail).toHaveBeenCalledTimes(3);
		expect(correction()).toBeNull();
	} finally {
		detail.mockRestore();
	}
});

test("read-only question detail retains context and answers without answer or supplement actions", async () => {
	const detail = spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
		question: {
			...deferredQuestion,
			status: "answered",
			context: "Frozen task context",
			answers: { notes: "Visible answer" },
		},
		supplements: [],
		nextCursor: null,
		canAct: false,
	});
	try {
		await render(<AsyncQuestionDetail narratorId="n1" questionId={deferredQuestion.id} />);
		for (let n = 0; n < 3; n++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		expect(container.textContent).toContain("Frozen task context");
		expect(container.textContent).toContain("Visible answer");
		expect(
			[...container.querySelectorAll("button")].some(
				(item) =>
					item.textContent?.includes("submitAnswer") ||
					item.textContent?.includes("asyncQuestionSendSupplement"),
			),
		).toBe(false);
	} finally {
		detail.mockRestore();
	}
});

test("fork answer event stays frozen after original actor supplements, even when its live API would succeed", async () => {
	const snapshot: AsyncQuestionAnswerSnapshot = {
		kind: "asyncQuestionAnswers",
		questionId: "original-q",
		createdAt: "2026-01-01",
		context: "Frozen fork context",
		outcome: "answered",
		supplement: "Frozen correction",
		items: [
			{
				questionId: "choice",
				header: "Frozen choice",
				answer: "Frozen answer",
				notes: "Frozen notes",
				options: [{ header: "Original option", description: "Original meaning" }],
			},
		],
	};
	// The original actor answered before fork. Its record keeps evolving after the frozen event.
	const currentQuestion = {
		...deferredQuestion,
		id: snapshot.questionId as string,
		narratorId: "original",
		context: snapshot.context,
		status: "answered" as const,
		answers: { notes: "Frozen answer" },
		resolution: {
			answerMessageId: "original-answer",
			note: "Processed after fork",
			resolvedAt: "2026-01-03",
			actor: "original",
		},
	};
	const detail = spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
		question: currentQuestion,
		supplements: [
			{ messageId: "future-supplement", createdAt: "2026-01-02", text: "New original supplement" },
		],
		nextCursor: null,
		canAct: true,
	});
	const answer = spyOn(api, "answerAsyncQuestion");
	const dismiss = spyOn(api, "dismissAsyncQuestion");
	const supplement = spyOn(api, "supplementAsyncQuestion");
	const restoreCanvas = installCanvasStub();
	writeSession("ask-draft", askDraftKey("supplement:original-q"), "Original owner's future draft");
	try {
		const spec = adaptSegment(
			{
				kind: "message",
				msg: rowWithElements(
					{
						id: "inherited-answer",
						role: "user",
						origin: "user",
						narratorId: "original",
					},
					[{ type: "system_injection", source: "async_question_answer", body: snapshot }],
				),
			},
			{ lod: 5 },
		)[0];
		if (!spec) throw new Error("Missing answer event");
		const measured = VLIST_REGISTRY[spec.kind].measure(spec.data, 600, 5, spec.opts);
		await render(
			renderElement(spec.kind, measured, { ...resolveRenderExtra(spec), narratorId: "fork" }),
		);
		expect(container.textContent).not.toContain("Frozen answer");
		expect(container.textContent).not.toContain("Frozen fork context");
		await act(async () => button("asyncQuestionDetails").click());
		for (let n = 0; n < 3; n++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		const historical = document.querySelector('[data-question-historical-snapshot="original-q"]');
		expect(historical).not.toBeNull();
		for (const text of [
			"Frozen fork context",
			"Frozen choice",
			"Original option",
			"Original meaning",
			"Frozen answer",
			"Frozen notes",
			"Frozen correction",
		])
			expect(historical?.textContent).toContain(text);
		expect(detail).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("New original supplement");
		expect(document.body.textContent).not.toContain("Processed after fork");
		expect(document.querySelector("[data-question-detail] textarea")).toBeNull();
		expect(
			[...document.querySelectorAll("button")].some((item) =>
				item.textContent?.includes("asyncQuestionSendSupplement"),
			),
		).toBe(false);
		expect(historical?.querySelector("textarea, button")).toBeNull();
		expect(answer).not.toHaveBeenCalled();
		expect(dismiss).not.toHaveBeenCalled();
		expect(supplement).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("Original owner's future draft");
		expect(readSession("ask-draft", askDraftKey("supplement:original-q"))).toBe(
			"Original owner's future draft",
		);
	} finally {
		detail.mockRestore();
		answer.mockRestore();
		dismiss.mockRestore();
		supplement.mockRestore();
		restoreCanvas();
	}
});

test("an event without a viewing identity fails closed to its frozen body without live API access", async () => {
	const detail = spyOn(api, "getAsyncQuestionDetail");
	try {
		await render(
			<QuestionEventAction
				reference={{ narratorId: "original", questionId: "q1" }}
				snapshot={{
					kind: "asyncQuestionAnswers",
					questionId: "q1",
					context: "Frozen preview context",
					outcome: "answered",
					items: [{ header: "Preview question", answer: "Frozen preview answer" }],
				}}
			/>,
		);
		await act(async () => button("asyncQuestionDetails").click());
		expect(document.body.textContent).toContain("Frozen preview answer");
		expect(document.querySelector("[data-question-historical-snapshot] textarea")).toBeNull();
		expect(detail).not.toHaveBeenCalled();
	} finally {
		detail.mockRestore();
	}
});

test("the original actor's answer event still opens live details and can submit a supplement", async () => {
	const snapshot: AsyncQuestionAnswerSnapshot = {
		kind: "asyncQuestionAnswers",
		questionId: deferredQuestion.id,
		context: "Receipt context",
		outcome: "answered",
		items: [{ header: "Receipt question", answer: "Receipt answer" }],
	};
	const detail = spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
		question: {
			...deferredQuestion,
			status: "answered",
			answers: { notes: "Authorized current answer" },
		},
		supplements: [],
		nextCursor: null,
		canAct: true,
	});
	const supplement = spyOn(api, "supplementAsyncQuestion").mockResolvedValue({
		ok: true,
		question: { ...deferredQuestion, status: "answered" },
	});
	const restoreCanvas = installCanvasStub();
	writeSession("ask-draft", askDraftKey(`supplement:${deferredQuestion.id}`), "Own new supplement");
	try {
		const spec = adaptSegment(
			{
				kind: "message",
				msg: rowWithElements(
					{
						id: "own-answer",
						role: "user",
						origin: "user",
						narratorId: "n1",
					},
					[{ type: "system_injection", source: "async_question_answer", body: snapshot }],
				),
			},
			{ lod: 5 },
		)[0];
		if (!spec) throw new Error("Missing own answer event");
		const measured = VLIST_REGISTRY[spec.kind].measure(spec.data, 600, 5, spec.opts);
		await render(
			renderElement(spec.kind, measured, { ...resolveRenderExtra(spec), narratorId: "n1" }),
		);
		await act(async () => button("asyncQuestionDetails").click());
		for (let n = 0; n < 3; n++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		expect(document.body.textContent).toContain("Authorized current answer");
		expect(document.body.textContent).not.toContain("Receipt answer");
		expect(document.querySelector("[data-question-historical-snapshot]")).toBeNull();
		expect(detail).toHaveBeenCalledWith("n1", deferredQuestion.id, undefined);
		await act(async () => button("asyncQuestionSendSupplement").click());
		expect(supplement).toHaveBeenCalledWith("n1", deferredQuestion.id, {
			text: "Own new supplement",
		});
		expect(readSession("ask-draft", askDraftKey(`supplement:${deferredQuestion.id}`))).toBeNull();
	} finally {
		detail.mockRestore();
		supplement.mockRestore();
		restoreCanvas();
	}
});

test("an own event whose live detail is deleted falls back to its read-only receipt", async () => {
	const snapshot: AsyncQuestionAnswerSnapshot = {
		kind: "asyncQuestionAnswers",
		questionId: deferredQuestion.id,
		context: "Deleted context",
		outcome: "answered",
		items: [{ header: "Deleted question", answer: "Historical answer" }],
	};
	const detail = spyOn(api, "getAsyncQuestionDetail").mockRejectedValue(
		new ApiError("Question deleted", 404),
	);
	try {
		await render(
			<AsyncQuestionDetail narratorId="n1" questionId={deferredQuestion.id} snapshot={snapshot} />,
		);
		for (let n = 0; n < 3; n++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		const historical = document.querySelector("[data-question-historical-snapshot]");
		expect(historical?.textContent).toContain("Deleted context");
		expect(historical?.textContent).toContain("Historical answer");
		expect(historical?.querySelector("textarea, button")).toBeNull();
		expect(detail).toHaveBeenCalledTimes(1);
	} finally {
		detail.mockRestore();
	}
});

async function renderPending(probe?: ReactNode) {
	const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
	qc.setQueryData(REVIEW_INBOX_COUNT_KEY, { count: 0, capped: false, limit: 100 });
	qc.setQueryData(SUBMISSION_OUTCOMES_UNREAD_KEY, { count: 0, capped: false });
	await render(
		<RouterContextProvider router={router}>
			{probe}
			<NotificationCenterDrawer opened initialTab="attention" onClose={() => {}} />
		</RouterContextProvider>,
	);
}

// The pending tab is lazy, and the decision card fetches its own detail after opening.
async function waitForDom(predicate: () => boolean, description: string) {
	const deadline = performance.now() + 2000;
	while (!predicate()) {
		if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}
}

test("pending projects reflect live question urgency and clear after inline decisions", async () => {
	let items: AsyncQuestion[] = [];
	const globalList = spyOn(api, "getHumanAttention").mockImplementation(async () => ({
		items: items.map(attentionItem),
		nextCursor: null,
	}));
	const narratorList = spyOn(api, "getAsyncQuestions").mockImplementation(async () => ({
		items,
		nextCursor: null,
		openCount: items.length,
	}));
	const answer = spyOn(api, "answerAsyncQuestion").mockImplementation(async () => {
		items = [];
		return { ok: true, question: { ...deferredQuestion, status: "answered" } };
	});
	const dismiss = spyOn(api, "dismissAsyncQuestion").mockImplementation(async () => {
		items = [];
		return { ok: true, question: { ...deferredQuestion, status: "dismissed" } };
	});
	let apply: ReturnType<typeof useApplyAsyncQuestionChange>;
	let answerMutation: ReturnType<typeof useAnswerAsyncQuestion>;
	let dismissMutation: ReturnType<typeof useDismissAsyncQuestion>;
	function Harness() {
		apply = useApplyAsyncQuestionChange("n1");
		answerMutation = useAnswerAsyncQuestion("n1");
		dismissMutation = useDismissAsyncQuestion("n1");
		useAsyncQuestions("n1");
		return null;
	}
	const project = () => document.querySelector("[data-attention-project]");
	const empty = () => !!document.body.textContent?.includes("humanAttentionEmpty");
	try {
		await renderPending(<Harness />);
		await waitForDom(empty, "initial empty inbox");
		for (const decision of ["answered", "dismissed", "withdrawn"] as const) {
			items = [deferredQuestion];
			await act(async () => apply("opened", deferredQuestion));
			await waitForDom(() => !!project(), "pending project");
			expect(project()?.textContent).toContain("Notes?");
			expect(project()?.textContent).not.toContain("attention.waiting");
			for (const change of ["awaited", "await_ended"] as const) {
				items = [{ ...deferredQuestion, awaited: change === "awaited" }];
				await act(async () => apply(change, items[0]));
				await waitForDom(
					() => project()?.textContent?.includes("attention.waiting") === (change === "awaited"),
					change,
				);
			}
			await act(async () => {
				if (decision === "answered")
					await answerMutation.mutateAsync({
						questionId: deferredQuestion.id,
						answers: { notes: "Done" },
					});
				else if (decision === "dismissed")
					await dismissMutation.mutateAsync({ questionId: deferredQuestion.id });
				else {
					items = [];
					apply("withdrawn", { ...deferredQuestion, status: "withdrawn" });
				}
			});
			await waitForDom(empty, `empty inbox after ${decision}`);
			expect(project()).toBeNull();
			expect(qc.getQueryData(["async-questions", "n1"])).toMatchObject({ items: [], openCount: 0 });
			expect(
				qc.getQueriesData({ queryKey: humanAttentionListKey }).map(([, page]) => page),
			).toMatchObject([{ pages: [{ items: [] }] }]);
		}
	} finally {
		globalList.mockRestore();
		narratorList.mockRestore();
		answer.mockRestore();
		dismiss.mockRestore();
	}
});

describe("AskUserQuestion draft identity", () => {
	test("defer, unmount, then open the real inbox without losing the permission draft", async () => {
		writeSession("ask-draft", askDraftKey(deferredQuestion.toolCallId), draft);
		flush();
		const deferred: string[] = [];
		await render(
			<AskUserQuestionBanner
				narratorId={deferredQuestion.narratorId}
				requestId={deferredQuestion.toolCallId}
				questions={questions}
				onDefer={async (id) => {
					deferred.push(id);
					return { ok: true };
				}}
			/>,
		);
		expect(document.querySelector("textarea")?.value).toBe("Keep this unfinished answer");
		await act(async () => button("deferQuestion").click());
		expect(deferred).toEqual([deferredQuestion.toolCallId]);
		await render(null);
		flush();
		// A page lifecycle loses in-memory state but keeps sessionStorage.
		resetSessionStoreForTest();
		const list = spyOn(api, "getHumanAttention").mockResolvedValue({
			items: [attentionItem(deferredQuestion)],
			nextCursor: null,
		});
		const detail = spyOn(api, "getHumanAttentionDetail").mockResolvedValue({
			item: attentionItem(deferredQuestion),
			question: deferredQuestion,
		});
		const answer = spyOn(api, "answerAsyncQuestion").mockResolvedValue({
			ok: true,
			question: { ...deferredQuestion, status: "answered" },
		});
		try {
			await renderPending();
			await waitForDom(() => !!document.querySelector("[data-attention-start]"), "pending project");
			await act(async () => button("attention.answer").click());
			const input = () =>
				document.querySelector<HTMLTextAreaElement>(
					'[data-attention-kind="async_question"] textarea',
				);
			await waitForDom(() => !!input(), "question card");
			expect(input()?.value).toBe("Keep this unfinished answer");
			list.mockResolvedValue({ items: [], nextCursor: null });
			await act(async () => button("submitAnswer").click());
			await waitForDom(() => !!document.body.textContent?.includes("attention.end"), "round end");
			expect(answer).toHaveBeenCalledWith("n1", deferredQuestion.id, {
				// Async answers use frozen question IDs, independent of display headers.
				answers: { notes: "Keep this unfinished answer" },
			});
			expect(readSession("ask-draft", askDraftKey(deferredQuestion.toolCallId))).toBeNull();
		} finally {
			answer.mockRestore();
			list.mockRestore();
			detail.mockRestore();
		}
	});

	test("adopts a legacy async-id draft and removes it on dismissal", async () => {
		writeSession("ask-draft", askDraftKey(deferredQuestion.id), draft);
		const dismissed: string[] = [];
		await render(
			<AskUserQuestionBanner
				requestId={deferredQuestion.id}
				draftId={deferredQuestion.toolCallId}
				questions={questions}
				answerKey="id"
				narratorId={deferredQuestion.narratorId}
				onDeny={async (id) => {
					dismissed.push(id);
					return { ok: true };
				}}
			/>,
		);
		expect(document.querySelector("textarea")?.value).toBe("Keep this unfinished answer");
		expect(readSession("ask-draft", askDraftKey(deferredQuestion.toolCallId))).toBe(draft);
		expect(readSession("ask-draft", askDraftKey(deferredQuestion.id))).toBeNull();
		await act(async () => button("skipQuestion").click());
		expect(dismissed).toEqual([deferredQuestion.id]);
		expect(readSession("ask-draft", askDraftKey(deferredQuestion.toolCallId))).toBeNull();
	});

	test("the ignore action renders only when offered and clears the draft without denying", async () => {
		writeSession("ask-draft", askDraftKey(deferredQuestion.toolCallId), draft);
		const ignored: string[] = [];
		const denied: string[] = [];
		await render(
			<AskUserQuestionBanner
				requestId={deferredQuestion.id}
				draftId={deferredQuestion.toolCallId}
				questions={questions}
				answerKey="id"
				narratorId={deferredQuestion.narratorId}
				onDeny={async (id) => {
					denied.push(id);
					return { ok: true };
				}}
				onIgnore={async (id) => {
					ignored.push(id);
					return { ok: true };
				}}
				ignoreLabel="Ignore it"
			/>,
		);
		expect(document.querySelector("textarea")?.value).toBe("Keep this unfinished answer");
		await act(async () => button("Ignore it").click());
		expect(ignored).toEqual([deferredQuestion.id]);
		expect(denied).toEqual([]);
		expect(readSession("ask-draft", askDraftKey(deferredQuestion.toolCallId))).toBeNull();

		// Without onIgnore there is no ignore affordance — blocking prompts keep deny only.
		await render(
			<AskUserQuestionBanner
				requestId={deferredQuestion.id}
				questions={questions}
				onDeny={async () => ({ ok: true })}
			/>,
		);
		expect(
			[...document.querySelectorAll("button")].some((item) =>
				item.textContent?.includes("Ignore it"),
			),
		).toBe(false);
	});

	test("restores multi-select checkboxes as well as free-form text", async () => {
		writeSession(
			"ask-draft",
			askDraftKey("multi-draft"),
			JSON.stringify({ selections: { targets: "web, api" }, customInputs: {} }),
		);
		await render(
			<AskUserQuestionBanner
				requestId="new-api-id"
				draftId="multi-draft"
				questions={[
					{
						id: "targets",
						header: "Targets?",
						multiSelect: true,
						options: [{ header: "web" }, { header: "api" }],
					},
				]}
			/>,
		);
		const inputs = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
		expect(inputs).toHaveLength(2);
		expect(inputs.every((input) => input.checked)).toBe(true);
	});

	test("callers without an explicit draft identity still restore request-id drafts", async () => {
		writeSession("ask-draft", askDraftKey("legacy-request"), draft);
		await render(<AskUserQuestionBanner requestId="legacy-request" questions={questions} />);
		expect(document.querySelector("textarea")?.value).toBe("Keep this unfinished answer");
	});
});

describe("shared ordinary question sessions", () => {
	const row = attentionItem(deferredQuestion);
	const target = { ...row, source: "question" as const, deferred: true };
	const common = {
		narratorId: row.narratorId,
		requestId: row.requestId,
		draftId: row.toolCallId,
		deferred: true,
		answerKey: "id" as const,
		questions,
	};
	const presentation = {
		surface: "bar" as const,
		expanded: false,
		setExpanded() {},
		markEditing() {},
		onUncertain() {},
	};

	test("bar and full form share notes, step and selections without advancing a free text step", async () => {
		const props = {
			...common,
			questions: [
				{ id: "first", header: "First?", options: [{ header: "Apple" }, { header: "Pear" }] },
				{ id: "second", header: "Second?", options: [] },
			],
		};
		let current!: ReturnType<typeof useQuestionState>;
		function Probe() {
			current = useQuestionState(target);
			return null;
		}
		const submissions: unknown[] = [];
		const onSubmit = async (...args: unknown[]) => {
			submissions.push(args);
			return { ok: true };
		};
		const editor = (
			<>
				<Probe />
				<SessionAttentionContext.Provider value={presentation}>
					<AskUserQuestionBanner {...props} inbox onSubmit={onSubmit} />
				</SessionAttentionContext.Provider>
				<div data-full>
					<AskUserQuestionBanner {...props} onSubmit={onSubmit} />
				</div>
			</>
		);
		await render(editor);
		await act(async () => button("Apple").click());
		expect(current.state.draft.currentId).toBe("second");
		expect(current.state.draft.selections.first).toBe("Apple");
		expect(submissions).toHaveLength(0);
		await act(async () =>
			current.session?.edit({
				...current.state.draft,
				customInputs: { second: "Memo" },
				notes: { second: "More" },
			}),
		);
		expect(container.querySelector<HTMLTextAreaElement>("[data-question-custom]")?.value).toBe(
			"Memo",
		);
		await render(null);
		await render(editor);
		expect(current.state.draft).toMatchObject({
			currentId: "second",
			customInputs: { second: "Memo" },
			notes: { second: "More" },
		});
		expect(container.querySelector<HTMLTextAreaElement>("[data-question-note]")?.defaultValue).toBe(
			"More",
		);
		expect(
			[...container.querySelectorAll("[data-full] textarea")].map(
				(n) => (n as HTMLTextAreaElement).value,
			),
		).toEqual(["", "Memo", "More"]);
		expect(hasQuestionDraft(row, qc)).toBe(true);
		await act(async () =>
			container.querySelector<HTMLButtonElement>("[data-question-submit]")?.click(),
		);
		expect(submissions).toEqual([
			[row.requestId, { first: "Apple", second: "Memo" }, { second: { notes: "More" } }],
		]);
		expect(hasQuestionDraft(row, qc)).toBe(false);
	});

	test("an empty permission response never confirms a submission, even for an unscoped legacy prompt", async () => {
		const approve = spyOn(api, "approvePermission").mockResolvedValue(undefined);
		const detail = spyOn(api, "getHumanAttentionDetail").mockRejectedValue(
			new TypeError("offline"),
		);
		try {
			for (const narratorId of ["n1", undefined]) {
				const requestId = narratorId ? "scoped" : "legacy";
				writeSession("ask-draft", askDraftKey(requestId), draft);
				await render(
					<AskUserQuestionBanner
						narratorId={narratorId}
						requestId={requestId}
						questions={questions}
						onSubmit={(id, answers) => api.approvePermission(id, { answers })}
					/>,
				);
				await act(async () => button("submitAnswer").click());
				expect(container.querySelector('[data-question-result="unknown"]')).not.toBeNull();
				expect(readSession("ask-draft", askDraftKey(requestId))).toBe(draft);
				expect(detail).toHaveBeenCalledWith(`permission:${requestId}`);
			}
			expect(approve).toHaveBeenCalledTimes(2);
		} finally {
			approve.mockRestore();
			detail.mockRestore();
		}
	});

	test("one lock survives simultaneous clicks and recycling, manual verification never replays the POST", async () => {
		writeSession("ask-draft", askDraftKey(row.toolCallId), draft);
		let reject!: (reason: unknown) => void;
		let submissions = 0;
		const onSubmit = () => {
			submissions++;
			return new Promise<never>((_, fail) => {
				reject = fail;
			});
		};
		const detail = spyOn(api, "getAsyncQuestionDetail").mockRejectedValue(new TypeError("offline"));
		const editor = (
			<>
				<AskUserQuestionBanner {...common} inbox onSubmit={onSubmit} />
				<AskUserQuestionBanner {...common} onSubmit={onSubmit} />
			</>
		);
		try {
			await render(editor);
			const buttons = [...container.querySelectorAll("button")].filter(
				(b) => b.textContent === "submitAnswer",
			);
			expect(buttons).toHaveLength(2);
			await act(async () => {
				for (const node of buttons) node.click();
			});
			expect(submissions).toBe(1);
			await render(null);
			await render(editor);
			expect(
				[...container.querySelectorAll("textarea")].every((n) => n.hasAttribute("disabled")),
			).toBe(true);
			await act(async () => reject(new TypeError("no receipt")));
			expect(detail).toHaveBeenCalledTimes(1);
			expect(container.querySelectorAll('[data-question-result="unknown"]')).toHaveLength(2);
			expect(hasQuestionDraft(row, qc)).toBe(true);
			detail.mockResolvedValue({
				question: {
					...deferredQuestion,
					status: "answered",
					decidedBy: "owner",
					answers: { notes: "Keep this unfinished answer" },
				},
				canAct: true,
				supplements: [],
			});
			await act(async () => button("questionCheckResult").click());
			expect(submissions).toBe(1);
			expect(detail).toHaveBeenCalledTimes(2);
			expect(container.querySelectorAll('[data-question-result="success"]')).toHaveLength(2);
			expect(hasQuestionDraft(row, qc)).toBe(false);
		} finally {
			detail.mockRestore();
		}
	});

	test("a conflicting decision preserves only the authorized user's draft, not the other answer", async () => {
		writeSession("ask-draft", askDraftKey(row.toolCallId), draft);
		const detail = spyOn(api, "getAsyncQuestionDetail").mockResolvedValue({
			question: {
				...deferredQuestion,
				status: "answered",
				decidedBy: "other",
				answers: { notes: "another answer" },
			},
			canAct: true,
			supplements: [],
		});
		try {
			await render(
				<AskUserQuestionBanner
					{...common}
					onSubmit={() => {
						throw new ApiError("stale", 409);
					}}
				/>,
			);
			await act(async () => button("submitAnswer").click());
			expect(container.querySelector('[data-question-result="closed"]')).not.toBeNull();
			expect(container.querySelector("textarea")).toBeNull();
			await render(<QuestionOutcome item={row} />);
			await waitForDom(
				() => !!container.querySelector("[data-question-retained-draft]"),
				"authorized draft",
			);
			expect(container.textContent).toContain("Keep this unfinished answer");
			expect(container.textContent).not.toContain("another answer");
			detail.mockResolvedValue({
				question: { ...deferredQuestion, status: "withdrawn" },
				canAct: false,
				supplements: [],
			});
			await act(async () => {
				await qc.invalidateQueries({ queryKey: ["async-question-detail"] });
			});
			await waitForDom(
				() => !container.querySelector("[data-question-retained-draft]"),
				"access revoked",
			);
			expect(container.textContent).not.toContain("Keep this unfinished answer");
		} finally {
			detail.mockRestore();
		}
	});

	test("owner, source, row, version and a new login isolate edits and stale receipts; a workspace switch keeps them", async () => {
		const contextKey = ["workspaceContext", row.narratorId];
		qc.setQueryData(contextKey, { deviceId: "a", contextKey: "one", revision: 1 });
		writeSession("ask-draft", askDraftKey(row.toolCallId), draft);
		let finish!: () => void;
		let settled = 0;
		const editor = (
			<AskUserQuestionBanner
				{...common}
				onSubmit={() =>
					new Promise((resolve) => {
						finish = () => resolve({ ok: true });
					})
				}
				onSettled={() => settled++}
			/>
		);
		await render(editor);
		for (const overrides of [
			{ narratorId: "other" },
			{ requestId: "other" },
			{ toolCallId: "other" },
			{ source: "permission" as const },
			{ assignmentVersion: 2 },
		]) {
			expect(hasQuestionDraft({ ...row, ...overrides }, qc)).toBe(false);
		}
		const switching = ["workspaceContextTransition", row.narratorId];
		await act(async () => {
			qc.setQueryData(switching, true);
		});
		expect(container.querySelector("textarea")?.value).toBe("Keep this unfinished answer");
		expect(button("submitAnswer").disabled).toBe(false);
		await act(async () => button("submitAnswer").click());
		await act(async () => {
			qc.setQueryData(contextKey, { deviceId: "b", contextKey: "two", revision: 2 });
			qc.setQueryData(switching, false);
		});
		expect(container.querySelector("textarea")?.value).toBe("Keep this unfinished answer");
		expect(hasQuestionDraft(row, qc)).toBe(true);
		await act(async () => finish());
		expect(settled).toBe(1);
		expect(hasQuestionDraft(row, qc)).toBe(false);
		await act(async () => confirmAuthUser(setToken("rotated"), "owner"));
		expect(container.querySelector("textarea")?.value).toBe("");
		expect(hasQuestionDraft(row, qc)).toBe(false);
	});

	test("a deferred question mounted by WS before the POST receipt inherits the original draft", async () => {
		writeSession("ask-draft", askDraftKey(row.toolCallId), draft);
		let finish!: () => void;
		const blocking = (
			<AskUserQuestionBanner
				narratorId={row.narratorId}
				requestId={row.toolCallId}
				questions={questions}
				onDefer={() =>
					new Promise((resolve) => {
						finish = () => resolve({ ok: true });
					})
				}
			/>
		);
		await render(blocking);
		await act(async () => button("deferQuestion").click());
		await render(<AskUserQuestionBanner {...common} />);
		expect(container.querySelector("textarea")?.value).toBe("");
		await act(async () => finish());
		expect(container.querySelector("textarea")?.value).toBe("Keep this unfinished answer");
		expect(hasQuestionDraft(row, qc)).toBe(true);
	});

	test("a transcript answer pins and advances the same decision in a mounted inbox only once", async () => {
		writeSession("ask-draft", askDraftKey(row.toolCallId), draft);
		const events: unknown[] = [];
		await render(
			<>
				<AskUserQuestionBanner {...common} onSubmit={async () => ({ ok: true })} />
				<AskUserQuestionBanner
					{...common}
					inbox
					onBusyChange={(value) => events.push(value)}
					onSettled={(result, attempt, origin) => events.push([result, attempt.kind, origin])}
				/>
			</>,
		);
		await act(async () => button("submitAnswer").click());
		expect(events).toEqual([true, ["success", "answer", false], false]);
	});

	test("another person's follow-up leaves ours editable, also past the first page of events", async () => {
		const latest = {
			...deferredQuestion,
			status: "answered" as const,
			answerMessageId: "event-6",
		};
		const event = (id: string, actor: string, text: string) => ({
			messageId: id,
			kind: "supplement" as const,
			actor,
			text,
			createdAt: "2026-01-02",
		});
		const attempt = { kind: "supplement" as const, text: "mine", answerMessageId: "event-1" };
		const supplementTarget = { ...target, deferred: false, supplement: true };
		for (const [actor, text, expected] of [
			["other", "theirs", "failed"],
			["owner", "mine", "success"],
		] as const) {
			const detail = spyOn(api, "getAsyncQuestionDetail").mockImplementation(
				async (_owner, _id, cursor) => ({
					question: latest,
					canAct: true,
					supplements: cursor ? [event("event-6", actor, text)] : [event("event-1", "other", "a")],
					nextCursor: cursor ? null : "5",
				}),
			);
			try {
				expect(await checkQuestionResult(supplementTarget, attempt, "owner")).toBe(expected);
				expect(detail).toHaveBeenCalledTimes(2);
			} finally {
				detail.mockRestore();
			}
		}
	});

	test("a gate hidden by its own reflection is not a lost right", async () => {
		const detail = spyOn(api, "getHumanAttentionDetail").mockRejectedValue(
			new ApiError("not found", 404),
		);
		try {
			const gate = { ...target, source: "permission" as const, deferred: false };
			expect(await checkQuestionResult(gate, { kind: "reflect" }, "owner")).toBe("unknown");
			expect(await checkQuestionResult(gate, { kind: "deny" }, "owner")).toBe("revoked");
		} finally {
			detail.mockRestore();
		}
	});

	test("recovery compares all frozen answers and notes, not just the actor", () => {
		const attempt = {
			kind: "answer" as const,
			answers: { a: "A", b: "B" },
			annotations: { b: { notes: "exact" } },
		};
		const question = {
			...deferredQuestion,
			status: "answered" as const,
			decidedBy: "owner",
			answers: { b: "B", a: "A" },
			annotations: attempt.annotations,
		};
		const receipt = (patch: Partial<AsyncQuestion>) =>
			questionReceipt(target, attempt, "owner", {
				question: { ...question, ...patch },
				canAct: true,
				supplements: [],
			});
		expect(receipt({})).toBe("success");
		expect(receipt({ toolCallId: "old" })).toBe("revoked");
		expect(receipt({ status: "open" })).toBe("failed");
		expect(receipt({ status: "withdrawn" })).toBe("closed");
		expect(receipt({ answers: { a: "A" } })).toBe("closed");
		expect(receipt({ annotations: { b: { notes: "changed" } } })).toBe("closed");
	});
});
