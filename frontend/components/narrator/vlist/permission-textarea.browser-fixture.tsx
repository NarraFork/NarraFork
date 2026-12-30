/**
 * Browser fixture for `permission-textarea.browser.test.ts`: one live permission card at a time,
 * mounted the way the transcript mounts it (`buildPermissionNode`, the vlist's own bridge), and
 * read against the height model at the reader's typography.
 *
 * Four cards carry a textarea: a plain approval (Bash), the plan-file approval while its plan is
 * being edited, an outline plan's approval and an AskUserQuestion. `measure` paints one at a
 * width, language and typography, and reports the card's painted height beside the model's, and
 * each textarea's painted height, line box and rows beside the model's, and the feedback box's
 * rows beside the rows the vlist predicted for it.
 *
 * `host` is where the card is mounted: `transcript` as the vlist mounts it (its bridge, with no
 * wrapper); `scoped` the same inside `.nf-type-scope` (Mantine's own text tokens mapped onto the
 * reader's typography, as the outline plan approval suite paints it); `inbox` the bare
 * `InlinePermission`, as the question inbox mounts it outside the transcript.
 *
 * `asyncQuestion` mounts an open async question through the same bridge, as its answer form or as
 * its summary with the Details modal open. `purePath` paints the zero-DOM copies of the cards.
 */
import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { typographyMetrics } from "@shared/pretext-layout/pretext-fonts";
import { setTypography } from "@shared/pretext-layout/typography";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import i18next from "i18next";
import { createRef, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { asyncQuestionDetailKey, asyncQuestionsQueryKey } from "../../../hooks/useAsyncQuestions";
import { humanAttentionQueryKey } from "../../../hooks/useHumanAttention";
import { api, type TreeMessage } from "../../../lib/api";
import { confirmAuthUser, setToken } from "../../../lib/api/client";
import { narratorsApi } from "../../../lib/api/narrators";
import { mantineTheme } from "../../../lib/mantine-theme";
import { ensureTypographyCssVars } from "../../../lib/typography-css-vars";
import commonEn from "../../../locales/en/common.json";
import narratorEn from "../../../locales/en/narrator.json";
import outlineEn from "../../../locales/en/outline.json";
import settingsEn from "../../../locales/en/settings.json";
import commonZh from "../../../locales/zh-CN/common.json";
import narratorZh from "../../../locales/zh-CN/narrator.json";
import outlineZh from "../../../locales/zh-CN/outline.json";
import settingsZh from "../../../locales/zh-CN/settings.json";
import type { AsyncQuestion, PendingPermission } from "../../../types/narrator";
import { usePermissionFocusNav } from "../interaction/use-permission-focus-nav";
import { RenderLodCtx } from "../lod/RenderLodCtx";
import type { MessageListHandle } from "../message/message-list-handle";
import { InlinePermission } from "../permission/InlinePermission";
import { SessionAttentionPanel } from "../question/SessionAttentionPanel";
import { SessionQuestionInbox } from "../question/SessionQuestionInbox";
import { PermEnterHintCtx } from "../tool-call/tool-call-contexts";
import {
	type AskUserQuestionData,
	measureAskUserQuestion,
	measureInlinePermission,
	planTextareaHeight,
	xsTextareaHeight,
} from "./measure/measure-permission";
import { measureSubagentCard } from "./measure/measure-subagent";
import { measureToolCall } from "./measure/measure-tool-call";
import { PretextExactMessageList } from "./PretextExactMessageList";
import { RenderAskUserQuestion, RenderInlinePermission } from "./render/RenderPermission";
import { RenderSubagent } from "./render/RenderSubagent";
import { RenderToolCall } from "./render/RenderToolCall";
import {
	buildAsyncQuestionNode,
	buildPermissionNode,
	QuestionMessagesContext,
} from "./vlist-permission-bridge";
import { predictInlinePermission } from "./vlist-permission-prediction";
import { VListRowInteraction } from "./VListRowInteraction";

const instance = i18next.createInstance();
await instance.use(initReactI18next).init({
	lng: "en",
	resources: {
		en: { narrator: narratorEn, common: commonEn, outline: outlineEn, settings: settingsEn },
		"zh-CN": { narrator: narratorZh, common: commonZh, outline: outlineZh, settings: settingsZh },
	},
	react: { useSuspense: false },
});

export function ready(): boolean {
	return true;
}

export type CardKind = "inline" | "plan-edit" | "outline-plan" | "ask";

const PLAN_TEXT = "## Plan\n\n- [ ] Read the importer\n- [ ] Add the rollback step";

const ASK_QUESTION = {
	id: "q1",
	header: "Which database should the importer write to?",
	options: [
		{ header: "SQLite", description: "The local file the app already uses" },
		{ header: "PostgreSQL", description: "The shared server, when one is configured" },
	],
	multiSelect: false,
};

function permissionOf(kind: CardKind): PendingPermission {
	const base = { id: `req-${kind}`, toolUseId: `toolu_${kind}`, ownerNarratorId: "n-measure" };
	switch (kind) {
		case "inline":
			return { ...base, toolName: "Bash", inputJson: { command: "ls -la" } };
		case "plan-edit":
			return { ...base, toolName: "ExitPlanMode", inputJson: { plan: PLAN_TEXT } };
		case "ask":
			return { ...base, toolName: "AskUserQuestion", inputJson: { questions: [ASK_QUESTION] } };
		case "outline-plan":
			return {
				...base,
				toolName: "ExitPlanMode",
				inputJson: {
					mode: "outline",
					plan: "- [ ] Plan",
					_planRoot: {
						blockId: "b",
						spaceId: "s",
						pageId: "p",
						address: "k/AbCdEfGh",
						title: "Plan",
						round: 2,
					},
					_planSeq: 10,
					_planBaseSeq: 5,
					_planDiff: { counts: { added: 3, removed: 1, text: 2, task: 1, moved: 0 } },
				},
			};
	}
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

let root: Root | null = null;

export interface TextareaReading {
	/** Painted border-box height (px). */
	painted: number;
	/** Painted line box (computed `line-height`, px). */
	line: number;
	/** Painted font size (px). */
	fontSize: number;
	/** Rows the textarea paints (its height over its line box, chrome taken off). */
	rows: number;
	/** The model's height for that many rows. */
	model: number;
	/** Computed `min-height` (px): Mantine's own input height, or 0 in the transcript. */
	minHeight: number;
	/** Computed `letter-spacing` (px; 0 for `normal`). */
	letterSpacing: number;
}

export interface CardReading {
	/** The form content's natural outer height, measured by the test only. */
	rendered: number;
	/** The model's height for the same card. */
	measured: number;
	textareas: TextareaReading[];
	/**
	 * The feedback box's rows: painted, and as the vlist predicts them for the request's first
	 * frame (`predictInlinePermission`, the same placeholder the card shows); null for an
	 * AskUserQuestion, which has no feedback box.
	 */
	feedback: { painted: number; predicted: number } | null;
	/** The model's textarea row (`typographyMetrics().line.xsBase`) and xs size. */
	modelLine: number;
	modelFontSize: number;
	overflowX: boolean;
}

/**
 * Paint `kind` at `width` in `lng` and typography `font`/`line` (percent), and read it against the
 * height model. Mounted fresh each time.
 */
export async function measure(
	kind: CardKind,
	lng: string,
	width: number,
	font: number,
	line: number,
	host: "transcript" | "scoped" | "inbox",
): Promise<CardReading> {
	ensureTypographyCssVars();
	await instance.changeLanguage(lng);
	setTypography({ fontScalePercent: font, lineHeightScalePercent: line });
	const { container, mounted } = mountHost();
	const permission = permissionOf(kind);
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(["settings"], { agent: { questionReflectionEnabled: false } });
	flushSync(() =>
		mounted.render(
			<I18nextProvider i18n={instance}>
				<MantineProvider theme={mantineTheme}>
					<QueryClientProvider client={queryClient}>
						<div className={host === "scoped" ? "nf-type-scope" : undefined} style={{ width }}>
							<PermEnterHintCtx.Provider
								value={{
									focusIndex: 0,
									setFocusIndex: () => {},
									setButtonCount: () => {},
									setHasFeedback: () => {},
									registerActions: () => {},
									activePermissionId: permission.id,
								}}
							>
								{/* Include the form's top margin when testing the natural height. */}
								<div data-testid="form" style={{ display: "flow-root" }}>
									{host === "inbox" ? (
										<InlinePermission permission={permission} />
									) : (
										buildPermissionNode(permission, {
											onPermissionDecision: () => {},
											onQuestionSubmit: async () => ({ ok: true }),
											onQuestionReflect: async () => ({ ok: true }),
											onQuestionDeny: async () => ({ ok: true }),
										})
									)}
								</div>
							</PermEnterHintCtx.Provider>
						</div>
					</QueryClientProvider>
				</MantineProvider>
			</I18nextProvider>,
		),
	);
	if (kind === "plan-edit") {
		const tn = instance.getFixedT(lng, "narrator");
		const edit = [...container.querySelectorAll("button")].find((b) =>
			b.textContent?.startsWith(tn("planEdit")),
		);
		if (!edit) throw new Error("no edit button");
		flushSync(() => edit.click());
	}
	return read(kind, lng, width);
}

/**
 * Move the typography under the card already mounted (a slider drag in the 外观 panel) and read
 * it again: only the `--nf-type-*` variables change, which re-render nothing by themselves.
 */
export async function retype(
	kind: CardKind,
	lng: string,
	width: number,
	font: number,
	line: number,
): Promise<CardReading> {
	setTypography({ fontScalePercent: font, lineHeightScalePercent: line });
	return read(kind, lng, width);
}

function readTextareas(scope: ParentNode): TextareaReading[] {
	return [...scope.querySelectorAll("textarea")].map((el): TextareaReading => {
		const style = getComputedStyle(el);
		const painted = el.getBoundingClientRect().height;
		const lineBox = Number.parseFloat(style.lineHeight);
		const chrome =
			Number.parseFloat(style.paddingTop) +
			Number.parseFloat(style.paddingBottom) +
			Number.parseFloat(style.borderTopWidth) +
			Number.parseFloat(style.borderBottomWidth);
		const rows = Math.round((painted - chrome) / lineBox);
		// The plan editor is the only textarea with an 8-row floor (`rows` is its minRows).
		const isPlan = el.rows >= 8;
		return {
			painted,
			line: lineBox,
			fontSize: Number.parseFloat(style.fontSize),
			rows,
			model: isPlan ? planTextareaHeight(rows) : xsTextareaHeight(rows),
			minHeight: Number.parseFloat(style.minHeight) || 0,
			letterSpacing: Number.parseFloat(style.letterSpacing) || 0,
		};
	});
}

async function read(kind: CardKind, lng: string, width: number): Promise<CardReading> {
	// The outline plan's summary picks its form after a resize observer; autosize settles in a
	// layout effect. A few frames cover both.
	for (let frame = 0; frame < 6; frame++) await nextFrame();
	const permission = permissionOf(kind);
	const form = document.querySelector("#measure-host [data-testid=form]") as HTMLElement;
	const metrics = typographyMetrics();
	const textareas = readTextareas(form);
	const buttonRows = (within: Element) =>
		new Set(
			[...within.querySelectorAll("button")]
				.filter(
					(b) => b.offsetParent !== null && !b.closest("[data-testid=outline-plan-summary-row]"),
				)
				.map((b) => Math.round(b.getBoundingClientRect().top)),
		).size;

	let measured: number;
	let feedback: CardReading["feedback"] = null;
	if (kind === "ask") {
		const data: AskUserQuestionData = {
			questions: [
				{
					header: ASK_QUESTION.header,
					options: ASK_QUESTION.options,
					multiSelect: false,
					hasCustomInput: true,
					customInputRows: textareas[0]?.rows ?? 1,
				},
			],
		};
		measured = measureAskUserQuestion(data, width).height;
	} else {
		// The vlist's prediction, with the labels and placeholders the reader sees (as
		// PretextExactMessageList passes them).
		const tn = instance.getFixedT(lng, "narrator");
		const prediction = predictInlinePermission(permission as never, {
			innerWidth: width,
			canDecide: true,
			planButtonLabels: [tn("outlinePlan.draft"), tn("outlinePlan.lock"), tn("outlinePlan.return")],
			planFeedbackPlaceholder: tn("outlinePlan.feedbackPlaceholder"),
			feedbackPlaceholder: tn("feedbackPlaceholder"),
		});
		if (!prediction) throw new Error(`no prediction for ${kind}`);
		// The feedback box is the card's last textarea (after the plan editor, when it is open).
		const painted = textareas.at(-1)?.rows ?? 0;
		feedback = { painted, predicted: prediction.feedbackRows ?? 1 };
		if (kind === "plan-edit") {
			// The prediction covers a request's first frame, never the edit mode a click opens: the
			// model is given the editor's and the bar's rows as painted (counts only) and computes
			// their heights; the feedback box keeps its predicted rows (its placeholder is the same).
			const m = measureInlinePermission(
				{
					isExitPlanMode: true,
					isEditingPlan: true,
					planEditRows: textareas[0]?.rows ?? 8,
					feedbackRows: prediction.feedbackRows,
					buttonRows: buttonRows(form),
				},
				width,
			);
			measured = m.topMargin + m.height;
		} else {
			const m = measureInlinePermission(prediction, width);
			measured = m.topMargin + m.height;
		}
	}
	return {
		rendered: form.getBoundingClientRect().height,
		measured,
		textareas,
		feedback,
		modelLine: metrics.line.xsBase,
		modelFontSize: metrics.size.xs,
		overflowX: form.scrollWidth > width + 1,
	};
}

/**
 * An open async question, mounted through the bridge as the transcript mounts it: as its answer
 * form (`form`), or as its summary with the Details modal opened (`summary`). Returns the answer
 * form's textareas — in the modal for the summary.
 */
export async function asyncQuestion(
	view: "form" | "summary",
	font: number,
	line: number,
): Promise<{ textareas: TextareaReading[]; inModal: boolean; modelLine: number }> {
	ensureTypographyCssVars();
	await instance.changeLanguage("en");
	setTypography({ fontScalePercent: font, lineHeightScalePercent: line });
	const { container, mounted } = mountHost();
	const question: AsyncQuestion = {
		id: "aq1",
		narratorId: "n-measure",
		toolCallId: "tc1",
		toolUseId: "toolu_aq1",
		questions: [ASK_QUESTION],
		status: "open",
		origin: "agent_async",
		answerMessageId: null,
		decidedBy: null,
		decidedAt: null,
		createdAt: "2026-11-06T00:00:00.000Z",
	};
	// The detail is already loaded: nothing is fetched.
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
	});
	queryClient.setQueryData(["settings"], { agent: { questionReflectionEnabled: false } });
	const userId = "question-reader";
	const generation = setToken("permission-textarea-fixture");
	confirmAuthUser(generation, userId);
	queryClient.setQueryData(
		asyncQuestionDetailKey(question.narratorId, question.id, userId, generation),
		{
			pages: [{ question, canAct: true, supplements: [] }],
			pageParams: [undefined],
		},
	);
	flushSync(() =>
		mounted.render(
			<I18nextProvider i18n={instance}>
				<MantineProvider theme={mantineTheme}>
					<QueryClientProvider client={queryClient}>
						<div style={{ width: 720 }} data-testid="form">
							{buildAsyncQuestionNode({
								question,
								summaryOnly: view === "summary",
							})}
						</div>
					</QueryClientProvider>
				</MantineProvider>
			</I18nextProvider>,
		),
	);
	for (let frame = 0; frame < 2; frame++) await nextFrame();
	if (view === "summary") {
		const tn = instance.getFixedT("en", "narrator");
		const details = [...container.querySelectorAll("button")].find(
			(b) => b.textContent === tn("asyncQuestionDetails"),
		);
		if (!details) throw new Error("no details button");
		flushSync(() => details.click());
	}
	for (let frame = 0; frame < 10; frame++) await nextFrame();
	const detail = document.querySelector("[data-question-detail]");
	if (!detail) throw new Error("no question detail");
	return {
		textareas: readTextareas(detail),
		inModal: detail.closest(".mantine-Modal-content") !== null,
		modelLine: typographyMetrics().line.xsBase,
	};
}

/** The tool card owns the only surface. Its title and body must not repeat the same prompt. */
function checkInlineQuestion(frame: HTMLElement, title: string) {
	const header = frame.parentElement!.querySelector<HTMLElement>("[data-nf-card-header]");
	const heading = [...frame.querySelectorAll<HTMLElement>('span[style*="white-space"]')].find(
		(node) => node.innerText.replace(/\s/g, "") === title.replace(/\s/g, ""),
	);
	if (!header || !heading) throw new Error("Missing full question title");
	if (
		frame.querySelector(".mantine-Alert-root, .mantine-Paper-root") ||
		header.innerText.includes(title)
	)
		throw new Error("Question adds a second card or repeats the tool summary");
	const bounds = frame.getBoundingClientRect();
	const rect = heading.getBoundingClientRect();
	if (Math.abs(rect.left - bounds.left) > 1 || Math.abs(rect.right - bounds.right) > 1)
		throw new Error("Question does not use the tool body width");
	const first = frame.querySelector<HTMLElement>("[data-question-context]") ?? heading;
	const gap = first.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
	if (gap !== 10) throw new Error(`Unexpected gap below tool header: ${gap}`);
}
/** The card and its neighbor are the same DOM nodes throughout the lookup. */
export async function projectedQuestion(
	width: number,
	lang: string,
	scale: number,
	count: number,
	line = 100,
	spacing = 0,
) {
	ensureTypographyCssVars();
	await instance.changeLanguage(lang);
	setTypography({
		fontScalePercent: scale,
		lineHeightScalePercent: line,
		letterSpacingPercent: spacing,
	});
	const { container, mounted } = mountHost();
	const userId = "question-reader";
	const generation = setToken("projected-questions");
	confirmAuthUser(generation, userId);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	const preview = "Local database file\n  projects.db";
	const questions = Array.from({ length: count }, (_, i) => ({
		id: `choice${i}`,
		header: `Database ${i + 1}`,
		description: "Which store should keep these records?",
		multiSelect: i === 1,
		options:
			i === 2
				? []
				: [
						{
							header: "SQLite",
							description: "Local file",
							...(count > 1 && i === 0 && { preview }),
						},
						{ header: "PostgreSQL", description: "Shared server" },
					],
	}));
	const projection = questions.map((q) => ({
		...q,
		options: q.options.map((o) => ({
			...o,
			description: [o.description, o.preview].filter(Boolean).join("\n"),
		})),
	}));
	const question: AsyncQuestion = {
		id: "async-form",
		toolCallId: "ledger-1",
		toolUseId: "tool-1",
		narratorId: "n1",
		status: "open",
		origin: "agent_async",
		context:
			count > 1
				? "Import the selected projects.\n".repeat(12).trim()
				: "Import the selected projects.",
		questions,
		decidedAt: null,
		decidedBy: null,
		answerMessageId: null,
		createdAt: "2026-01-01T00:00:00Z",
	};
	const saved = { choice0: "SQLite", choice1: "SQLite, PostgreSQL", choice2: "好了" };
	const summary = {
		...question,
		questions: questions.map(({ id, header }) => ({ id, header })),
		context: null,
	};
	const key = asyncQuestionDetailKey(question.narratorId, question.id, userId, generation);
	const request = Promise.withResolvers<void>();
	const original = api.getAsyncQuestionDetail;
	const originalAnswer = api.answerAsyncQuestion;
	let posts = 0;
	let answered = false;
	let offline = false;
	let noteSubmitted = "";
	api.answerAsyncQuestion = async (owner, id, payload) => {
		if (owner !== question.narratorId || id !== question.id || payload.answers.choice0 !== "SQLite")
			throw new Error("Wrong question or answer");
		posts++;
		noteSubmitted = payload.annotations?.choice0?.notes ?? "";
		if (offline) throw new Error("lost response");
		return { ok: false, question };
	};
	api.getAsyncQuestionDetail = async () => {
		await request.promise;
		if (offline) throw new Error("lookup not available");
		if (answered)
			return {
				question: { ...question, status: "answered", answers: saved },
				canAct: false,
				supplements: [],
			};
		return { question, canAct: true, supplements: [] };
	};
	const measured = measureToolCall(
		{
			toolName: "AskUserQuestion",
			toolUseId: question.toolUseId,
			category: "ask",
			status: "success",
			summary: questions[0].header,
			detail: {
				kind: "sections",
				sections: [
					{
						key: "output.results",
						body: { kind: "ask", questions: projection, context: question.context! },
					},
				],
			},
		},
		width,
		1,
		{ asyncQuestion: true },
	);
	const render = async (
		mode:
			| "fallback"
			| "loading"
			| "wrongIdentity"
			| "changed"
			| "open"
			| "awaited"
			| "revoked"
			| "detailClosed"
			| "readOnly"
			| "answered",
	) => {
		answered = mode === "answered";
		if (!["fallback", "loading", "readOnly", "answered"].includes(mode))
			client.setQueryData(key, {
				pages: [
					{
						question: {
							...question,
							awaited: mode === "awaited",
							...(mode === "wrongIdentity" && { toolCallId: "another-ledger" }),
							...(mode === "changed" && {
								questions: [{ id: "other", header: "Updated prompt", options: [] }],
							}),
							...(mode === "detailClosed" && { status: "answered", answers: saved }),
						},
						canAct: mode !== "revoked",
						supplements: [],
					},
				],
				pageParams: [undefined],
			});
		const slot =
			mode === "fallback"
				? null
				: buildAsyncQuestionNode({
						question: { ...summary, status: mode === "answered" ? "answered" : "open" },
						readOnly: mode === "readOnly",
					});
		flushSync(() =>
			mounted.render(
				<I18nextProvider i18n={instance}>
					<MantineProvider theme={mantineTheme}>
						<QueryClientProvider client={client}>
							<div className="nf-type-scope" style={{ width }}>
								<RenderToolCall measured={measured} permissionSlot={slot} />
								<div data-neighbor>Next message</div>
							</div>
						</QueryClientProvider>
					</MantineProvider>
				</I18nextProvider>,
			),
		);
		await nextFrame();
		await nextFrame();
		const frame = container.querySelector<HTMLElement>("[data-nf-question-frame]")!;
		const last = frame.lastElementChild as HTMLElement;
		checkInlineQuestion(frame, questions[0].header);
		if (mode === "answered") {
			for (let i = 0; i < 30 && !frame.querySelector("[data-question-answer]"); i++)
				await nextFrame();
		}
		const answers = [...frame.querySelectorAll<HTMLElement>("[data-question-answer]")].map(
			(node, index) => {
				const style = getComputedStyle(node);
				const title = measured.questionLayout!.questions[index].header;
				if (
					style.fontSize !== `${typographyMetrics().size.sm}px` ||
					node.clientHeight !== title.lineHeight ||
					node.scrollHeight > node.clientHeight + 1
				)
					throw new Error(
						`Answer in ${mode} does not follow the question typography or was clipped`,
					);
				return node.textContent;
			},
		);
		if (mode === "answered" || mode === "detailClosed") {
			const expected = questions.map((q) => saved[q.id as keyof typeof saved]);
			if (JSON.stringify(answers) !== JSON.stringify(expected))
				throw new Error(`${mode}: expected ${expected}, saw ${answers}`);
		} else if (answers.length) throw new Error(`${mode} showed a stale answer`);
		const text = frame.textContent?.replace(/\s/g, "") ?? "";
		const prompts = questions.every(
			(q) =>
				text.includes(q.header.replace(/\s/g, "")) &&
				text.includes(q.description.replace(/\s/g, "")),
		);
		const clipped = () =>
			[
				...frame.querySelectorAll<HTMLElement>(
					".mantine-Button-label,textarea,[data-question-waiting],span[style*=white-space]",
				),
			]
				.filter(
					(el) =>
						el.scrollWidth > el.clientWidth + 1 ||
						(!el.hasAttribute("data-question-context") && el.scrollHeight > el.clientHeight + 1),
				)
				.map((el) => el.textContent || (el as HTMLTextAreaElement).placeholder);
		const contextBox = frame.querySelector<HTMLElement>("[data-question-context]");
		if (
			count > 1 &&
			(!contextBox ||
				contextBox.tabIndex !== 0 ||
				contextBox.scrollHeight <= contextBox.clientHeight ||
				contextBox.clientHeight !== 6 * measured.questionLayout!.context!.lineHeight)
		)
			throw new Error(`Missing keyboard-scrollable context in ${mode}`);
		const hasWaiting = !!frame.querySelector("[data-question-waiting]");
		if (mode === "wrongIdentity" && !frame.querySelector('[role="alert"]'))
			throw new Error("Missing identity error");
		if (mode === "detailClosed" && !text.includes(instance.t("narrator:answered")))
			throw new Error("Stale status");
		if (count > 1 && !text.includes(preview.replace(/\s/g, ""))) throw new Error("Missing preview");
		if (mode === "changed" || mode === "readOnly") {
			flushSync(() => frame.querySelector<HTMLButtonElement>("button")!.click());
			await nextFrame();
			await nextFrame();
			const modal = document.querySelector<HTMLElement>(
				".mantine-Modal-content [data-question-detail]",
			);
			if (!modal || modal.querySelector("[data-question-projection]"))
				throw new Error("Missing full details");
			if (
				mode === "changed" &&
				(!modal.textContent?.includes("Updated prompt") ||
					readTextareas(modal)[0]?.minHeight !== 30)
			)
				throw new Error("Reused old layout in modal");
			if (mode === "readOnly" && modal.querySelector("textarea,input:not(:disabled)"))
				throw new Error("Read-only dialog allowed input");
			flushSync(() => document.querySelector<HTMLButtonElement>(".mantine-Modal-close")!.click());
			await nextFrame();
		}
		if (mode === "open" && count === 1) {
			const note = frame.querySelector<HTMLButtonElement>("[data-question-add-note]")!;
			const more = frame.querySelector<HTMLButtonElement>("[data-question-more]")!;
			const top = container.querySelector<HTMLElement>("[data-neighbor]")!.offsetTop;
			const field = () =>
				document.querySelector<HTMLTextAreaElement>("textarea[data-question-note]");
			flushSync(() => note.click());
			await nextFrame();
			const input = field();
			if (!input) throw new Error("Missing note input");
			const value = "Keep the previous import.\n".repeat(8);
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
				input,
				value,
			);
			flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
			await nextFrame();
			if (
				top !== container.querySelector<HTMLElement>("[data-neighbor]")!.offsetTop ||
				frame.scrollHeight !== frame.clientHeight
			)
				throw new Error("Adding a note resized the question");
			flushSync(() => note.click());
			await nextFrame();
			if (!note.title.includes(instance.t("narrator:inlineQuestion.editNote")))
				throw new Error("Note draft not reflected on button");
			flushSync(() => note.click());
			await nextFrame();
			if (field()?.value !== value) throw new Error("Note draft lost");
			flushSync(() => note.click());
			await nextFrame();
			flushSync(() => more.click());
			await nextFrame();
			for (const label of ["asyncQuestionDismiss", "asyncQuestionIgnore"] as const)
				if (
					![...document.querySelectorAll('[role="menuitem"]')].some(
						(el) => el.textContent === instance.t(`narrator:${label}`),
					)
				)
					throw new Error(`Missing ${label}`);
			flushSync(() => more.click());
			await nextFrame();
			flushSync(() => frame.querySelector<HTMLInputElement>('input[type="radio"]')!.click());
			const click = async (selector: string) => {
				const button = frame.querySelector<HTMLButtonElement>(selector);
				if (!button || button.disabled) throw new Error(`Inaccessible ${selector}`);
				flushSync(() => button.click());
				await nextFrame();
				await nextFrame();
			};
			const assertFeedback = (result: "unknown" | "failed") => {
				if (
					!frame.querySelector(`[data-question-result="${result}"]`) ||
					!frame.querySelector("input:checked") ||
					noteSubmitted !== value.trim()
				)
					throw new Error(`Lost draft or missing ${result} feedback`);
				if (clipped().length) throw new Error(`Clipped ${result}: ${clipped().join(", ")}`);
				if (
					frame.scrollHeight !== frame.clientHeight ||
					frame.scrollWidth !== frame.clientWidth ||
					top !== container.querySelector<HTMLElement>("[data-neighbor]")!.offsetTop
				)
					throw new Error(
						`Overflow on ${result} (${width}px, ${lang}, ${scale}%): ${frame.scrollWidth}×${frame.scrollHeight}, expected ${frame.clientWidth}×${frame.clientHeight}`,
					);
			};
			offline = true;
			await click("[data-question-submit]");
			assertFeedback("unknown");
			offline = false;
			await click('[data-question-result="unknown"] > button:last-child');
			assertFeedback("failed");
			if (posts !== 1) throw new Error("Check resent the answer");
			await click("[data-question-submit]");
			assertFeedback("failed");
			if (Number(posts) !== 2) throw new Error("Retry unavailable");
			flushSync(() => frame.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1].click());
			await nextFrame();
		}
		return {
			mode,
			prompts,
			hasWaiting,
			predicted: measured.questionLayout?.height,
			height: frame.clientHeight,
			next: container.querySelector<HTMLElement>("[data-neighbor]")!.offsetTop,
			gap: Math.round(frame.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom),
			overflow: frame.scrollHeight - frame.clientHeight,
			overflowX: frame.scrollWidth - frame.clientWidth,
			inputs: frame.querySelectorAll("input,textarea").length,
			options: [
				...frame.querySelectorAll<HTMLElement>(
					"[role=listitem],.mantine-Radio-label,.mantine-Checkbox-label",
				),
			].filter((el) => el.textContent?.replace(/\s/g, "").includes("PostgreSQL")).length,
			context: text.includes(question.context!.replace(/\s/g, "")),
			clipped: clipped(),
		};
	};
	try {
		const states = [await render("fallback"), await render("loading")];
		request.resolve();
		await nextFrame();
		for (const mode of [
			"wrongIdentity",
			"changed",
			"open",
			"awaited",
			"revoked",
			"detailClosed",
			"readOnly",
			"answered",
		] as const)
			states.push(await render(mode));
		return states;
	} finally {
		request.resolve();
		api.getAsyncQuestionDetail = original;
		api.answerAsyncQuestion = originalAnswer;
		mounted.unmount();
		root = null;
		client.clear();
		setTypography({ letterSpacingPercent: 0 });
	}
}

/** A phone-width, read-only free response: the event can be present before the
 * card mounts, or arrive via a private read when it is outside the window. */
export async function freeAnswerReceipt() {
	ensureTypographyCssVars();
	await instance.changeLanguage("zh-CN");
	setTypography({ fontScalePercent: 100, lineHeightScalePercent: 100, letterSpacingPercent: 0 });
	const { container, mounted } = mountHost();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const prompt = {
		id: "confirm",
		header: "重新准备副本",
		description: "准备完成后，请回复「好了」。",
		options: [],
	};
	const question: AsyncQuestion = {
		id: "q-free",
		narratorId: "session",
		toolCallId: "ledger",
		toolUseId: "ask",
		questions: [prompt],
		status: "answered",
		origin: "agent_async",
		answerMessageId: "response",
		decidedAt: null,
		decidedBy: null,
		createdAt: "2026-01-01T00:00:00Z",
	};
	const event = rowWithElements({ id: "response", role: "user", narratorId: question.narratorId }, [
		{
			type: "text",
			body: {
				kind: "asyncQuestionAnswers",
				questionId: question.id,
				answerMessageId: "response",
				outcome: "answered",
				items: [
					{
						questionId: prompt.id,
						header: `${prompt.header}\n${prompt.description}`,
						answer: "好了",
					},
				],
			},
		},
	]);
	const windowMessages = new Map([[event.id, event]]);
	const measured = measureToolCall(
		{
			toolName: "AskUserQuestion",
			toolUseId: question.toolUseId,
			summary: prompt.header,
			category: "ask",
			status: "success",
			detail: {
				kind: "sections",
				sections: [{ key: "output.results", body: { kind: "ask", questions: [prompt] } }],
			},
		},
		328,
		1,
		{ asyncQuestion: true },
	);
	const long = "已准备好。\n" + "继续核对这份副本。".repeat(40) + "最后一行";
	const original = api.getAsyncQuestionDetail;
	const pending = Promise.withResolvers<void>();
	let reads = 0;
	let wrong = false;
	api.getAsyncQuestionDetail = async (owner, id) => {
		reads++;
		if (owner !== question.narratorId || id !== question.id) throw new Error("Wrong receipt");
		await pending.promise;
		return {
			question: {
				...question,
				toolCallId: wrong ? "other" : question.toolCallId,
				answerMessageId: wrong ? "other-reply" : "long",
				answers: { confirm: wrong ? "WRONG ANSWER" : long },
			},
			canAct: false,
			supplements: [],
		};
	};
	const render = async (answerMessageId: string) => {
		const slot = buildAsyncQuestionNode({
			question: { ...question, answerMessageId },
			readOnly: true,
		});
		flushSync(() =>
			mounted.render(
				<I18nextProvider i18n={instance}>
					<MantineProvider theme={mantineTheme} forceColorScheme="dark">
						<QueryClientProvider client={client}>
							<QuestionMessagesContext value={windowMessages}>
								<div className="nf-type-scope" style={{ width: 328 }}>
									<RenderToolCall measured={measured} permissionSlot={slot} />
									<div data-neighbor>下一条消息</div>
								</div>
							</QuestionMessagesContext>
						</QueryClientProvider>
					</MantineProvider>
				</I18nextProvider>,
			),
		);
		await nextFrame();
		await nextFrame();
	};
	const frame = () => container.querySelector<HTMLElement>("[data-nf-question-frame]")!;
	const answer = () => frame().querySelector<HTMLElement>("[data-question-answer]");
	const next = () => container.querySelector<HTMLElement>("[data-neighbor]")!.offsetTop;
	try {
		await render("response");
		checkInlineQuestion(frame(), prompt.header);
		const start = next();
		const short = answer();
		if (
			!short ||
			short.textContent !== "好了" ||
			short.scrollWidth > short.clientWidth ||
			!short.clientWidth ||
			reads !== 0 ||
			frame().innerText.includes("自由回答")
		)
			throw new Error("Missing readable free answer from the loaded message");
		await render("long");
		if (answer() || !reads) throw new Error("Reused another receipt while loading");
		pending.resolve();
		for (let i = 0; i < 50 && !answer(); i++) await nextFrame();
		const preview = answer();
		if (
			!preview ||
			preview.textContent !== long ||
			preview.scrollWidth <= preview.clientWidth ||
			getComputedStyle(preview).textOverflow !== "ellipsis"
		)
			throw new Error("Long answer is not a single-line preview");
		if (
			frame().scrollHeight !== frame().clientHeight ||
			frame().scrollWidth !== frame().clientWidth ||
			next() !== start
		)
			throw new Error("Late answer changed the card");
		flushSync(() => frame().querySelector("button")!.click());
		const detail = () =>
			document.querySelector<HTMLElement>(".mantine-Modal-content [data-question-detail]");
		for (let i = 0; i < 50 && !detail(); i++) await nextFrame();
		if (!detail()?.textContent?.includes(long) || detail()?.querySelector("input,textarea"))
			throw new Error("Full read-only answer unavailable");
		flushSync(() => document.querySelector<HTMLButtonElement>(".mantine-Modal-close")!.click());
		wrong = true;
		await render("other-reply");
		if (answer() || frame().textContent?.includes("WRONG ANSWER"))
			throw new Error("Another ledger's answer leaked");
		return { short: short.textContent, reads, shift: next() - start };
	} finally {
		pending.resolve();
		api.getAsyncQuestionDetail = original;
		mounted.unmount();
		root = null;
		client.clear();
	}
}
/**
 * The zero-DOM copies of the cards (`RenderInlinePermission` with the plan editor open, and
 * `RenderAskUserQuestion`), at a typography with letter spacing: each stand-in textarea's text,
 * beside the live plain approval's textarea in the transcript at the same typography.
 */
export async function purePath(
	font: number,
	line: number,
	letterSpacing: number,
): Promise<{ standIns: TextareaReading[]; live: TextareaReading }> {
	ensureTypographyCssVars();
	await instance.changeLanguage("en");
	setTypography({
		fontScalePercent: font,
		lineHeightScalePercent: line,
		letterSpacingPercent: letterSpacing,
	});
	try {
		const { container, mounted } = mountHost();
		const permission = measureInlinePermission(
			{ isExitPlanMode: true, isEditingPlan: true, planEditRows: 8, feedbackRows: 1 },
			360,
		);
		const ask = measureAskUserQuestion(
			{
				questions: [
					{
						header: ASK_QUESTION.header,
						options: ASK_QUESTION.options,
						multiSelect: false,
						hasCustomInput: true,
					},
				],
			},
			360,
		);
		flushSync(() =>
			mounted.render(
				<MantineProvider theme={mantineTheme}>
					<div style={{ width: 360 }}>
						<RenderInlinePermission measured={permission} />
						<RenderAskUserQuestion measured={ask} />
					</div>
				</MantineProvider>,
			),
		);
		for (let frame = 0; frame < 2; frame++) await nextFrame();
		// The stand-ins are the only boxes with a textarea's padding (xs, and the plan editor's sm).
		const standIns = [
			...container.querySelectorAll<HTMLElement>(
				'div[style*="padding: 4.5px 8px"], div[style*="padding: 5.5px 12px"]',
			),
		].map((el): TextareaReading => {
			const style = getComputedStyle(el);
			return {
				painted: el.getBoundingClientRect().height,
				line: Number.parseFloat(style.lineHeight),
				fontSize: Number.parseFloat(style.fontSize),
				rows: 0,
				model: 0,
				minHeight: 0,
				letterSpacing: Number.parseFloat(style.letterSpacing) || 0,
			};
		});
		const card = await measure("inline", "en", 360, font, line, "transcript");
		const live = card.textareas[0];
		if (!live) throw new Error("no live textarea");
		return { standIns, live };
	} finally {
		setTypography({ letterSpacingPercent: 0 });
	}
}

/** The banner uses browser-only subscriptions. Exercise the actual scroll frame and
 * submit button, not just the textarea metrics or a mock of the form. */
export async function submitLongQuestion() {
	confirmAuthUser(setToken("long-question-fixture"), "question-reader");
	ensureTypographyCssVars();
	await instance.changeLanguage("en");
	setTypography({ fontScalePercent: 100, lineHeightScalePercent: 100 });
	const { container, mounted } = mountHost();
	const permission = permissionOf("ask");
	permission.inputJson = {
		questions: [{ ...ASK_QUESTION, description: "Long prompt. ".repeat(300) }],
	};
	const prediction = predictInlinePermission(permission, {
		innerWidth: 338,
		canDecide: true,
		questionReflect: false,
	});
	const measured = measureToolCall(
		{
			toolName: "AskUserQuestion",
			toolUseId: permission.toolUseId,
			status: "pending",
			category: "ask",
			summary: ASK_QUESTION.header,
			permissionForm: { prediction },
		},
		360,
		1,
		{ hasPendingPermission: true, opened: false },
	);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	queryClient.setQueryData(["settings"], { agent: { questionReflectionEnabled: false } });
	let submission = "";
	let attempts = 0;
	const node = buildPermissionNode(permission, {
		onQuestionSubmit: async (id, answers) => {
			submission = `${id}:${Object.values(answers).join()}`;
			return { ok: ++attempts === 2 };
		},
		onQuestionDeny: async () => ({ ok: true }),
	});
	flushSync(() =>
		mounted.render(
			<I18nextProvider i18n={instance}>
				<MantineProvider theme={mantineTheme}>
					<QueryClientProvider client={queryClient}>
						<div style={{ width: 360 }}>
							<RenderToolCall measured={measured} permissionSlot={node} />
							<div data-next-row />
						</div>
					</QueryClientProvider>
				</MantineProvider>
			</I18nextProvider>,
		),
	);
	await nextFrame();
	const frame = container.querySelector<HTMLElement>("[data-nf-permission-form]");
	const radio = frame?.querySelector<HTMLInputElement>('input[type="radio"]');
	const next = container.querySelector<HTMLElement>("[data-next-row]");
	if (!frame || !radio || !next) throw new Error("question not mounted");
	checkInlineQuestion(frame, ASK_QUESTION.header);
	const before = next.offsetTop;
	flushSync(() => radio.click());
	await nextFrame();
	const submit = [...frame.querySelectorAll("button")].find((button) =>
		button.textContent?.includes(instance.t("narrator:submitAnswer")),
	);
	if (!submit) throw new Error("missing submit");
	submit.scrollIntoView({ block: "nearest" });
	const rect = frame.getBoundingClientRect();
	const control = submit.getBoundingClientRect();
	const visible = control.top >= rect.top && control.bottom <= rect.bottom + 1;
	const scrolled = frame.scrollTop > 0;
	const overflow = frame.scrollHeight - frame.clientHeight;
	const gap = Math.abs(rect.bottom - frame.firstElementChild!.getBoundingClientRect().bottom);
	flushSync(() => submit.click());
	await nextFrame();
	if (
		!frame.querySelector('[data-question-result="failed"]') ||
		!radio.checked ||
		frame.scrollHeight !== frame.clientHeight ||
		next.offsetTop !== before
	)
		throw new Error("Failed submission changed blocking question or lost draft");
	flushSync(() => submit.click());
	await nextFrame();
	checkInlineQuestion(frame, ASK_QUESTION.header);
	if (
		!frame.querySelector('[data-question-result="success"]') ||
		frame.querySelector("textarea,input") ||
		!frame.textContent?.includes("PostgreSQL")
	)
		throw new Error("Missing read-only receipt");
	return {
		before,
		after: next.offsetTop,
		visible,
		scrolled,
		overflow,
		gap,
		receiptGap: Math.abs(
			frame.getBoundingClientRect().bottom -
				frame.firstElementChild!.getBoundingClientRect().bottom,
		),
		submission,
		height: frame.clientHeight,
		predicted: measured.permissionFormHeight,
	};
}

/** Mount the real low-LOD list. Only the API boundary and incoming WS frames are fixtures. */
export async function exactQuestions(via: "row" | "bar" | "copy") {
	const { narratorWSManager } = await import("../../../lib/narrator-ws-manager");
	const { ConfirmDialogProvider } = await import("../../common/ConfirmDialogProvider");
	const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
	const { container, mounted } = mountHost();
	const narratorId = `exact-private-${via}`;
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	const generation = setToken("question-list-fixture");
	confirmAuthUser(generation, "question-reader");
	queryClient.setQueryData(["settings"], { agent: { questionReflectionEnabled: false } });
	const question: AsyncQuestion = {
		id: "active",
		narratorId,
		toolCallId: "active-ledger",
		toolUseId: "repeated",
		status: "open",
		origin: "agent_async",
		createdAt: "2026-01-01T00:00:00.000Z",
		questions: [
			{
				...ASK_QUESTION,
				id: "choice",
				multiSelect: via === "row",
				options: [{ header: "SQLite" }, { header: "PostgreSQL" }],
			},
		],
		context: "Authoritative context",
		answerMessageId: null,
		decidedAt: null,
		decidedBy: null,
	};
	const visibleId = via === "copy" ? "edited-copy" : question.toolCallId;
	const item: HumanAttentionItem = {
		id: `question:${question.id}`,
		kind: "async_question",
		source: "question",
		requestId: question.id,
		narratorId,
		toolCallId: question.toolCallId,
		toolUseId: question.toolUseId,
		messageId: "m25",
		createdAt: question.createdAt,
		toolName: "AskUserQuestion",
		narratorTitle: "Review",
		parentNarratorId: null,
		rootNarratorId: null,
		blocking: false,
		canAct: true,
		summary: ASK_QUESTION.header,
	};
	function message(seq: number, ledger?: string) {
		const text = `Message ${seq}. ${"History and progress. ".repeat(9)}`;
		return rowWithElements(
			{
				id: `m${seq}`,
				narratorId,
				parentToolUseId: null,
				role: ledger ? "assistant" : "user",
				contentText: ledger ? "" : text,
				toolCalls: [],
				createdAt: question.createdAt,
				seq,
			},
			ledger
				? [
						{
							type: "tool_use",
							name: "AskUserQuestion",
							id: question.toolUseId,
							tcId: ledger,
							status: "success",
							inputJson:
								via === "row" && ledger === question.toolCallId
									? { _streamingChars: 40 }
									: { async: true, context: question.context, questions: question.questions },
							outputJson: { _text: "Submitted" },
						},
					]
				: [{ type: "text", text }],
		) as TreeMessage;
	}
	const messages = Array.from({ length: 24 }, (_, i) => message(i));
	messages.push(message(24, "old-ledger"), message(25, visibleId));
	const original = {
		page: narratorsApi.getPretextDocumentPage,
		manifest: narratorsApi.getPretextWindowManifest,
		location: narratorsApi.getMessageLocation,
		list: api.getAsyncQuestions,
		detail: api.getAsyncQuestionDetail,
		answer: api.answerAsyncQuestion,
		attention: api.getHumanAttention,
		attentionDetail: api.getHumanAttentionDetail,
	};
	const late = Promise.withResolvers<void>();
	const submissions: string[] = [];
	const lookups: string[] = [];
	let detailAsked = false;
	let published = false;
	let summaryCaughtUp = false;
	let current = question;
	api.getHumanAttention = async (params) => {
		if (params?.narratorId !== narratorId) throw new Error("Wrong inbox owner");
		return { items: published && current.status === "open" ? [item] : [], nextCursor: null };
	};
	api.getHumanAttentionDetail = async (id) => {
		if (id !== item.id) throw new Error("Wrong inbox item");
		return { item, question: current };
	};
	narratorsApi.getPretextWindowManifest = async () => null;
	narratorsApi.getMessageLocation = async (_id, messageId) => ({
		messageId,
		topLevelMessageId: messageId,
		seq: Number(messageId.slice(1)),
		messageVersion: 1,
	});
	narratorsApi.getPretextDocumentPage = async (_id, opts) => {
		const rows = messages.filter(
			(m) => opts?.afterSeq === undefined || (m.seq ?? 0) > opts.afterSeq,
		);
		return {
			messages: rows,
			minSeq: rows[0]?.seq ?? null,
			maxSeq: rows.at(-1)?.seq ?? null,
			hasNext: false,
			hasPrev: false,
			messageVersion: 1,
		};
	};
	api.getAsyncQuestions = async (owner, params) => {
		if (owner !== narratorId || !params?.toolCallIds?.length) throw new Error("Unscoped read");
		lookups.push(...params.toolCallIds);
		// A delayed replica can still report open, or no summary at all, after the POST succeeded.
		if (submissions.length && !summaryCaughtUp)
			return {
				items:
					via === "row" && params.toolCallIds.includes(question.toolCallId)
						? [{ ...question, canAct: true, questions: [], context: null }]
						: [],
				openCount: 0,
				nextCursor: null,
			};
		return {
			items: params.toolCallIds.includes(visibleId)
				? [
						{
							...current,
							...(via === "copy" && { visibleToolCallId: visibleId }),
							canAct: true,
							questions: [],
							answers: null,
							context: null,
						},
					]
				: [],
			openCount: 1,
			nextCursor: "do-not-follow",
		};
	};
	api.getAsyncQuestionDetail = async (owner, id) => {
		if (owner !== narratorId || id !== question.id) throw new Error("Wrong identity");
		detailAsked = true;
		await late.promise;
		return { question: current, supplements: [], canAct: true };
	};
	api.answerAsyncQuestion = async (owner, id, { answers }) => {
		if (owner !== narratorId || id !== question.id) throw new Error("Wrong decision");
		submissions.push(...Object.keys(answers));
		current = { ...question, status: "answered", answers, answerMessageId: "reply-active" };
		return { ok: true, question: current };
	};
	const list = createRef<MessageListHandle>();
	const composer = createRef<HTMLInputElement>();
	const waitFor = async (fn: () => unknown, name: string) => {
		for (let i = 0; i < 95; i++) {
			if (fn()) return;
			await nextFrame();
		}
		throw new Error(
			`${name} not observed: ${lookups.join(",")} ${container.innerText.slice(-380)} ${container.querySelectorAll("[data-nf-row-key]").length} rows`,
		);
	};
	const jump = async (seq: number, toolCallId?: string) =>
		list.current?.scrollToMessageTarget({
			domIds: [],
			targetIds: [`m${seq}`],
			highlightId: `m${seq}`,
			toolCallId,
		});
	try {
		flushSync(() =>
			mounted.render(
				<I18nextProvider i18n={instance}>
					<MantineProvider theme={mantineTheme}>
						<QueryClientProvider client={queryClient}>
							<RouterContextProvider router={router}>
								<RenderLodCtx value={{ lod: 1, interactive: true }}>
									<ConfirmDialogProvider>
										<div style={{ display: "flex" }}>
											<main
												data-narrator-panel={narratorId}
												style={{
													height: 580,
													width: 380,
													display: "flex",
													flexDirection: "column",
												}}
											>
												<div style={{ flex: 1, minHeight: 0 }}>
													<PretextExactMessageList
														ref={list}
														narratorId={narratorId}
														permCb={{
															asyncQuestionsEnabled: true,
															pendingPermissions: [],
															pendingPermission: null,
															onPermissionDecision: () => {},
															onQuestionSubmit: async () => ({ ok: true }),
															onQuestionReflect: async () => ({ ok: true }),
															onQuestionDeny: async () => ({ ok: true }),
														}}
													/>
												</div>
												<SessionQuestionInbox
													narratorId={narratorId}
													mobile={false}
													onLocate={(messageId, toolCallId) =>
														void jump(Number(messageId.slice(1)), toolCallId)
													}
												/>
												<input ref={composer} />
											</main>
											{via === "row" && (
												<aside style={{ height: 580, width: 480 }}>
													<SessionAttentionPanel narratorId={narratorId} />
												</aside>
											)}
										</div>
									</ConfirmDialogProvider>
								</RenderLodCtx>
							</RouterContextProvider>
						</QueryClientProvider>
					</MantineProvider>
				</I18nextProvider>,
			),
		);
		await waitFor(() => detailAsked, "late detail request");
		const viewport = container.querySelector<HTMLElement>("[data-pretext-exact-message-list]")!;
		const open = () => viewport.querySelector<HTMLElement>("[data-question-detail=active]");
		const choice = () =>
			open()?.querySelector<HTMLInputElement>("input[type=radio],input[type=checkbox]");
		const savedSelection = () => {
			const options = document.querySelectorAll<HTMLInputElement>(
				".mantine-Modal-content [data-question-detail=active] input:is([type=checkbox],[type=radio])",
			);
			// All three submission paths pick SQLite, the first option, and not PostgreSQL.
			return (
				options.length === 2 &&
				options[0].checked &&
				!options[1].checked &&
				Array.from(options).every((option) => option.disabled)
			);
		};
		const questionFrames = () => [
			...viewport.querySelectorAll<HTMLElement>("[data-nf-question-frame]"),
		];
		const initialHeight = questionFrames().at(-1)!.clientHeight;
		late.resolve();
		await waitFor(choice, "visible answer");
		if (
			viewport.querySelectorAll("[data-question-detail]").length !== 1 ||
			!open()?.textContent?.includes("Authoritative context")
		)
			throw new Error("Wrong detail");
		const openHeight = open()!.closest<HTMLElement>("[data-nf-question-frame]")!.clientHeight;
		if (initialHeight !== openHeight)
			throw new Error(`late detail resized the row: ${initialHeight} → ${openHeight}`);
		if (via === "copy") {
			flushSync(() => choice()!.click());
			await waitFor(
				() =>
					open()?.querySelector<HTMLButtonElement>("[data-question-submit]")?.disabled === false,
				"submit enabled",
			);
			flushSync(() => open()!.querySelector<HTMLButtonElement>("[data-question-submit]")!.click());
			await waitFor(
				() => viewport.querySelector("[data-question-receipt=answered]"),
				"copy receipt",
			);
			const frame = viewport
				.querySelector<HTMLElement>("[data-question-receipt=answered]")!
				.closest<HTMLElement>("[data-nf-question-frame]")!;
			await waitFor(
				() => frame.querySelector("[data-question-answer]")?.textContent === "SQLite",
				"copy answer preview",
			);
			if (
				frame.clientHeight >= openHeight ||
				frame.scrollHeight > frame.clientHeight ||
				frame.querySelector("input,textarea")
			)
				throw new Error("Wrong copy footprint");
			flushSync(() => frame.querySelector("button")!.click());
			await waitFor(savedSelection, "saved SQLite selection on the edited copy");
			return { answers: submissions, copy: true, openHeight, closedHeight: frame.clientHeight };
		}
		if (via === "bar") {
			const frame = open()!.closest<HTMLElement>("[data-nf-question-frame]")!;
			const used = open()!.getBoundingClientRect().height;
			if (Math.abs(used - openHeight) > 1 || frame.scrollHeight > openHeight + 1)
				throw new Error(`async form used ${used} in ${openHeight}, scroll ${frame.scrollHeight}`);
			// Simulate another client closing the question, then a fresh open snapshot.
			// Neither lookup represents this reader's intent to collapse the form.
			const refresh = () =>
				queryClient.invalidateQueries({
					queryKey: [...asyncQuestionsQueryKey(narratorId), "inline"],
				});
			const total = viewport.scrollHeight;
			for (const status of ["answered", "dismissed", "withdrawn"] as const) {
				current = {
					...question,
					status,
					...(status === "answered" && {
						answers: { choice: "好了" },
						answerMessageId: "reply-remote",
					}),
				};
				await refresh();
				await waitFor(() => viewport.querySelector(`[data-question-receipt=${status}]`), status);
				await nextFrame();
				const closed = questionFrames().at(-1)!;
				if (status === "answered")
					await waitFor(
						() => closed.querySelector("[data-question-answer]")?.textContent === "好了",
						"remote free text under original prompt",
					);
				else if (closed.querySelector("[data-question-answer]"))
					throw new Error("Unanswered question has an answer");
				if (
					!closed.textContent?.includes("PostgreSQL") ||
					closed.querySelector("textarea, input") ||
					closed.scrollHeight > closed.clientHeight + 1
				)
					throw new Error("remote receipt lost its prompt or retained an editor");
				if (closed.clientHeight !== openHeight || viewport.scrollHeight !== total)
					throw new Error(`passive ${status} shifted the transcript`);
			}
			current = question;
			await refresh();
			await waitFor(choice, "restored question");
		}
		if (via === "row") {
			const header = open()!
				.closest("[data-nf-row-key]")
				?.querySelector<HTMLElement>("[data-nf-card-header]");
			if (!header) throw new Error("No header");
			flushSync(() => header.click());
			await waitFor(() => !open(), "manual fold");
		}
		if (!(await jump(4))) throw new Error("Could not visit history");
		await waitFor(
			() => !viewport.querySelector("[data-nf-question-frame]"),
			"virtualized question",
		);
		const virtualized = !open();
		composer.current!.focus({ preventScroll: true });
		const before = viewport.scrollTop;
		const heightBefore = viewport.scrollHeight;
		for (let i = 26; i < 56; i++) {
			const m = message(i, i === 26 ? "new-ledger" : undefined);
			messages.push(m);
			(narratorWSManager as unknown as { _dispatch: (event: unknown) => void })._dispatch({
				type: "message",
				narratorId,
				message: m,
			});
		}
		published = true;
		await queryClient.invalidateQueries({ queryKey: humanAttentionQueryKey });
		const bar = () => container.querySelector<HTMLElement>("[data-session-questions]");
		const option = () => bar()?.querySelector<HTMLElement>("[data-question-option]");
		await waitFor(
			() => viewport.scrollHeight > heightBefore + 600 && option(),
			"live history and bar",
		);
		await nextFrame();
		const retainedFocus = document.activeElement === composer.current;
		const anchorDelta = Math.abs(viewport.scrollTop - before);
		const foreign = await jump(24, question.toolCallId);
		if (via === "bar") {
			list.current!.scrollToBottom(true);
			await waitFor(
				() => viewport.scrollHeight - viewport.scrollTop < viewport.clientHeight + 2 && !open(),
				"offscreen original",
			);
			flushSync(() => option()!.click());
			await waitFor(() => submissions.length && !bar(), "bar decision and dismissal");
		}
		let revealed = via === "bar" ? await jump(25, question.toolCallId) : false;
		if (via === "row") {
			const more = bar()?.querySelector<HTMLButtonElement>(
				`[aria-label="${instance.t("narrator:attentionBar.more")}"]`,
			);
			if (!more) throw new Error("Missing bar menu");
			flushSync(() => more.click());
			const originalAction = () =>
				[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) =>
					node.textContent?.includes(instance.t("narrator:attentionBar.original")),
				);
			await waitFor(originalAction, "original action");
			flushSync(() => originalAction()!.click());
			await waitFor(choice, "remounted question");
			const originalRow = open()!.closest<HTMLElement>("[data-nf-row-key]")!;
			await waitFor(() => originalRow.getAnimations().length > 0, "highlight on original tool");
			revealed =
				originalRow.getBoundingClientRect().top < viewport.getBoundingClientRect().bottom &&
				originalRow.getBoundingClientRect().bottom > viewport.getBoundingClientRect().top;
			flushSync(() => choice()!.click());
			await waitFor(
				() =>
					bar()?.querySelector("input:checked") &&
					container.querySelector("[data-session-attention-panel] input:checked"),
				"shared bar and panel selection",
			);
			const submit = [...open()!.querySelectorAll("button")].find((b) =>
				b.textContent?.includes(instance.t("narrator:submitAnswer")),
			);
			if (!submit) throw new Error("No submit");
			flushSync(() => submit.click());
			await waitFor(() => submissions.length, "decision");
		}
		const receipt = () => viewport.querySelector<HTMLElement>("[data-question-receipt]");
		await waitFor(
			() =>
				receipt() &&
				receipt()!.closest<HTMLElement>("[data-nf-question-frame]")!.clientHeight < openHeight,
			"compact receipt",
		);
		const compactFrame = receipt()!.closest<HTMLElement>("[data-nf-question-frame]")!;
		const closedHeight = compactFrame.clientHeight;
		await waitFor(
			() => compactFrame.querySelector("[data-question-answer]")?.textContent === "SQLite",
			"answer visible before opening receipt detail",
		);
		if (
			compactFrame.scrollHeight !== closedHeight ||
			compactFrame.scrollWidth !== compactFrame.clientWidth ||
			compactFrame.querySelector("input,textarea")
		)
			throw new Error("Stale lookup reopened or clipped acknowledged question");
		// Once the summary catches up, keep the same receipt and the exact detail action.
		summaryCaughtUp = true;
		await queryClient.invalidateQueries({
			queryKey: [...asyncQuestionsQueryKey(narratorId), "inline"],
		});
		await nextFrame();
		if (
			receipt()?.closest("[data-nf-question-frame]") !== compactFrame ||
			compactFrame.clientHeight !== closedHeight
		)
			throw new Error("Refreshing a submitted question moved its receipt");
		flushSync(() => receipt()!.querySelector("button")!.click());
		await waitFor(savedSelection, "saved SQLite selection on the original receipt");
		const readonly = !document.querySelector(
			".mantine-Modal-content textarea,.mantine-Modal-content input:not(:disabled)",
		);
		return {
			answers: submissions,
			revealed,
			foreign,
			virtualized,
			retainedFocus,
			anchorDelta,
			openHeight,
			closedHeight,
			receipt: receipt()?.dataset.questionReceipt,
			readonly,
		};
	} finally {
		late.resolve();
		mounted.unmount();
		root = null;
		queryClient.clear();
		narratorsApi.getPretextDocumentPage = original.page;
		narratorsApi.getPretextWindowManifest = original.manifest;
		narratorsApi.getMessageLocation = original.location;
		api.getAsyncQuestions = original.list;
		api.getAsyncQuestionDetail = original.detail;
		api.answerAsyncQuestion = original.answer;
		api.getHumanAttention = original.attention;
		api.getHumanAttentionDetail = original.attentionDetail;
	}
}

// The one-line delegation keeps an approval entry, not an embedded form.
export async function approveDelegation() {
	ensureTypographyCssVars();
	await instance.changeLanguage("en");
	setTypography({ fontScalePercent: 100, lineHeightScalePercent: 120 });
	const { container, mounted } = mountHost();
	const permission = {
		...permissionOf("inline"),
		toolName: "Agent",
		inputJson: { task: "Review" },
	};
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(["settings"], { agent: { questionReflectionEnabled: false } });
	const data = {
		agentType: "explore",
		description: "Review a very long task ".repeat(20),
		toolUseId: permission.toolUseId,
	};
	const decisions: string[] = [];
	const node = buildPermissionNode(permission, {
		onPermissionDecision: async (id, decision, feedback) => {
			decisions.push(`${id}:${decision}:${feedback ?? ""}`);
			return { ok: true };
		},
	});
	function paint(pending: boolean) {
		const measured = measureSubagentCard(data, 288, 1, { hasPendingPermission: pending });
		flushSync(() =>
			mounted.render(
				<I18nextProvider i18n={instance}>
					<MantineProvider theme={mantineTheme}>
						<QueryClientProvider client={queryClient}>
							<div style={{ width: 288 }}>
								<RenderSubagent
									{...data}
									measured={measured}
									permissionSlot={pending ? node : undefined}
								/>
								<div data-next-row />
							</div>
						</QueryClientProvider>
					</MantineProvider>
				</I18nextProvider>,
			),
		);
		const frame = container.querySelector<HTMLElement>("[data-vlist-subagent-viewport]")!;
		if (frame.scrollWidth !== frame.clientWidth || frame.scrollHeight !== frame.clientHeight)
			throw Error("delegation overflows");
		return container.querySelector<HTMLElement>("[data-next-row]")!.getBoundingClientRect().top;
	}
	const before = paint(false);
	const pending = paint(true);
	const button = container.querySelector<HTMLButtonElement>("[data-subagent-approval]");
	if (!button || button.disabled) throw Error("approval entry not available");
	flushSync(() => button.click());
	for (
		let frame = 0;
		frame < 12 && !document.querySelector("[data-vlist-subagent-permission] textarea");
		frame++
	)
		await nextFrame();
	const dialog = document.querySelector<HTMLElement>("[data-vlist-subagent-permission]");
	const feedback = dialog?.querySelector("textarea");
	if (!dialog || !feedback) throw Error("Agent approval form missing");
	const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
	flushSync(() => {
		setValue.call(feedback, "Please check the task");
		feedback.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const during = paint(true);
	const deny = [...dialog.querySelectorAll("button")].find((b) =>
		b.textContent?.includes(instance.t("common:deny")),
	);
	if (!deny || deny.disabled) throw Error("Deny button missing");
	flushSync(() => deny.click());
	const after = paint(false);
	await nextFrame();
	return {
		before,
		pending,
		during,
		after,
		decisions,
		closed: !document.querySelector("[data-vlist-subagent-permission]"),
	};
}

const keyboardDecisions: string[] = [];

/** A plain request, then an Agent's, under the panel's own keyboard navigation. */
function KeyboardApprovals({ panel }: { panel?: string }) {
	const prefix = panel ? `${panel}:` : "";
	const [pending, setPending] = useState<PendingPermission[]>(() => [
		{ ...permissionOf("inline"), id: `${prefix}req-inline` },
		{
			...permissionOf("inline"),
			id: `${prefix}req-agent`,
			toolUseId: "toolu_agent",
			toolName: "Agent",
			inputJson: { task: "Review" },
		},
	]);
	const panelRootRef = useRef<HTMLDivElement>(null);
	const composer = useRef<HTMLTextAreaElement>(null);
	const composerRef = useRef({
		ownsTextarea: (el: unknown) => el === composer.current,
		isTextEmpty: () => !composer.current?.value,
	});
	const { permEnterHintCtxValue } = usePermissionFocusNav({
		pendingPermissionId: pending[0]?.id ?? null,
		pendingPermissionToolName: pending[0]?.toolName,
		composerSendable: false,
		panelRootRef,
		composerRef,
	});
	const nodeOf = (id: string) => {
		const permission = pending.find((entry) => entry.id === prefix + id);
		return permission
			? buildPermissionNode(permission, {
					onPermissionDecision: async (requestId, decision) => {
						keyboardDecisions.push(`${requestId}:${decision}`);
						setPending((rest) => rest.filter((entry) => entry.id !== requestId));
						return { ok: true };
					},
				})
			: undefined;
	};
	const agent = nodeOf("req-agent");
	const data = { agentType: "explore", description: "Review", toolUseId: "toolu_agent" };
	return (
		<PermEnterHintCtx.Provider value={permEnterHintCtxValue}>
			<div ref={panelRootRef} data-narrator-panel={panel ?? ""} style={{ width: 288 }}>
				{panel && (
					<VListRowInteraction blockId={panel} messageId={panel} blockIndex={0} actions={{}}>
						Message
					</VListRowInteraction>
				)}
				{nodeOf("req-inline")}
				<RenderSubagent
					{...data}
					measured={measureSubagentCard(data, 288, 1, { hasPendingPermission: !!agent })}
					permissionSlot={agent}
				/>
				{panel && (
					<textarea
						ref={composer}
						data-composer
						onKeyDown={(e) => {
							if (e.key === "Enter") e.preventDefault();
						}}
					/>
				)}
			</div>
		</PermEnterHintCtx.Provider>
	);
}

export async function mountKeyboardApprovals(split = false) {
	ensureTypographyCssVars();
	await instance.changeLanguage("en");
	setTypography({ fontScalePercent: 100, lineHeightScalePercent: 120 });
	const { mounted } = mountHost();
	keyboardDecisions.length = 0;
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(["settings"], { agent: { questionReflectionEnabled: false } });
	flushSync(() =>
		mounted.render(
			<I18nextProvider i18n={instance}>
				<MantineProvider theme={mantineTheme}>
					<QueryClientProvider client={queryClient}>
						{split ? (
							<>
								<KeyboardApprovals panel="a" />
								<KeyboardApprovals panel="b" />
							</>
						) : (
							<KeyboardApprovals />
						)}
					</QueryClientProvider>
				</MantineProvider>
			</I18nextProvider>,
		),
	);
	await nextFrame();
}

export function keyboardApprovals() {
	const form = document.querySelector("[data-vlist-subagent-permission]");
	return {
		decisions: [...keyboardDecisions],
		/** The Agent's form is open and has the focus. */
		open: !!form?.contains(document.activeElement),
		mounted: !!form,
	};
}

/** The measure host, with a fresh root (the previous one unmounted). */
function mountHost(): { container: HTMLElement; mounted: Root } {
	let container = document.getElementById("measure-host");
	if (!container) {
		container = document.createElement("div");
		container.id = "measure-host";
		document.body.appendChild(container);
	}
	root?.unmount();
	// Even a synchronous Ask needs a confirmed principal for its shared draft.
	confirmAuthUser(setToken("permission-textarea-fixture"), "question-reader");
	const mounted = createRoot(container);
	root = mounted;
	return { container, mounted };
}
