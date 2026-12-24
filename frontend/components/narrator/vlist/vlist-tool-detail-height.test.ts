import { afterAll, describe, expect, it } from "bun:test";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { applyPlanTreeAction, DEFAULT_PLAN_TREE_VIEW } from "@shared/outline-plan-tree";
import type { VListItem } from "@shared/pretext-layout/layout-pipeline";
import type { NarratorMsg } from "../narrator-panel-types";
import { withCommittedToolFrames } from "./committed-tool-frame";
import type { MeasuredCommunicationBubble } from "./measure/measure-communication-bubble";
import type { MeasuredSubagent } from "./measure/measure-subagent";
import { type MeasuredToolCall, resolveDetailCap } from "./measure/measure-tool-call";
import type { MeasuredCollapsibleTrace } from "./measure/measure-tool-run";
import { installCanvasStub } from "./measure/test-canvas-stub";
import { buildPretextDocumentLayout } from "./pretext-document-layout";
import { measureElementCached } from "./registry";
import { adaptActivityUnit, type AdapterContext, adaptSegment } from "./segment-adapter";
import { resolveToolDetailViewTargets } from "./vlist-content-view-target";
import { hostsUnpredictableBlock } from "./vlist-unpredictable-blocks";

const disposeCanvas = installCanvasStub();
afterAll(disposeCanvas);

const cut = (preview: string) => ({ _truncated: true, preview, fullLength: 256 });
const at = "2026-06-01T00:00:00.000Z";
const viewportHeight = 1060;

function call(toolName: string, inputJson: unknown, outputJson?: unknown) {
	return {
		kind: "tool" as const,
		msg: rowWithElements({ id: "m", role: "assistant" }, []),
		blockIndex: 0,
		isSubagent: toolName === "Agent",
		tc: {
			id: `row-${toolName}`,
			toolUseId: `tu-${toolName}`,
			toolName,
			inputJson,
			outputJson,
			status: "success",
		},
	};
}

function measure(
	item: ReturnType<typeof call>,
	category: string,
	ctx: Partial<AdapterContext> = {},
	nested = false,
	previous?: VListItem,
) {
	const options: AdapterContext = {
		lod: nested ? 2 : 5,
		viewportHeight,
		resolveToolCategory: () => category,
		isRowExpanded: () => true,
		isExpanded: () => true,
		isPromptOpen: () => true,
		isTextExpanded: (_key, part) => part === "output.main",
		...ctx,
	};
	const spec = nested
		? adaptActivityUnit([item], `trace-${item.tc.toolUseId}`, options)
		: adaptSegment({ kind: "tool-run", items: [item], sourceMessages: [] }, options)[0];
	const measureRow = previous
		? withCommittedToolFrames(measureElementCached, (key) =>
				previous.spec.key === key ? previous : undefined,
			)
		: measureElementCached;
	const measured = measureRow(
		spec.kind,
		spec.data,
		600,
		options.lod,
		spec.opts,
		spec.key,
		"same-window",
	);
	const card = nested ? (measured as MeasuredCollapsibleTrace).rows[0]?.cardMeasured : measured;
	if (!card) throw new Error(`missing ${item.tc.toolName} card`);
	return { card, height: measured.height, row: { spec, measured, contentWidth: 600 } };
}

it("does not resize a terminal question as the REST arguments replace WS counters", () => {
	const ask = (input: unknown) => call("AskUserQuestion", input);
	const preview = measure(ask({ _streamingChars: 54 }), "ask");
	const full = ask({
		async: true,
		context: "Background",
		questions: [{ header: "A", description: "Long prompt. ".repeat(300), options: [] }],
	});
	const fresh = measure(full, "ask");
	expect(fresh.height).toBeGreaterThan(420);
	const shared = measure(full, "ask", { questionReplayOnly: true });
	expect((shared.card as MeasuredToolCall).questionFrameHeight).toBeUndefined();
	expect((shared.card as MeasuredToolCall).detail?.height).toBeGreaterThan(420);
	const hydrated = measure(full, "ask", {}, false, preview.row);
	expect(hydrated.height).toBe(preview.height);
	expect(
		(hydrated.card as MeasuredToolCall).questionLayout?.questions[0].description?.text,
	).toContain("Long prompt.");
	expect(measure(full, "ask", {}, false, hydrated.row).height).toBe(preview.height);
	const compact = measure(
		full,
		"ask",
		{ resolveQuestionStatus: () => "answered" },
		false,
		hydrated.row,
	);
	expect(compact.height).toBeLessThan(preview.height);
	const retry = measure(
		{ ...full, tc: { ...full.tc, id: "other" } },
		"ask",
		{},
		false,
		preview.row,
	);
	expect(retry.height).toBe(fresh.height);
});

it("does not reserve an async editor for known historical or withdrawal-only questions", () => {
	for (const input of [
		{ questions: [{ header: "Only title", options: [] }] },
		{ async: true, questions: [{ header: "City?", options: [] }], answers: { "City?": "Paris" } },
		{ withdraw: ["q"] },
	]) {
		const { card } = measure(call("AskUserQuestion", input), "ask");
		const question = card as MeasuredToolCall;
		expect(question.questionFrameHeight).toBeUndefined();
		expect(question.height).toBe(question.collapsedHeight + (question.detail?.height ?? 0));
	}
});
for (const nested of [false, true]) {
	describe(nested ? "drilled-in tool detail" : "standalone tool detail", () => {
		function failedPlan(
			input: unknown,
			opts: {
				previous?: VListItem;
				full?: unknown;
				denial?: string;
				view?: typeof DEFAULT_PLAN_TREE_VIEW;
			} = {},
		) {
			const item = call("ExitPlanMode", input);
			const failed = {
				...item,
				tc: { ...item.tc, status: "fail", permissionDenyMessage: opts.denial },
			};
			const result = measure(
				failed,
				"plan",
				{ resolveFullToolInput: () => opts.full, planTreeView: () => opts.view },
				nested,
				opts.previous,
			);
			return { ...result, detail: (result.card as MeasuredToolCall).detail };
		}

		it("refits a requested plan once, not when reconnect adds the denial to a cached plan", () => {
			const prefix = { plan: cut("# Short") };
			const full = { plan: "# Short plan\n\nCheck the import." };
			const initial = failedPlan(prefix);
			expect(initial.detail?.sections[0].bodyHeight).toBe(400);
			const loaded = failedPlan(prefix, { previous: initial.row, full });
			expect(loaded.height).toBeLessThan(initial.height);
			const denial = "Check permissions before continuing.";
			for (const reload of [
				failedPlan(prefix, { previous: loaded.row, full, denial }),
				failedPlan(full, { previous: loaded.row, denial }),
			]) {
				expect(reload.height).toBe(loaded.height);
				expect(reload.detail?.scrollable).toBe(true);
				expect(reload.detail?.sections[0].measuredBody.model).toMatchObject({
					kind: "error",
					text: denial,
				});
				expect(reload.detail?.sections[1].measuredBody.sourceText).toBe(full.plan);
			}
		});

		it("keeps a prefix viewport for a passive full frame or a clipped sibling's substitution", () => {
			const prefix = { plan: cut("# Plan") };
			const full = { plan: "# Plan\n\nA short step." };
			const initial = failedPlan(prefix);
			expect(failedPlan(full, { previous: initial.row }).height).toBe(initial.height);
			const sibling = failedPlan({ ...full, note: cut("note") }, { previous: initial.row, full });
			expect(sibling.height).toBe(initial.height);
			const stillCut = failedPlan(prefix, { previous: initial.row, denial: "Review again" });
			expect(stillCut.height).toBe(initial.height);
			expect(failedPlan(prefix, { previous: stillCut.row, full }).height).toBeLessThan(
				initial.height,
			);
		});

		it("replaces an omitted plan with its tree and honors later reader folds", () => {
			const input = { _omitted: cut("") };
			const full = {
				mode: "outline",
				plan: "- [ ] Test\n  - [ ] Step\n    - [ ] Task\n" + "      - Details\n".repeat(40),
			};
			const initial = failedPlan(input);
			expect(initial.detail?.disclosureTop).toBeDefined();
			const tree = failedPlan(input, { previous: initial.row, full });
			expect(tree.height).toBe(failedPlan(full).height);
			expect(tree.height).not.toBe(initial.height);
			expect(tree.detail?.sections[0].measuredBody.kind).toBe("plan-tree");
			const view = applyPlanTreeAction(DEFAULT_PLAN_TREE_VIEW, { kind: "all" });
			const open = failedPlan(input, { previous: tree.row, full, view });
			expect(open.height).toBeGreaterThan(tree.height);
			expect(open.detail?.sections[0].measuredBody.appliedCap).toBe(720);
			const reload = failedPlan(input, {
				previous: open.row,
				full,
				view: applyPlanTreeAction(DEFAULT_PLAN_TREE_VIEW, { kind: "all" }),
				denial: "Another detail",
			});
			expect(reload.height).toBe(open.height);
			expect(failedPlan(input, { previous: reload.row, full }).height).toBe(tree.height);
		});

		it("offers an explicit disclosure for a specialized card with no viewer yet", () => {
			const item = call("GenUI", nested ? { _omitted: cut("") } : cut(""));
			const before = measure(item, "generic", {}, nested);
			const projected = before.card as MeasuredToolCall;
			expect(projected.detail?.disclosureTop).toBeGreaterThan(0);
			expect(resolveToolDetailViewTargets("owner", projected)).toEqual([]);
			const source = "<Stack><Text>requested</Text></Stack>";
			const after = measure(
				item,
				"generic",
				{ resolveFullToolInput: () => ({ action: "render", size: "lg", source }) },
				nested,
			);
			const complete = after.card as MeasuredToolCall;
			expect(complete.detail?.disclosureTop).toBeUndefined();
			expect(complete.detail?.sections[0].measuredBody.model).toMatchObject({
				kind: "gen-ui",
				text: source,
			});
			expect(complete.detail?.scrollable).toBe(true);
			expect(after.height).toBe(before.height);
		});

		it("keeps an open Write viewer bound to its body while the document descriptor arrives", () => {
			const item = call("Write", { file_path: "a.txt", content: cut("first") });
			const before = measure(item, "file", {}, nested);
			const document = {
				id: "persisted-doc",
				epoch: "a",
				length: 10,
				revision: 1,
				complete: true,
				originKnown: true,
				preview: "first line",
			};
			const after = measure(
				item,
				"file",
				{
					resolveFullToolInput: () => ({
						file_path: "a.txt",
						content: document.preview,
						textDocument: document,
					}),
				},
				nested,
			);
			const prefix = resolveToolDetailViewTargets("owner", before.card as MeasuredToolCall)[0];
			const hydrated = resolveToolDetailViewTargets("owner", after.card as MeasuredToolCall)[0];
			expect(hydrated?.id).toBe(prefix?.id);
			expect(hydrated?.textDocument).toEqual(document);
			expect(hydrated?.truncated).toBeUndefined();
			expect(after.height).toBe(before.height);
		});

		it("keeps only the projected Bash output at cap and refreshes the viewer", () => {
			const input = { command: "pwd" };
			const item = call("Bash", input, { _text: cut("/src") });
			const output = { _text: "/src/project\n" };
			const before = measure(item, "bash", {}, nested);
			const after = measure(item, "bash", { resolveFullToolOutput: () => output }, nested);
			const ordinary = measure(call("Bash", input, output), "bash", {}, nested);
			expect(after.height).toBe(before.height);
			expect(ordinary.height).toBeLessThan(after.height);
			const hydrated = after.card as MeasuredToolCall;
			expect(hydrated.truncatedLeafCount).toBe(0);
			const sections = hydrated.detail?.sections ?? [];
			expect(sections[0]?.bodyHeight).toBeLessThan(resolveDetailCap("bash-cmd"));
			expect(sections[1]?.bodyHeight).toBe(resolveDetailCap("term"));
			const target = (card: MeasuredToolCall) => resolveToolDetailViewTargets("owner", card)[1];
			const prefix = target(before.card as MeasuredToolCall);
			expect(prefix?.truncated).toBe(true);
			expect(target(hydrated)?.id).toBe(prefix?.id);
			expect(target(hydrated)?.truncated).toBeUndefined();
			expect(target(hydrated)?.text).toBe(output._text);
		});

		it("keeps a projected Edit diff scrollable at its cap, with both real sources", () => {
			const item = call("Edit", { old_string: cut("old"), new_string: cut("new") });
			const before = measure(item, "file", {}, nested);
			const after = measure(
				item,
				"file",
				{ resolveFullToolInput: () => ({ old_string: "old source", new_string: "new source" }) },
				nested,
			);
			expect(after.height).toBe(before.height);
			const section = (after.card as MeasuredToolCall).detail?.sections.at(-1);
			expect(section?.bodyHeight).toBe(resolveDetailCap("diff"));
			expect(section?.measuredBody.model).toMatchObject({
				diffDocument: {
					oldSource: { text: "old source" },
					newSource: { text: "new source" },
				},
			});
		});

		it("recovers the prompt even when the projection could not identify individual fields", () => {
			const item = call("Agent", cut(""));
			const before = measure(item, "agent", {}, nested);
			const after = measure(
				item,
				"agent",
				{ resolveFullToolInput: () => ({ prompt: "full prompt" }) },
				nested,
			);
			expect((before.card as MeasuredSubagent).promptTruncated).toBe(true);
			expect((after.card as MeasuredSubagent).promptMeasured?.model.text).toBe("full prompt");
			expect(after.height).toBe(before.height);
			const taskOnly = measure(
				item,
				"agent",
				{ resolveFullToolInput: () => ({ task: "Review" }) },
				nested,
			);
			expect((taskOnly.card as MeasuredSubagent).promptMeasured?.model).toMatchObject({
				source: "input.task",
				text: "Review",
			});
			const noInstructions = measure(
				item,
				"agent",
				{ resolveFullToolInput: () => ({ update: "reviewer" }) },
				nested,
			);
			expect((noInstructions.card as MeasuredSubagent).promptMeasured).toBeNull();
			expect(noInstructions.height).toBe(before.height);
			expect(taskOnly.height).toBe(before.height);
		});

		it("keeps an omitted result addressable and ignores metadata-only truncation", () => {
			const item = call("Agent", {}, { _omitted: cut("") });
			const before = measure(item, "agent", {}, nested);
			const after = measure(
				item,
				"agent",
				{ resolveFullToolOutput: () => ({ _text: "Recovered" }) },
				nested,
			);
			const prefix = (before.card as MeasuredSubagent).resultMeasured;
			const recovered = (after.card as MeasuredSubagent).resultMeasured;
			expect(prefix?.model.textTruncated).toBe(true);
			expect(recovered?.model.id).toBe(prefix?.model.id);
			expect(recovered?.model.text).toBe("Recovered");
			expect(after.height).toBe(before.height);
			const metadata = measure(call("Agent", {}, { _metadata: cut("") }), "agent", {}, nested);
			expect((metadata.card as MeasuredSubagent).resultMeasured).toBeNull();
		});

		it("repaints completed Agent activity, files and results without growing the card", () => {
			const item = call("Agent", { description: "Inspect" });
			const before = measure(item, "agent", {}, nested);
			const populated = {
				...item,
				tc: {
					...item.tc,
					outputJson: {
						_text: "Long conclusion.\n\n".repeat(100),
						_metadata: { subagentNarratorId: "child" },
					},
					_subagentActivity: {
						subagentNarratorId: "child",
						latestToolCalls: ["Read", "Grep", "Edit"].map((toolName) => ({ toolName })),
						nested: {
							total: 2,
							agents: [
								{
									subagentNarratorId: "helper",
									title: "Helper",
									subagentType: "general",
									status: "running",
								},
							],
						},
						fileChanges: {
							files: [{ filePath: "edited.ts", linesAdded: 1, linesRemoved: 0, editCount: 1 }],
							totalFiles: 1,
							totalUnmeasured: 0,
							bashTouchedCount: 0,
							countsTruncated: false,
						},
					},
				},
			};
			const after = measure(populated, "agent", {}, nested);
			const card = after.card as MeasuredSubagent;
			expect(card).not.toBe(before.card);
			expect(card.recentRowCount).toBe(3);
			expect(card.hasRecentCallsButton).toBe(true);
			expect(card.nestedRowCount).toBe(1);
			expect(card.fileChangeRowCount).toBe(1);
			expect(card.resultMeasured?.sourceText).toContain("Long conclusion");
			expect(card.contentHeight).toBe(card.viewportHeight);
			expect(after.height).toBe(before.height);
		});

		it.each(["Send", "TeamStatus"])(
			"keeps completed %s stable through warnings and delivery rows",
			(name) => {
				const item = call(name, { action: "send", name: "peer", message: "Hello" });
				const before = measure(item, "send", { compactAuxiliaryContent: nested }, nested);
				const targets = Array.from({ length: 20 }, (_, i) => ({
					id: `child-${i}`,
					status: "success",
				}));
				const after = measure(
					{
						...item,
						tc: {
							...item.tc,
							outputJson: {
								_text: "Reply\n\n".repeat(100),
								_metadata: { targets, warningCodes: ["broadcastWorkingOnly"] },
							},
						},
					},
					"send",
					{ compactAuxiliaryContent: nested },
					nested,
				);
				expect(after.height).toBe(before.height);
				if (nested) {
					const detail = (after.card as MeasuredToolCall).detail;
					expect(detail?.scrollable).toBe(true);
					expect(detail?.sections.some(({ key }) => key === "output.delivery")).toBe(true);
				} else {
					expect((after.card as MeasuredCommunicationBubble).warningTop).toBeGreaterThan(0);
				}
			},
		);

		it("keeps an expanded prompt, result markdown and wrapping header stable", () => {
			const item = call("Agent", { prompt: cut("open") }, { _text: cut("# A") });
			const before = measure(item, "agent", {}, nested);
			const prompt = `open ${"more words ".repeat(14)}`;
			const after = measure(
				item,
				"agent",
				{
					resolveFullToolInput: () => ({ prompt }),
					resolveFullToolOutput: () => ({ _text: "# Answer" }),
				},
				nested,
			);
			expect(after.height).toBe(before.height);
			const card = after.card as MeasuredSubagent;
			expect(card.promptMeasured?.model.text).toBe(prompt);
			expect(card.promptMeasured?.height).toBe(resolveDetailCap("code"));
			expect(card.promptTruncated).toBe(false);
			expect(card.resultMeasured?.height).toBe(resolveDetailCap("agent-result"));
			expect(card.resultMeasured?.sourceText).toBe("# Answer");
		});
	});
}

it("an explicitly loaded short plan fits its contents and moves the following row by exactly the reclaimed height", () => {
	const plan = "# Short plan\n\nKeep this exact ending.";
	const options = {
		layoutRevision: "v1",
		lod: 5 as const,
		contentWidth: 600,
		widthBucket: 600,
		viewportHeight,
		resolveToolCategory: () => "plan",
	};
	const text = (seq: number) =>
		rowWithElements(
			{ id: `m-${seq}`, seq, narratorId: "n", role: "user", createdAt: at, toolCalls: [] },
			[{ type: "text", text: `message ${seq}` }],
		);
	function layout(prepend: boolean, hydrated: boolean) {
		const input = { plan: cut("# Short") };
		const tool = rowWithElements(
			{ id: "m-2", narratorId: "n", seq: 2, role: "assistant", createdAt: at, toolCalls: [] },
			[
				{
					type: "tool_use",
					name: "ExitPlanMode",
					id: "plan",
					tcId: "tc-plan",
					status: "success",
					input,
					inputJson: input,
				},
			],
		);
		const messages = [...(prepend ? [text(1)] : []), tool, text(3)] as unknown as NarratorMsg[];
		return buildPretextDocumentLayout(messages, {
			...options,
			documentRevision: prepend ? "older" : "tail",
			resolveFullToolInput: () => (hydrated ? { plan } : undefined),
		});
	}
	const heights = new Set<number>();
	for (const prepend of [false, true]) {
		const before = layout(prepend, false);
		const after = layout(prepend, true);
		const index = before.items.findIndex((item) => item.spec.kind === "tool-call");
		expect(index).toBeGreaterThanOrEqual(0);
		expect(after.items.length).toBeGreaterThan(index + 1);
		const initial = before.items[index].measured as MeasuredToolCall;
		expect(initial.detail?.sections.at(-1)?.bodyHeight).toBe(resolveDetailCap("plan"));
		expect(after.index.itemStarts[index]).toBe(before.index.itemStarts[index]);
		const card = after.items[index].measured as MeasuredToolCall;
		heights.add(card.height);
		const body = card.detail?.sections.at(-1)?.measuredBody;
		expect(body?.height).toBeLessThan(resolveDetailCap("plan"));
		expect(card.height).toBeLessThan(initial.height);
		expect(before.index.itemStarts[index + 1] - after.index.itemStarts[index + 1]).toBe(
			initial.height - card.height,
		);
		expect(after.index.itemStarts[index + 1] - after.index.itemEnds[index]).toBe(
			before.index.itemStarts[index + 1] - before.index.itemEnds[index],
		);
		expect(body?.sourceText).toBe(plan);
		expect(body?.textTruncated).toBeUndefined();
	}
	expect(heights.size).toBe(1);
});

it("folds a committed outline with a clipped sibling without carrying its old viewport", () => {
	const plan =
		"- [ ] Root\n  - [ ] Phase\n    - [ ] Step\n      - Detail one\n      - Detail two\n      - Detail three";
	const input = { mode: "outline", plan, note: cut("note") };
	const item = call("ExitPlanMode", input);
	const expanded = applyPlanTreeAction(DEFAULT_PLAN_TREE_VIEW, { kind: "all" });
	function frame(open: boolean, prior?: VListItem) {
		const [spec] = adaptSegment(
			{ kind: "tool-run", items: [item], sourceMessages: [] },
			{
				lod: 5,
				viewportHeight,
				resolveToolCategory: () => "plan",
				isExpanded: () => true,
				planTreeView: () => (open ? expanded : DEFAULT_PLAN_TREE_VIEW),
			},
		);
		const measure = withCommittedToolFrames(measureElementCached, () => prior);
		const measured = measure(
			spec.kind,
			spec.data,
			600,
			5,
			spec.opts,
			spec.key,
			"same-window",
		) as MeasuredToolCall;
		expect(measured.detail?.sections[0]?.measuredBody.model.kind).toBe("plan-tree");
		expect(measured.detail?.retained).toBeUndefined();
		expect(measured.detail?.scrollable).toBeUndefined();
		expect(spec.data).toMatchObject({
			truncatedLeafCount: 1,
			toolDetailRef: { messageId: "m", toolCallId: "row-ExitPlanMode" },
		});
		return { spec, measured, contentWidth: 600 };
	}
	const initial = frame(false);
	const opened = frame(true, initial);
	expect(opened.measured.height).toBeGreaterThan(initial.measured.height);
	expect(frame(false, opened).measured.height).toBe(initial.measured.height);
});

it("a clipped sibling or tool receipt never reserves another viewport for a complete plan", () => {
	const plan = "# Plan\n\nShort.";
	const full = measure(call("ExitPlanMode", { plan }), "plan");
	for (const item of [
		call("ExitPlanMode", { plan, note: cut("note") }),
		call("ExitPlanMode", { plan }, { _metadata: { debug: cut("debug") } }),
	]) {
		const { card, height } = measure(item, "plan");
		expect(height).toBe(full.height);
		expect((card as MeasuredToolCall).detail?.disclosureTop).toBeUndefined();
		expect(
			(card as MeasuredToolCall).detail?.sections[0]?.measuredBody.textTruncated,
		).toBeUndefined();
	}
});
it("keeps a missing message field addressable without presenting an empty preview as complete", () => {
	const item = call("Send", { id: "peer", _omitted: cut("") });
	const before = measure(item, "send");
	const after = measure(item, "send", {
		resolveFullToolInput: () => ({ id: "peer", message: "actual message" }),
	});
	expect((before.card as MeasuredCommunicationBubble).isTruncated).toBe(true);
	expect((after.card as MeasuredCommunicationBubble).measuredMarkdown).toBe("actual message");
	expect(after.height).toBe(before.height);
});

it("grows an expanded Send to its hydrated text, and keeps a collapsed one still", () => {
	const item = call("Send", { id: "peer", message: cut("prefix") });
	const message = [
		"prefix",
		"```mermaid\ngraph TD; A-->B;\n```",
		"long answer\n\n".repeat(45),
	].join("\n\n");
	for (const expanded of [false, true]) {
		const ctx = { isTextExpanded: () => expanded };
		const before = measure(item, "send", ctx);
		const after = measure(item, "send", {
			...ctx,
			resolveFullToolInput: () => ({ id: "peer", message }),
		});
		const body = after.card as MeasuredCommunicationBubble;
		expect(body.form).toBe("communication");
		expect(body.isTruncated).toBe(false);
		expect(body.textPreview?.sourceText).toBe(message);
		expect(hostsUnpredictableBlock("communication-bubble", body)).toBe(false);
		if (!expanded) {
			expect(after.height).toBe(before.height);
			continue;
		}
		// The reader asked for the whole message: all of it is in the frame, and only the
		// body grew (the vanished footer kept its slot).
		const button = body.textPreview?.buttonHeight ?? 0;
		expect(body.bodyHeight).toBe(body.frame.contentHeight + button);
		expect(after.height - before.height).toBe(
			body.bodyHeight - (before.card as MeasuredCommunicationBubble).bodyHeight,
		);
		expect(after.height).toBeGreaterThan(before.height);
	}
});
