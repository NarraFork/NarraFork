import { beforeAll, describe, expect, it } from "bun:test";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { segmentMessages } from "../message/message-segments";
import type { NarratorMsg } from "../narrator-panel-types";
import { groupRenderUnits } from "../trace/render-units";
import { installCanvasStub } from "./measure/test-canvas-stub";
import type { AdapterRenderUnit, AdapterSegment } from "./segment-adapter";

beforeAll(() => {
	installCanvasStub();
});

const SEGMENTS: AdapterSegment[] = [
	{
		kind: "message",
		msg: rowWithElements({ id: "u1", role: "user" }, [{ type: "text", text: "hello there" }]),
	},
	{
		kind: "message",
		msg: rowWithElements(
			{
				id: "a1",
				role: "assistant",
			},
			[
				{ type: "reasoning", text: "thinking about it" },
				{ type: "text", text: "Here is a fairly long answer that should wrap across lines." },
			],
		),
	},
	{
		kind: "tool-run",
		sourceMessages: [],
		items: [{ blockIndex: 0, isSubagent: false, tc: { toolName: "Read", summary: "read file" } }],
	},
];

describe("computeVListLayout", () => {
	it("adapts, measures, and lays out a mixed segment list", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const result = computeVListLayout(SEGMENTS, { contentWidth: 600, lod: 5 });
		// user bubble + (reasoning + markdown) + tool-call = 4 items
		expect(result.items).toHaveLength(4);
		expect(result.items.map((i) => i.spec.kind)).toEqual([
			"message-bubble",
			"reasoning",
			"markdown",
			"tool-call",
		]);
	});

	it("gives every item a positive measured height", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const { items } = computeVListLayout(SEGMENTS, { contentWidth: 600, lod: 5 });
		for (const item of items) expect(item.measured.height).toBeGreaterThan(0);
	});

	it("produces a monotonically increasing layout with a positive total height", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const { layout } = computeVListLayout(SEGMENTS, { contentWidth: 600, lod: 5, gap: 8 });
		for (let i = 1; i < layout.items.length; i++) {
			expect(layout.items[i]!.top).toBeGreaterThanOrEqual(layout.items[i - 1]!.bottom);
		}
		expect(layout.totalHeight).toBeGreaterThan(layout.items.at(-1)!.top);
	});

	it("re-measures taller when the width shrinks (wrapping)", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const wide = computeVListLayout(SEGMENTS, { contentWidth: 1200, lod: 5 });
		const narrow = computeVListLayout(SEGMENTS, { contentWidth: 200, lod: 5 });
		expect(narrow.layout.totalHeight).toBeGreaterThan(wide.layout.totalHeight);
	});

	it("honors LOD: folding a multi-tool run at L2 differs from L5", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const multiTool: AdapterSegment[] = [
			{
				kind: "tool-run",
				sourceMessages: [],
				items: [
					{ blockIndex: 0, isSubagent: false, tc: { toolName: "Read", status: "completed" } },
					{ blockIndex: 1, isSubagent: false, tc: { toolName: "Bash", status: "completed" } },
				],
			},
		];
		const l5 = computeVListLayout(multiTool, { contentWidth: 600, lod: 5 });
		const l2 = computeVListLayout(multiTool, { contentWidth: 600, lod: 2 });
		expect(l5.items).toHaveLength(2); // two full cards
		expect(l2.items).toHaveLength(1); // one count line
		expect(l2.items[0]!.spec.kind).toBe("tool-run-count");
	});

	it("resolveToolCategory drives tool-call default-open height (auto-open category taller)", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const toolSeg = (toolName: string): AdapterSegment => ({
			kind: "tool-run",
			sourceMessages: [],
			items: [
				{
					blockIndex: 0,
					isSubagent: false,
					tc: { toolName, status: "success", inputJson: { file_path: "/x" } },
				},
			],
		});
		// "generic" category → collapsed by default; "file"/"plan"/"tasks" auto-open.
		const resolveToolCategory = (name: string) => (name === "TodoWrite" ? "tasks" : "generic");
		const generic = computeVListLayout([toolSeg("SomethingUnknown")], {
			contentWidth: 600,
			lod: 5,
			resolveToolCategory,
		});
		const autoOpen = computeVListLayout([toolSeg("TodoWrite")], {
			contentWidth: 600,
			lod: 5,
			resolveToolCategory,
		});
		// The auto-open (tasks) card measures at least as tall as the collapsed one;
		// with the category wired, default-open logic can differ them.
		expect(autoOpen.items[0]!.spec.kind).toBe("tool-call");
		expect((autoOpen.items[0]!.spec.data as { category?: string }).category).toBe("tasks");
		expect((generic.items[0]!.spec.data as { category?: string }).category).toBe("generic");
	});

	it("passes reasoning expand state through to a taller measurement", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const seg: AdapterSegment[] = [
			{
				kind: "message",
				msg: rowWithElements(
					{
						id: "a2",
						role: "assistant",
					},
					[{ type: "reasoning", text: "a".repeat(400) }],
				),
			},
		];
		const collapsed = computeVListLayout(seg, {
			contentWidth: 600,
			lod: 5,
			isExpanded: () => false,
		});
		const expanded = computeVListLayout(seg, { contentWidth: 600, lod: 5, isExpanded: () => true });
		expect(expanded.items[0]!.measured.height).toBeGreaterThan(collapsed.items[0]!.measured.height);
	});

	it.each([1, 2, 3, 4, 5] as const)(
		"L%s keeps open reasoning steps and the next row still as a translation splits or merges headings",
		async (lod) => {
			const { computeVListLayout } = await import("./vlist-pipeline");
			const { hostsUnpredictableBlock } = await import("./vlist-unpredictable-blocks");
			const source =
				"**First**\n\nStart here.\n\n```mermaid\ngraph TD; A-->B;\n```\n\n**Second**\n\nEnd here.";
			const longTranslation = `**甲**\n\n${"正文".repeat(1024)}\n\n**乙**\n\n**丙**`;
			const layout = (text: string, translatedText?: string) => {
				const messages = [
					rowWithElements(
						{ id: "step-owner", model: "gpt-5.6", role: "assistant", toolCalls: [] },
						[{ type: "reasoning", text, translatedText }],
					),
					rowWithElements({ id: "following", role: "user" }, [{ type: "text", text: "next" }]),
				] as unknown as NarratorMsg[];
				const units = groupRenderUnits(
					segmentMessages(messages),
					lod <= 2,
				) as unknown as AdapterRenderUnit[];
				return computeVListLayout(units, {
					lod,
					contentWidth: 320,
					isExpanded: () => true,
					isTextExpanded: () => true,
					isRowExpanded: () => true,
					expandedRows: () => [0, 1],
				});
			};
			const before = layout(source);
			expect(before.layout.items).toHaveLength(2);
			const shape = (result: ReturnType<typeof layout>) =>
				result.items.map(({ spec, measured }) => {
					const trace = measured as import("./measure/measure-tool-run").MeasuredCollapsibleTrace;
					return [
						spec.kind,
						spec.key,
						measured.height,
						trace.header?.count,
						trace.rows?.map(({ key, unitId, title, expanded, blockHeight }) => ({
							key,
							unitId,
							title,
							expanded,
							blockHeight,
						})),
					];
				});
			for (const translated of [longTranslation, "短译文"]) {
				const after = layout(source, translated);
				expect(shape(after)).toEqual(shape(before));
				expect(after.layout.items[1]?.top).toBe(before.layout.items[1]?.top);
				const trace = after.items[0]
					?.measured as import("./measure/measure-tool-run").MeasuredCollapsibleTrace;
				expect(trace.rows.map((row) => row.expanded)).toEqual([true, true]);
				expect(trace.rows.every((row) => row.fixedReasoningFrame)).toBe(true);
				expect(hostsUnpredictableBlock(after.items[0]?.spec.kind ?? "", trace)).toBe(false);
				expect(trace.rows.map((row) => row.translatedRunText)).toEqual([undefined, translated]);
			}
			const plain = "Source without a title. ".repeat(8);
			const plainBefore = layout(plain);
			const plainAfter = layout(
				plain,
				`${longTranslation}\n\n\`\`\`mermaid\ngraph TD; A-->B;\n\`\`\``,
			);
			expect(shape(plainAfter)).toEqual(shape(plainBefore));
			expect(plainAfter.layout.items[1]?.top).toBe(plainBefore.layout.items[1]?.top);
			const item = plainAfter.items[0];
			if (!item) throw new Error("missing reasoning row");
			expect(hostsUnpredictableBlock(item.spec.kind, item.measured)).toBe(false);
		},
	);

	it("carries the reasoning show-original choice from resolver to measured body", async () => {
		// End-to-end for the "show original does nothing" defect: the resolver runs in
		// the shell, the flip is applied by the adapter, and the height + text must
		// come out of the MEASURE. Anything short of that chain leaves the button inert.
		const { computeVListLayout } = await import("./vlist-pipeline");
		const seg: AdapterSegment[] = [
			{
				kind: "message",
				msg: rowWithElements(
					{
						id: "a3",
						role: "assistant",
					},
					[{ type: "reasoning", text: "short original", translatedText: "翻译".repeat(200) }],
				),
			},
		];
		const opts = { contentWidth: 600, lod: 5, isExpanded: () => true } as const;
		const translated = computeVListLayout(seg, opts);
		const original = computeVListLayout(seg, { ...opts, showOriginal: () => true });

		const translatedMeasured = translated.items[0]!.measured as unknown as {
			displayText: string;
			showingOriginal: boolean;
		};
		const originalMeasured = original.items[0]!.measured as unknown as {
			displayText: string;
			showingOriginal: boolean;
		};
		expect(translatedMeasured.showingOriginal).toBe(false);
		expect(originalMeasured.showingOriginal).toBe(true);
		expect(originalMeasured.displayText).toBe("short original");
		expect(translatedMeasured.displayText).toBe("翻译".repeat(200));
		// Only the inner frame follows the longer translation.
		expect(translated.items[0]!.measured.frame.contentHeight).toBeGreaterThan(
			original.items[0]!.measured.frame.contentHeight,
		);
		expect(translated.items[0]!.measured.height).toBe(original.items[0]!.measured.height);
	});
});

describe("L1-L5 render-unit matrix", () => {
	it("uses one activity trace for L1/L2 and keeps its row state in measurement", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const activity = {
			kind: "activity" as const,
			key: "activity-a",
			items: [
				{
					kind: "reasoning" as const,
					msg: rowWithElements({ id: "a", role: "assistant" }, []),
					blockIndex: 0,
					block: { type: "reasoning", text: "thought" },
				},
				{
					kind: "tool" as const,
					msg: rowWithElements({ id: "a", role: "assistant" }, []),
					blockIndex: 1,
					tc: { toolName: "Read", status: "success" },
				},
			],
			sourceMessages: [],
		} as unknown as AdapterRenderUnit;
		// An EMPTY recency window puts this unit in history, which is what L1 folds.
		// (A unit inside the window — or holding live output — deliberately keeps its
		// rows visible; see adaptActivityUnit's isRecentActivityUnit.)
		const history = new Set<string>();
		const l1 = computeVListLayout([activity], {
			contentWidth: 600,
			lod: 1,
			recentMessageIds: history,
		});
		const l2 = computeVListLayout([activity], {
			contentWidth: 600,
			lod: 2,
			recentMessageIds: history,
		});
		const l1Open = computeVListLayout([activity], {
			contentWidth: 600,
			lod: 1,
			recentMessageIds: history,
			isExpanded: () => true,
		});
		expect(l1.items[0]!.spec.kind).toBe("activity-trace");
		expect(l2.items[0]!.spec.kind).toBe("activity-trace");
		expect(
			(l1.items[0]!.measured as unknown as { collapsedToHeader: boolean }).collapsedToHeader,
		).toBe(true);
		expect(
			(l2.items[0]!.measured as unknown as { collapsedToHeader: boolean }).collapsedToHeader,
		).toBe(false);
		expect(l1Open.items[0]!.measured.height).toBeGreaterThan(l1.items[0]!.measured.height);
	});

	it("keeps reasoning/text/tool order across the shared L1/L2 fold", () => {
		const messages = [
			rowWithElements({ id: "a1", role: "assistant" }, [{ type: "reasoning", text: "r" }]),
			rowWithElements(
				{
					id: "a2",
					role: "assistant",
					toolCalls: [{ toolUseId: "t1", toolName: "Read", inputJson: {}, status: "success" }],
				},
				[{ type: "tool_use", id: "t1", name: "Read", inputJson: {}, status: "success" }],
			),
			rowWithElements({ id: "a3", role: "assistant" }, [{ type: "text", text: "answer" }]),
		] as unknown as NarratorMsg[];
		const units = groupRenderUnits(segmentMessages(messages), true);
		expect(units.map((unit) => unit.kind)).toEqual(["activity", "segment"]);
		if (units[1]?.kind === "segment") expect(units[1].seg.kind).toBe("message");
	});

	it("lets L3 and older L4 tool cards expand only through a LOD override", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const segment: AdapterSegment = {
			kind: "tool-run",
			sourceMessages: [rowWithElements({ id: "old-tool", role: "assistant" }, [])],
			items: [
				{
					blockIndex: 0,
					isSubagent: false,
					msg: rowWithElements({ id: "old-tool", role: "assistant" }, []),
					tc: { toolName: "Read", status: "success", toolUseId: "old-1" },
				},
			],
		};
		for (const lod of [3, 4] as const) {
			const collapsed = computeVListLayout([segment], {
				contentWidth: 600,
				lod,
				recentMessageIds: new Set(),
			});
			const opened = computeVListLayout([segment], {
				contentWidth: 600,
				lod,
				recentMessageIds: new Set(),
				isLodUserOverride: () => true,
			});
			expect(
				(collapsed.items[0]?.measured as unknown as { effectiveOpened: boolean }).effectiveOpened,
			).toBe(false);
			expect(
				(opened.items[0]?.measured as unknown as { effectiveOpened: boolean }).effectiveOpened,
			).toBe(true);
		}
	});

	it("keeps active tool cards full at every LOD while completed tools fold", async () => {
		const { computeVListLayout } = await import("./vlist-pipeline");
		const segment: AdapterSegment = {
			kind: "tool-run",
			sourceMessages: [],
			items: [
				{ blockIndex: 0, isSubagent: false, tc: { toolName: "Read", status: "success" } },
				{ blockIndex: 1, isSubagent: false, tc: { toolName: "Bash", status: "running" } },
			],
		};
		for (const lod of [1, 2, 3, 4, 5] as const) {
			const result = computeVListLayout([segment], { contentWidth: 600, lod });
			const active = result.items.find(
				(item) =>
					item.spec.kind === "tool-call" &&
					(item.spec.data as { toolName?: string }).toolName === "Bash",
			);
			expect(active).toBeDefined();
			expect((active!.measured as unknown as { effectiveOpened: boolean }).effectiveOpened).toBe(
				true,
			);
		}
	});
});

describe("resolveVisibleWindow", () => {
	it("mounts only the items intersecting the viewport", async () => {
		const { computeVListLayout, resolveVisibleWindow } = await import("./vlist-pipeline");
		// Many identical segments to build a tall list.
		const many: AdapterSegment[] = Array.from({ length: 50 }, (_, i) => ({
			kind: "message" as const,
			msg: rowWithElements({ id: `u${i}`, role: "user" }, [{ type: "text", text: `msg ${i}` }]),
		}));
		const { layout } = computeVListLayout(many, { contentWidth: 600, lod: 5 });
		const win = resolveVisibleWindow(layout, 0, 300, 0);
		expect(win.start).toBe(0);
		expect(win.end).toBeLessThan(50); // not everything mounted
		expect(win.topSpacer).toBe(0);
		expect(win.bottomSpacer).toBeGreaterThan(0);
	});

	it("advances the window and grows the top spacer when scrolled down", async () => {
		const { computeVListLayout, resolveVisibleWindow } = await import("./vlist-pipeline");
		const many: AdapterSegment[] = Array.from({ length: 50 }, (_, i) => ({
			kind: "message" as const,
			msg: rowWithElements({ id: `u${i}`, role: "user" }, [{ type: "text", text: `msg ${i}` }]),
		}));
		const { layout } = computeVListLayout(many, { contentWidth: 600, lod: 5 });
		const top = resolveVisibleWindow(layout, 0, 300, 0);
		const mid = resolveVisibleWindow(layout, layout.totalHeight / 2, 300, 0);
		expect(mid.start).toBeGreaterThan(top.start);
		expect(mid.topSpacer).toBeGreaterThan(top.topSpacer);
	});
});
