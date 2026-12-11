/**
 * Browser fixture for a team coordinator's team status rows (`team-status-notice.browser.test.ts`,
 * Project Teams P4): one row with its counts, one with nothing open, and one written before the
 * counts existed, through the real adapter → measure → render chain with the shell's labels
 * (zh-CN, or en), laid out by Chromium. It reports each card's measured height beside the height
 * the browser actually gave it, so the test can hold the measure pass to what is painted.
 */
import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { findLatestTeamStatusKey } from "@shared/pretext-layout/team-status-notice";
import { setTypography } from "@shared/pretext-layout/typography";
import i18next from "i18next";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import enCommon from "../../../locales/en/common.json";
import enNarrator from "../../../locales/en/narrator.json";
import zhCommon from "../../../locales/zh-CN/common.json";
import zhNarrator from "../../../locales/zh-CN/narrator.json";
import { VLIST_REGISTRY } from "./registry";
import { renderElement, resolveRenderExtra } from "./render-registry";
import { type AdapterSegment, adaptSegment } from "./segment-adapter";
import { useVListLabels } from "./useVListLabels";

const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({
	lng: "zh-CN",
	fallbackLng: "zh-CN",
	defaultNS: "narrator",
	ns: ["narrator", "common"],
	resources: {
		"zh-CN": { narrator: zhNarrator, common: zhCommon },
		en: { narrator: enNarrator, common: enCommon },
	},
	interpolation: { escapeValue: false },
	react: { useSuspense: false },
});

export type FixtureLocale = "zh-CN" | "en";

const TEXT: Record<FixtureLocale, string> = {
	"zh-CN": [
		"[团队状态] 团队「重构鉴权」，基线分支 main。由系统写入，不是人发的消息。",
		"",
		"本周（自 2026-11-16 起，UTC）没有超出建议上限。",
		"",
		"等人审批：1 个。",
		"- worker one 的 Bash：git push origin team/parser",
		"",
		"工作项：进行中 3，就绪 1，已结束 7。",
		"- [进行中] 解析器 — 分支 team/parser — worker one",
		"- [进行中] 叠放的改动 — 分支 team/stacked — 基线 team/parser — worker two",
		"- [进行中] 把会话令牌的刷新从请求路径挪到后台任务里，并补上并发情况下的回归测试 — 分支 team/refresh-token-background — worker three",
		"- [就绪] 迁移 — 分支 team/migration",
		"",
		"团队里的人（成员 3 人，旁观者 1 人）：alice（所有者）、bob、carol、dave（旁观者）。",
		"",
		"你的未结束工作项和其他未结束工作项同时改动的文件：2 处。",
		'- server/services/auth.ts："解析器"；team「支付」的「退款」',
		'- server/lib/token.ts："叠放的改动"；另一个 team 的工作项',
	].join("\n"),
	en: [
		'[Team status] Team "Auth rework", base branch main. Written by the system, not by a person.',
		"",
		"Your suggested limits were not exceeded this week (since 2026-11-16, UTC).",
		"",
		"Waiting for a person's approval: 1.",
		"- Bash by worker one: git push origin team/parser",
		"",
		"Work items: in progress 3, ready 1, 7 finished.",
		"- [in progress] Parser — branch team/parser — worker one",
		"- [in progress] Stacked change — branch team/stacked — base team/parser — worker two",
		"- [in progress] Move the session token refresh off the request path into a background job and add the concurrency regression tests — branch team/refresh-token-background — worker three",
		"- [ready] Migration — branch team/migration",
		"",
		"People (members 3, onlookers 1): alice (owner), bob, carol, dave (onlooker).",
		"",
		"Files your open work items share with other open work items: 2.",
		'- server/services/auth.ts: "Parser"; team "Payments": "Refunds"',
		'- server/lib/token.ts: "Stacked change"; another team\'s work item',
	].join("\n"),
};

const COUNTS = {
	kind: "teamStatus",
	items: { in_progress: 3, ready: 1 },
	finished: 7,
	approvals: 1,
	overlaps: 2,
	people: 4,
	base: "main",
};

let at = 0;
function statusRow(text: string, body: unknown): AdapterSegment {
	at++;
	return {
		kind: "message",
		msg: rowWithElements(
			{
				id: `ts${at}`,
				role: "sys",
				origin: "system",
				createdAt: `2026-11-03T09:${String(10 + at).padStart(2, "0")}:00.000Z`,
			},
			[
				{
					type: "system_injection",
					source: "team_status",
					modelText: text,
					...(body === undefined ? {} : { body }),
				},
			] as never,
		),
	};
}

function rows(locale: FixtureLocale): AdapterSegment[] {
	at = 0;
	const text = TEXT[locale];
	return [
		// An earlier row with the same counts: no longer the newest, so nothing is marked.
		statusRow(text, COUNTS),
		statusRow(text.split("\n").slice(0, 7).join("\n"), {
			...COUNTS,
			items: {},
			finished: 0,
			approvals: 0,
			overlaps: 0,
		}),
		// Written before the counts existed: its body was the same text as prose.
		statusRow(text, { kind: "prose", text }),
		// The newest row: the only one that marks its approvals.
		statusRow(text, COUNTS),
	];
}

export interface FixtureOptions {
	width: number;
	expanded: boolean;
	scheme: "light" | "dark";
	fontScalePercent?: number;
	lineHeightScalePercent?: number;
	locale?: FixtureLocale;
}

let root: Root | null = null;

function Cards({ options }: { options: FixtureOptions }) {
	const { adapterLabels } = useVListLabels();
	const ctx = { lod: 5 as const, labels: adapterLabels, isExpanded: () => options.expanded };
	const specs = rows(options.locale ?? "zh-CN").flatMap((segment) => adaptSegment(segment, ctx));
	// What the list does: only the document's newest status row marks its approvals.
	const latest = findLatestTeamStatusKey(specs.map((spec) => ({ spec })));
	return (
		<div
			id="shot"
			style={{
				width: options.width,
				boxSizing: "content-box",
				padding: 16,
				display: "flex",
				flexDirection: "column",
				gap: 8,
				background: "var(--mantine-color-body)",
			}}
		>
			{specs.map((spec) => {
				const measured = VLIST_REGISTRY[spec.kind].measure(spec.data, options.width, 5, spec.opts);
				const extra = resolveRenderExtra(spec) as Record<string, unknown>;
				extra.onToggle = () => {};
				if (spec.key === latest) extra.teamStatusLatest = true;
				return (
					<div
						key={spec.key}
						data-card=""
						data-measured={measured.height}
						data-kind={(spec.data as { kind?: string }).kind}
						style={{ position: "relative", width: options.width }}
					>
						{renderElement(spec.kind, measured, extra as never)}
					</div>
				);
			})}
		</div>
	);
}

/** Render every row at these options; resolves once painted. */
export async function render(options: FixtureOptions): Promise<void> {
	setTypography({
		fontScalePercent: options.fontScalePercent ?? 100,
		lineHeightScalePercent: options.lineHeightScalePercent ?? 100,
	});
	await i18n.changeLanguage(options.locale ?? "zh-CN");
	const host = document.getElementById("root") as HTMLElement;
	root?.unmount();
	root = createRoot(host);
	root.render(
		<I18nextProvider i18n={i18n}>
			<MantineProvider forceColorScheme={options.scheme}>
				<Cards options={options} />
			</MantineProvider>
		</I18nextProvider>,
	);
	await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

export interface CardReport {
	kind: string;
	measured: number;
	/** The painted card's own box. */
	painted: number;
	/** How far any element reaches past the card's content box (px). */
	spill: number;
	/** Empty room between the last painted thing and the bottom of the content box (px). */
	slack: number;
	/** The content may not be wider than the card. */
	scrollWidth: number;
	width: number;
	/** How far any child of the heading line reaches past that line's box (px). */
	headOverflow: number;
	/** The heading line's height (px). */
	headHeight: number;
	title: string;
	summary: string;
	/** The folded line's counts are cut at their end (an ellipsis). */
	summaryTruncated: boolean;
	/** The marked count (the approvals waiting), or "". */
	marked: string;
	/** The text drawn when unfolded, line by line (joined with "\n"); "" when folded. */
	text: string;
	expanded: string | null;
}

/** The part of `node` that is painted: its box cut by every clipping ancestor up to `root`. */
function paintedBox(
	node: HTMLElement,
	root: HTMLElement,
): { top: number; bottom: number; left: number; right: number } | null {
	const r = node.getBoundingClientRect();
	if (r.width === 0 || r.height === 0) return null;
	const box = { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
	for (let up = node.parentElement; up && up !== root; up = up.parentElement) {
		const style = getComputedStyle(up);
		if (style.overflowX === "visible" && style.overflowY === "visible") continue;
		const clip = up.getBoundingClientRect();
		box.top = Math.max(box.top, clip.top);
		box.bottom = Math.min(box.bottom, clip.bottom);
		box.left = Math.max(box.left, clip.left);
		box.right = Math.min(box.right, clip.right);
		if (box.bottom - box.top <= 0 || box.right - box.left <= 0) return null;
	}
	return box;
}

export function report(): CardReport[] {
	return Array.from(document.querySelectorAll<HTMLElement>("[data-card]")).map((card) => {
		const paper = card.firstElementChild as HTMLElement | null;
		const head = card.querySelector<HTMLElement>("[data-team-status-head]");
		let headOverflow = 0;
		if (head) {
			const box = head.getBoundingClientRect();
			for (const child of head.querySelectorAll<HTMLElement>("*")) {
				const r = paintedBox(child, head);
				if (!r) continue;
				headOverflow = Math.max(headOverflow, box.top - r.top, r.bottom - box.bottom);
			}
		}
		let spill = 0;
		let slack = 0;
		if (paper) {
			const box = paper.getBoundingClientRect();
			const style = getComputedStyle(paper);
			const top =
				box.top + Number.parseFloat(style.borderTopWidth) + Number.parseFloat(style.paddingTop);
			const bottom =
				box.bottom -
				Number.parseFloat(style.borderBottomWidth) -
				Number.parseFloat(style.paddingBottom);
			let lowest = top;
			for (const child of paper.querySelectorAll<HTMLElement>("*")) {
				const r = paintedBox(child, paper);
				if (!r) continue;
				spill = Math.max(spill, top - r.top, r.bottom - bottom);
				lowest = Math.max(lowest, r.bottom);
			}
			slack = bottom - lowest;
		}
		const summary = card.querySelector<HTMLElement>("[data-team-status-summary]");
		const text = card.querySelector<HTMLElement>("[data-team-status-text]");
		const marked = [...card.querySelectorAll<HTMLElement>("[data-team-status-count]")].find(
			(count) => count.style.fontWeight === "600",
		);
		return {
			kind: card.dataset.kind ?? "",
			measured: Number(card.dataset.measured),
			painted: paper ? Math.round(paper.getBoundingClientRect().height) : 0,
			spill: Math.round(spill * 10) / 10,
			slack: Math.round(slack * 10) / 10,
			scrollWidth: paper ? paper.scrollWidth : 0,
			width: paper ? paper.clientWidth : 0,
			headOverflow: Math.round(headOverflow * 10) / 10,
			headHeight: head ? Math.round(head.getBoundingClientRect().height) : 0,
			title: card.querySelector("[data-team-status-title]")?.textContent ?? "",
			summary: summary?.textContent ?? "",
			summaryTruncated: !!summary && summary.scrollWidth > summary.clientWidth + 0.5,
			marked: marked?.textContent ?? "",
			text: text
				? Array.from(text.firstElementChild?.children ?? [])
						.map((line) => line.textContent ?? "")
						.join("\n")
				: "",
			expanded:
				card.querySelector("[data-team-status-toggle]")?.getAttribute("aria-expanded") ?? null,
		};
	});
}
