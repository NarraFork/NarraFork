import { afterAll, expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { buildTopLevelStreamingChunksMsg } from "../narrator-message-helpers";
import type { NarratorMsg } from "../narrator-panel-types";
import { withCommittedToolFrames } from "./committed-tool-frame";
import type { MeasuredToolCall } from "./measure/measure-tool-call";
import type { MeasuredCollapsibleTrace } from "./measure/measure-tool-run";
import { installCanvasStub } from "./measure/test-canvas-stub";
import {
	buildPretextDocumentLayout,
	type BuildPretextDocumentLayoutOptions,
} from "./pretext-document-layout";
import { measureElementCached } from "./registry";
import { RenderToolCall } from "./render/RenderToolCall";
import { applyStreamingToolCompleted, type StreamingToolStore } from "./streaming-tool-chunks";
import { toolCompletedPatch } from "./vlist-live-events";

const dispose = installCanvasStub();
afterAll(dispose);

const input = { action: "request", size: "lg", title: "private title", source: "private markup" };
const receipt = "Request receipt (not an answer): internal-use-only";
const metadata = { genUiRequest: { version: 1, requestId: "request1" } };
const form = {
	type: "tool_use",
	id: "form",
	tcId: "visible-row",
	name: "GenUI",
	input,
	outputJson: { _text: receipt, _metadata: metadata },
	status: "success",
};
const options: BuildPretextDocumentLayoutOptions = {
	layoutRevision: "gen-ui",
	documentRevision: "same-window",
	contentWidth: 600,
	widthBucket: 600,
	lod: 4,
	compactAuxiliaryContent: true,
	resolveToolSummary: () => "GenUI",
	labels: { genUiRequest: "交互表单", genUiFailed: "生成失败" },
};

function message(...blocks: Record<string, unknown>[]): NarratorMsg {
	return rowWithElements(
		{
			id: "m",
			seq: 1,
			role: "assistant",
			narratorId: "n",
			toolCalls: [],
			createdAt: "2026-01-01T00:00:00Z",
		},
		blocks,
	) as unknown as NarratorMsg;
}

function layout(msg: NarratorMsg, overrides: Partial<BuildPretextDocumentLayoutOptions> = {}) {
	const { items, index } = buildPretextDocumentLayout([msg], { ...options, ...overrides });
	const row = items.find((item) => item.spec.key === "tool-form");
	if (!row || row.spec.kind !== "tool-call") throw new Error("GenUI missing from top-level cards");
	const card = row.measured as MeasuredToolCall;
	expect(index.itemByKey(row.spec.key)?.item.height).toBe(card.height);
	return { row, card, body: card.detail?.sections[0]?.measuredBody, items };
}

test("canvas decisions reserve only a compact link, never an inline questionnaire", () => {
	const { body } = layout(
		message({
			...form,
			input: {
				action: "request",
				canvas: "nf-canvas://open?narratorId=n&toolUseId=show&toolCallId=row",
			},
		}),
	);
	expect(body?.height).toBe(88);
});

test.each([1, 2, 3, 4, 5] as const)(
	"L%s: consecutive history requests remain independent and foldable",
	(lod) => {
		const neighbour = {
			type: "tool_use",
			name: "Read",
			status: "success",
			input: { file_path: "/a" },
		};
		const msg = message(
			{ ...neighbour, id: "before" },
			form,
			{
				...form,
				id: "second",
				tcId: "other",
				outputJson: { _metadata: { genUiRequest: { version: 1, requestId: "request2" } } },
			},
			{ ...neighbour, id: "after" },
		);
		for (const compactAuxiliaryContent of [true, false]) {
			const prefs = { lod, compactAuxiliaryContent, recentMessageIds: new Set<string>() };
			const open = layout(msg, prefs);
			const ordinary = lod <= 2 ? "activity-trace" : "tool-call";
			expect(open.items.map(({ spec }) => spec.kind)).toEqual([
				ordinary,
				"tool-call",
				"tool-call",
				ordinary,
			]);
			expect(open.row.spec.opts?.collapsesByLod).toBe(false);
			expect(open.card.summary).toBe("交互表单");
			expect(open.body?.height).toBe(580);
			expect(open.body?.model).toMatchObject({
				kind: "gen-ui",
				requestId: "request1",
				toolCallId: "visible-row",
				stateKey: "form",
			});
			expect(JSON.stringify(open.card)).not.toMatch(/private|internal-use-only/);
			const folded = layout(msg, {
				...prefs,
				isExpanded: (key) => (key === "tool-form" ? false : undefined),
			});
			expect(folded.card.height).toBe(open.card.collapsedHeight);
			expect(folded.card.detail).toBeNull();
			expect(folded.items[2].measured.height).toBe(open.items[2].measured.height);
			expect(layout(msg, { ...prefs, isExpanded: () => true }).card.height).toBe(open.card.height);
		}
	},
);

test("both live completions hand off to the same authorized row and reject stale cached row ids", () => {
	const store: StreamingToolStore = new Map([
		[
			"form",
			{
				toolName: "GenUI",
				toolUseId: "form",
				toolCallId: form.tcId,
				inputCharsTotal: 10,
				_started: true,
				_input: input,
				_status: "running",
			},
		],
	]);
	function stream() {
		const msg = buildTopLevelStreamingChunksMsg([...store.values()], "n", null);
		if (!msg) throw new Error("missing streamed request");
		return layout(msg);
	}
	expect(stream().body).toBeUndefined();
	const event = {
		toolUseId: "form",
		toolCallId: form.tcId,
		status: "success",
		metadata,
		output: receipt,
	};
	expect(applyStreamingToolCompleted(store, event)).toBe(true);
	const completed = stream();
	expect(completed.body?.height).toBe(580);
	const running = message({
		...form,
		status: "running",
		outputJson: undefined,
		input: { _streamingChars: 20, _streamingFields: input },
	});
	const patch = toolCompletedPatch(event)([running]);
	expect(patch.changed).toBe(true);
	expect(layout(patch.messages[0]).body?.model).toEqual(completed.body?.model);
	expect(layout(patch.messages[0], { isExpanded: () => false }).card.effectiveOpened).toBe(false);
	expect(layout(message(form)).body?.model).toEqual(completed.body?.model);
	expect(layout(message({ ...form, tcId: "copy" })).body?.model).toMatchObject({
		toolCallId: "copy",
	});
});

test("omitted request source reserves no disclosure and cannot pin a completed form's old height", () => {
	const msg = message({
		...form,
		input: { ...input, source: { _truncated: true, preview: "", fullLength: 12000 } },
	});
	const open = layout(msg);
	expect(open.card.detail?.disclosureTop).toBeUndefined();
	const closed = layout(msg, {
		closedGenUiRequests: new Set(["request1"]),
		measure: withCommittedToolFrames(measureElementCached, () => open.row),
	});
	expect(closed.body?.height).toBe(88);
	expect(open.card.height - closed.card.height).toBe(580 - 88);
	expect(
		layout(msg, { measure: withCommittedToolFrames(measureElementCached, () => closed.row) }).card
			.height,
	).toBe(open.card.height);
});

test("the failed header stays marked without exposing usage; expanding recovers the original diagnostic", () => {
	const usage = "Use {action:'request',title,context,size,source} internal-use-only";
	for (const lod of [3, 4, 5] as const) {
		for (const input of [
			{},
			{ action: "request" },
			{ action: "render", source: "private markup" },
			{ action: "render", wait: true },
		]) {
			const msg = message({ ...form, input, status: "fail", outputJson: usage });
			const { card, row } = layout(msg, { lod });
			expect(card.status).toBe("fail");
			expect(card.height).toBe(card.collapsedHeight);
			const html = renderToStaticMarkup(
				<MantineProvider env="test">
					<RenderToolCall measured={card} onToggle={() => {}} />
				</MantineProvider>,
			);
			const header = parseHTML(html).document.querySelector("[data-nf-card-header]");
			expect(header?.getAttribute("aria-expanded")).toBe("false");
			expect(header?.textContent).toContain("生成失败");
			expect(header?.textContent?.match(/Canvas/g)).toHaveLength(1);
			expect(header?.textContent).not.toContain("GenUI");
			expect(html).not.toMatch(/internal-use-only|private markup/);
			const clicked = row.spec.opts?.collapsesByLod
				? { isLodUserOverride: () => true }
				: { isExpanded: () => true };
			expect(layout(msg, { lod, ...clicked }).body?.model).toMatchObject({
				kind: "capped",
				text: usage,
			});
		}
	}
});

test("low-LOD failures keep an addressable status row and their diagnostic on drill-down", () => {
	const usage = "Use request parameters here";
	const msg = message(
		{ ...form, status: "fail", outputJson: usage },
		{ ...form, id: "next", tcId: "next-row" },
	);
	for (const lod of [1, 2] as const) {
		const trace = (open: boolean) => {
			const result = buildPretextDocumentLayout([msg], {
				...options,
				lod,
				isRowExpanded: (_, key) => open && key === "tool-form",
			});
			expect(result.items.map(({ spec }) => spec.kind)).toEqual(["activity-trace", "tool-call"]);
			expect(result.items[1].measured.height).toBeGreaterThan(580);
			return result.items[0];
		};
		const closed = trace(false);
		expect(closed.spec.data).toMatchObject({
			failureCount: 1,
			items: [{ toolName: "GenUI", title: "Canvas · 生成失败", status: "fail" }],
		});
		expect(JSON.stringify(closed.measured)).not.toContain(usage);
		const card = (trace(true).measured as MeasuredCollapsibleTrace).rows[0]
			.cardMeasured as MeasuredToolCall;
		expect(card.detail?.sections[0].measuredBody.model).toMatchObject({ text: usage });
	}
});

test("a missing or invalid receipt, a missing row and technical responses never open as UI", () => {
	expect(layout(message({ ...form, status: "running" })).body).toBeUndefined();
	for (const block of [
		{ ...form, outputJson: receipt },
		{ ...form, tcId: undefined },
		{
			...form,
			outputJson: {
				_text: receipt,
				_metadata: { genUiRequest: { version: 1, requestId: "../invalid" } },
			},
		},
		{ ...form, input: { action: "kit_status" }, outputJson: receipt },
	]) {
		const msg = message(block);
		expect(layout(msg, { lod: 5 }).card.detail).toBeNull();
		expect(layout(msg, { lod: 5, isExpanded: () => true }).body?.model.kind).not.toBe("gen-ui");
	}
});
