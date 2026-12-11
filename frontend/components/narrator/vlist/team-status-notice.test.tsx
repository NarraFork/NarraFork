/**
 * A team coordinator's team status row in the transcript (Project Teams P4), through the real
 * chain: row → adapter → measure → render, with the shell's real zh-CN labels (`useVListLabels`).
 *
 *   - a `team_status` injection with its `teamStatus` counts is ONE folded line, like a tool call:
 *     an icon, 「团队状态」 and the counts ("进行中 3 · 待批 1 · 重叠 2"); folded by default, the
 *     generic per-key expansion unfolds the row's text, exactly as the model got it;
 *   - rows written before the counts (a prose body, or no body) fold to the heading alone and
 *     unfold to the same text;
 *   - measure and render agree: the card's box is the measured height folded and unfolded, and
 *     the folded card lays out no text.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import {
	findLatestTeamStatusKey,
	TEAM_STATUS_NOTICE_LABEL_FALLBACKS,
	type TeamStatusNoticeData,
} from "@shared/pretext-layout/team-status-notice";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import enNarrator from "../../../locales/en/narrator.json";
import zhCommon from "../../../locales/zh-CN/common.json";
import zhNarrator from "../../../locales/zh-CN/narrator.json";
import { CARD_PADDING, KIND_CHROME, taskNoticeLineHeight } from "./measure/measure-system-text";
import { installCanvasStub } from "./measure/test-canvas-stub";
import { VLIST_REGISTRY } from "./registry";
import { renderElement, resolveRenderExtra } from "./render-registry";
import { type AdapterContext, type AdapterSegment, adaptSegment } from "./segment-adapter";
import { useVListLabels } from "./useVListLabels";

let labels: Record<string, string> = {};
const disposeCanvas = installCanvasStub();

beforeAll(async () => {
	const { window: win } = parseHTML("<!doctype html><html><body></body></html>");
	const g = globalThis as unknown as Record<string, unknown>;
	g.window = win;
	g.document = win.document;
	g.navigator = win.navigator;
	g.HTMLElement = win.HTMLElement;
	g.Element = win.Element;
	g.Node = win.Node;
	g.getComputedStyle = win.getComputedStyle;
	g.IS_REACT_ACT_ENVIRONMENT = true;
	if (typeof g.matchMedia !== "function") {
		g.matchMedia = () => ({
			matches: false,
			addEventListener: () => {},
			removeEventListener: () => {},
			addListener: () => {},
			removeListener: () => {},
		});
	}
	if (typeof g.ResizeObserver !== "function") {
		g.ResizeObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		};
	}
	if (typeof g.requestAnimationFrame !== "function") {
		g.requestAnimationFrame = (cb: (t: number) => void) =>
			setTimeout(() => cb(Date.now()), 0) as unknown as number;
	}
	if (typeof g.cancelAnimationFrame !== "function") {
		g.cancelAnimationFrame = (handle: number) => clearTimeout(handle as unknown as Timer);
	}
	const i18n = i18next.createInstance();
	await i18n.use(initReactI18next).init({
		lng: "zh-CN",
		fallbackLng: "zh-CN",
		defaultNS: "narrator",
		ns: ["narrator", "common"],
		resources: { "zh-CN": { narrator: zhNarrator, common: zhCommon } },
		interpolation: { escapeValue: false },
		react: { useSuspense: false },
	});
	const container = document.createElement("div");
	const root = createRoot(container);
	function Harness() {
		labels = useVListLabels().adapterLabels;
		return null;
	}
	await act(async () => {
		root.render(
			<I18nextProvider i18n={i18n}>
				<Harness />
			</I18nextProvider>,
		);
	});
	act(() => root.unmount());
});
afterAll(() => disposeCanvas());

function ctx(expanded: boolean): AdapterContext {
	return { lod: 5, labels, isExpanded: () => expanded };
}

const STATUS_TEXT = [
	"[团队状态] 团队「重构」，基线分支 main。由系统写入，不是人发的消息。",
	"",
	"本周（自 2026-11-16 起，UTC）没有超出建议上限。",
	"",
	"等人审批：1 个。",
	"- worker one 的 Bash：git push origin team/parser",
	"",
	"工作项：进行中 3，就绪 1，已结束 7。",
	"- [进行中] 解析器 — 分支 team/parser — worker one",
	"- [进行中] 叠放的改动 — 分支 team/stacked — 基线 team/parser",
	"- [进行中] 文档",
	"- [就绪] 迁移",
	"",
	"团队里的人（成员 3 人，旁观者 1 人）：alice（所有者）、bob、carol、dave（旁观者）。",
].join("\n");

const COUNTS = {
	kind: "teamStatus",
	items: { in_progress: 3, ready: 1 },
	finished: 7,
	approvals: 1,
	overlaps: 2,
	people: 4,
	base: "main",
};

function statusRow(id: string, body?: unknown, modelText = STATUS_TEXT): AdapterSegment {
	return {
		kind: "message",
		msg: rowWithElements(
			{ id, role: "sys", origin: "system", createdAt: "2026-11-03T09:13:00.000Z" },
			[
				{
					type: "system_injection",
					source: "team_status",
					modelText,
					...(body === undefined ? {} : { body }),
				},
			] as never,
		),
	};
}

function specOf(segment: AdapterSegment, expanded = false) {
	const specs = adaptSegment(segment, ctx(expanded));
	expect(specs).toHaveLength(1);
	const spec = specs[0];
	if (!spec) throw new Error("no spec");
	expect(spec.kind).toBe("system-text");
	return spec;
}

const measure = (spec: ReturnType<typeof specOf>, width = 800) =>
	VLIST_REGISTRY[spec.kind].measure(spec.data, width, 5, spec.opts);

describe("a team status row is one folded line", () => {
	it("with its counts: icon + 团队状态 + the counts, folded by default; the text unfolds", () => {
		const folded = specOf(statusRow("m-status", COUNTS));
		const data = folded.data as TeamStatusNoticeData & { modelFacing?: string; timeLabel?: string };
		expect(data.kind).toBe("team_status");
		expect(data.title).toBe("团队状态");
		expect(data.summary).toEqual([
			"进行中 3",
			"就绪 1",
			"待批 1",
			"重叠 2",
			"已结束 7",
			"4 人",
			"基线 main",
		]);
		// The approvals waiting are drawn marked.
		expect(data.attention).toBe(2);
		expect(data.text).toBe(STATUS_TEXT);
		expect(data.modelFacing).toBe(STATUS_TEXT);
		expect(data.expandable).toBe(true);
		expect(data.toggleLabels).toEqual({ expand: "展开团队状态", collapse: "收起团队状态" });
		expect(folded.opts).toEqual({ expanded: false });
		const foldedMeasured = measure(folded);
		// One line, no text laid out.
		expect(foldedMeasured.height).toBe(CARD_PADDING * 2 + taskNoticeLineHeight());
		expect(foldedMeasured.blocks).toHaveLength(0);

		const open = specOf(statusRow("m-status", COUNTS), true);
		expect(open.key).toBe(folded.key);
		expect(open.opts).toEqual({ expanded: true });
		const openMeasured = measure(open);
		const body = openMeasured.blocks[0] as { kind?: string; lineHeight?: number } | undefined;
		expect(body?.kind).toBe("code");
		// The heading line, the gap and the wrapped text (one line per source line at 800px).
		const textHeight = openMeasured.frame.contentHeight;
		expect(textHeight).toBe(STATUS_TEXT.split("\n").length * (body?.lineHeight ?? 0));
		expect(openMeasured.height).toBe(
			CARD_PADDING * 2 + KIND_CHROME.team_status.preBody + textHeight,
		);
		// A narrower column wraps the text into more lines: taller, never cut.
		expect(measure(open, 320).height).toBeGreaterThan(openMeasured.height);
		expect(measure(folded, 320).height).toBe(foldedMeasured.height);
	});

	it("no open work items and nothing waiting: says so, and nothing is marked", () => {
		const data = specOf(
			statusRow("m-quiet", { ...COUNTS, items: {}, approvals: 0, overlaps: 0, finished: 0 }),
		).data as TeamStatusNoticeData;
		expect(data.summary).toEqual(["没有未结束的工作项", "4 人", "基线 main"]);
		expect(data.attention).toBeUndefined();
	});

	it("an old row (a prose body, or none) folds to the heading alone and unfolds the same text", () => {
		for (const body of [{ kind: "prose", text: STATUS_TEXT }, undefined]) {
			const folded = specOf(statusRow(`m-old-${body ? "prose" : "bare"}`, body));
			const data = folded.data as TeamStatusNoticeData;
			expect(data.kind).toBe("team_status");
			expect(data.title).toBe("团队状态");
			expect(data.summary).toEqual([]);
			expect(data.text).toBe(STATUS_TEXT);
			expect(measure(folded).height).toBe(CARD_PADDING * 2 + taskNoticeLineHeight());
			const open = specOf(statusRow(`m-old-${body ? "prose" : "bare"}`, body), true);
			expect((open.data as TeamStatusNoticeData).text).toBe(STATUS_TEXT);
			expect(measure(open).height).toBeGreaterThan(measure(folded).height);
		}
	});

	it("other injections keep their own cards", () => {
		const spec = specOf({
			kind: "message",
			msg: rowWithElements(
				{ id: "m-other", role: "sys", origin: "system", createdAt: "2026-11-03T09:13:00.000Z" },
				[
					{
						type: "system_injection",
						source: "team_upgrade",
						modelText: "This session is now a team coordinator.",
						body: COUNTS,
					},
				] as never,
			),
		});
		expect((spec.data as { kind: string }).kind).toBe("origin_notice");
	});

	it("only the newest status row of a document is the one that marks its approvals", () => {
		const status = (id: string) => specOf(statusRow(id, COUNTS));
		const other = { spec: { key: "x", kind: "system-text", data: { kind: "origin_notice" } } };
		const items = [{ spec: status("m-1") }, other, { spec: status("m-2") }, null, other];
		expect(findLatestTeamStatusKey(items)).toBe(status("m-2").key);
		expect(findLatestTeamStatusKey([other, null])).toBeNull();
		expect(findLatestTeamStatusKey([])).toBeNull();
	});

	it("the shell has every label the folded line reads, in both languages", () => {
		const keys = Object.keys(TEAM_STATUS_NOTICE_LABEL_FALLBACKS);
		expect(keys.length).toBe(12);
		const zh = zhNarrator.sidecar.teamStatusNotice as Record<string, string>;
		const en = enNarrator.sidecar.teamStatusNotice as Record<string, string>;
		for (const key of keys) {
			expect(labels[key]).toBeString();
			const localeKey = key.slice("teamStatusNotice".length);
			const name = localeKey.charAt(0).toLowerCase() + localeKey.slice(1);
			expect(zh).toHaveProperty(name);
			// The English file is the fallback, with i18next's braces.
			expect(en[name]?.replaceAll("{{", "{").replaceAll("}}", "}")).toBe(
				TEAM_STATUS_NOTICE_LABEL_FALLBACKS[key] as string,
			);
		}
	});
});

describe("measure and render agree", () => {
	function render(segment: AdapterSegment, expanded: boolean, latest = true) {
		const spec = specOf(segment, expanded);
		const measured = measure(spec);
		const extra = resolveRenderExtra(spec) as Record<string, unknown>;
		// What ExactRow adds for the document's newest status row.
		if (latest) extra.teamStatusLatest = true;
		let toggles = 0;
		extra.onToggle = () => {
			toggles++;
		};
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		act(() => {
			root.render(<MantineProvider>{renderElement(spec.kind, measured, extra)}</MantineProvider>);
		});
		return {
			measured,
			container: container as unknown as HTMLElement,
			toggles: () => toggles,
			unmount: () => {
				act(() => root.unmount());
				container.remove();
			},
		};
	}

	const style = (node: Element | null) => (node?.getAttribute("style") ?? "").replace(/\s+/g, "");

	it("folded: the heading line in the measured box, the counts, no text; the chevron unfolds", () => {
		const view = render(statusRow("m-status", COUNTS), false);
		const card = view.container.querySelector("[data-team-status]");
		expect(style(card)).toContain(`height:${view.measured.height}px`);
		expect(view.container.querySelector("[data-team-status-title]")?.textContent).toBe("团队状态");
		expect(view.container.querySelector("[data-team-status-summary]")?.textContent).toBe(
			"进行中 3 · 就绪 1 · 待批 1 · 重叠 2 · 已结束 7 · 4 人 · 基线 main",
		);
		const counts = Array.from(view.container.querySelectorAll("[data-team-status-count]"));
		expect(counts.map((count) => style(count).includes("orange"))).toEqual([
			false,
			false,
			true,
			false,
			false,
			false,
			false,
		]);
		expect(view.container.querySelectorAll("[data-team-status-attention]")).toHaveLength(1);
		expect(view.container.querySelector("[data-team-status-text]")).toBeNull();
		expect(view.container.textContent).not.toContain("[团队状态]");
		const toggle = view.container.querySelector("[data-team-status-toggle]") as HTMLButtonElement;
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.getAttribute("aria-label")).toBe("展开团队状态");
		act(() => toggle.click());
		expect(view.toggles()).toBe(1);
		// The heading itself is a pointer shortcut for the same fold.
		act(() => (view.container.querySelector("[data-team-status-head]") as HTMLElement).click());
		expect(view.toggles()).toBe(2);
		view.unmount();
	});

	it("an older row: the same counts, nothing marked, the same box", () => {
		const latest = render(statusRow("m-status", COUNTS), false);
		const older = render(statusRow("m-status", COUNTS), false, false);
		expect(older.measured.height).toBe(latest.measured.height);
		expect(style(older.container.querySelector("[data-team-status]"))).toContain(
			`height:${latest.measured.height}px`,
		);
		expect(older.container.querySelector("[data-team-status-summary]")?.textContent).toBe(
			latest.container.querySelector("[data-team-status-summary]")?.textContent ?? "",
		);
		const counts = Array.from(older.container.querySelectorAll("[data-team-status-count]"));
		expect(counts.some((count) => style(count).includes("orange"))).toBe(false);
		expect(older.container.querySelector("[data-team-status-attention]")).toBeNull();
		latest.unmount();
		older.unmount();
	});

	it("unfolded: the text line by line under the heading, in the measured box", () => {
		const view = render(statusRow("m-status", COUNTS), true);
		expect(style(view.container.querySelector("[data-team-status]"))).toContain(
			`height:${view.measured.height}px`,
		);
		const text = view.container.querySelector("[data-team-status-text]");
		expect(text).not.toBeNull();
		// The body box (the first child), then one absolutely placed child per line.
		const lines = Array.from(text?.firstElementChild?.children ?? []).map(
			(line) => line.textContent ?? "",
		);
		expect(lines.join("\n").replace(/ +\n/g, "\n").trimEnd()).toBe(STATUS_TEXT);
		const toggle = view.container.querySelector("[data-team-status-toggle]");
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");
		expect(toggle?.getAttribute("aria-label")).toBe("收起团队状态");
		view.unmount();
	});

	it("an old row: the heading alone, folded", () => {
		const view = render(statusRow("m-old", { kind: "prose", text: STATUS_TEXT }), false);
		expect(view.container.querySelector("[data-team-status-summary]")?.textContent).toBe("");
		expect(view.container.querySelector("[data-team-status-toggle]")).not.toBeNull();
		view.unmount();
	});
});
