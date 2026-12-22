/**
 * vlist-permission-prediction.ts — First-frame region layout of a live
 * InlinePermission form, predicted from its pending request.
 *
 * ## Why a prediction at all
 *
 * The approve/deny form is the REAL chunked component (keyboard nav, drafts, the plan
 * editor, a fetched StructSed diff), so its exact height is only known once it has
 * painted. It used to be hosted by an UNCLIPPED card whose height arrived one frame
 * later through a ResizeObserver — every request therefore grew its card twice (to the
 * arithmetic card, then to the painted form) and neither step could be animated,
 * because the second one was not a layout the shell ever planned.
 *
 * The reserve stays fixed for asynchronous previews and errors. A plan editor's
 * discrete state (including a restored draft) can explicitly reflow the card;
 * the same arithmetic and viewport cap apply on every change.
 *
 * ## What is predicted
 *
 * Mirrors the regions `InlinePermission` paints for a NON-AskUserQuestion request, in
 * its order: the execution-target block (not for ExitPlanMode), StructSed's preview
 * loading row, the plan editor or edited badge, the decision reason, the feedback
 * box (a placeholder until input or draft restore), and the button bar. Wrapped line counts are
 * estimated from character counts against the card's inner width — the prediction
 * only has to be close, as longer content scrolls. A few short strings are measured with
 * pretext as painted instead, so a card is predicted as well at phone width as at any other:
 * the feedback box's placeholder, since an empty autosize box is as tall as its placeholder,
 * which wraps in a narrow card at a large font size (outline P2 PR 8b review round 1; every
 * card since D49 review round 1, when the box's text began to follow that size); and the
 * decision labels on both Markdown and outline plans.
 *
 * Pure: no DOM, no React.
 */

import { measureLineStats, measureNaturalWidth, prepareWithSegments } from "@chenglou/pretext";
import { outlinePlanSubmissionOf } from "@shared/outline-plan-submission";
import { getPreparedTextWithSegments } from "@shared/pretext-layout/prepared-markdown-cache";
import { FONT_WEIGHT, SANS_FAMILY, typographyMetrics } from "@shared/pretext-layout/pretext-fonts";
import { letterSpacingPxFor } from "@shared/pretext-layout/typography";
import type { PendingPermission } from "../narrator-panel-types";
import type { PlanFormLayout } from "../permission/plan-form-layout";
import {
	CUSTOM_INPUT_MAX_ROWS,
	type InlinePermissionData,
	PLAN_TEXTAREA_MAX_ROWS,
	PLAN_TEXTAREA_MIN_ROWS,
} from "./measure/measure-permission";

/**
 * Average advance of an xs glyph, in px, for the wrap ESTIMATE only.
 *
 * 12px × ~0.55 for latin; CJK is ~2× wider per character, which `estimateLines`
 * accounts for by counting wide characters twice. Deliberately not the pretext path:
 * this runs once per request on the shell's render, and an estimate is all it needs.
 */
const XS_GLYPH_ADVANCE = 6.6;

/** Execution-target Paper inner padding + border on each side (px). */
const TARGET_HORIZONTAL_CHROME = (10 + 1) * 2;

/** True for East Asian wide / fullwidth code points (a coarse, cheap test). */
function isWide(code: number): boolean {
	return (
		(code >= 0x1100 && code <= 0x115f) ||
		(code >= 0x2e80 && code <= 0xa4cf) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe30 && code <= 0xfe4f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6)
	);
}

/**
 * Wrapped line count of one xs paragraph at `width`, estimated.
 *
 * Bounded: a pathological 100KB reason costs one pass capped at `MAX_SCAN` chars,
 * beyond which the count is extrapolated — the form's own reason text is short in
 * practice, and the viewport itself has a fixed upper bound.
 */
export function estimateLines(text: string, width: number): number {
	if (!text) return 0;
	const perLine = Math.max(1, Math.floor(width / XS_GLYPH_ADVANCE));
	let lines = 0;
	for (const paragraph of text.split("\n")) {
		let units = 0;
		const scan = Math.min(paragraph.length, MAX_SCAN);
		for (let i = 0; i < scan; i++) units += isWide(paragraph.charCodeAt(i)) ? 2 : 1;
		if (paragraph.length > scan) units = Math.round((units / scan) * paragraph.length);
		lines += Math.max(1, Math.ceil(units / perLine));
	}
	return lines;
}
const MAX_SCAN = 4_000;

/** Mantine `Button size="sm"`: 18px side padding plus a 1px border, on each side. */
const SM_BUTTON_CHROME = (18 + 1) * 2;
/** PermButtonBar's `Group gap="sm"`. */
const BUTTON_GAP = 12;
/** The keyboard default's "⏎" hint (an xs span, 4px margin): one button carries it. */
const FOCUS_HINT_ALLOWANCE = 16;
/**
 * Semibold advance per em, for the estimate: latin ≈ 0.6em; a wide character, and the "…" the
 * labels end with, ≈ 1em (measured in Chromium: the sm chrome is a constant 38px at every scale).
 */
const LATIN_EM = 0.6;
const ELLIPSIS = 0x2026;

/** The outline plan's decisions, in the bar's order, when the caller passes no labels. */
export const OUTLINE_PLAN_BUTTON_LABELS = ["Execute as draft", "Lock and execute…", "Return"];

/** A plain approval's feedback placeholder, when the caller passes none (en). */
export const FEEDBACK_PLACEHOLDER = "Feedback to model (optional)";

/** The outline plan's feedback placeholder, when the caller passes none (en). */
export const OUTLINE_PLAN_FEEDBACK_PLACEHOLDER =
	"Feedback for the agent (sent when you return the plan)";

/** The "⏎" hint's left margin (`ml={4}`). */
const FOCUS_HINT_MARGIN = 4;

/**
 * One line of `text` in `font`, measured by pretext (canvas), or null where text cannot be
 * measured (no canvas: the char-count estimate stands in).
 */
function measuredWidth(text: string, font: string, letterSpacing: number): number | null {
	try {
		return measureNaturalWidth(
			getPreparedTextWithSegments(text, font, undefined, letterSpacing || undefined),
		);
	} catch {
		return null;
	}
}

/**
 * Rows a `PermButtonBar` wraps to at `width`: each button's label at the sm size (semibold, as
 * Mantine's Button paints it) plus its chrome, flowed left to right with the group's gap. The
 * labels are measured as painted (outline P2 PR 8b review round 1: a 0.6em-per-letter estimate
 * put a whole extra row on the English bar at 130%); without a canvas, estimated by character.
 * The first button carries the focus hint unless feedback selects the last action.
 */
export function estimateButtonRows(
	labels: readonly string[],
	width: number,
	fontSize: number,
	hintOnLast = false,
): number {
	const hintAt = hintOnLast ? labels.length - 1 : 0;
	let rows = 1;
	let used = 0;
	const font = `${FONT_WEIGHT.medium} ${fontSize}px ${SANS_FAMILY}`;
	const spacing = letterSpacingPxFor(fontSize);
	const xs = typographyMetrics();
	const hint = measuredWidth("⏎", xs.font.xs, xs.letterSpacing.xs);
	const hintWidth = hint === null ? FOCUS_HINT_ALLOWANCE : Math.ceil(hint) + FOCUS_HINT_MARGIN;
	labels.forEach((label, i) => {
		const measured = measuredWidth(label, font, spacing);
		let text: number;
		if (measured !== null) text = Math.ceil(measured);
		else {
			let em = 0;
			for (let c = 0; c < label.length; c++) {
				const code = label.charCodeAt(c);
				em += isWide(code) || code === ELLIPSIS ? 1 : LATIN_EM;
			}
			text = Math.ceil(em * fontSize);
		}
		const button = Math.min(width, text + SM_BUTTON_CHROME + (i === hintAt ? hintWidth : 0));
		if (used > 0 && used + BUTTON_GAP + button > width) {
			rows += 1;
			used = button;
		} else {
			used += (used > 0 ? BUTTON_GAP : 0) + button;
		}
	});
	return rows;
}

/** Mantine `Textarea size="xs"`: 10px padding plus a 1px border, on each side. */
const XS_TEXTAREA_HORIZONTAL_CHROME = (10 + 1) * 2;

/**
 * Rows an empty autosized feedback box (1 to 3) paints at `width`: its placeholder wrapped in
 * the xs font (an empty autosize textarea is as tall as its placeholder; review round 1: the
 * English one wraps to two rows at phone width). Measured by pretext; estimated without a canvas.
 */
export function estimatePlaceholderRows(placeholder: string, width: number): number {
	const content = Math.max(1, width - XS_TEXTAREA_HORIZONTAL_CHROME);
	const metrics = typographyMetrics();
	let lines: number;
	try {
		lines = measureLineStats(
			getPreparedTextWithSegments(
				placeholder,
				metrics.font.xs,
				"pre-wrap",
				metrics.letterSpacing.xs || undefined,
			),
			content,
		).lineCount;
	} catch {
		lines = estimateLines(placeholder, content);
	}
	return Math.min(3, Math.max(1, lines));
}

/** Predict the visible rows of a draft, not its pixel height. Keep keystrokes out of
 * the shared prepared-text cache, and never lay out an unbounded paste. */
export function estimatePlanTextareaRows(value: string, width: number, editor: boolean): number {
	const min = editor ? PLAN_TEXTAREA_MIN_ROWS : 1;
	const max = editor ? PLAN_TEXTAREA_MAX_ROWS : CUSTOM_INPUT_MAX_ROWS;
	if (!value) return min;
	if (value.length > MAX_SCAN) return max;
	const metrics = typographyMetrics();
	// The editor is a sm Textarea (12px padding, 1px border) with an xs monospace font.
	const content = Math.max(1, width - (editor ? 26 : XS_TEXTAREA_HORIZONTAL_CHROME));
	const font = editor ? `normal ${metrics.size.xs}px monospace` : metrics.font.xs;
	let lines: number;
	try {
		const prepared = prepareWithSegments(value.endsWith("\n") ? `${value} ` : value, font, {
			whiteSpace: "pre-wrap",
			letterSpacing: metrics.letterSpacing.xs || undefined,
		});
		lines = measureLineStats(prepared, content).lineCount;
	} catch {
		lines = estimateLines(value, content);
	}
	return Math.max(min, Math.min(max, lines));
}

export interface PermissionPredictionContext {
	/** The card's inner width (px) — what the form wraps against. */
	innerWidth: number;
	/** Whether the reader may decide here (else the form shows a read-only note). */
	canDecide: boolean;
	/**
	 * The outline plan's decision labels as the reader sees them (their language decides the
	 * bar's wrap at phone width); {@link OUTLINE_PLAN_BUTTON_LABELS} when absent.
	 */
	planButtonLabels?: readonly string[];
	/** Markdown plan actions in the reader's language, including edit and feedback states. */
	filePlanLabels?: {
		execute: string;
		reset: string;
		edit: string;
		done: string;
		resetEdit: string;
		reflect?: string;
		deny: string;
		revise: string;
	};
	planForm?: PlanFormLayout;
	/**
	 * The outline plan's feedback placeholder as the reader sees it (it decides the empty box's
	 * rows); {@link OUTLINE_PLAN_FEEDBACK_PLACEHOLDER} when absent.
	 */
	planFeedbackPlaceholder?: string;
	/**
	 * Every other card's feedback placeholder as the reader sees it (it decides the empty box's
	 * rows); {@link FEEDBACK_PLACEHOLDER} when absent.
	 */
	feedbackPlaceholder?: string;
}

function planActionRows(permission: PendingPermission, ctx: PermissionPredictionContext) {
	if (!ctx.canDecide) return 1;
	const labels = ctx.filePlanLabels ?? {
		execute: "Execute Plan",
		reset: "Accept & Reset Context",
		edit: "Edit Plan",
		done: "Done Editing",
		resetEdit: "Reset",
		reflect: "Reflect on Plan",
		deny: "Deny",
		revise: "Revise Plan",
	};
	const form = ctx.planForm;
	const actions = form?.planEditRows
		? [labels.done, labels.resetEdit]
		: [labels.execute, labels.reset];
	if (!form?.planEditRows) {
		if (typeof permission.inputJson?.plan === "string" && permission.inputJson.plan)
			actions.push(labels.edit);
		if (form?.planEdited) actions.push(labels.resetEdit);
		else if (labels.reflect && permission.planReflectionAvailable) actions.push(labels.reflect);
		actions.push(form?.hasFeedback ? labels.revise : labels.deny);
	}
	return estimateButtonRows(
		actions,
		ctx.innerWidth,
		typographyMetrics().size.sm,
		form?.hasFeedback,
	);
}

/**
 * The initial layout of an approval. The question banner uses a fixed viewport
 * rather than estimating its editable answers from the initial question list.
 */
export function predictInlinePermission(
	permission: PendingPermission,
	ctx: PermissionPredictionContext,
): InlinePermissionData {
	if (permission.toolName === "AskUserQuestion") return { readOnly: !ctx.canDecide };
	// An outline session's plan (outline P2 PR 8): summary lines, the feedback box and the
	// buttons, which wrap at phone width (review round 1 U1).
	const plan =
		permission.toolName === "ExitPlanMode"
			? outlinePlanSubmissionOf(permission.inputJson as Record<string, unknown> | undefined)
			: null;
	if (plan) {
		return {
			readOnly: !ctx.canDecide,
			isExitPlanMode: true,
			outlinePlanSummaryRows: plan.summary ? 2 : 1,
			feedbackRows:
				ctx.planForm?.feedbackRows ||
				estimatePlaceholderRows(
					ctx.planFeedbackPlaceholder ?? OUTLINE_PLAN_FEEDBACK_PLACEHOLDER,
					ctx.innerWidth,
				),
			buttonRows: ctx.canDecide
				? estimateButtonRows(
						ctx.planButtonLabels ?? OUTLINE_PLAN_BUTTON_LABELS,
						ctx.innerWidth,
						typographyMetrics().size.sm,
						ctx.planForm?.hasFeedback,
					)
				: 1,
		};
	}
	const isExitPlanMode = permission.toolName === "ExitPlanMode";
	const target = permission.executionTarget ?? permission.executionTargets?.[0];
	const deviceId = target?.deviceId ?? permission.executionDeviceId;
	const cwd = target?.cwd ?? permission.executionCwd ?? null;
	const lexicalPath = target?.lexicalPath ?? permission.resolvedFilePath ?? null;
	const canonicalPath = target?.canonicalPath ?? null;
	const targetWidth = Math.max(1, ctx.innerWidth - TARGET_HORIZONTAL_CHROME);
	// The cwd / path rows are prefixed labels ("工作目录：…"); a short fixed allowance
	// covers the label so the estimate wraps at the right point for a long path.
	const labelled = (value: string | null) =>
		value ? estimateLines(`xxxxxxxx${value}`, targetWidth) : 0;
	const reason = permission.decisionReason ?? "";
	return {
		readOnly: !ctx.canDecide,
		hasExecutionTarget: !!deviceId && !isExitPlanMode,
		executionCwdLines: labelled(cwd),
		executionPathLines: labelled(lexicalPath) + labelled(canonicalPath),
		isExitPlanMode,
		// A structural edit's diff preview is fetched after the form mounts; its loading
		// row is what the first frame paints.
		hasPreviewLoading:
			permission.toolName === "StructSed" && !!(permission.ownerNarratorId && permission.toolUseId),
		hasDecisionReason: reason.length > 0,
		decisionReasonLines: estimateLines(reason, ctx.innerWidth),
		...(isExitPlanMode && ctx.planForm?.planEditRows
			? { isEditingPlan: true, planEditRows: ctx.planForm.planEditRows }
			: {}),
		...(isExitPlanMode && ctx.planForm?.planEdited ? { planEdited: true } : {}),
		feedbackRows:
			(isExitPlanMode && ctx.planForm?.feedbackRows) ||
			estimatePlaceholderRows(ctx.feedbackPlaceholder ?? FEEDBACK_PLACEHOLDER, ctx.innerWidth),
		buttonRows: isExitPlanMode ? planActionRows(permission, ctx) : 1,
	};
}
