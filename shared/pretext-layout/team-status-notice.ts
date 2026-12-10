/**
 * team-status-notice.ts — a team coordinator's team status row, as data for the `team_status`
 * system card (Project Teams P4).
 *
 * The status is a deterministic plain-text `sys` row of up to 6 KB that the system writes into
 * the coordinator's history at run start, after a compaction and every ten minutes of a long run.
 * It used to reach the reader as that whole text (an `origin_notice` card), one big block per row.
 * It is now one folded line, like a tool call: an icon, "Team status" and the counts the row
 * carries beside its text (`SideCarBody` `teamStatus`: "in progress 3 · approvals 1 · overlaps
 * 2"); unfolding shows the text exactly as the model got it.
 *
 * Rows written before the counts existed (a `prose` body, or none) fold to the heading alone and
 * unfold to the same text. Nothing parses the model's prose.
 *
 * Geometry: the folded card is one line (`taskNoticeLineHeight`), so measuring it lays out no text;
 * unfolded, the text wraps below the heading like an `origin_notice` body.
 *
 * PURITY: no DOM, no React (shared pretext core). Copy arrives through `labels` (the shell's
 * `ctx.labels`), with English fallbacks.
 */

import {
	type SideCarBody,
	TEAM_STATUS_BODY_STATES,
	type TeamStatusBodyState,
	teamStatusCountText,
} from "../sidecar-body";

/** The side-car source of a team status row (`server/services/teams/team-status.ts`). */
export const TEAM_STATUS_NOTICE_SOURCE = "team_status";

/** The `system-text` card data of a team status row (`kind: "team_status"`). */
export interface TeamStatusNoticeData {
	kind: "team_status";
	/** The heading ("Team status"). */
	title: string;
	/** The folded line after the heading, one item a count ("in progress 3"); empty for old rows. */
	summary: string[];
	/** The row's text, drawn when unfolded: what copying the row gives, and its cache key. */
	text: string;
	/** Always: unfolding shows the text. */
	expandable: true;
	/** The fold control's accessible names ("Expand team status" / "Collapse team status"). */
	toggleLabels: { expand: string; collapse: string };
	/**
	 * The index in `summary` of the approvals waiting, when there are any. Only the newest
	 * status row of the conversation draws it marked (`findLatestTeamStatusKey`): an older row's
	 * approvals were answered or are counted again below it.
	 */
	attention?: number;
}

/**
 * English copy. `{n}` / `{base}` are interpolated.
 * The shell supplies the reader's language through `labels` (`useVListLabels`).
 */
export const TEAM_STATUS_NOTICE_LABEL_FALLBACKS: Readonly<Record<string, string>> = {
	teamStatusNoticeBase: "base {base}",
	teamStatusNoticeState_queued: "queued {n}",
	teamStatusNoticeState_in_progress: "in progress {n}",
	teamStatusNoticeState_in_review: "in review {n}",
	teamStatusNoticeState_ready: "ready {n}",
	teamStatusNoticeFinished: "finished {n}",
	teamStatusNoticeNoItems: "no open work items",
	teamStatusNoticeApprovals: "approvals {n}",
	teamStatusNoticeOverlaps: "overlaps {n}",
	teamStatusNoticePeople: "people {n}",
	teamStatusNoticeExpand: "Expand team status",
	teamStatusNoticeCollapse: "Collapse team status",
};

type Labels = Readonly<Record<string, string>> | undefined;

function label(labels: Labels, key: string, params?: Record<string, string | number>): string {
	let out = labels?.[key] ?? TEAM_STATUS_NOTICE_LABEL_FALLBACKS[key] ?? key;
	if (params)
		for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v));
	return out;
}

const stateKey = (state: TeamStatusBodyState) => `teamStatusNoticeState_${state}`;

/**
 * The folded line's items for a team status body, in a fixed order: the open work items by state
 * (or that there are none), approvals and overlaps when there are any, the finished items, the
 * people and the base. The line is cut at its end on a narrow screen, so what matters most comes
 * first.
 */
export function teamStatusSummary(
	body: Extract<SideCarBody, { kind: "teamStatus" }>,
	labels: Labels,
): string[] {
	const out: string[] = [];
	const n = teamStatusCountText;
	for (const state of TEAM_STATUS_BODY_STATES) {
		const count = body.items[state];
		if (count) out.push(label(labels, stateKey(state), { n: n(count) }));
	}
	if (out.length === 0) out.push(label(labels, "teamStatusNoticeNoItems"));
	if (body.approvals > 0)
		out.push(label(labels, "teamStatusNoticeApprovals", { n: n(body.approvals) }));
	if (body.overlaps > 0)
		out.push(label(labels, "teamStatusNoticeOverlaps", { n: n(body.overlaps) }));
	if (body.finished) out.push(label(labels, "teamStatusNoticeFinished", { n: n(body.finished) }));
	if (body.people > 0) out.push(label(labels, "teamStatusNoticePeople", { n: n(body.people) }));
	if (body.base) out.push(label(labels, "teamStatusNoticeBase", { base: body.base }));
	return out;
}

/**
 * The card of a `team_status` injection: its counts when the row carries them, the heading alone
 * when it does not, and the row's model text to unfold either way. Null for any other source, or
 * a row with no text at all.
 */
export function teamStatusNoticeFromInjection(
	source: string,
	body: SideCarBody | undefined,
	modelText: string,
	title: string,
	labels: Labels,
): TeamStatusNoticeData | null {
	if (source !== TEAM_STATUS_NOTICE_SOURCE) return null;
	// An old row's prose body is the same text; a row with neither has nothing to unfold.
	const text = (modelText || (body?.kind === "prose" ? body.text : "")).trim();
	if (!text) return null;
	const counts = body?.kind === "teamStatus" ? body : null;
	const summary = counts ? teamStatusSummary(counts, labels) : [];
	// The approvals come right after the open items (or the "none open" item).
	const open = counts ? TEAM_STATUS_BODY_STATES.filter((state) => counts.items[state]).length : 0;
	return {
		kind: "team_status",
		title,
		summary,
		text,
		expandable: true,
		toggleLabels: {
			expand: label(labels, "teamStatusNoticeExpand"),
			collapse: label(labels, "teamStatusNoticeCollapse"),
		},
		...(counts && counts.approvals > 0 ? { attention: Math.max(1, open) } : {}),
	};
}

/**
 * The key of the newest team status card in a laid-out document (document order: the last one),
 * or null. Only that row marks its approvals; whether a row is the newest never changes its
 * height, so the gate stays out of the measured data.
 */
export function findLatestTeamStatusKey(
	items: readonly ({ spec: { key: string; kind: string; data?: unknown } } | null | undefined)[],
): string | null {
	for (let i = items.length - 1; i >= 0; i--) {
		const spec = items[i]?.spec;
		if (spec?.kind !== "system-text" || !spec.data || typeof spec.data !== "object") continue;
		if ((spec.data as { kind?: unknown }).kind === "team_status") return spec.key;
	}
	return null;
}
