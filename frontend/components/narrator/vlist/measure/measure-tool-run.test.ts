import { beforeAll, describe, expect, it } from "bun:test";
import type { PreparedFixedBlock } from "../prepared-block";
import type { MeasuredSubagent } from "./measure-subagent";
import type { MeasuredToolCall } from "./measure-tool-call";
import { installCanvasStub } from "./test-canvas-stub";

// Install the deterministic canvas stub BEFORE importing any pretext-backed
// module (measure-tool-run → measure-markdown → parse-markdown call pretext at
// prepare time, but only when a ReasoningStepsTrace body is expanded).
beforeAll(() => {
	installCanvasStub();
});

/**
 * The module with its geometry names bound to the LIVE metrics.
 *
 * The exported `TRACE_*` constants are the bare-Mantine baseline; the default setting
 * now measures line boxes at 120% of it (`LINE_HEIGHT_BASELINE_PERCENT`), so a
 * measurement at the default no longer equals the constants. The arithmetic these
 * tests check is unchanged — only the line box it is built from.
 */
async function liveToolRun() {
	const m = await import("./measure-tool-run");
	const t = m.traceMetrics();
	return {
		...m,
		TRACE_XS_LINE: t.xsLine,
		TRACE_ROW_CONTENT: t.rowContent,
		TRACE_ROW_HEIGHT: t.rowHeight,
		TRACE_HEADER_GROUP_HEIGHT: t.headerGroupHeight,
		TRACE_HEADER_BAND_HEIGHT: t.headerBandHeight,
		TRACE_COUNT_LINE_HEIGHT: t.countLineHeight,
	};
}

// ── Shared row builders ──────────────────────────────────────────────────────
function toolRows(n: number) {
	return Array.from({ length: n }, (_, i) => ({
		title: `Tool ${i} · did a thing`,
		hasIcon: true,
		iconColor: "gray",
		key: `t-${i}`,
	}));
}
function stepRows(n: number, body?: string) {
	return Array.from({ length: n }, (_, i) => ({
		title: `Step ${i}`,
		body: body ?? `Body of step ${i}.`,
		key: `s-${i}`,
	}));
}

describe("measure-tool-run — fixed chrome constants (CONTRACT §4)", () => {
	it("header band ≈24.8, row ≈18.8, count line ≈20.8 (unrounded xs 16.8)", async () => {
		const m = await import("./measure-tool-run");
		expect(m.TRACE_XS_LINE_BASELINE).toBeCloseTo(16.8, 5);
		expect(m.TRACE_HEADER_BAND_HEIGHT).toBeCloseTo(24.8, 5);
		expect(m.TRACE_ROW_HEIGHT).toBeCloseTo(18.8, 5);
		expect(m.TRACE_COUNT_LINE_HEIGHT_BASELINE).toBeCloseTo(20.8, 5);
		expect(m.TRACE_HEADER_GROUP_HEIGHT).toBeCloseTo(20.8, 5);
	});

	it("the default setting measures the old 120% line: xs 20.16, row 22.16, band 28.16", async () => {
		const m = await import("./measure-tool-run");
		const t = m.traceMetrics();
		expect(t.xsLine).toBeCloseTo(16.8 * 1.2, 5);
		expect(t.rowHeight).toBeCloseTo(22.16, 5);
		expect(t.countLineHeight).toBeCloseTo(24.16, 5);
		expect(t.headerBandHeight).toBeCloseTo(28.16, 5);
	});
});

describe("measureCollapsibleTrace — header + N rows", () => {
	it("height = header band + N × row height (no fold, no expand)", async () => {
		const { measureCollapsibleTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureCollapsibleTrace({ items: toolRows(3), maxVisible: 10 }, 600);
		expect(r.rows).toHaveLength(3);
		expect(r.toggle).toBeNull();
		expect(r.collapsedToHeader).toBe(false);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 3 * TRACE_ROW_HEIGHT, 5);
	});

	it("rows stack right after the header at the measured tops", async () => {
		const { measureCollapsibleTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureCollapsibleTrace({ items: toolRows(2), maxVisible: 10 }, 600);
		// header sits at the outer top padding; first row begins right after the
		// header Group (outer top pad + header group = 2 + 20.8 = 22.8).
		expect(r.header.top).toBeCloseTo(2, 5);
		expect(r.rows[0]?.top).toBeCloseTo(2 + r.header.height, 5);
		expect(r.rows[1]?.top).toBeCloseTo((r.rows[0]?.top ?? 0) + TRACE_ROW_HEIGHT, 5);
		// bottom outer padding (2) keeps total = header band + rows.
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 2 * TRACE_ROW_HEIGHT, 5);
	});

	it("row height is independent of title length (truncate → single line)", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const short = measureCollapsibleTrace({ items: [{ title: "hi" }], maxVisible: 10 }, 600);
		const long = measureCollapsibleTrace(
			{ items: [{ title: "x".repeat(500) }], maxVisible: 10 },
			600,
		);
		expect(long.height).toBeCloseTo(short.height, 5);
	});

	it("returns null-shaped empty measure for an empty item list", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const r = measureCollapsibleTrace({ items: [] }, 600);
		expect(r.itemCount).toBe(0);
		expect(r.height).toBe(0);
		expect(r.rows).toHaveLength(0);
		expect(r.blocks).toHaveLength(0);
	});
});

describe("measureCollapsibleTrace — maxVisible fold + show-earlier toggle", () => {
	it("N > maxVisible shows a toggle row + only the last maxVisible rows", async () => {
		const { measureCollapsibleTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureCollapsibleTrace({ items: toolRows(15), maxVisible: 10 }, 600);
		expect(r.rows).toHaveLength(10);
		expect(r.toggle).not.toBeNull();
		expect(r.toggle?.hiddenCount).toBe(5);
		expect(r.toggle?.showEarlier).toBe(false);
		// header band + toggle row + 10 rows.
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 11 * TRACE_ROW_HEIGHT, 5);
		// the visible rows are the LAST 10 (indices 5..14).
		expect(r.rows[0]?.itemIndex).toBe(5);
		expect(r.rows[9]?.itemIndex).toBe(14);
	});

	it("showEarlier reveals all rows (toggle stays, grows taller)", async () => {
		const { measureCollapsibleTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const collapsed = measureCollapsibleTrace({ items: toolRows(15), maxVisible: 10 }, 600);
		const expanded = measureCollapsibleTrace({ items: toolRows(15), maxVisible: 10 }, 600, {
			showEarlier: true,
		});
		expect(expanded.rows).toHaveLength(15);
		expect(expanded.toggle?.showEarlier).toBe(true);
		expect(expanded.rows[0]?.itemIndex).toBe(0);
		// header band + toggle + 15 rows.
		expect(expanded.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 16 * TRACE_ROW_HEIGHT, 5);
		expect(expanded.height).toBeGreaterThan(collapsed.height);
	});

	it("N === maxVisible shows no toggle", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const r = measureCollapsibleTrace({ items: toolRows(10), maxVisible: 10 }, 600);
		expect(r.toggle).toBeNull();
		expect(r.rows).toHaveLength(10);
	});
});

describe("measureCollapsibleTrace — collapseItems (folded to header only)", () => {
	it("collapseItems + not opened → header band only (≈24.8), no rows", async () => {
		const { measureCollapsibleTrace, TRACE_HEADER_BAND_HEIGHT } = await liveToolRun();
		const r = measureCollapsibleTrace({ items: toolRows(8), maxVisible: 10 }, 600, {
			collapseItems: true,
		});
		expect(r.collapsedToHeader).toBe(true);
		expect(r.rows).toHaveLength(0);
		expect(r.toggle).toBeNull();
		expect(r.header.hasChevron).toBe(true);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT, 5);
	});

	it("collapseItems + opened → rows revealed again", async () => {
		const { measureCollapsibleTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureCollapsibleTrace({ items: toolRows(4), maxVisible: 10 }, 600, {
			collapseItems: true,
			itemsOpened: true,
		});
		expect(r.collapsedToHeader).toBe(false);
		expect(r.rows).toHaveLength(4);
		expect(r.header.opened).toBe(true);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 4 * TRACE_ROW_HEIGHT, 5);
	});
});

describe("measureToolRunCountLine (L1/L2) — single fixed row", () => {
	it("is a single ≈24.16px row regardless of count", async () => {
		const { measureToolRunCountLine, TRACE_COUNT_LINE_HEIGHT } = await liveToolRun();
		const a = measureToolRunCountLine(3, 600);
		const b = measureToolRunCountLine(999, 600);
		expect(a.kind).toBe("tool");
		expect(a.count).toBe(3);
		expect(a.height).toBeCloseTo(TRACE_COUNT_LINE_HEIGHT, 5);
		expect(a.height).toBeCloseTo(24.16, 5);
		expect(b.height).toBeCloseTo(a.height, 5);
		expect(a.blocks).toHaveLength(1);
		expect(a.blocks[0]?.kind).toBe("fixed");
	});

	it("width-independent", async () => {
		const { measureToolRunCountLine } = await liveToolRun();
		const wide = measureToolRunCountLine(5, 2000);
		const narrow = measureToolRunCountLine(5, 80);
		expect(narrow.height).toBeCloseTo(wide.height, 5);
	});
});

describe("measureReasoningCountLine (L1/L2) — single fixed row", () => {
	it("is a single ≈24.16px reasoning row", async () => {
		const { measureReasoningCountLine, TRACE_COUNT_LINE_HEIGHT } = await liveToolRun();
		const r = measureReasoningCountLine(4, 600);
		expect(r.kind).toBe("reasoning");
		expect(r.count).toBe(4);
		expect(r.height).toBeCloseTo(TRACE_COUNT_LINE_HEIGHT, 5);
		expect(r.height).toBeCloseTo(24.16, 5);
	});
});

describe("measureActivityTrace (L1/L2)", () => {
	it("keeps auxiliary failures discoverable behind both folds without expanding their logs", async () => {
		const { measureActivityTrace } = await liveToolRun();
		const items = toolRows(12).map((row, index) => ({
			...row,
			status: index === 0 ? "fail" : "success",
			identity: { messageId: `event-${index}`, blockIndex: 0, auxiliary: true as const },
		}));
		const folded = measureActivityTrace(items, 600, { collapsed: true });
		expect(folded.header.failureCount).toBe(1);
		expect(folded.rows).toHaveLength(0);
		const visible = measureActivityTrace(items, 600);
		expect(visible.toggle?.failureCount).toBe(1);
		expect(visible.rows).toHaveLength(10);
		expect(visible.rows.every((row) => !row.expanded)).toBe(true);
	});
	it("a round fold's red failure text rides the header without changing its height", async () => {
		const { measureActivityTrace } = await liveToolRun();
		const plain = measureActivityTrace(toolRows(3), 600, { collapsed: true }, { count: "3 tools" });
		const withFailure = measureActivityTrace(
			toolRows(3),
			600,
			{ collapsed: true },
			{ label: "Process", count: "3 tools", failure: "1 failed" },
		);
		expect(withFailure.header).toMatchObject({ label: "Process", failureText: "1 failed" });
		expect(plain.header.failureText).toBeUndefined();
		expect(withFailure.height).toBe(plain.height);
	});
	it("L2 (default) → min(N,10) rows and NO header band", async () => {
		// The band is dropped once the rows are on screen: "Activity · 0 reasoning · 4
		// tools" above four rows that each name their own tool is a fixed per-turn cost
		// buying nothing. Only the outer padding remains above the first row.
		const { measureActivityTrace, TRACE_OUTER_PADDING_Y, TRACE_ROW_HEIGHT } = await liveToolRun();
		const r = measureActivityTrace(toolRows(4), 600);
		expect(r.variant).toBe("activity");
		expect(r.collapsedToHeader).toBe(false);
		expect(r.rows).toHaveLength(4);
		expect(r.header.visible).toBe(false);
		expect(r.header.height).toBe(0);
		expect(r.height).toBeCloseTo(TRACE_OUTER_PADDING_Y * 2 + 4 * TRACE_ROW_HEIGHT, 5);
		// The first row starts right after the outer top padding — nothing above it.
		expect(r.rows[0]?.top).toBeCloseTo(TRACE_OUTER_PADDING_Y, 5);
	});

	it("L1 (collapsed) → header band only (≈24.8)", async () => {
		const { measureActivityTrace, TRACE_HEADER_BAND_HEIGHT } = await liveToolRun();
		const r = measureActivityTrace(toolRows(9), 600, { collapsed: true });
		expect(r.collapsedToHeader).toBe(true);
		expect(r.rows).toHaveLength(0);
		// The band survives here because it IS the fold toggle: without it the whole
		// run sits behind nothing clickable.
		expect(r.header.visible).toBe(true);
		expect(r.header.hasChevron).toBe(true);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT, 5);
	});

	it("keeps the band once a collapsed fold is OPENED (its only way back)", async () => {
		// `collapseItems && itemsOpened` is the reader's own expansion of an L1 fold.
		// Dropping the band there would remove the control they just used, so it stays —
		// unlike the L2 default, which never had a fold to begin with.
		const { measureActivityTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureActivityTrace(toolRows(3), 600, { collapsed: true, itemsOpened: true });
		expect(r.header.visible).toBe(true);
		expect(r.header.opened).toBe(true);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 3 * TRACE_ROW_HEIGHT, 5);
	});

	it("caps at 10 visible rows with a toggle when N>10", async () => {
		const { measureActivityTrace } = await liveToolRun();
		const r = measureActivityTrace(toolRows(14), 600);
		expect(r.rows).toHaveLength(10);
		expect(r.toggle?.hiddenCount).toBe(4);
	});

	it("the 'show earlier' toggle sits at the top when there is no band", async () => {
		// The toggle row follows the header block in the stack, so a zero-height band
		// must leave it at the outer padding rather than 20.8px down (which would open
		// a gap the trace's own height never accounted for).
		const { measureActivityTrace, TRACE_OUTER_PADDING_Y, TRACE_ROW_HEIGHT } = await liveToolRun();
		const r = measureActivityTrace(toolRows(14), 600);
		expect(r.toggle?.top).toBeCloseTo(TRACE_OUTER_PADDING_Y, 5);
		expect(r.height).toBeCloseTo(TRACE_OUTER_PADDING_Y * 2 + 11 * TRACE_ROW_HEIGHT, 5);
	});
});

/**
 * The band is dropped for exactly one shape — an activity fold showing its rows —
 * and that scoping is the whole safety argument. `reasoning-steps` keeps it because
 * "Reasoning · 5 steps" is the only thing identifying that list, and a collapsed
 * activity fold keeps it because it is the fold's only control.
 */
describe("header band visibility is scoped to the activity fold", () => {
	it("reasoning-steps always keeps its labelled band", async () => {
		const { measureReasoningStepsTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureReasoningStepsTrace(stepRows(3), 600);
		expect(r.header.visible).toBe(true);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 3 * TRACE_ROW_HEIGHT, 5);
	});

	it("the generic collapsible variant keeps its band too", async () => {
		const { measureCollapsibleTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureCollapsibleTrace({ items: toolRows(2), maxVisible: 10 }, 600);
		expect(r.header.visible).toBe(true);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 2 * TRACE_ROW_HEIGHT, 5);
	});

	it("a hidden band is a zero-height block, still the FIRST block in the stack", async () => {
		// Kept in the stack rather than removed: it owns the outer top padding, and
		// `frame.blocks[0]` is read directly as the header.
		const { measureActivityTrace, TRACE_OUTER_PADDING_Y } = await liveToolRun();
		const r = measureActivityTrace(toolRows(2), 600);
		const first = r.blocks[0];
		expect(first?.kind).toBe("fixed");
		const headerBlock = first as PreparedFixedBlock | undefined;
		expect(headerBlock?.tag).toBe("trace-header");
		expect(headerBlock?.height).toBe(0);
		expect(r.header.top).toBeCloseTo(TRACE_OUTER_PADDING_Y, 5);
		// header + 2 rows + pad, exactly as before — no block was dropped.
		expect(r.blocks).toHaveLength(4);
	});
});

describe("measureReasoningStepsTrace — expandable markdown bodies", () => {
	it("a step with no body is a plain, non-expandable title row", async () => {
		const { measureReasoningStepsTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureReasoningStepsTrace(
			[
				{ title: "Step 0", key: "s0" },
				{ title: "Step 1", body: "", key: "s1" },
				{ title: "Step 2", body: null, key: "s2" },
			],
			600,
		);
		expect(r.variant).toBe("reasoning-steps");
		expect(r.maxVisible).toBe(5);
		expect(r.rows.every((row) => !row.expandable)).toBe(true);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 3 * TRACE_ROW_HEIGHT, 5);
	});

	it("rows are expandable when a body exists, but collapsed adds no height", async () => {
		const { measureReasoningStepsTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureReasoningStepsTrace(stepRows(3), 600);
		expect(r.rows.every((row) => row.expandable)).toBe(true);
		expect(r.rows.every((row) => !row.expanded)).toBe(true);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 3 * TRACE_ROW_HEIGHT, 5);
	});

	it("expanding a step adds bodyPadding*2 + markdown height under its row", async () => {
		const { measureReasoningStepsTrace, TRACE_BODY_PADDING_Y, traceBodyInnerWidth } =
			await liveToolRun();
		const { measureMarkdown } = await import("./measure-markdown");

		const body = "Hello world of reasoning.";
		const steps = [
			{ title: "Step 0", body: "irrelevant", key: "s0" },
			{ title: "Step 1", body, key: "s1" },
			{ title: "Step 2", body: "irrelevant", key: "s2" },
		];
		const collapsed = measureReasoningStepsTrace(steps, 600);
		const expanded = measureReasoningStepsTrace(steps, 600, { expandedIndices: [1] });

		const inner = traceBodyInnerWidth(600);
		const md = measureMarkdown(body, inner);
		const delta = TRACE_BODY_PADDING_Y * 2 + md.frame.contentHeight;

		expect(expanded.rows[1]?.expanded).toBe(true);
		expect(expanded.height).toBeCloseTo(collapsed.height + delta, 5);
		// The expanded row carries the markdown body + geometry for the renderer.
		expect(expanded.rows[1]?.body).not.toBeNull();
		expect(expanded.rows[1]?.body?.blocks.length).toBeGreaterThan(0);
		expect(expanded.rows[1]?.bodyLeft).toBe(inner === 600 ? 0 : 600 - inner);
	});

	it("a taller markdown body makes the expanded step taller", async () => {
		const { measureReasoningStepsTrace } = await liveToolRun();
		const shortBody = [{ title: "S", body: "One line.", key: "s" }];
		const longBody = [{ title: "S", body: "Para one.\n\nPara two.\n\nPara three.", key: "s" }];
		const shortR = measureReasoningStepsTrace(shortBody, 600, { expandedIndices: [0] });
		const longR = measureReasoningStepsTrace(longBody, 600, { expandedIndices: [0] });
		expect(longR.height).toBeGreaterThan(shortR.height);
	});

	it("body wraps to more lines as width shrinks (taller)", async () => {
		const { measureReasoningStepsTrace } = await liveToolRun();
		const body = "one two three four five six seven eight nine ten eleven twelve thirteen";
		const steps = [{ title: "S", body, key: "s" }];
		const wide = measureReasoningStepsTrace(steps, 2000, { expandedIndices: [0] });
		const narrow = measureReasoningStepsTrace(steps, 160, { expandedIndices: [0] });
		expect(narrow.height).toBeGreaterThan(wide.height);
	});

	it("an expandedIndex on a body-less step still adds no height", async () => {
		// There is no level that suppresses bodies any more (the old `titlesOnly`), so
		// the only thing that can keep a row flat is having nothing to reveal.
		const { measureReasoningStepsTrace, TRACE_HEADER_BAND_HEIGHT, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const r = measureReasoningStepsTrace(
			[
				{ title: "Step 0", key: "s0" },
				{ title: "Step 1", body: "   ", key: "s1" },
			],
			600,
			{ expandedIndices: [0, 1] },
		);
		expect(r.rows.every((row) => !row.expanded)).toBe(true);
		expect(r.height).toBeCloseTo(TRACE_HEADER_BAND_HEIGHT + 2 * TRACE_ROW_HEIGHT, 5);
	});
});

describe("block / frame shape", () => {
	it("produces header + rows + trailing pad fixed blocks with matching frame", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const r = measureCollapsibleTrace({ items: toolRows(2), maxVisible: 10 }, 512);
		// header + 2 rows + pad = 4 blocks (no toggle at N<=maxVisible).
		expect(r.blocks).toHaveLength(4);
		expect(r.blocks.every((b) => b.kind === "fixed")).toBe(true);
		expect(r.frame.contentHeight).toBeCloseTo(r.height, 5);
		expect(r.usedWidth).toBe(512);
		expect(r.contentWidth).toBe(512);
	});
});

/**
 * `identity` turns a folded row into an interactive block (right-click / swipe /
 * multi-select). It is a pure renderer passthrough and MUST NOT influence layout:
 * the interaction wrapper draws selection with `outline` (no box-model effect) and
 * portals its menus/modals. This guards the zero-DOM height contract — if someone
 * ever reads `identity` in the measure math, these go red.
 */
describe("row identity is height-neutral", () => {
	const withIdentity = (rows: ReturnType<typeof toolRows>) =>
		rows.map((row, i) => ({
			...row,
			identity: {
				messageId: "m1",
				blockIndex: i,
				blockIndices: [i, i + 1],
				toolUseId: `tu-${i}`,
				toolName: "Read",
			},
		}));

	it("does not change the collapsed or expanded trace height", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const plain = toolRows(3);
		for (const width of [320, 512, 900]) {
			const a = measureCollapsibleTrace({ items: plain, maxVisible: 10 }, width);
			const b = measureCollapsibleTrace({ items: withIdentity(plain), maxVisible: 10 }, width);
			expect(b.height).toBe(a.height);
			expect(b.frame.contentHeight).toBe(a.frame.contentHeight);
			expect(b.rows.map((r) => r.top)).toEqual(a.rows.map((r) => r.top));
			expect(b.rows.map((r) => r.blockHeight)).toEqual(a.rows.map((r) => r.blockHeight));
		}
	});

	it("does not change height when rows fold behind 'show earlier'", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const plain = toolRows(14);
		const a = measureCollapsibleTrace({ items: plain, maxVisible: 10 }, 512);
		const b = measureCollapsibleTrace({ items: withIdentity(plain), maxVisible: 10 }, 512);
		expect(b.height).toBe(a.height);
		expect(b.toggle?.top).toBe(a.toggle?.top);
	});

	it("passes identity through to the measured rows unchanged", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const r = measureCollapsibleTrace({ items: withIdentity(toolRows(2)), maxVisible: 10 }, 512);
		expect(r.rows[0]?.identity).toEqual({
			messageId: "m1",
			blockIndex: 0,
			blockIndices: [0, 1],
			toolUseId: "tu-0",
			toolName: "Read",
		});
	});

	it("leaves identity undefined when the row carries none", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const r = measureCollapsibleTrace({ items: toolRows(2), maxVisible: 10 }, 512);
		expect(r.rows[0]?.identity).toBeUndefined();
	});
});

/**
 * `unitId` is the LOD-independent identity of a row's content — the same string the
 * full card carries at L3+, so the two renderings of one tool call can be paired
 * across a level change. Like `identity` it is a pure renderer passthrough (emitted
 * as `data-nf-unit`) and must never reach the height math.
 */
describe("row unitId is height-neutral", () => {
	const withUnitId = (rows: ReturnType<typeof toolRows>) =>
		rows.map((row, i) => ({ ...row, unitId: `tool-tu-${i}` }));

	it("does not change any measured geometry", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const plain = toolRows(3);
		for (const width of [320, 512, 900]) {
			const a = measureCollapsibleTrace({ items: plain, maxVisible: 10 }, width);
			const b = measureCollapsibleTrace({ items: withUnitId(plain), maxVisible: 10 }, width);
			expect(b.height).toBe(a.height);
			expect(b.rows.map((r) => r.top)).toEqual(a.rows.map((r) => r.top));
			expect(b.rows.map((r) => r.blockHeight)).toEqual(a.rows.map((r) => r.blockHeight));
		}
	});

	it("reaches the measured rows unchanged, and stays undefined when absent", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const withIds = measureCollapsibleTrace(
			{ items: withUnitId(toolRows(2)), maxVisible: 10 },
			512,
		);
		expect(withIds.rows.map((r) => r.unitId)).toEqual(["tool-tu-0", "tool-tu-1"]);
		const without = measureCollapsibleTrace({ items: toolRows(2), maxVisible: 10 }, 512);
		expect(without.rows[0]?.unitId).toBeUndefined();
	});
});

/**
 * A folded row now shows its OUTCOME (status glyph) and its DURATION, so a reader
 * who drops to a low LOD no longer loses "did it fail" and "how long did it take".
 *
 * Both additions are render-only, and that is exactly what has to be proven: they
 * sit inside the row's existing 16.8px content lane, so a row carrying them must
 * measure identically to one that does not. If either ever grew the row, every
 * committed row below it would shift the moment a live status transition landed —
 * the stable-height invariant this whole layer is built around.
 */
describe("row status + timing are height-neutral", () => {
	const withStatusAndTiming = (rows: ReturnType<typeof toolRows>) =>
		rows.map((row, i) => ({
			...row,
			status: i === 0 ? "running" : i === 1 ? "fail" : "success",
			timing: { createdAt: 1_000 * i, completedAt: 1_000 * i + 4_200, durationMs: 4_200 },
		}));

	it("changes no measured geometry, at any width", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const plain = toolRows(3);
		for (const width of [320, 512, 900]) {
			const a = measureCollapsibleTrace({ items: plain, maxVisible: 10 }, width);
			const b = measureCollapsibleTrace(
				{ items: withStatusAndTiming(plain), maxVisible: 10 },
				width,
			);
			expect(b.height).toBe(a.height);
			expect(b.rows.map((r) => r.top)).toEqual(a.rows.map((r) => r.top));
			expect(b.rows.map((r) => r.blockHeight)).toEqual(a.rows.map((r) => r.blockHeight));
		}
	});

	it("a status TRANSITION cannot move the row (the live case)", async () => {
		// The real failure mode is temporal: one row walks streaming → running →
		// success while the reader is looking at it. Every step must land on the same
		// geometry, not merely "with vs without".
		const { measureCollapsibleTrace } = await liveToolRun();
		const heights = new Set<number>();
		for (const status of ["streaming", "running", "success", "fail", "cancelled", ""]) {
			const r = measureCollapsibleTrace(
				{ items: [{ ...toolRows(1)[0], status }], maxVisible: 10 },
				512,
			);
			heights.add(r.height);
			expect(r.rows[0]?.blockHeight).toBeCloseTo(22.16, 5);
		}
		expect(heights.size).toBe(1);
	});

	it("a row's reflection status is height-neutral too", async () => {
		// `reflectionStatus` is a pure renderer passthrough (it picks the shimmer colour
		// when a gate is deliberating). Like `status` it must never reach the height math.
		const { measureCollapsibleTrace } = await liveToolRun();
		const base = toolRows(1)[0];
		const heights = new Set<number>();
		for (const reflectionStatus of [undefined, "running", "confirmed", "awaiting_user"]) {
			const r = measureCollapsibleTrace(
				{ items: [{ ...base, status: "pending", reflectionStatus }], maxVisible: 10 },
				512,
			);
			heights.add(r.height);
			expect(r.rows[0]?.blockHeight).toBeCloseTo(22.16, 5);
		}
		expect(heights.size).toBe(1);
		// And it reaches the measured row unchanged, so the renderer can read it.
		const withGate = measureCollapsibleTrace(
			{ items: [{ ...base, status: "pending", reflectionStatus: "running" }], maxVisible: 10 },
			512,
		);
		expect(withGate.rows[0]?.reflectionStatus).toBe("running");
		const without = measureCollapsibleTrace({ items: [base], maxVisible: 10 }, 512);
		expect(without.rows[0]?.reflectionStatus).toBeUndefined();
	});

	it("a row's `+N -N` line counts are height-neutral", async () => {
		// `diffStats` is a pure renderer passthrough in the same lane as `status` and
		// `timing`: one nowrap span inside the row's fixed 22.16px line. If it ever
		// reached the height math, every Write/Edit row in a fold would be a different
		// height from its neighbours.
		const { measureCollapsibleTrace } = await liveToolRun();
		const base = toolRows(1)[0];
		const heights = new Set<number>();
		for (const diffStats of [
			null,
			{ added: 0, removed: 0 },
			{ added: 1, removed: 1 },
			// A four-digit pair is the widest realistic figure; it must not wrap the row.
			{ added: 4820, removed: 3910 },
		]) {
			const r = measureCollapsibleTrace({ items: [{ ...base, diffStats }], maxVisible: 10 }, 512);
			heights.add(r.height);
			expect(r.rows[0]?.blockHeight).toBeCloseTo(22.16, 5);
		}
		expect(heights.size).toBe(1);
	});

	it("passes `+N -N` through to the measured row, defaulting to null", async () => {
		// The renderer reads this off the measured payload, so it has to arrive intact.
		// Null (not `{0,0}`) is the "unknown" encoding — see `resolveFileDiffStats`.
		const { measureCollapsibleTrace } = await liveToolRun();
		const base = toolRows(1)[0];
		const withStats = measureCollapsibleTrace(
			{ items: [{ ...base, diffStats: { added: 12, removed: 3 } }], maxVisible: 10 },
			512,
		);
		expect(withStats.rows[0]?.diffStats).toEqual({ added: 12, removed: 3 });
		const without = measureCollapsibleTrace({ items: [base], maxVisible: 10 }, 512);
		expect(without.rows[0]?.diffStats).toBeNull();
	});

	it("a row's painted duration is height-neutral", async () => {
		// `displayDurationMs` shares the lane `status` / `timing` / `diffStats` occupy:
		// one nowrap span inside the fixed 22.16px line. Widths included because the
		// figure it replaces can be SHORTER (`1s` for `20s`) or longer (`1m30s`), and a
		// row whose height depended on its own text width would betray that here.
		const { measureCollapsibleTrace } = await liveToolRun();
		const base = { ...toolRows(1)[0], timing: { createdAt: 0, durationMs: 20_000 } };
		const heights = new Set<number>();
		for (const displayDurationMs of [undefined, null, 0, 1_200, 90_000, 3_600_000]) {
			for (const width of [320, 512, 900]) {
				const r = measureCollapsibleTrace(
					{ items: [{ ...base, displayDurationMs }], maxVisible: 10 },
					width,
				);
				heights.add(Math.round(r.height * 1000));
				expect(r.rows[0]?.blockHeight).toBeCloseTo(22.16, 5);
			}
		}
		// Width does not change a single row's height either, so one value for all.
		expect(heights.size).toBe(1);
	});

	it("passes the painted duration through, defaulting to null", async () => {
		// The renderer paints `displayDurationMs ?? timing.durationMs`, so a dropped
		// passthrough would silently fall back to the 20s span this field exists to
		// replace — a wrong number that still looks like a measurement.
		const { measureCollapsibleTrace } = await liveToolRun();
		const base = { ...toolRows(1)[0], timing: { createdAt: 0, durationMs: 20_000 } };
		const withFigure = measureCollapsibleTrace(
			{ items: [{ ...base, displayDurationMs: 1_200 }], maxVisible: 10 },
			512,
		);
		expect(withFigure.rows[0]?.displayDurationMs).toBe(1_200);
		// And the full span survives alongside it: the popover's "Total" needs it.
		expect(withFigure.rows[0]?.timing?.durationMs).toBe(20_000);
		const without = measureCollapsibleTrace({ items: [base], maxVisible: 10 }, 512);
		expect(without.rows[0]?.displayDurationMs).toBeNull();
	});

	it("the five-state SHIMMER cannot move the row either", async () => {
		// A row now animates in one of five states (neutral / purple / blue, plus a
		// one-shot green / red) derived from `status` + `shimmer`. That is safe ONLY
		// because the row shimmer recolours its own text rather than adding a box
		// (frontend/styles/trace-shimmer.css) — a card-style `::after` overlay would need
		// `position: relative` on a row the measure layer positions absolutely.
		//
		// This asserts the measure side of that contract: neither input is readable as
		// geometry. Every combination — including a row carrying both — lands on one
		// height.
		const { measureCollapsibleTrace } = await liveToolRun();
		const base = toolRows(1)[0];
		const heights = new Set<number>();
		for (const shimmer of [undefined, false, true]) {
			for (const status of [undefined, "streaming", "running", "success", "fail"]) {
				const r = measureCollapsibleTrace(
					{ items: [{ ...base, ...(status ? { status } : {}), shimmer }], maxVisible: 10 },
					512,
				);
				heights.add(r.height);
				expect(r.rows[0]?.blockHeight).toBeCloseTo(22.16, 5);
			}
		}
		expect(heights.size).toBe(1);
	});

	it("normalizes the stamps once, in the measure layer", async () => {
		// The renderer must never re-parse wire shapes; it indexes `row.timing`
		// directly. Absent timing stays null so the row draws no slot at all.
		const { measureCollapsibleTrace } = await liveToolRun();
		const r = measureCollapsibleTrace(
			{
				items: [
					{ ...toolRows(1)[0], status: "success", timing: { createdAt: 5, durationMs: 900 } },
					{ ...toolRows(2)[1], key: "t-plain" },
				],
				maxVisible: 10,
			},
			512,
		);
		expect(r.rows[0]?.status).toBe("success");
		expect(r.rows[0]?.timing).toMatchObject({ createdAt: 5, durationMs: 900 });
		// A row that carried neither reports both as null, not undefined — so the
		// renderer's `row.timing ? …` gate is a single unambiguous check.
		expect(r.rows[1]?.status).toBeNull();
		expect(r.rows[1]?.timing).toBeNull();
	});

	it("the status slot fits inside the row's content lane (why it is free)", async () => {
		// The arithmetic reason the assertions above hold: the xs text line dominates
		// every glyph in the row, so adding a 12px slot cannot raise the max.
		const m = await liveToolRun();
		expect(m.TRACE_ROW_STATUS).toBeLessThan(m.TRACE_XS_LINE_BASELINE);
		expect(m.TRACE_ROW_CONTENT).toBeCloseTo(m.TRACE_XS_LINE, 5);
	});
});

// ── Drill-down: an expanded tool row nests a real tool card ───────────────────

/** A minimal ToolCallData with a capped code detail (the common Read shape). */
function drillCard(text = "line\n".repeat(4)): import("./measure-tool-call").ToolCallData {
	return {
		toolName: "Read",
		summary: "src/index.ts",
		category: "read" as const,
		status: "success" as const,
		toolUseId: "tu-0",
		detail: {
			kind: "sections",
			sections: [
				{
					key: "output.main",
					label: "output",
					body: {
						kind: "capped",
						cap: "code",
						id: '["tu-0","output.main"]',
						source: "output.main",
						format: "code",
						live: false,
						followTarget: { kind: "end" },
						text,
					},
				},
			],
		},
	};
}

describe("trace row drill-down", () => {
	/** N tool rows, all drillable; `cards` marks which of them carry a card. */
	function drillRows(n: number, cards: readonly number[] = []) {
		const carry = new Set(cards);
		return toolRows(n).map((row, i) => ({
			...row,
			canDrillDown: true,
			...(carry.has(i) ? { card: drillCard() } : {}),
		}));
	}

	it("canDrillDown makes a row expandable WITHOUT changing its collapsed height", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const plain = measureCollapsibleTrace({ items: toolRows(3), maxVisible: 10 }, 600);
		const drill = measureCollapsibleTrace({ items: drillRows(3), maxVisible: 10 }, 600);
		// The chevron replaces the "•" in the same fixed 12px slot → zero cost.
		expect(drill.height).toBeCloseTo(plain.height, 5);
		expect(drill.rows.map((r) => r.blockHeight)).toEqual(plain.rows.map((r) => r.blockHeight));
		expect(plain.rows[0]?.expandable).toBe(false);
		expect(drill.rows[0]?.expandable).toBe(true);
		expect(drill.rows[0]?.canDrillDown).toBe(true);
		// Not opened → no card was measured at all.
		expect(drill.rows[0]?.cardMeasured).toBeNull();
	});

	it("a drillable row with no card yet stays exactly as tall as a plain row", async () => {
		const { measureCollapsibleTrace, TRACE_ROW_HEIGHT } = await liveToolRun();
		// expandedIndices names row 1, but the adapter has not supplied its card
		// (the state and the payload land on separate renders). The row must not
		// reserve space for content it does not have.
		const r = measureCollapsibleTrace({ items: drillRows(3), maxVisible: 10 }, 600, {
			expandedIndices: [1],
		});
		expect(r.rows[1]?.cardMeasured).toBeNull();
		expect(r.rows[1]?.blockHeight).toBeCloseTo(TRACE_ROW_HEIGHT, 5);
	});

	it("expanding a tool row makes the row block exactly the nested card", async () => {
		const { measureCollapsibleTrace, TRACE_ROW_HEIGHT } = await liveToolRun();
		const items = drillRows(3, [1]);
		const collapsed = measureCollapsibleTrace({ items, maxVisible: 10 }, 600);
		const expanded = measureCollapsibleTrace({ items, maxVisible: 10 }, 600, {
			expandedIndices: [1],
		});
		// `cardMeasured` is a union now (a subagent row drills into its own card), so
		// a tool-card assertion narrows explicitly — `cardKind` is the discriminant.
		expect(expanded.rows[1]?.cardKind).toBe("tool-call");
		const card = expanded.rows[1]?.cardMeasured as MeasuredToolCall | null | undefined;
		expect(card).not.toBeNull();
		expect(card?.effectiveOpened).toBe(true);
		// The drilled-in row block IS the card: the summary row is not painted, so no
		// TRACE_ROW_HEIGHT / body padding is added on top of the card's own height.
		expect(expanded.rows[1]?.blockHeight).toBeCloseTo(card?.height ?? 0, 5);
		expect(expanded.height).toBeCloseTo(
			collapsed.height - TRACE_ROW_HEIGHT + (card?.height ?? 0),
			5,
		);
		// Rows after the expanded one shift down by exactly the net growth.
		expect(expanded.rows[2]?.top).toBeCloseTo(
			(collapsed.rows[2]?.top ?? 0) - TRACE_ROW_HEIGHT + (card?.height ?? 0),
			5,
		);
	});

	it("the nested card fills the full row width (no indented body lane)", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const r = measureCollapsibleTrace({ items: drillRows(2, [0]), maxVisible: 10 }, 600, {
			expandedIndices: [0],
		});
		// The card is measured against the row's FULL content width (it replaces the
		// summary row instead of nesting under it), so there is no pl/border to deduct.
		expect(r.rows[0]?.cardMeasured?.usedWidth).toBeCloseTo(600, 5);
	});

	it("exposes the card header rect for the drill-down header morph", async () => {
		const { measureCollapsibleTrace, TRACE_ROW_HEIGHT } = await liveToolRun();
		const { CARD_BORDER, CARD_PADDING, headerRowHeight } = await import("./measure-tool-call");
		const r = measureCollapsibleTrace({ items: drillRows(2, [0]), maxVisible: 10 }, 600, {
			expandedIndices: [0],
		});
		const row = r.rows[0];
		// Drilled-in row: the header morph target is the card's header, sitting at
		// border + padding inside the row block (which starts at the card's top).
		expect(row?.drillHeader).not.toBeNull();
		expect(row?.drillHeader?.top).toBeCloseTo(CARD_BORDER + CARD_PADDING, 5);
		expect(row?.drillHeader?.left).toBeCloseTo(CARD_BORDER + CARD_PADDING, 5);
		expect(row?.drillHeader?.height).toBeCloseTo(headerRowHeight(), 5);
		expect(row?.drillHeader?.width).toBeCloseTo(600 - 2 * (CARD_BORDER + CARD_PADDING), 5);
		// A folded row has no card and therefore no morph target.
		expect(r.rows[1]?.drillHeader).toBeNull();
		expect(r.rows[1]?.blockHeight).toBeCloseTo(TRACE_ROW_HEIGHT, 5);
	});

	it("opens at every LOD a fold exists at (L1-L4 collapse a standalone card)", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		// `resolveToolCallOpened` returns false for L1-L4, so without the drill-down's
		// lodUserOverride the reader's click would open an empty header.
		for (const lod of [1, 2, 3, 4] as const) {
			const r = measureCollapsibleTrace(
				{ items: drillRows(1, [0]), maxVisible: 10 },
				600,
				{ expandedIndices: [0] },
				lod,
			);
			const card = r.rows[0]?.cardMeasured as MeasuredToolCall | null | undefined;
			expect(card?.effectiveOpened).toBe(true);
			expect(card?.detail).not.toBeNull();
		}
	});

	it("a bigger payload makes the drilled-in row taller (up to the cap)", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const small = measureCollapsibleTrace(
			{ items: [{ title: "t", canDrillDown: true, card: drillCard("a\nb\n") }], maxVisible: 10 },
			600,
			{ expandedIndices: [0] },
		);
		const big = measureCollapsibleTrace(
			{
				items: [{ title: "t", canDrillDown: true, card: drillCard("x\n".repeat(10)) }],
				maxVisible: 10,
			},
			600,
			{ expandedIndices: [0] },
		);
		expect(big.height).toBeGreaterThan(small.height);
	});

	it("a card wins over a markdown bodyText (mutually exclusive reveal channels)", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		const r = measureCollapsibleTrace(
			{
				items: [
					{ title: "t", canDrillDown: true, card: drillCard(), bodyText: "# would be markdown" },
				],
				maxVisible: 10,
			},
			600,
			{ expandedIndices: [0] },
		);
		expect(r.rows[0]?.cardMeasured).not.toBeNull();
		expect(r.rows[0]?.body).toBeNull();
	});

	it("only the named row opens; its siblings stay at the fixed row height", async () => {
		const { measureCollapsibleTrace, TRACE_ROW_HEIGHT } = await liveToolRun();
		const r = measureCollapsibleTrace({ items: drillRows(4, [0, 1, 2, 3]), maxVisible: 10 }, 600, {
			expandedIndices: [2],
		});
		expect(r.rows.map((row) => row.cardMeasured != null)).toEqual([false, false, true, false]);
		for (const index of [0, 1, 3]) {
			expect(r.rows[index]?.blockHeight).toBeCloseTo(TRACE_ROW_HEIGHT, 5);
		}
	});

	it("indices address the ORIGINAL item list, not the visible slice", async () => {
		const { measureCollapsibleTrace } = await liveToolRun();
		// 14 rows, maxVisible 10 → the first 4 fold away, so visible row 0 is item 4.
		const r = measureCollapsibleTrace({ items: drillRows(14, [11]), maxVisible: 10 }, 600, {
			expandedIndices: [11],
		});
		const opened = r.rows.filter((row) => row.cardMeasured != null);
		expect(opened).toHaveLength(1);
		expect(opened[0]?.itemIndex).toBe(11);
	});

	it("measureActivityTrace forwards the drill-down", async () => {
		const { measureActivityTrace, TRACE_ROW_HEIGHT } = await liveToolRun();
		const rows = [{ title: "Read · a.ts", canDrillDown: true, card: drillCard(), key: "t-0" }];
		const activity = measureActivityTrace(rows, 600, { expandedIndices: [0] }, {}, 2);
		expect(activity.rows[0]?.cardMeasured).not.toBeNull();
		expect(activity.rows[0]?.blockHeight).toBeGreaterThan(TRACE_ROW_HEIGHT);
	});

	it("an activity reasoning row expands its markdown body (not a card)", async () => {
		// The L1/L2 fold's reasoning rows carry `bodyText`; tool rows carry `card`.
		// Both make a row expandable, through channels that must stay distinct.
		const { measureActivityTrace, TRACE_BODY_PADDING_Y, traceBodyInnerWidth, TRACE_ROW_HEIGHT } =
			await liveToolRun();
		const { measureMarkdown } = await import("./measure-markdown");
		const body = "Considered the cache key, then the width settle loop.";
		const rows = [{ title: "Check the cache", bodyText: body, key: "r-run0-0" }];
		const collapsed = measureActivityTrace(rows, 600, {}, {}, 2);
		const expanded = measureActivityTrace(rows, 600, { expandedIndices: [0] }, {}, 2);
		const md = measureMarkdown(body, traceBodyInnerWidth(600));
		expect(collapsed.rows[0]?.expandable).toBe(true);
		expect(collapsed.rows[0]?.expanded).toBe(false);
		expect(collapsed.rows[0]?.blockHeight).toBeCloseTo(TRACE_ROW_HEIGHT, 5);
		expect(expanded.rows[0]?.cardMeasured).toBeNull();
		expect(expanded.rows[0]?.body).not.toBeNull();
		expect(expanded.height).toBeCloseTo(
			collapsed.height + TRACE_BODY_PADDING_Y * 2 + md.frame.contentHeight,
			5,
		);
	});
});

// ── Drill-down: an AGENT row nests a real SUBAGENT card ──────────────────────
//
// A folded Agent/Task/Send row used to reveal the GENERIC tool card, because the
// measure layer had only one drill-down path. The card the same call renders as at
// L3+ is the subagent card, so the two levels showed different things for one call
// — and nothing failed, since a tool card renders any payload it is handed.

/** A minimal SubagentCardData (the shape the adapter's subagent branch builds). */
function drillSubagentCard(overrides: Record<string, unknown> = {}) {
	return {
		agentType: "explore",
		description: "trace the vlist path",
		prompt: "look at the fold",
		toolUseId: "tu-a",
		isTerminal: true,
		isActive: false,
		status: "success",
		recentCallCount: 2,
		recentCallNames: ["Read", "Grep"],
		hasRecentCallsButton: true,
		resultText: "found it",
		...overrides,
	};
}

describe("trace row drill-down — subagent card", () => {
	const subRow = (card = drillSubagentCard()) => [
		{
			title: "Agent · trace the vlist path",
			hasIcon: true,
			key: "tool-tu-a",
			canDrillDown: true,
			card,
			cardKind: "subagent-card" as const,
		},
	];

	it("measures the SUBAGENT card, not the tool card", async () => {
		const { measureActivityTrace } = await liveToolRun();
		const { measureSubagentCard } = await import("./measure-subagent");
		const r = measureActivityTrace(subRow(), 600, { expandedIndices: [0] }, {}, 2);
		const row = r.rows[0];
		expect(row?.cardKind).toBe("subagent-card");
		const card = row?.cardMeasured as MeasuredSubagent | null | undefined;
		expect(card).not.toBeNull();
		// A subagent measure result, identified by fields only IT has.
		expect(card?.effectiveExpanded).toBe(true);
		expect(card?.recentRowCount).toBe(2);
		// Byte-for-byte the geometry the standalone card reports at the same width —
		// one measure function, so the two levels cannot drift.
		const standalone = measureSubagentCard(drillSubagentCard(), 600, 2, {
			lodUserOverride: true,
			isRecent: true,
			inRun: false,
			isLast: true,
		});
		expect(card?.height).toBeCloseTo(standalone.height, 5);
	});

	it("the drilled-in row block IS the card (no summary row above it)", async () => {
		const { measureActivityTrace, TRACE_ROW_HEIGHT } = await liveToolRun();
		const rows = subRow();
		const collapsed = measureActivityTrace(rows, 600, {}, {}, 2);
		const expanded = measureActivityTrace(rows, 600, { expandedIndices: [0] }, {}, 2);
		const card = expanded.rows[0]?.cardMeasured;
		expect(expanded.rows[0]?.blockHeight).toBeCloseTo(card?.height ?? 0, 5);
		expect(expanded.height).toBeCloseTo(
			collapsed.height - TRACE_ROW_HEIGHT + (card?.height ?? 0),
			5,
		);
		// Collapsed costs exactly a plain row: the payload is not even looked at.
		expect(collapsed.rows[0]?.cardMeasured).toBeNull();
		expect(collapsed.rows[0]?.blockHeight).toBeCloseTo(TRACE_ROW_HEIGHT, 5);
	});

	it("points the header morph at the DESCRIPTION line, not the badge row", async () => {
		// The folded row showed `Agent · description`; the line that takes its place in
		// the card is the description, since the badge row above it carries chips rather
		// than that text. Pure arithmetic over the subagent card's own chrome.
		const { measureActivityTrace } = await liveToolRun();
		const { badgeRowHeight, CARD_BORDER, CARD_PADDING, DESC_LEFT, DESC_MARGIN_TOP } = await import(
			"./measure-subagent"
		);
		const { typographyMetrics } = await import("../pretext-fonts");
		const XS_LINE_HEIGHT = typographyMetrics().line.xs;
		const r = measureActivityTrace(subRow(), 600, { expandedIndices: [0] }, {}, 2);
		const drill = r.rows[0]?.drillHeader;
		expect(drill).not.toBeNull();
		expect(drill?.top).toBeCloseTo(
			CARD_BORDER + CARD_PADDING + badgeRowHeight() + DESC_MARGIN_TOP,
			5,
		);
		expect(drill?.left).toBeCloseTo(CARD_BORDER + CARD_PADDING + DESC_LEFT, 5);
		expect(drill?.height).toBeCloseTo(XS_LINE_HEIGHT, 5);
		expect(drill?.width).toBeCloseTo(600 - 2 * (CARD_BORDER + CARD_PADDING) - DESC_LEFT, 5);
	});

	it("an absent cardKind still means the TOOL card (every old producer)", async () => {
		const { measureActivityTrace } = await liveToolRun();
		const r = measureActivityTrace(
			[{ title: "Read · a.ts", canDrillDown: true, card: drillCard(), key: "t-0" }],
			600,
			{ expandedIndices: [0] },
			{},
			2,
		);
		expect(r.rows[0]?.cardKind).toBe("tool-call");
		expect((r.rows[0]?.cardMeasured as MeasuredToolCall | null)?.toolName).toBe("Read");
	});

	it("a collapsed subagent row is exactly as tall as any other trace row", async () => {
		// Height-neutral while folded: the chevron shares the dot's 12px slot, so the
		// only cost of drill-ability is paid when the reader opens it.
		const { measureActivityTrace } = await liveToolRun();
		const plain = measureActivityTrace(
			[{ title: "Agent · trace the vlist path", hasIcon: true, key: "tool-tu-a" }],
			600,
			{},
			{},
			2,
		);
		const drillable = measureActivityTrace(subRow(), 600, {}, {}, 2);
		expect(drillable.height).toBeCloseTo(plain.height, 5);
	});
});
