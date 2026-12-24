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
 * The first-frame reserve is now the FINAL scroll viewport. Drafts, approval
 * choices, asynchronous diff previews and errors never resize the transcript.
 *
 * ## What is predicted
 *
 * Mirrors the regions `InlinePermission` paints for a NON-AskUserQuestion request, in
 * its order: the execution-target block (not for ExitPlanMode), StructSed's preview
 * loading row, the decision reason, the feedback box (empty: the draft restore is
 * sessionStorage-only and invisible here), and the button bar. Wrapped line counts are
 * estimated from character counts against the card's inner width — the prediction
 * only has to be close, as longer content scrolls. A few short strings are measured with
 * pretext as painted instead, so a card is predicted as well at phone width as at any other:
 * the feedback box's placeholder, since an empty autosize box is as tall as its placeholder,
 * which wraps in a narrow card at a large font size (outline P2 PR 8b review round 1; every
 * card since D49 review round 1, when the box's text began to follow that size); and the
 * plan approvals' decision labels and reasons. In a measured plan the placeholder's row count
 * stays fixed, with longer drafts scrolling in the field and the editor in a modal.
 *
 * Pure: no DOM measurement or component state.
 */

import { measureLineStats } from "@chenglou/pretext";
import { coerceAskQuestionShape } from "@shared/ask-user-question-shape";
import { outlinePlanSubmissionOf } from "@shared/outline-plan-submission";
import { getPreparedTextWithSegments } from "@shared/pretext-layout/prepared-markdown-cache";
import { typographyMetrics } from "@shared/pretext-layout/pretext-fonts";
import type { PendingPermission } from "../narrator-panel-types";
import { type PlanButtonLabel, planButtonWidth } from "../permission/plan-form-layout";
import type { InlinePermissionData } from "./measure/measure-permission";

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

/** PermButtonBar's `Group gap="sm"`. */
const BUTTON_GAP = 12;

/** The outline plan's decisions, in the bar's order, when the caller passes no labels. */
export const OUTLINE_PLAN_BUTTON_LABELS = ["Execute as draft", "Lock and execute…", "Return"];

/** A file plan's controls, in the reader's language. The last action changes with feedback. */
const PLAIN_PLAN_BUTTON_LABELS = {
	execute: "Execute Plan",
	compact: "Accept & Reset Context",
	edit: "Edit Plan",
	reflect: "Reflect on Plan",
	deny: "Deny",
	revise: "Revise Plan",
};

/** A plain approval's feedback placeholder, when the caller passes none (en). */
export const FEEDBACK_PLACEHOLDER = "Feedback to model (optional)";

/** The outline plan's feedback placeholder, when the caller passes none (en). */
export const OUTLINE_PLAN_FEEDBACK_PLACEHOLDER =
	"Feedback for the agent (sent when you return the plan)";

/** Flow the same explicit widths as PermButtonBar. Its Enter hint sits in the padding. */
export function estimateButtonRows(
	labels: readonly PlanButtonLabel[],
	width: number,
	fontSize: number,
): number {
	let rows = 1;
	let used = 0;
	for (const [index, label] of labels.entries()) {
		const button = Math.min(width, planButtonWidth(label, fontSize, index === 0));
		if (used > 0 && used + BUTTON_GAP + button > width) {
			rows += 1;
			used = button;
		} else {
			used += (used > 0 ? BUTTON_GAP : 0) + button;
		}
	}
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

/** Plan reasons are normal wrapping xs text. Estimate only for a very long reason or no canvas. */
function planReasonLines(reason: string, width: number): number {
	if (!reason) return 0;
	if (reason.length > MAX_SCAN) return estimateLines(reason, width);
	const metrics = typographyMetrics();
	try {
		return measureLineStats(
			getPreparedTextWithSegments(
				reason,
				metrics.font.xs,
				undefined,
				metrics.letterSpacing.xs || undefined,
			),
			Math.max(1, width),
		).lineCount;
	} catch {
		return estimateLines(reason, width);
	}
}

export interface PermissionPredictionContext {
	questionDefer?: boolean;
	questionReflect?: boolean;
	questionPlaceholder?: string;
	/** The card's inner width (px) — what the form wraps against. */
	innerWidth: number;
	/** Whether the reader may decide here (else the form shows a read-only note). */
	canDecide: boolean;
	/**
	 * The outline plan's decision labels as the reader sees them (their language decides the
	 * bar's wrap at phone width); {@link OUTLINE_PLAN_BUTTON_LABELS} when absent.
	 */
	planButtonLabels?: readonly string[];
	/** The plan-file approval's localized actions, distinct from the outline's three choices. */
	plainPlanButtonLabels?: typeof PLAIN_PLAN_BUTTON_LABELS;
	/** A live runner alone is not enough when this host has no reflection handler. */
	hasPlanReflectHandler?: boolean;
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

/**
 * Keep the normalized question payload until the final card width is known.
 * No draft or query result participates in first-frame geometry.
 */
export function predictInlinePermission(
	permission: PendingPermission,
	ctx: PermissionPredictionContext,
): InlinePermissionData {
	if (permission.toolName === "AskUserQuestion") {
		const questions = coerceAskQuestionShape(permission.inputJson?.questions);
		if (questions.length)
			return {
				readOnly: !ctx.canDecide,
				questions: questions.map(({ header, description, options, multiSelect }) => ({
					header,
					description,
					multiSelect,
					options: options.map(({ header, description, preview }) => ({
						header,
						description: preview ? [description, preview].filter(Boolean).join("\n") : description,
					})),
				})),
				questionDefer: !!ctx.questionDefer,
				questionReflect: ctx.questionReflect !== false,
				questionPlaceholder: ctx.questionPlaceholder,
				hasCountdown: typeof permission.reflectionDeadline === "number",
			};
	}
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
			feedbackRows: estimatePlaceholderRows(
				ctx.planFeedbackPlaceholder ?? OUTLINE_PLAN_FEEDBACK_PLACEHOLDER,
				ctx.innerWidth,
			),
			buttonRows: ctx.canDecide
				? estimateButtonRows(
						ctx.planButtonLabels ?? OUTLINE_PLAN_BUTTON_LABELS,
						ctx.innerWidth,
						typographyMetrics().size.sm,
					)
				: 1,
		};
	}
	if (permission.toolName === "ExitPlanMode") {
		const labels = ctx.plainPlanButtonLabels ?? PLAIN_PLAN_BUTTON_LABELS;
		const body = permission.inputJson?.plan;
		const buttons: PlanButtonLabel[] = [labels.execute, labels.compact];
		// Reserve the writable footprint even before the platform capabilities arrive.
		if (typeof body === "string" && body) buttons.push(labels.edit);
		if (permission.planReflectionAvailable === true && ctx.hasPlanReflectHandler !== false) {
			buttons.push(labels.reflect);
		}
		buttons.push([labels.deny, labels.revise]);
		const reason = permission.decisionReason ?? "";
		return {
			readOnly: !ctx.canDecide,
			isExitPlanMode: true,
			hasDecisionReason: !!reason,
			decisionReasonLines: planReasonLines(reason, ctx.innerWidth),
			feedbackRows: estimatePlaceholderRows(
				ctx.feedbackPlaceholder ?? FEEDBACK_PLACEHOLDER,
				ctx.innerWidth,
			),
			buttonRows: ctx.canDecide
				? estimateButtonRows(buttons, ctx.innerWidth, typographyMetrics().size.sm)
				: 1,
		};
	}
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
		hasExecutionTarget: !!deviceId,
		executionCwdLines: labelled(cwd),
		executionPathLines: labelled(lexicalPath) + labelled(canonicalPath),
		isExitPlanMode: false,
		// A structural edit's diff preview is fetched after the form mounts; its loading
		// row is what the first frame paints.
		hasPreviewLoading:
			permission.toolName === "StructSed" && !!(permission.ownerNarratorId && permission.toolUseId),
		hasDecisionReason: reason.length > 0,
		decisionReasonLines: estimateLines(reason, ctx.innerWidth),
		// In the transcript the box's text follows the reader's font size (D49), so its placeholder
		// wraps at a large one in a narrow card (D49 review round 1 S1).
		feedbackRows: estimatePlaceholderRows(
			ctx.feedbackPlaceholder ?? FEEDBACK_PLACEHOLDER,
			ctx.innerWidth,
		),
		buttonRows: 1,
	};
}
