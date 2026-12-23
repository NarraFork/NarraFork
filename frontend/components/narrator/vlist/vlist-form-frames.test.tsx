import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { asyncQuestionDetailKey } from "@frontend/hooks/useAsyncQuestions";
import { outlineKeys } from "@frontend/hooks/useOutline";
import * as auth from "@frontend/lib/api/client";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
	AsyncQuestionSlot,
	PendingPermission,
	PermissionCallbacks,
} from "../narrator-panel-types";
import { QUESTION_CONTEXT_LINES } from "./measure/measure-permission";
import {
	type MeasuredToolCall,
	measureToolCall,
	type ToolCallData,
} from "./measure/measure-tool-call";
import { installCanvasStub } from "./measure/test-canvas-stub";
import { RenderToolCall } from "./render/RenderToolCall";
import { useOutlineAskSlots } from "./vlist-outline-ask-bridge";
import { usePermissionSlots } from "./vlist-permission-bridge";
import { predictInlinePermission } from "./vlist-permission-prediction";
import type { VListItem } from "./vlist-pipeline";

const cleanup = installCanvasStub();
afterAll(cleanup);

function client() {
	return new QueryClient({
		defaultOptions: { queries: { retry: false, retryOnMount: false, gcTime: Infinity } },
	});
}

function paint(node: ReactNode, queries = client()) {
	const html = renderToStaticMarkup(
		<QueryClientProvider client={queries}>
			<MantineProvider forceColorScheme="dark">{node}</MantineProvider>
		</QueryClientProvider>,
	);
	return parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;
}

const questions = [{ id: "choice", header: "Path?", options: [{ header: "A" }, { header: "B" }] }];
const slot = {
	question: {
		id: "inbox",
		narratorId: "n1",
		toolCallId: "ledger",
		toolUseId: "q1",
		status: "open",
		questions,
		context: "context from inbox",
		origin: "agent_async",
		answerMessageId: null,
		decidedBy: null,
		decidedAt: null,
		createdAt: "2026-01-01T00:00:00Z",
	},
} satisfies AsyncQuestionSlot;

function card(toolName: string, lod: 1 | 2 | 5, folded = false) {
	const data: ToolCallData = {
		toolName,
		toolUseId: "q1",
		summary: "Path?",
		status: "success",
		category: toolName === "Ask" ? "outline" : "ask",
	};
	const measured = measureToolCall(data, 360, lod, {
		preferOpen: true,
		asyncQuestion: toolName === "AskUserQuestion",
		isRecent: false,
		...(folded ? { opened: false } : {}),
	});
	const item = {
		spec: {
			kind: "tool-call",
			key: "tool-q1",
			data: { ...data, toolDetailRef: { toolCallId: "ledger", messageId: "msg" } },
		},
		measured,
	} as VListItem;
	return { item, measured };
}

function Card({
	item,
	measured,
	inbox,
	outline,
	panelReadOnly,
}: ReturnType<typeof card> & {
	inbox?: AsyncQuestionSlot;
	outline?: boolean;
	panelReadOnly?: boolean;
}) {
	const renderItems = [item];
	const tools = new Map([
		[
			"q1",
			{
				toolUseId: "q1",
				toolName: measured.toolName,
				...(outline ? { outlineAsk: { questionRootIds: ["root"], questionIds: ["root"] } } : {}),
			},
		],
	]);
	const forms = usePermissionSlots({
		renderItems,
		tools,
		permCb: { asyncQuestionsReadOnly: panelReadOnly } as PermissionCallbacks,
		asyncQuestions: inbox && new Map([["ledger", inbox]]),
	});
	const outlines = useOutlineAskSlots({ renderItems, tools, enabled: outline });
	return (
		<RenderToolCall
			measured={measured}
			permissionSlot={forms.get(item.spec.key)}
			outlineAskSlot={outlines.get(item.spec.key)}
		/>
	);
}

function questionFrame(doc: ReturnType<typeof paint>, measured: MeasuredToolCall) {
	const frame = doc.querySelector<HTMLElement>("[data-nf-question-frame]");
	expect(frame?.style.height).toBe(`${measured.height - measured.collapsedHeight}px`);
	expect(frame?.style.overflow).toBe("auto");
	if (!frame) throw new Error("missing question frame");
	return frame;
}

describe("a query result is not a second layout pass", () => {
	for (const lod of [1, 2, 5] as const) {
		it(`L${lod}: late answered and read-only summaries stay inside the original frame`, () => {
			const row = card("AskUserQuestion", lod);
			const initial = questionFrame(paint(<Card {...row} />), row.measured);
			expect(initial.textContent).not.toContain("context from inbox");
			const answered = { ...slot, question: { ...slot.question, status: "answered" as const } };
			for (const inbox of [answered, { ...slot, readOnly: true }]) {
				const frame = questionFrame(paint(<Card {...row} inbox={inbox} />), row.measured);
				if (inbox.question.status === "answered") {
					expect(frame.querySelector('[data-question-receipt="answered"]')).not.toBeNull();
					expect(frame.textContent).not.toContain("context from inbox");
				} else expect(frame.textContent).toContain("context from inbox");
				expect(frame.querySelector("button")).not.toBeNull();
				expect(frame.querySelector("textarea")).toBeNull();
				const folded = paint(<Card {...card("AskUserQuestion", lod, true)} inbox={inbox} />);
				expect(folded.querySelector("[data-nf-question-frame]")).toBeNull();
				expect(folded.body.textContent).not.toContain("context from inbox");
			}
		});
	}

	it("a read-only transcript still has its own details and terminal receipts, never an editor", () => {
		const row = card("AskUserQuestion", 1);
		for (const status of ["open", "answered", "withdrawn"] as const) {
			// A cached writable row cannot override the current panel's read-only capability.
			const inbox = { question: { ...slot.question, status }, readOnly: false };
			const frame = questionFrame(
				paint(<Card {...row} inbox={inbox} panelReadOnly />),
				row.measured,
			);
			if (status === "open") expect(frame.textContent).toContain("context from inbox");
			else expect(frame.querySelector(`[data-question-receipt="${status}"]`)).not.toBeNull();
			expect(frame.querySelector("button")?.textContent).toContain("asyncQuestionDetails");
			expect(frame.querySelector("input, textarea, [data-question-detail]")).toBeNull();
		}
	});

	it("fits the projected async form without capping long questions or measuring the DOM", () => {
		const frame = (description: string) =>
			measureToolCall(
				{
					toolName: "AskUserQuestion",
					category: "ask",
					summary: "Path?",
					status: "success",
					detail: {
						kind: "sections",
						sections: [
							{
								key: "output.results",
								body: {
									kind: "ask",
									questions: [
										{ header: "Path?", description, options: [{ header: "A" }, { header: "B" }] },
									],
								},
							},
						],
					},
				},
				360,
				1,
				{ asyncQuestion: true },
			).questionFrameHeight;
		expect(frame("Which path?")).toBeLessThan(
			frame("Please select the most useful folder for this project. ".repeat(10))!,
		);
		expect(frame("Long context. ".repeat(1000))).toBeGreaterThan(420);
		expect(frame("Over budget. ".repeat(3000))).toBe(420);
	});

	it("makes room for a few lines of background, and holds no form's space for a settled question", () => {
		const frame = (context?: string, status: ToolCallData["status"] = "success", answer?: string) =>
			measureToolCall(
				{
					toolName: "AskUserQuestion",
					category: "ask",
					summary: "Path?",
					status,
					detail: {
						kind: "sections",
						sections: [
							{
								key: "output.results",
								body: {
									kind: "ask",
									questions: [{ header: "Path?", options: [{ header: "A" }], answer }],
									context,
								},
							},
						],
					},
				},
				360,
				1,
				{ asyncQuestion: true },
			).questionFrameHeight;
		const lines = (count: number) => Array.from({ length: count }, (_, i) => `${i}`).join("\n");
		const plain = frame() ?? 0;
		expect(plain).toBeGreaterThan(0);
		// No placeholder for missing context: the first line has its own height and gap.
		expect(frame(lines(1))).toBeGreaterThan(plain);
		expect(frame(lines(4))! - frame(lines(1))!).toBe(
			frame(lines(QUESTION_CONTEXT_LINES))! - frame(lines(3))!,
		);
		expect(frame(lines(4))).toBeGreaterThan(plain + 40);
		// A longer background scrolls inside its own box, so the submit button stays in view.
		expect(frame(lines(40))).toBe(frame(lines(QUESTION_CONTEXT_LINES)));
		expect(frame(undefined, "success", "A")).toBeUndefined();
		for (const status of ["fail", "cancelled"] as const)
			expect(frame(lines(4), status)).toBeUndefined();
	});

	it("shows the full title once and keeps useful summaries when folded or unrelated", () => {
		const title = questions[0].header;
		const render = (summary: string, opened: boolean) => {
			const measured = measureToolCall(
				{
					toolName: "AskUserQuestion",
					category: "ask",
					summary,
					status: "success",
					detail: {
						kind: "sections",
						sections: [{ key: "output.results", body: { kind: "ask", questions } }],
					},
				},
				360,
				1,
				{ asyncQuestion: true, opened },
			);
			return paint(<RenderToolCall measured={measured} />);
		};
		const open = render(title, true);
		expect(open.querySelector("[data-nf-card-header]")?.textContent).not.toContain(title);
		expect(open.querySelector("[data-nf-question-frame]")?.textContent).toContain(title);
		expect(render(title, false).querySelector("[data-nf-card-header]")?.textContent).toContain(
			title,
		);
		expect(render("Workspace", true).querySelector("[data-nf-card-header]")?.textContent).toContain(
			"Workspace",
		);
	});
	it("paints a historical receipt before lookup and never mounts a stale full form in one line", () => {
		const row = card("AskUserQuestion", 1);
		const data = row.item.spec.data as ToolCallData;
		const opts = { asyncQuestion: true, questionReceipt: "answered" as const };
		const measured = measureToolCall(
			{
				...data,
				detail: {
					kind: "sections",
					sections: [{ key: "output.results", body: { kind: "ask", questions } }],
				},
			},
			360,
			1,
			opts,
		);
		const item = { ...row.item, measured, spec: { ...row.item.spec, opts } };
		const initial = questionFrame(paint(<Card item={item} measured={measured} />), measured);
		expect(initial.textContent).toContain("answered");
		expect(initial.textContent).not.toContain("Path?");
		expect(initial.parentElement?.querySelector("[data-nf-card-header]")?.textContent).toContain(
			"Path?",
		);
		for (const inbox of [
			slot,
			{ ...slot, question: { ...slot.question, status: "answered" as const } },
		]) {
			const frame = questionFrame(
				paint(<Card item={item} measured={measured} inbox={inbox} />),
				measured,
			);
			expect(frame.querySelector("button")).not.toBeNull();
			expect(frame.querySelector("input,textarea,[data-question-detail]")).toBeNull();
			expect(frame.textContent).not.toContain("context from inbox");
		}
	});
	it("withholds the form from provider-id namesakes, cleared history and unrelated tools", () => {
		const row = card("AskUserQuestion", 1);
		const fields = row.item.spec.data as Record<string, unknown>;
		for (const override of [
			{ toolName: "Bash" },
			{ toolUseId: "unrelated" },
			{ payloadCleared: true },
			{ toolDetailRef: {} },
			{ toolDetailRef: { toolCallId: "fork-ledger" } },
		]) {
			const item = { ...row.item, spec: { ...row.item.spec, data: { ...fields, ...override } } };
			const root = paint(<Card {...row} item={item} inbox={{ ...slot, readOnly: true }} />);
			expect(root.body.textContent).not.toContain("context from inbox");
		}
	});

	it("keeps Outline's actual loader, error, writable choices and submit in the same box", async () => {
		const row = card("Ask", 1);
		const queries = client();
		const frame = () => questionFrame(paint(<Card {...row} outline />, queries), row.measured);
		expect(frame().querySelector(".mantine-Loader-root")).not.toBeNull();
		const queryKey = outlineKeys.questions("root");
		await queries.prefetchQuery({
			queryKey,
			queryFn: () => {
				throw new Error("Outline unavailable");
			},
		});
		expect(frame().textContent).toContain("Outline unavailable");
		queries.setQueryData(queryKey, {
			group: { blockId: "root", spaceId: "space", pageId: "page" },
			questions: [
				{
					blockId: "root",
					text: "Choose a path",
					state: "open",
					canAnswer: true,
					parentId: null,
					options: Array.from({ length: 30 }, (_, i) => `path ${i}`),
					recommend: {},
				},
			],
		});
		const live = frame();
		expect(live.querySelectorAll('input[type="radio"]')).toHaveLength(30);
		expect(live.querySelector("textarea")).not.toBeNull();
		expect(live.querySelector('[data-testid="outline-questions-submit"]')).not.toBeNull();
	});

	it("keeps the open async question's failed detail and retry inside its frame", async () => {
		const row = card("AskUserQuestion", 2);
		const queries = client();
		const reader = { userId: "question-reader", generation: 3, hasToken: true };
		await queries.prefetchQuery({
			queryKey: asyncQuestionDetailKey("n1", "inbox", reader.userId, reader.generation),
			queryFn: () => {
				throw new Error("Inbox unavailable");
			},
		});
		const snapshot = spyOn(auth, "getAuthSnapshot").mockReturnValue(reader);
		try {
			const frame = questionFrame(paint(<Card {...row} inbox={slot} />, queries), row.measured);
			expect(frame.textContent).toContain("humanAttentionLoadError");
			expect(frame.textContent).not.toContain("Inbox unavailable");
			expect(frame.querySelector("button")).not.toBeNull();
		} finally {
			snapshot.mockRestore();
		}
	});

	it("reserves the synchronous banner even at low LOD with a stored reader fold", () => {
		const pending: PendingPermission = {
			id: "req",
			toolUseId: "q1",
			toolName: "AskUserQuestion",
			inputJson: { questions },
		};
		const prediction = predictInlinePermission(pending, { innerWidth: 338, canDecide: true });
		const measured = measureToolCall(
			{
				toolName: pending.toolName,
				toolUseId: pending.toolUseId,
				category: "ask",
				summary: "Path?",
				status: "pending",
				permissionForm: { prediction },
			},
			360,
			1,
			{ hasPendingPermission: true, opened: false },
		);
		expect(measured.effectiveOpened).toBe(true);
		expect(measured.permissionFormHeight).toBeGreaterThan(0);
		expect(measured.permissionFormHeight).toBe(measured.height - measured.collapsedHeight);
		expect(measured.questionFrameHeight).toBeUndefined();
	});
});
