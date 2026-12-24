/**
 * During creation the parsed type/title share one optional row above the raw prompt.
 * After parsing, the delegation is one line, plus an optional fixed summary.
 * A complete prompt sizes to its own text; a projected prefix retains its window.
 */
import { layoutWithLines, prepareWithSegments } from "@chenglou/pretext";
import type { SubagentDelegation } from "@shared/outline-report-note";
import { BARE_ROW_HEIGHT, bareRowMetrics } from "@shared/pretext-layout/row-metrics";
import type { ToolCappedDetail } from "@shared/pretext-layout/tool-detail";
import { SUBAGENT_NESTED_CARD_LIMIT, type SubagentNestedAgent } from "@shared/subagent-nested";
import { readBackgroundTaskId } from "@shared/subagent-result-text";
import { resolveToolRowStatusMark } from "@shared/tool-row-status";
import { DEFAULT_RENDER_LOD, type MeasuredElement, type RenderLod } from "../prepared-block";
import { SPACING, typographyMetrics } from "../pretext-fonts";
import { type InlinePermissionData, measureInlinePermission } from "./measure-permission";
import {
	type MeasuredToolBody,
	measurePromptBody,
	measureToolBody,
	promptTypography,
	resolveDetailCap,
	resolveToolTimingStamps,
	type ToolTimingStamps,
} from "./measure-tool-call";

export const CARD_PADDING = SPACING.xs;
export const CARD_BORDER = 1;
export const DIVIDER_HEIGHT = 1;
export const CHEVRON_SIZE = 12;
export const STATUS_ICON_SIZE = 12;
export const RECENT_ROW_HEIGHT = BARE_ROW_HEIGHT;
export const RECENT_MAX_ROWS = 3;
export const RECENT_STACK_GAP = 0;
export const BLOCK_PADDING_X = CARD_PADDING;
export const BLOCK_PADDING_BOTTOM = CARD_PADDING;
export const FILE_CHANGE_MAX_ROWS = 5;
export const FILE_CHANGE_STACK_GAP = 0;
export const SUMMARY_GAP = 4;

/** Structural mirror of the server payload. Missing legacy location is UNKNOWN, not local. */
export interface SubagentFileChangesData {
	files: {
		subagentNarratorId?: string | null;
		deviceId?: string | null;
		workspacePath?: string | null;
		filePath: string;
		linesAdded: number | null;
		linesRemoved: number | null;
		editCount: number;
		unmeasuredCount?: number;
		/** Even false describes location only; it never authorizes a revert. */
		outsideParentWorkspace?: boolean | null;
	}[];
	totalFiles: number;
	totalUnmeasured: number;
	bashTouchedCount: number;
	countsTruncated: boolean;
	/** Exact only when the current execution segment has complete v2 evidence. */
	attributionScope?: "exact_attempt" | "mixed" | "legacy_unscoped";
	/** Requested filter boundary, NOT evidence linking changes to an execution attempt. */
	scope?: {
		sourceToolUseId: string | null;
		startedAt?: string | null;
		completedAt?: string | null;
	};
}

/** A display path alone is not identity, including within one child's card. */
export function subagentFileChangeIdentityKey(
	file: SubagentFileChangesData["files"][number],
): string {
	return JSON.stringify([
		file.subagentNarratorId ?? null,
		file.deviceId || null,
		file.workspacePath || null,
		file.filePath,
	]);
}

/** Card-local scope identity. Presence of a window never upgrades legacy attribution. */
export function subagentFileChangeScopeKey(changes: SubagentFileChangesData): string {
	return JSON.stringify([
		changes.attributionScope ?? "legacy_unscoped",
		changes.scope
			? [
					changes.scope.sourceToolUseId ?? null,
					changes.scope.startedAt ?? null,
					changes.scope.completedAt ?? null,
				]
			: null,
	]);
}
export interface SubagentCardData {
	/** Agent-type badge label (explore/plan/general/agent/send/…). */
	agentType: string;
	/** The launch operation's outcome, distinct from its child's lifecycle. */
	launchStatus?: "started" | "failed";
	sessionId?: string;
	isAgentUpdate?: boolean;
	/** Legacy input; background is no longer a badge. */
	isBackground?: boolean;
	/** Extra model badge label. Height-neutral (same row). */
	model?: string;
	/** Extra thinking-effort badge label. Height-neutral (same row). */
	reasoningEffort?: string;
	/** Title is always one truncating line. */
	description: string;
	/** Optional outline link in the metadata row. */
	delegation?: SubagentDelegation;
	/** Prompt text — presence enables the prompt toggle block. */
	prompt?: string;
	promptBody?: ToolCappedDetail;
	/** Only while writing launch arguments. Never inferred from child activity. */
	streamingPrompt?: boolean;
	/** A truncated page projection needs a stable window through hydration. */
	reservePromptCap?: boolean;
	committedPromptBlockHeight?: number;
	resultBody?: ToolCappedDetail;
	/** Opening a truncated prompt or task requests its complete payload. */
	promptTruncated?: boolean;
	/**
	 * Owning tool use id. Identity passthrough for the shell's on-demand prompt
	 * fetch — never read for layout.
	 */
	toolUseId?: string;
	/**
	 * Files this subagent changed (bounded by the server).
	 */
	fileChanges?: SubagentFileChangesData;
	/** Opens the list independently of the summary. */
	fileChangesExpanded?: boolean;
	/** Helpers are selectable in a popover; the summary never grows. */
	nestedAgents?: SubagentNestedAgent[];
	/** Every helper the child launched (≥ `nestedAgents.length`). */
	nestedTotal?: number;
	resultOpen?: boolean;
	resultText?: string;
	/** The tool's terminal state is not the background session's lifecycle. */
	isTerminal?: boolean;
	/** Number of recent activity calls (≤3 shown). */
	recentCallCount?: number;
	/**
	 * Per-recent-call label detail (`Bash` → its description, `Read` → the file's
	 * basename), POSITIONALLY aligned with the row names.
	 *
	 * Render-only: a row's title is one truncating line, so its length cannot change
	 * the row's fixed height. Present so the vlist row says the same thing the
	 * chunked one does — it previously showed only the bare tool name.
	 */
	recentCallSummaries?: Array<string | null | undefined>;
	/**
	 * Per-recent-call tool category for the row's chip, positionally aligned with
	 * the names. Render-only (fixed 14px chip slot).
	 */
	recentCallCategories?: Array<string | null | undefined>;
	/** The header can open the child session. */
	hasRecentCallsButton?: boolean;
	/** Optional preview fixtures; real interactive approvals arrive as a slot. */
	selfPermission?: InlinePermissionData;
	pendingPermissions?: InlinePermissionData[];
	/** Whether the prompt ContentViewer is currently expanded (default false). */
	promptOpen?: boolean;
	/** Historical tool stamps; never used as the child session's clock. */
	timing?: Partial<ToolTimingStamps> | null;
	/** One stamp record per recent row, aligned with the projected tool names. */
	recentCallTimings?: Array<(Partial<ToolTimingStamps> & { status?: string }) | null | undefined>;
}

export interface SubagentMeasureOpts {
	opened?: boolean;
	/** Drilling into an already folded activity row is an explicit open. */
	lodUserOverride?: boolean;
	inRun?: boolean;
	isLast?: boolean;
	hasPendingPermission?: boolean;
	hasSelfPermission?: boolean;
	pendingPermissionCount?: number;
	isActive?: boolean;
	isRecent?: boolean;
	compactAuxiliaryContent?: boolean;
}

export interface MeasuredSubagent extends MeasuredElement {
	streamingPrompt: ReturnType<typeof layoutStreamingPrompt> | null;
	contentHeight: number;
	viewportHeight: number;
	headerHeight: number;
	metadataHeight: number;
	recentCallsHeight: number;
	effectiveExpanded: boolean;
	borderHeight: number;
	dividerHeight: number;
	toolUseId: string | null;
	sessionId?: string;
	isAgentUpdate: boolean;
	launchStatus?: SubagentCardData["launchStatus"];
	hasBackgroundNotice: boolean;
	hasRecentCallsButton: boolean;
	hasPermission: boolean;
	childAwaiting: boolean;
	selfPermissionMeasured: ReturnType<typeof measureInlinePermission> | null;
	pendingCardCount: number;
	hasPrompt: boolean;
	promptMeasured: MeasuredToolBody<ToolCappedDetail> | null;
	promptBlockHeight: number;
	promptTruncated: boolean;
	hasResult: boolean;
	resultMeasured: MeasuredToolBody<ToolCappedDetail> | null;
	resultBlockHeight: number;
	fileChangesHeight: number;
	fileChangeRowHeight: number;
	fileChangeRowCount: number;
	hasFileChangeOverflowRow: boolean;
	hasFileChanges: boolean;
	nestedRowCount: number;
	hasNestedOverflowRow: boolean;
	recentRowCount: number;
	timing: ToolTimingStamps;
	recentCallTimings: Array<ToolTimingStamps & { status: string | null }>;
	recentCallSummaries: Array<string | null>;
	recentCallCategories: Array<string | null>;
}

export function resolveSubagentExpanded(_lod: RenderLod, opts: SubagentMeasureOpts): boolean {
	return opts.lodUserOverride === true || opts.opened === true;
}

/** The stream store already bounds each field to its live source window. Lay
 * out exactly those bytes, including blank lines, without a viewer or cap. */
function layoutStreamingPrompt(text: string, width: number) {
	const { font, lineHeight, letterSpacing } = promptTypography();
	const prepared = prepareWithSegments(text, font, { whiteSpace: "pre-wrap", letterSpacing });
	const { lines, height } = layoutWithLines(prepared, width, lineHeight);
	return {
		font,
		lineHeight,
		letterSpacing,
		height,
		lines: lines.map(({ text, end }) =>
			prepared.kinds[end.segmentIndex - 1] === "hard-break" && end.graphemeIndex === 0
				? `${text}\n`
				: text,
		),
	};
}

export function measureSubagentCard(
	data: SubagentCardData,
	contentWidth: number,
	lod: RenderLod = DEFAULT_RENDER_LOD,
	opts: SubagentMeasureOpts = {},
): MeasuredSubagent {
	const pendingCardCount =
		data.pendingPermissions?.length ?? Math.max(0, opts.pendingPermissionCount ?? 0);
	const hasPermission = !!(
		opts.hasPendingPermission ||
		opts.hasSelfPermission ||
		data.selfPermission ||
		pendingCardCount
	);
	const writing = data.streamingPrompt === true && !hasPermission;
	const effectiveExpanded = !writing && resolveSubagentExpanded(lod, opts);
	const borderHeight = opts.inRun ? 0 : CARD_BORDER * 2;
	const dividerHeight = opts.inRun && opts.isLast !== true ? DIVIDER_HEIGHT : 0;
	const innerWidth = Math.max(1, contentWidth - borderHeight - BLOCK_PADDING_X * 2);
	const streamingPrompt = writing
		? layoutStreamingPrompt(data.promptBody?.text ?? "", innerWidth)
		: null;
	const fileChangeRowHeight = bareRowMetrics().height;
	const chromeLine = Math.max(22, typographyMetrics().line.xs, fileChangeRowHeight);
	const headerHeight =
		!writing || data.agentType || data.description ? CARD_PADDING * 2 + chromeLine : 0;
	const metadataHeight = effectiveExpanded ? chromeLine + SUMMARY_GAP : 0;
	// Details replace the three-line overview rather than stacking below it.
	// The choice is reader-owned: never use activity, result or model availability
	// to add/remove the overview after paint.
	const showDetails = data.promptOpen || data.resultOpen || data.fileChangesExpanded;
	const recentCallsHeight =
		effectiveExpanded && !showDetails
			? RECENT_MAX_ROWS * fileChangeRowHeight + BLOCK_PADDING_BOTTOM
			: 0;
	const recentRowCount = effectiveExpanded
		? Math.min(Math.max(0, data.recentCallCount ?? 0), RECENT_MAX_ROWS)
		: 0;
	const nestedRowCount = Math.min(data.nestedAgents?.length ?? 0, SUBAGENT_NESTED_CARD_LIMIT);
	const hasNestedOverflowRow = (data.nestedTotal ?? 0) > nestedRowCount;
	const hasBackgroundNotice = readBackgroundTaskId(data.resultBody?.text ?? "") !== undefined;
	const hasResult = !hasBackgroundNotice && data.launchStatus !== "started" && !!data.resultBody;
	// Only an open, settled prompt can carry a committed body budget. The
	// renderer still receives the current source even when that budget is frozen.
	const showPrompt = effectiveExpanded && data.promptOpen;
	const fixedHeight =
		data.committedPromptBlockHeight != null
			? data.committedPromptBlockHeight - BLOCK_PADDING_BOTTOM
			: data.reservePromptCap
				? resolveDetailCap("code")
				: undefined;
	const promptMeasured =
		showPrompt && data.promptBody
			? measurePromptBody(data.promptBody, innerWidth, fixedHeight)
			: null;
	const promptHeight = showPrompt ? (promptMeasured?.height ?? fixedHeight) : undefined;
	const promptBlockHeight = promptHeight ? promptHeight + BLOCK_PADDING_BOTTOM : 0;
	const resultBlockHeight =
		effectiveExpanded && data.resultOpen
			? resolveDetailCap("agent-result") + BLOCK_PADDING_BOTTOM
			: 0;
	const resultMeasured =
		resultBlockHeight && hasResult && data.resultBody
			? measureToolBody(data.resultBody, innerWidth, undefined, true)
			: null;
	const changes = data.fileChanges;
	const fileChangeRowCount = changes?.files.length ?? 0;
	const hasFileChangeOverflowRow =
		fileChangeRowCount < (changes?.totalFiles ?? 0) ||
		(changes?.bashTouchedCount ?? 0) > 0 ||
		(changes?.totalUnmeasured ?? 0) > 0 ||
		changes?.countsTruncated === true;
	const fileChangesHeight =
		effectiveExpanded && data.fileChangesExpanded
			? (1 + FILE_CHANGE_MAX_ROWS + 1) * fileChangeRowHeight + BLOCK_PADDING_BOTTOM
			: 0;
	const selfPermissionMeasured = data.selfPermission
		? measureInlinePermission(data.selfPermission, innerWidth, lod)
		: null;
	// A visible header already supplies the gap above the first line. No body
	// padding before the model actually writes the prompt.
	const streamHeight = streamingPrompt?.height
		? streamingPrompt.height + CARD_PADDING * (headerHeight ? 1 : 2)
		: 0;
	const viewportHeight =
		streamHeight +
		headerHeight +
		metadataHeight +
		recentCallsHeight +
		promptBlockHeight +
		fileChangesHeight +
		resultBlockHeight;
	return {
		height: viewportHeight === 0 ? 0 : borderHeight + viewportHeight + dividerHeight,
		streamingPrompt,
		contentHeight: viewportHeight,
		viewportHeight,
		blocks: [],
		frame: { blocks: [], contentHeight: 0, usedWidth: 0 },
		contentWidth,
		usedWidth: contentWidth,
		effectiveExpanded,
		headerHeight,
		metadataHeight,
		recentCallsHeight,
		dividerHeight,
		borderHeight,
		launchStatus: data.launchStatus,
		sessionId: data.sessionId,
		isAgentUpdate: data.isAgentUpdate === true,
		toolUseId: data.toolUseId ?? null,
		hasRecentCallsButton: data.hasRecentCallsButton === true,
		hasBackgroundNotice,
		hasPermission,
		childAwaiting:
			data.recentCallTimings
				?.slice(0, RECENT_MAX_ROWS)
				.some((entry) => resolveToolRowStatusMark(entry?.status) === "awaiting") ?? false,
		selfPermissionMeasured,
		pendingCardCount,
		hasPrompt: !!data.promptBody,
		promptMeasured,
		promptBlockHeight,
		promptTruncated: promptMeasured != null && data.promptBody?.textTruncated === true,
		hasResult,
		resultMeasured,
		resultBlockHeight,
		hasFileChanges: fileChangeRowCount > 0 || hasFileChangeOverflowRow,
		fileChangesHeight,
		fileChangeRowHeight,
		fileChangeRowCount,
		hasFileChangeOverflowRow,
		nestedRowCount,
		hasNestedOverflowRow,
		recentRowCount,
		timing: resolveToolTimingStamps(data.timing ?? {}),
		// Sliced to the DRAWN rows so the renderer can index it in lockstep with the
		// names it paints (both are capped at RECENT_MAX_ROWS).
		recentCallTimings: (data.recentCallTimings ?? []).slice(0, recentRowCount).map((entry) => ({
			...resolveToolTimingStamps(entry ?? {}),
			status: typeof entry?.status === "string" ? entry.status : null,
		})),
		// Sliced and length-normalized the same way, so the renderer can index all
		// three arrays in lockstep with the names it paints.
		recentCallSummaries: sliceRowStrings(data.recentCallSummaries, recentRowCount),
		recentCallCategories: sliceRowStrings(data.recentCallCategories, recentRowCount),
	};
}

/**
 * Normalize a per-row string array to exactly `count` entries.
 *
 * Padding with nulls (rather than returning a short array) is what lets the
 * renderer index it positionally without a bounds check — a header that arrived
 * with no summary is `null`, not `undefined` from a missing slot.
 */
function sliceRowStrings(
	values: Array<string | null | undefined> | undefined,
	count: number,
): Array<string | null> {
	const out: Array<string | null> = [];
	for (let i = 0; i < count; i++) {
		const value = values?.[i];
		out.push(typeof value === "string" && value.length > 0 ? value : null);
	}
	return out;
}
