import { beforeAll, describe, expect, it } from "bun:test";
import { installCanvasStub } from "./test-canvas-stub";

// Install the deterministic canvas stub BEFORE importing any pretext-backed
// module (measure-subagent → measure-markdown / measure-permission call pretext
// at prepare time).
beforeAll(() => {
	installCanvasStub();
});

const WIDTH = 600;

/** Minimal terminal card: a finished agent with a short description. */
const BASE = {
	agentType: "explore",
	description: "Investigate the auth flow",
	isTerminal: true,
};

describe("delegation geometry", () => {
	it.each([1, 2, 3, 4, 5] as const)(
		"L%i folds by default and follows only explicit preferences",
		async (lod) => {
			const { measureSubagentCard, CARD_PADDING } = await import("./measure-subagent");
			for (const compactAuxiliaryContent of [true, false])
				for (const isActive of [true, false])
					for (const isRecent of [true, false]) {
						const opts = { compactAuxiliaryContent, isActive, isRecent };
						const folded = measureSubagentCard(BASE, WIDTH, lod, opts);
						expect(folded.effectiveExpanded).toBe(false);
						expect(folded.viewportHeight).toBe(folded.headerHeight);
						expect(folded.headerHeight).toBeCloseTo(2 * CARD_PADDING + 22.16, 4);
						expect(measureSubagentCard(BASE, WIDTH, lod, { ...opts, opened: false }).height).toBe(
							folded.height,
						);
						const opened = measureSubagentCard(BASE, WIDTH, lod, { ...opts, opened: true });
						expect(opened.effectiveExpanded).toBe(true);
						expect(opened.height).toBeGreaterThan(folded.height);
						expect(
							measureSubagentCard(BASE, WIDTH, lod, { ...opts, lodUserOverride: true }).height,
						).toBe(opened.height);
					}
		},
	);
	it.each([false, true])(
		"asynchronous content replaces fixed slots (opened=%s)",
		async (opened) => {
			const { measureSubagentCard, BLOCK_PADDING_BOTTOM } = await import("./measure-subagent");
			const { bareRowMetrics } = await import("@shared/pretext-layout/row-metrics");
			for (const width of [220, 342, 900])
				for (const inRun of [false, true]) {
					const opts = { inRun, opened };
					const initial = measureSubagentCard({ ...BASE, isTerminal: false }, width, 5, opts);
					expect(initial.recentCallsHeight).toBe(
						opened ? 3 * bareRowMetrics().height + BLOCK_PADDING_BOTTOM : 0,
					);
					for (const count of [0, 1, 2, 3, 5]) {
						const m = measureSubagentCard(
							{
								...BASE,
								description: "长任务".repeat(300),
								launchStatus: "started",
								recentCallCount: count,
								hasRecentCallsButton: true,
								delegation: { title: "title", address: "a/b", late: null },
								promptBody: bodyFixture("input.prompt", "text"),
								resultBody: bodyFixture("output.main", "result".repeat(4000)),
								nestedTotal: 42,
							},
							width,
							5,
							opts,
						);
						expect(m.height).toBe(initial.height);
						expect(m.headerHeight).toBe(initial.headerHeight);
						expect(m.contentHeight).toBe(m.viewportHeight);
						expect(m.viewportHeight).toBe(m.headerHeight + m.metadataHeight + m.recentCallsHeight);
						expect(m.recentRowCount).toBe(opened ? Math.min(3, count) : 0);
						expect(m.resultMeasured).toBeNull();
						expect(m.promptMeasured).toBeNull();
						// Successful launch text is never treated as a child result.
						expect(m.hasResult).toBe(false);
						const historical = measureSubagentCard(
							{ ...BASE, resultBody: bodyFixture("output.main", "done") },
							width,
							5,
							opts,
						);
						expect(historical.hasResult).toBe(true);
						expect(historical.height).toBe(initial.height);
						expect(m.hasPrompt).toBe(true);
					}
				}
		},
	);
	it("fits settled prompts to their text without changing the independent result budget", async () => {
		const { measureSubagentCard, BLOCK_PADDING_BOTTOM } = await import("./measure-subagent");
		const { resolveDetailCap, DETAIL_BOX_CHROME_X, DETAIL_BOX_CHROME_Y } =
			await import("./measure-tool-call");
		const { typographyMetrics } = await import("../pretext-fonts");
		for (const inRun of [false, true]) {
			const opts = { opened: true, inRun };
			const original = measureSubagentCard(BASE, WIDTH, 3, opts);
			const choices = { ...BASE, promptOpen: true, resultOpen: true };
			const empty = measureSubagentCard(choices, WIDTH, 3, opts);
			expect(empty.promptBlockHeight).toBe(0);
			expect(empty.height).toBeCloseTo(
				original.height -
					original.recentCallsHeight +
					resolveDetailCap("agent-result") +
					BLOCK_PADDING_BOTTOM,
				5,
			);
			for (const text of ["s", "a very long result ".repeat(2000)]) {
				const data = {
					...choices,
					promptBody: bodyFixture("input.prompt", text),
					resultBody: bodyFixture("output.main", text),
				};
				const card = measureSubagentCard(data, WIDTH, 3, opts);
				const expectedPrompt =
					text === "s"
						? typographyMetrics().line.body + DETAIL_BOX_CHROME_Y
						: resolveDetailCap("code");
				expect(card.recentCallsHeight).toBe(0);
				expect(card.promptMeasured?.prose?.font).toBe(typographyMetrics().font.body);
				expect(card.promptMeasured?.height).toBe(expectedPrompt);
				expect(card.promptBlockHeight).toBe(expectedPrompt + BLOCK_PADDING_BOTTOM);
				expect(card.resultMeasured?.height).toBe(resolveDetailCap("agent-result"));
				expect(card.resultMeasured?.contentWidth).toBe(
					WIDTH - card.borderHeight - 20 - DETAIL_BOX_CHROME_X,
				);
				expect(card.height).toBeCloseTo(empty.height + expectedPrompt + BLOCK_PADDING_BOTTOM, 5);
				expect(card.height).toBeCloseTo(
					original.height -
						original.recentCallsHeight +
						card.promptBlockHeight +
						card.resultBlockHeight,
					5,
				);
				const closed = measureSubagentCard(data, WIDTH, 3, { ...opts, opened: false });
				expect(closed.promptMeasured).toBeNull();
				expect(closed.resultMeasured).toBeNull();
				expect(closed.viewportHeight).toBe(closed.headerHeight);
			}
		}
	});
	it("only lays out parsed identity and uncapped literal text during creation in any LOD", async () => {
		const { measureSubagentCard, CARD_PADDING } = await import("./measure-subagent");
		const { typographyMetrics } = await import("../pretext-fonts");
		const text = "first\n\n" + "  line\n".repeat(20) + "last";
		for (const lod of [1, 2, 3, 4, 5] as const)
			for (const inRun of [true, false]) {
				const opts = { inRun, opened: true, lodUserOverride: true };
				const data = {
					...BASE,
					isTerminal: false,
					streamingPrompt: true,
					promptOpen: true,
					resultOpen: true,
					fileChangesExpanded: true,
					recentCallCount: 3,
				};
				const anonymous = { ...data, agentType: "", description: "" };
				const empty = measureSubagentCard(anonymous, WIDTH, lod, opts);
				expect(empty.height).toBe(0);
				expect(empty.headerHeight).toBe(0);
				const promptBody = bodyFixture("input.prompt", text);
				const textOnly = measureSubagentCard({ ...anonymous, promptBody }, WIDTH, lod, opts);
				expect(textOnly.headerHeight).toBe(0);
				expect(textOnly.height).toBe(
					23 * typographyMetrics().line.body +
						2 * CARD_PADDING +
						textOnly.borderHeight +
						textOnly.dividerHeight,
				);
				const closed = measureSubagentCard(BASE, WIDTH, lod, { inRun });
				for (const identity of [{ agentType: "review" }, { description: "Review" }, BASE]) {
					const header = measureSubagentCard({ ...anonymous, ...identity }, WIDTH, lod, opts);
					expect(header.height).toBe(closed.height);
					expect(header.headerHeight).toBe(closed.headerHeight);
					expect(header.streamingPrompt?.lines).toEqual([]);
				}
				const m = measureSubagentCard({ ...data, promptBody }, WIDTH, lod, opts);
				expect(m.streamingPrompt?.lines.join("")).toBe(text);
				expect(m.headerHeight).toBe(closed.headerHeight);
				expect(m.height).toBeCloseTo(
					closed.height + 23 * typographyMetrics().line.body + CARD_PADDING,
					5,
				);
				expect(
					m.metadataHeight +
						m.recentCallsHeight +
						m.promptBlockHeight +
						m.fileChangesHeight +
						m.resultBlockHeight,
				).toBe(0);
				expect(m.effectiveExpanded).toBe(false);
				expect(
					measureSubagentCard({ ...data, streamingPrompt: false }, WIDTH, lod, { inRun })
						.streamingPrompt,
				).toBeNull();
			}
	});
	it("scales the summary's three rows with the reader's typography", async () => {
		const { getTypography, setTypography } = await import("@shared/pretext-layout/typography");
		const { measureSubagentCard, BLOCK_PADDING_BOTTOM } = await import("./measure-subagent");
		const { bareRowMetrics } = await import("@shared/pretext-layout/row-metrics");
		const original = { ...getTypography() };
		try {
			for (const fontScalePercent of [80, 125, 150]) {
				setTypography({ ...original, fontScalePercent, lineHeightScalePercent: 140 });
				const m = measureSubagentCard(BASE, 300, 2, { opened: true });
				expect(m.recentCallsHeight).toBe(3 * bareRowMetrics().height + BLOCK_PADDING_BOTTOM);
				expect(m.height).toBe(
					measureSubagentCard({ ...BASE, recentCallCount: 3 }, 300, 2, { opened: true }).height,
				);
			}
		} finally {
			setTypography(original);
		}
	});
});
describe("measureSubagentCard — timing passthrough (header + recent rows)", () => {
	it("carries the card's own stamps, nulling what is absent", async () => {
		const { measureSubagentCard } = await import("./measure-subagent");
		const m = measureSubagentCard(
			{ ...BASE, timing: { executionStartedAt: 1_000, completedAt: 4_000, durationMs: 3_000 } },
			WIDTH,
			3,
			{},
		);
		expect(m.timing).toEqual({
			startedAt: null,
			streamStartedAt: null,
			streamCompletedAt: null,
			permissionStartedAt: null,
			executionStartedAt: 1_000,
			completedAt: 4_000,
			createdAt: null,
			durationMs: 3_000,
		});
	});

	it("slices recentCallTimings to the DRAWN rows so index i pairs with row i", async () => {
		// The renderer indexes this array positionally against the names it paints; a
		// longer list would mis-pair the 4th call's duration onto no row at all.
		const { measureSubagentCard } = await import("./measure-subagent");
		const m = measureSubagentCard(
			{
				...BASE,
				recentCallCount: 5,
				recentCallTimings: [
					{ status: "success", durationMs: 10 },
					{ status: "success", durationMs: 20 },
					{ status: "running", streamStartedAt: 30 },
					{ status: "success", durationMs: 40 },
				],
			},
			WIDTH,
			3,
			{ opened: true },
		);
		expect(m.recentRowCount).toBe(3);
		expect(m.recentCallTimings).toHaveLength(3);
		expect(m.recentCallTimings[2]).toMatchObject({ status: "running", streamStartedAt: 30 });
	});

	it("defaults to an empty row list and a null-filled header record", async () => {
		const { measureSubagentCard } = await import("./measure-subagent");
		const m = measureSubagentCard(BASE, WIDTH, 3, { opened: false });
		expect(m.recentCallTimings).toEqual([]);
		expect(m.timing.durationMs).toBeNull();
	});

	it("timing is HEIGHT-NEUTRAL (header row + recent rows are fixed)", async () => {
		const { measureSubagentCard } = await import("./measure-subagent");
		const rows = { ...BASE, recentCallCount: 3 };
		const bare = measureSubagentCard(rows, WIDTH, 5, { opened: true });
		const timed = measureSubagentCard(
			{
				...rows,
				timing: { startedAt: 1, completedAt: 999_999, durationMs: 999_998 },
				recentCallTimings: [
					{ status: "success", durationMs: 111_111 },
					{ status: "success", durationMs: 222_222 },
					{ status: "success", durationMs: 333_333 },
				],
			},
			WIDTH,
			5,
			{ opened: true },
		);
		expect(timed.height).toBe(bare.height);
		expect(timed.headerHeight).toBe(bare.headerHeight);
		expect(timed.recentCallsHeight).toBe(bare.recentCallsHeight);
	});
});

it("approvals always have an entry without changing either frame", async () => {
	const { measureSubagentCard } = await import("./measure-subagent");
	const { measureInlinePermission } = await import("./measure-permission");
	const permission = { hasExecutionTarget: true, buttonCount: 2 };
	for (const opened of [false, true]) {
		const baseline = measureSubagentCard(BASE, WIDTH, 1, { opened });
		expect(baseline.hasPermission).toBe(false);
		const form = measureSubagentCard({ ...BASE, selfPermission: permission }, WIDTH, 1, { opened });
		expect(form.selfPermissionMeasured?.height).toBe(
			measureInlinePermission(permission, WIDTH - 22, 1).height,
		);
		const pending = measureSubagentCard(
			{ ...BASE, pendingPermissions: [permission, permission] },
			WIDTH,
			1,
			{ opened },
		);
		expect(pending.pendingCardCount).toBe(2);
		for (const card of [
			form,
			pending,
			measureSubagentCard(BASE, WIDTH, 1, { opened, hasPendingPermission: true }),
		]) {
			expect(card.hasPermission).toBe(true);
			expect(card.effectiveExpanded).toBe(opened);
			expect(card.height).toBe(baseline.height);
		}
	}
});
describe("measureSubagentCard — outer frame (inRun vs Paper)", () => {
	it("inRun=false adds a Paper border; inRun=true removes it", async () => {
		const c = await import("./measure-subagent");
		const { measureSubagentCard } = c;
		const boxed = measureSubagentCard(BASE, WIDTH, 3, { inRun: false });
		const inRun = measureSubagentCard(BASE, WIDTH, 3, { inRun: true, isLast: true });
		expect(boxed.borderHeight).toBe(c.CARD_BORDER * 2);
		expect(inRun.borderHeight).toBe(0);
		expect(inRun.dividerHeight).toBe(0);
		expect(boxed.height).toBe(inRun.height + c.CARD_BORDER * 2);
	});

	it("inRun && !isLast adds a 1px divider", async () => {
		const c = await import("./measure-subagent");
		const { measureSubagentCard } = c;
		const notLast = measureSubagentCard(BASE, WIDTH, 3, { inRun: true, isLast: false });
		const last = measureSubagentCard(BASE, WIDTH, 3, { inRun: true, isLast: true });
		expect(notLast.dividerHeight).toBe(c.DIVIDER_HEIGHT);
		expect(last.dividerHeight).toBe(0);
		expect(notLast.height).toBe(last.height + c.DIVIDER_HEIGHT);
	});
});

describe("measureSubagent — file changes", () => {
	/** Minimal terminal card; the file block only exists in the expanded region. */
	const baseCard = () => ({
		agentType: "general",
		description: "do the thing",
		isTerminal: true,
	});
	const file = (filePath: string, over: Record<string, unknown> = {}) => ({
		filePath,
		linesAdded: 1,
		linesRemoved: 0,
		editCount: 1,
		...over,
	});
	const changes = (count: number, over: Record<string, unknown> = {}) => ({
		files: Array.from({ length: count }, (_, i) => file(`f${i}.ts`)),
		totalFiles: count,
		totalUnmeasured: 0,
		bashTouchedCount: 0,
		countsTruncated: false,
		...over,
	});

	it("adds no height when the subagent changed nothing", async () => {
		const { measureSubagentCard } = await import("./measure-subagent");
		const bare = measureSubagentCard(baseCard(), 600, 5);
		const withEmpty = measureSubagentCard({ ...baseCard(), fileChanges: changes(0) }, 600, 5);
		expect(withEmpty.height).toBe(bare.height);
		expect(withEmpty.fileChangesHeight).toBe(0);
	});

	it("reserves a bounded file detail only by choice, independent of updates", async () => {
		const { measureSubagentCard, FILE_CHANGE_MAX_ROWS, BLOCK_PADDING_BOTTOM } =
			await import("./measure-subagent");
		const opts = { opened: true };
		const base = measureSubagentCard(baseCard(), WIDTH, 5, opts);
		const budget = (1 + FILE_CHANGE_MAX_ROWS + 1) * base.fileChangeRowHeight + BLOCK_PADDING_BOTTOM;
		for (const count of [0, 1, 3, 5, 20, 220]) {
			const data = { ...baseCard(), fileChanges: changes(count) };
			const summary = measureSubagentCard(data, WIDTH, 5, opts);
			expect(summary.hasFileChanges).toBe(count > 0);
			expect(summary.fileChangesHeight).toBe(0);
			expect(summary.height).toBe(base.height);
			const detail = measureSubagentCard({ ...data, fileChangesExpanded: true }, WIDTH, 5, opts);
			expect(detail.fileChangesHeight).toBe(budget);
			expect(detail.fileChangeRowCount).toBe(count);
			expect(detail.hasFileChangeOverflowRow).toBe(false);
			expect(detail.recentCallsHeight).toBe(0);
			expect(detail.height).toBeCloseTo(base.height - base.recentCallsHeight + budget, 5);
		}
	});
	it.each([
		{ bashTouchedCount: 3 },
		{ countsTruncated: true },
		{ totalUnmeasured: 2 },
		{ totalFiles: 7 },
	])("retains a summary-only disclosure and a fixed window: %j", async (summary) => {
		const { measureSubagentCard } = await import("./measure-subagent");
		const data = { ...baseCard(), fileChanges: changes(0, summary), fileChangesExpanded: true };
		const measured = measureSubagentCard(data, WIDTH, 5, { opened: true });
		expect(measured.fileChangeRowCount).toBe(0);
		expect(measured.hasFileChangeOverflowRow).toBe(true);
		expect(measured.hasFileChanges).toBe(true);
		expect(measured.fileChangesHeight).toBeGreaterThan(0);
		expect(measured.height).toBe(
			measureSubagentCard(
				{
					...data,
					fileChanges: changes(5, {
						attributionScope: "legacy_unscoped",
						scope: { sourceToolUseId: "parent-call" },
					}),
				},
				WIDTH,
				5,
				{ opened: true },
			).height,
		);
	});
	it("keeps device/workspace/child identity and unknown location distinct", async () => {
		const { subagentFileChangeIdentityKey, measureSubagentCard } =
			await import("./measure-subagent");
		const rows = [
			{ ...file("same.ts"), deviceId: "remote-a", workspacePath: "/repo" },
			{ ...file("same.ts"), deviceId: "remote-b", workspacePath: "/repo" },
			{ ...file("same.ts"), deviceId: "remote-a", workspacePath: "/other" },
			{
				...file("same.ts"),
				deviceId: "remote-a",
				workspacePath: "/repo",
				subagentNarratorId: "other",
			},
			file("same.ts"),
		];
		expect(new Set(rows.map(subagentFileChangeIdentityKey)).size).toBe(rows.length);
		expect(subagentFileChangeIdentityKey(file("same.ts"))).toBe(
			JSON.stringify([null, null, null, "same.ts"]),
		);
		const measured = measureSubagentCard(
			{ ...baseCard(), fileChanges: { ...changes(5), files: rows } },
			600,
			5,
		);
		expect(measured.fileChangeRowCount).toBe(5);
	});

	it("costs nothing while the card is folded", async () => {
		// The block lives in the EXPANDED region, so a folded card must be unaffected.
		const { measureSubagentCard } = await import("./measure-subagent");
		const bare = measureSubagentCard(baseCard(), 600, 3, { opened: false });
		const withFiles = measureSubagentCard({ ...baseCard(), fileChanges: changes(20) }, 600, 3, {
			opened: false,
		});
		expect(withFiles.effectiveExpanded).toBe(false);
		expect(withFiles.height).toBe(bare.height);
		expect(withFiles.fileChangesHeight).toBe(0);
	});
});

describe("background launch notice", () => {
	it("also recognizes detached foreground agents, but not quoted or incomplete tags", async () => {
		const { measureSubagentCard } = await import("./measure-subagent");
		for (const [text, expected] of [
			["<background_task_id>child</background_task_id>\nMoved to background.", true],
			["Example: <background_task_id>child</background_task_id>", false],
			["<background_task_id>incomplete", false],
		] as const) {
			const measured = measureSubagentCard(
				{ ...BASE, isBackground: false, resultBody: bodyFixture("output.main", text) },
				WIDTH,
				5,
				{ opened: true },
			);
			expect(measured.hasBackgroundNotice).toBe(expected);
		}
	});
	it("hides protocol output and reserves no result height", async () => {
		const { measureSubagentCard } = await import("./measure-subagent");
		const data = {
			...BASE,
			isBackground: true,
			resultBody: bodyFixture(
				"output.main",
				"<background_task_id>child</background_task_id>\nBackground task started.",
			),
		};
		const expanded = measureSubagentCard(data, WIDTH, 5, { opened: true });
		expect(expanded.hasBackgroundNotice).toBe(true);
		expect(expanded.resultMeasured).toBeNull();
		expect(expanded.resultBlockHeight).toBe(0);
		const collapsed = measureSubagentCard(data, WIDTH, 5, { opened: false });
		expect(collapsed.hasResult).toBe(false);
		expect(collapsed.resultBlockHeight).toBe(0);
	});

	it("keeps background errors and ordinary results visible", async () => {
		const { measureSubagentCard } = await import("./measure-subagent");
		const measured = measureSubagentCard(
			{
				...BASE,
				isBackground: true,
				resultOpen: true,
				resultBody: bodyFixture("output.main", "Error: child could not start"),
			},
			WIDTH,
			5,
			{ opened: true },
		);
		expect(measured.hasBackgroundNotice).toBe(false);
		expect(measured.resultMeasured).not.toBeNull();
	});
});

function bodyFixture(
	source: "input.prompt" | "output.main",
	text: string,
): import("@shared/pretext-layout/tool-detail").ToolCappedDetail {
	return {
		kind: "capped",
		id: JSON.stringify(["fixture-call", source]),
		source,
		cap: source === "input.prompt" ? "code" : "agent-result",
		text,
		format: source === "input.prompt" ? "text" : "markdown",
		live: false,
		followTarget: { kind: "end" },
	};
}
