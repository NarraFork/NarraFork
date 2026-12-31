import { formatLocaleDateTime } from "@frontend/lib/intl-format";
import { useOutlineLinkProps } from "@frontend/lib/outline-opener";
import {
	Badge,
	Group,
	Loader,
	Modal,
	Paper,
	Popover,
	Text,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import { isBackgroundTaskActiveStatus } from "@shared/background-task-list";
import { FOLLOW_PARENT_MODEL, type SubagentModelInheritance } from "@shared/model-inheritance";
import { outlineAddressPath } from "@shared/outline-links";
import type { OutlineReportLateReason, SubagentDelegation } from "@shared/outline-report-note";
// The row height comes from the shared row metrics, resolved at RENDER time, so it
// tracks the reader's typography exactly as the measure side does.
import { bareRowMetrics } from "@shared/pretext-layout/row-metrics";
import { isNestedAgentActive, type SubagentNestedAgent } from "@shared/subagent-nested";
import { toolDisplayName } from "@shared/tool-display-name";
import {
	IconAlertTriangle,
	IconArrowUpRight,
	IconBan,
	IconChevronDown,
	IconChevronRight,
	IconCircleCheck,
	IconCircleX,
	IconFiles,
	IconFileText,
	IconLink,
	IconRobot,
	IconUsers,
} from "@tabler/icons-react";
import {
	type CSSProperties,
	isValidElement,
	type ReactNode,
	useContext,
	useEffect,
	useState,
} from "react";
import { useAgentLifecycle } from "../../background/useAgentLifecycle";
import { PermEnterHintCtx } from "../../tool-call/tool-call-contexts";
import {
	BLOCK_PADDING_BOTTOM,
	BLOCK_PADDING_X,
	CARD_PADDING,
	CHEVRON_SIZE,
	FILE_CHANGE_STACK_GAP,
	type MeasuredSubagent,
	RECENT_STACK_GAP,
	STATUS_ICON_SIZE,
	subagentFileChangeIdentityKey,
	subagentFileChangeScopeKey,
	type SubagentFileChangesData,
	SUMMARY_GAP,
} from "../measure/measure-subagent";
import { HEADER_CELL_GAP, type ToolCategory } from "../measure/measure-tool-call";
// The recent-call rows ARE trace rows, so their lane geometry comes from the trace
// height model rather than a second set of numbers.
import { TRACE_CHEVRON, TRACE_ROW_GAP, TRACE_ROW_ICON } from "../measure/measure-tool-run";
import { typographyMetrics } from "../pretext-fonts";
import { findViewTarget, type VListViewTarget } from "../vlist-content-view-target";
import type { VListViewControls } from "../VListContentViewHost";
import { CategoryChip } from "./category-chip";
import { categoryIcon } from "./category-icons";
import { DiffStatsText } from "./diff-stats-text";
import { swallowSelectionClick } from "./key-activate";
import { MermaidBodyPart } from "./MermaidBodyPart";
import { RenderInlinePermission } from "./RenderPermission";
import {
	categoryColor,
	RenderToolBody,
	ToolTimingArea,
	type ToolTimingLabels,
} from "./RenderToolCall";
import { ROW_BUTTON_CLASS, ROW_FLEX_CLASS, ROW_TEXT_CLASS, rowFlexStyle } from "./row-chrome";
import { subagentFilePathDisplays } from "./subagent-file-paths";
import {
	isTerminalToolRowStatus,
	resolveToolRowStatusMark,
	type ToolRowStatusMark,
	TRACE_ROW_STATUS_SLOT_STYLE,
	TraceRowStatusGlyph,
} from "./trace-row-status";

/** i18n-facing labels, injected by the dispatch/registry layer. English defaults
 * keep this self-contained (no i18n import across the vlist edge). */
export interface SubagentLabels {
	/** Recent-calls section title ("Recent calls"). */
	recentCalls?: string;
	noCalls?: string;
	/** "Open full session" button label. */
	openSession?: string;
	/** Prompt toggle label ("Prompt"). */
	prompt?: string;
	/** Pending-permission section title ("Waiting for permission"). */
	pendingTitle?: string;
	/** Waiting-permission badge label (header). */
	waitingBadge?: string;
	launchStarted?: string;
	launchFailed?: string;
	starting?: string;
	result?: string;
	emptyDetail?: string;
	statuses?: Record<string, string>;
	/** The row naming the outline task the agent was sent with: `{title}` is the task's link. */
	delegatedTask?: string;
	/** The badge of a late result ("Late"): the task changed after the agent was sent. */
	lateBadge?: string;
	/** Its tooltip, by why the result is late; `late` when the note gives no reason. */
	lateReasons?: Partial<Record<OutlineReportLateReason | "late", string>>;
	/** The model follows the parent's live selection, not a concrete snapshot. */
	followParent?: string;
	/** Tooltip on a followed-parent badge. */
	followTooltip?: string;
	/** Tooltip on a pool-fallback badge: `{parentModel}` / `{pool}` placeholders. */
	fallbackReason?: string;
	/** File-changes section title ("Changed files"). */
	fileChanges?: string;
	/** Suffix for a file whose line counts are unknown. */
	linesNotMeasured?: string;
	/**
	 * Marker for a file the parent's revert will NOT restore (the subagent ran with a
	 * different `workdir`, so the change landed in another worktree).
	 */
	outsideWorkspace?: string;
	/** Overflow row: `{count}` more files. */
	moreFiles?: string;
	/** Overflow row: `{count}` files touched by shell commands. */
	shellTouched?: string;
	/** Hover text: legacy churn is neither exact per-attempt ownership nor net contribution. */
	fileChangeLegacy?: string;
	/** Short inline hint on the title row for legacy-only attribution. */
	fileChangeLegacyBadge?: string;
	/** Hover-text prefix for the requested window (not a verified attempt boundary). */
	fileChangeWindow?: string;
	unknownDevice?: string;
	unknownWorkspace?: string;
	/** Unknown parent comparison must not read as known inside/revert coverage. */
	unknownCoverage?: string;
	/** Overflow row: `{count}` changes with missing line measurements. */
	unmeasuredChanges?: string;
	countsTruncated?: string;
	/** Per-file churn qualifier: `{count}` edits. */
	fileEdits?: string;
	collapseFiles?: string;
	/** Nested-helpers section title ("Helpers"): the agents this subagent launched. */
	nestedTitle?: string;
	/** Overflow row under the helpers: `{count}` more helpers. */
	nestedMore?: string;
	/** Badge on a helper whose permission request waits for a person. */
	nestedAwaiting?: string;
	/**
	 * Timing popover strings for the header + recent-call rows. Absent → the render
	 * layer's English fallbacks. Height-neutral (portaled popover / fixed rows).
	 */
	timing?: ToolTimingLabels;
	/**
	 * Names for a recent-call row's status MARK, for readers who get neither the
	 * glyph's colour nor its shape. Absent → the glyph's own English fallbacks.
	 * Attributes only → height-neutral.
	 */
	statusMark?: Partial<Record<ToolRowStatusMark, string>>;
}

const DEFAULT_LATE_REASONS: Record<OutlineReportLateReason | "late", string> = {
	taken_over:
		"Late: the task changed hands after this agent was sent. The report is attached under the task, marked late.",
	redelegated:
		"Late: the task was delegated again after this agent was sent. The report is attached under the task, marked late.",
	reclaimed:
		"Late: the task was claimed again in this session after this agent was sent. The report is attached under the task, marked late.",
	ended:
		"Late: the task was ended after this agent was sent. The report is attached under the task, marked late.",
	reopened:
		"Late: the task went back to do after this agent was sent. The report is attached under the task, marked late.",
	gone: "Late: the task was deleted after this agent was sent. The report was not attached.",
	late: "Late: the task changed after this agent was sent. The report is attached under the task, marked late.",
};

const DEFAULT_LABELS: Required<Omit<SubagentLabels, "timing" | "statusMark">> = {
	recentCalls: "Recent calls",
	noCalls: "No tool calls yet",
	openSession: "Open full session",
	prompt: "Prompt",
	pendingTitle: "Waiting for permission",
	waitingBadge: "Awaiting approval",
	starting: "Starting",
	result: "Result",
	emptyDetail: "No content available",
	statuses: {
		running: "Running",
		continued: "Continuing",
		child_running: "Helpers running",
		taken_over: "Taken over",
		paused: "Paused",
		completed: "Completed",
		failed: "Failed",
		cancelled: "Cancelled",
		timeout: "Timed out",
	},
	launchStarted: "Started",
	launchFailed: "Launch failed",
	delegatedTask: "Task: {title}",
	lateBadge: "Late",
	lateReasons: DEFAULT_LATE_REASONS,
	followParent: "Follow parent",
	followTooltip: "Following the parent model",
	fallbackReason: "The parent's {parentModel} is not in the {pool} pool",
	fileChanges: "Changed files",
	linesNotMeasured: "lines not measured",
	moreFiles: "{count} more files",
	shellTouched: "{count} touched by shell",
	outsideWorkspace: "outside this workspace",
	fileChangeLegacy:
		"Collected per subagent and time window, not linked to this exact run. Line counts add up every edit; they are not the net change.",
	fileChangeLegacyBadge: "approximate",
	fileChangeWindow: "Time window",
	unknownDevice: "unknown device",
	unknownWorkspace: "unknown workspace",
	unknownCoverage: "parent workspace coverage unknown",
	unmeasuredChanges: "{count} changes not measured",
	countsTruncated: "counts truncated; totals are lower bounds",
	fileEdits: "{count} edits",
	collapseFiles: "Show fewer files",
	nestedTitle: "Helpers",
	nestedMore: "{count} more helpers",
	nestedAwaiting: "Awaiting approval",
};

/**
 * Keep all qualifiers on the trailing file detail line, including shell-only changes.
 */
function overflowSummary(
	changes: SubagentFileChangesData,
	hidden: number,
	labels: ResolvedSubagentLabels,
): string {
	const parts: string[] = [];
	if (hidden > 0) parts.push(withCount(labels.moreFiles, hidden));
	if (changes.bashTouchedCount > 0) {
		parts.push(withCount(labels.shellTouched, changes.bashTouchedCount));
	}
	if (changes.totalUnmeasured > 0) {
		parts.push(withCount(labels.unmeasuredChanges, changes.totalUnmeasured));
	}
	if (changes.countsTruncated) parts.push(labels.countsTruncated);
	return parts.join(" · ");
}

/** Hover text for legacy-only attribution: what the figures are, and the window used. */
function legacyAttributionTitle(
	scope: SubagentFileChangesData["scope"],
	labels: ResolvedSubagentLabels,
): string {
	const time = (iso: string | null | undefined) => (iso && formatLocaleDateTime(iso)) || "…";
	if (!scope?.startedAt && !scope?.completedAt) return labels.fileChangeLegacy;
	return `${labels.fileChangeLegacy}\n${labels.fileChangeWindow}: ${time(scope.startedAt)} → ${time(scope.completedAt)}`;
}

/** Labels may use i18next's {{count}} or the renderer's {count} fallback. */
function withCount(template: string, count: number): string {
	return template.replace("{{count}}", String(count)).replace("{count}", String(count));
}

/**
 * Labels after merging the defaults: every string is present, while `timing` and
 * `statusMark` stay optional because `ToolTimingArea` and `TraceRowStatusGlyph` own
 * their own English fallback bundles.
 */
type ResolvedSubagentLabels = Required<Omit<SubagentLabels, "timing" | "statusMark">> &
	Pick<SubagentLabels, "timing" | "statusMark">;

interface RenderSubagentProps {
	measured: MeasuredSubagent;
	sharedFrame?: boolean;
	/** Truncated to one line, with the full title available on hover. */
	description: string;
	/** Agent-type badge label. */
	agentType?: string;
	/** Accepted for historical calls, not displayed. */
	isBackground?: boolean;
	/** Optional outline link and late-result marker. */
	delegation?: SubagentDelegation;
	/** Extra model badge. */
	model?: string;
	/** Follow/fallback decision when `model` is `__parent__`. */
	modelInheritance?: SubagentModelInheritance;
	/** Extra thinking-effort badge (cyan), mirroring SubagentCard.tsx. */
	reasoningEffort?: string;
	/** A bounded historical result for the three-line summary. */
	resultPreview?: string;
	/** Recent activity call tool names (≤3 drawn). */
	recentCallNames?: string[];
	/** Only materialize paths and counts when the reader opens the file list. */
	fileChanges?: SubagentFileChangesData;
	/** Whether the launch tool (not necessarily its child) is still active. */
	isActive?: boolean;
	/** Raw terminal status for the glyph (success/fail/cancelled). Render-only. */
	status?: string;
	labels?: SubagentLabels;
	/** Header + description toggle (expand/collapse). */
	onToggle?: () => void;
	/** Prompt toggle click. */
	onTogglePrompt?: () => void;
	onToggleResult?: () => void;
	/** Expand/collapse the file-change list independently. */
	onToggleFileChanges?: () => void;
	/** "Open full session" click. */
	onOpenSession?: () => void;
	/**
	 * The helpers this child launched (its one nested level). Painted from here; the
	 * measure layer keeps only the row count (`measured.nestedRowCount`).
	 */
	nestedAgents?: SubagentNestedAgent[];
	nestedTotal?: number;
	/** Open one helper's own session (where its requests can also be decided). */
	onOpenNestedSession?: (narratorId: string) => void;
	/** Live approval controls, opened from the always-visible header action. */
	permissionSlot?: ReactNode;
	/**
	 * Fullscreen-viewer wiring for this card's prompt / result bodies
	 * (`resolveSubagentViewTargets`) plus the shell's per-body wrap + source state.
	 * Both absent → the bodies render exactly as before, with no action bar.
	 *
	 * Height-neutral: the action bar is a zero-height absolute overlay, and both
	 * bodies already have measure-fixed heights that scroll internally.
	 */
	viewTargets?: readonly VListViewTarget[];
	viewControls?: VListViewControls;
}

function cssColor(color: string, shade: number): string {
	return `var(--mantine-color-${color}-${shade})`;
}

/**
 * Terminal-status glyph (StatusIcon parity): green check on success, red X on
 * fail/error, orange ban on cancelled. Falls back to a green check for unknown
 * terminal states. Height-neutral (fixed 14px header slot).
 */
function SubagentStatusGlyph({ status }: { status?: string }) {
	if (status === "fail" || status === "error") {
		return <IconCircleX size={STATUS_ICON_SIZE} style={{ color: cssColor("red", 6) }} />;
	}
	if (status === "cancelled") {
		return <IconBan size={STATUS_ICON_SIZE} style={{ color: cssColor("orange", 6) }} />;
	}
	return <IconCircleCheck size={STATUS_ICON_SIZE} style={{ color: cssColor("green", 6) }} />;
}

/** The card's own status vocabulary for a helper that ended: failed → red, stopped → orange. */
function nestedAgentGlyphStatus(agent: SubagentNestedAgent): string | undefined {
	if (agent.ended === "failed") return "fail";
	if (agent.ended === "stopped") return "cancelled";
	return undefined;
}

/**
 * One helper of the card's child: a trace-height row naming it, its status (a spinner
 * while it runs, the status icon after) and, when its permission request waits for a
 * person, a badge. Clicking opens the helper's own session.
 */
function NestedAgentRow({
	agent,
	labels,
	onOpen,
}: {
	agent: SubagentNestedAgent;
	labels: ResolvedSubagentLabels;
	onOpen?: (narratorId: string) => void;
}) {
	const running = isNestedAgentActive(agent);
	return (
		<button
			type="button"
			className={ROW_BUTTON_CLASS}
			data-testid="subagent-nested-row"
			data-awaiting={agent.awaitingPermission ? "true" : undefined}
			data-ended={agent.ended}
			disabled={!onOpen}
			onClick={
				onOpen
					? (e) => {
							e.stopPropagation();
							onOpen(agent.subagentNarratorId);
						}
					: undefined
			}
			style={{
				display: "block",
				width: "100%",
				height: bareRowMetrics().height,
				boxSizing: "border-box",
				cursor: onOpen ? "pointer" : "default",
			}}
		>
			<div className={ROW_FLEX_CLASS} style={{ ...rowFlexStyle(TRACE_ROW_GAP), height: "100%" }}>
				<div style={TRACE_CHEVRON_SLOT_STYLE}>
					<IconRobot size={TRACE_ROW_GLYPH_SIZE + 1} style={{ color: DIMMED }} aria-hidden />
				</div>
				<p
					className={ROW_TEXT_CLASS}
					data-truncate="end"
					style={{ color: DIMMED, flex: "0 1 auto", minWidth: 0 }}
				>
					<span style={{ fontWeight: 600, marginRight: HEADER_CELL_GAP }}>
						{agent.title?.trim() || agent.subagentType}
					</span>
					{agent.title?.trim() ? agent.subagentType : null}
				</p>
				{agent.awaitingPermission ? (
					<Badge size="xs" variant="light" color="yellow" style={{ flexShrink: 0 }}>
						{labels.nestedAwaiting}
					</Badge>
				) : null}
				<div style={TRACE_ROW_STATUS_SLOT_STYLE}>
					{running ? (
						<Loader size={STATUS_ICON_SIZE - 2} color="blue" />
					) : (
						<SubagentStatusGlyph status={nestedAgentGlyphStatus(agent)} />
					)}
				</div>
				<div style={{ flex: 1, minWidth: 0 }} />
			</div>
		</button>
	);
}

/**
 * The chevron/dot lane of a trace row. Restated here (rather than imported from
 * `RenderToolRun`) only because that module's copy is module-private; both derive
 * from the same `TRACE_CHEVRON` width, so they cannot disagree on geometry.
 */
const TRACE_CHEVRON_SLOT_STYLE = {
	display: "flex",
	alignItems: "center",
	justifyContent: "center",
	width: TRACE_CHEVRON,
	minWidth: TRACE_CHEVRON,
	flexShrink: 0,
} as const satisfies CSSProperties;

/** The "•" marker's own metrics (parity with RenderToolRun / CollapsibleTrace). */
const DOT_STYLE = { opacity: 0.5, lineHeight: 1, fontSize: 10 } as const satisfies CSSProperties;
const DIMMED = "var(--mantine-color-dimmed)";

/** Glyph inset inside the 14px category chip (parity with the trace row). */
const TRACE_ROW_GLYPH_SIZE = 9;

/** Row titles are capped so one long summary cannot dominate the card. */
const RECENT_TITLE_MAX_CHARS = 80;

/**
 * `Tool · summary` for one recent-call row — the same wording a folded trace row
 * uses (`truncateTitle` + `Task → Agent` in the adapter).
 *
 * Restated inside vlist/ rather than imported from `tool-display`: the isolation
 * guard forbids vlist from statically importing the chunk render path, which is
 * what keeps the flag-off bundle free of vlist and vice versa. The rule is small
 * enough that a copy is safe; the SUMMARY itself still comes from the one shared
 * formatter, through the resolver the shell injects.
 *
 * Height-neutral: the result is painted on a single truncating line.
 */
function recentCallTitle(
	toolName: string,
	summary: string | null,
): { name: string; detail: string } {
	const name = toolDisplayName(toolName);
	// The name is BOLD and carries no separator (see the trace row, whose wording this
	// mirrors), but the truncation budget is still the whole visible label — otherwise a
	// long summary would clip at a different point in the two forms.
	const text = summary ? `${name} ${summary}` : name;
	const clipped =
		text.length > RECENT_TITLE_MAX_CHARS ? `${text.slice(0, RECENT_TITLE_MAX_CHARS - 3)}…` : text;
	// Split the (possibly clipped) label back into its bold head and the rest. A clip that
	// ate into the name itself leaves no detail, which is correct: there is nothing left of
	// the summary to show.
	if (!clipped.startsWith(name)) return { name: clipped, detail: "" };
	return { name, detail: clipped.slice(name.length).trimStart() };
}

/**
 * A recent-call row's category chip — the SAME 14px tinted tile a folded trace row
 * shows, so one child tool call reads identically in both places.
 *
 * `category` is resolved by the adapter (the row carries no full tool input, so it
 * comes from the tool NAME alone, exactly as the chunked row does). Absent →
 * `categoryIcon`'s generic fallback, which keeps the slot occupied rather than
 * collapsing it and shortening the row.
 */
function RecentCallCategoryChip({
	category,
	toolName,
}: {
	category: string | null;
	toolName: string;
}) {
	const resolved = (category ?? "generic") as ToolCategory;
	const Icon = categoryIcon(resolved, toolName);
	return (
		// Same `data-trace-row-chip` marker a folded trace row's chip carries — the two
		// rows are one shape, so a parity test must be able to find both the same way.
		// Shared CategoryChip: ThemeIcon light + categoryColor, identical to the card header.
		<CategoryChip
			data-trace-row-chip
			size={TRACE_ROW_ICON}
			color={categoryColor(resolved)}
			data-testid="subagent-activity-category-chip"
		>
			<Icon size={TRACE_ROW_GLYPH_SIZE} />
		</CategoryChip>
	);
}

/**
 * One recent-call row's timing slot.
 *
 * Absent when the measure layer carried no timing for that row (a header that
 * arrived without a `timing` payload), so an activity row without stamps looks
 * exactly as it does today.
 */
function RecentCallTiming({
	timing,
	labels,
}: {
	timing: MeasuredSubagent["recentCallTimings"][number] | undefined;
	labels?: ToolTimingLabels;
}) {
	if (!timing) return null;
	return (
		<ToolTimingArea
			running={!isTerminalToolRowStatus(timing.status)}
			startedAt={timing.startedAt ?? timing.createdAt}
			durationMs={timing.durationMs}
			timing={timing}
			labels={labels}
		/>
	);
}

/**
 * Narrow model badge: the model actually running, with an icon for how it was
 * chosen. The reason for a pool fallback lives in the tooltip, not the badge,
 * so the fixed badge row does not grow.
 */
function SubagentModelBadge({
	model,
	inheritance,
	labels,
}: {
	model: string;
	inheritance?: SubagentModelInheritance;
	labels: Required<Omit<SubagentLabels, "timing" | "statusMark">>;
}) {
	if (model !== FOLLOW_PARENT_MODEL || !inheritance) {
		return (
			<Badge
				data-testid="subagent-model"
				title={model === FOLLOW_PARENT_MODEL ? labels.followParent : model}
				size="xs"
				variant="light"
				color="violet"
				style={{ minWidth: 0, maxWidth: 260 }}
			>
				{model === FOLLOW_PARENT_MODEL ? labels.followParent : model}
			</Badge>
		);
	}
	const fallback = inheritance.source === "pool-fallback";
	const tooltip = fallback
		? labels.fallbackReason
				.replace("{parentModel}", inheritance.parentModel)
				.replace("{pool}", inheritance.poolKey ?? "general")
		: labels.followTooltip;
	const Icon = fallback ? IconAlertTriangle : IconLink;
	return (
		<Tooltip label={tooltip} withinPortal>
			<Badge
				data-testid="subagent-model"
				style={{ minWidth: 0, maxWidth: 260 }}
				data-inheritance={inheritance.source}
				size="xs"
				variant="light"
				color={fallback ? "yellow" : "violet"}
				leftSection={<Icon size={10} aria-hidden />}
				aria-label={`${inheritance.model} — ${tooltip}`}
			>
				{inheritance.model}
			</Badge>
		</Tooltip>
	);
}

function AgentIdentity({
	agentType,
	description,
}: Pick<RenderSubagentProps, "agentType" | "description">) {
	return (
		<>
			{agentType ? (
				<Badge
					component="span"
					size="xs"
					variant="light"
					color="indigo"
					style={{ maxWidth: description ? "40%" : "100%", minWidth: 0, flexShrink: 0 }}
				>
					{agentType}
				</Badge>
			) : null}
			{description ? (
				<span
					className={ROW_TEXT_CLASS}
					data-truncate="end"
					style={{ minWidth: 0, fontWeight: 500 }}
				>
					{description}
				</span>
			) : null}
		</>
	);
}

function headerStyle(height: number): CSSProperties {
	return { ...rowFlexStyle(6), height, paddingInline: CARD_PADDING, boxSizing: "border-box" };
}

/** Read-only creation row. Keep identity outside the literal text so only
 * source bytes (including real newlines) belong to the prompt. */
function StreamingPrompt({
	prompt,
	headerHeight,
	agentType,
	description,
}: Pick<RenderSubagentProps, "agentType" | "description"> & {
	prompt: NonNullable<MeasuredSubagent["streamingPrompt"]>;
	headerHeight: number;
}) {
	const { font, lineHeight, letterSpacing, lines } = prompt;
	return (
		<>
			{headerHeight > 0 ? (
				<div
					className={ROW_FLEX_CLASS}
					data-subagent-streaming-header
					style={headerStyle(headerHeight)}
					title={description || undefined}
				>
					<AgentIdentity agentType={agentType} description={description} />
				</div>
			) : null}
			{prompt.height > 0 ? (
				<div
					data-subagent-streaming-prompt
					style={{
						padding: CARD_PADDING,
						paddingTop: headerHeight ? 0 : CARD_PADDING,
						font,
						letterSpacing,
						lineHeight: `${lineHeight}px`,
						whiteSpace: "pre",
						color: "var(--mantine-color-text)",
					}}
				>
					{lines.map((line, i) => (
						<span key={i} style={{ display: "block", height: lineHeight }}>
							{line}
						</span>
					))}
				</div>
			) : null}
		</>
	);
}
/** The whole card is a stack of measured rows, never itself a scrollport. */
export function RenderSubagent(props: RenderSubagentProps) {
	const { measured, permissionSlot } = props;
	if (measured.streamingPrompt && !measured.height) return null;
	const labels = { ...DEFAULT_LABELS, ...props.labels };
	const inner = (
		<>
			<div data-vlist-subagent-viewport style={{ height: measured.viewportHeight, minWidth: 0 }}>
				{measured.streamingPrompt ? (
					<StreamingPrompt
						prompt={measured.streamingPrompt}
						headerHeight={measured.headerHeight}
						agentType={props.agentType}
						description={props.description}
					/>
				) : (
					<SubagentInner {...props} labels={labels} />
				)}
			</div>
			{measured.dividerHeight > 0 ? (
				<div
					style={{
						height: measured.dividerHeight,
						background: props.sharedFrame ? "transparent" : "var(--mantine-color-default-border)",
					}}
				/>
			) : null}
		</>
	);

	if (measured.borderHeight === 0) {
		return <div style={{ height: measured.height }}>{inner}</div>;
	}
	return (
		<Paper
			withBorder
			radius="sm"
			style={{
				overflow: "hidden",
				height: measured.height,
				boxSizing: "border-box",
				borderColor: permissionSlot || measured.hasPermission ? cssColor("yellow", 6) : undefined,
				...(props.sharedFrame
					? { background: "transparent", borderColor: "transparent", borderRadius: 0 }
					: {}),
			}}
		>
			{inner}
		</Paper>
	);
}

/**
 * The outline title shares the metadata line with the model and detail actions.
 */
function DelegationRow({
	delegation,
	labels,
}: {
	delegation: SubagentDelegation;
	labels: ResolvedSubagentLabels;
}) {
	const href = outlineAddressPath(delegation.address);
	const link = useOutlineLinkProps(href);
	const [before = "", after = ""] = labels.delegatedTask.split("{title}");
	// Exactly the line the measure counts (`line.xs`), whatever the reader's typography.
	const line = typographyMetrics().line.xs;
	return (
		<p
			className={ROW_TEXT_CLASS}
			data-truncate="end"
			data-testid="subagent-task"
			style={{
				color: DIMMED,
				height: line,
				lineHeight: `${line}px`,
				minWidth: 0,
				flex: "1 1 auto",
			}}
		>
			{before}
			{link ? (
				<a
					href={link.href}
					onClick={link.onClick}
					data-outline-link=""
					data-testid="subagent-task-link"
					title={delegation.address ?? undefined}
					style={{ color: "var(--mantine-color-anchor)", textDecoration: "none" }}
				>
					{delegation.title}
				</a>
			) : (
				<span data-testid="subagent-task-title">{delegation.title}</span>
			)}
			{after}
		</p>
	);
}

/** The badge of a late result, its reason in the tooltip (height-neutral: the badge row). */
function LateBadge({ late, labels }: { late: string; labels: ResolvedSubagentLabels }) {
	const reasons = { ...DEFAULT_LATE_REASONS, ...labels.lateReasons };
	const tooltip = reasons[late as OutlineReportLateReason] ?? reasons.late;
	return (
		<Tooltip label={tooltip} withinPortal multiline maw={320}>
			<Badge
				data-testid="subagent-late"
				data-reason={late}
				size="xs"
				variant="light"
				color="orange"
				aria-label={tooltip}
			>
				{labels.lateBadge}
			</Badge>
		</Tooltip>
	);
}

type CardProps = RenderSubagentProps & { labels: ResolvedSubagentLabels };

function ApprovalAction({ permissionSlot, measured, labels, onOpenSession }: CardProps) {
	const [opened, setOpened] = useState(false);
	const form =
		permissionSlot ??
		(measured.selfPermissionMeasured ? (
			<RenderInlinePermission measured={measured.selfPermissionMeasured} includeTopMargin={false} />
		) : null);
	// The form registers its own Enter shortcut once it is mounted. Until then Enter on the
	// waiting request opens it, so the reader sees what they decide. The slot is keyed by request.
	const { activePermissionId, setFocusIndex, setButtonCount, registerActions } =
		useContext(PermEnterHintCtx);
	const requestId = isValidElement(permissionSlot) ? permissionSlot.key : null;
	const opensOnEnter = !opened && requestId !== null && requestId === activePermissionId;
	useEffect(() => {
		if (!opensOnEnter) return;
		setFocusIndex(null);
		setButtonCount(1);
		registerActions([() => setOpened(true)]);
		return () => registerActions([]);
	}, [opensOnEnter, setFocusIndex, setButtonCount, registerActions]);
	return (
		<>
			<UnstyledButton
				data-subagent-approval
				aria-haspopup={form ? "dialog" : undefined}
				disabled={!form && !onOpenSession}
				onClick={form ? () => setOpened(true) : onOpenSession}
				title={labels.pendingTitle}
				style={{
					color: cssColor("yellow", 7),
					fontSize: "var(--mantine-font-size-xs)",
					maxWidth: "42%",
					minWidth: 0,
					textOverflow: "ellipsis",
					overflow: "hidden",
					whiteSpace: "nowrap",
					fontWeight: 600,
				}}
			>
				{labels.waitingBadge}
				{measured.pendingCardCount > 0 ? ` · ${measured.pendingCardCount}` : null}
			</UnstyledButton>
			{form && opened ? (
				<Modal
					opened
					onClose={() => setOpened(false)}
					size="lg"
					title={labels.pendingTitle}
					withinPortal
				>
					{/* Focus starts on the form, not on the close button, so Enter keeps deciding it. */}
					<div
						data-vlist-subagent-permission={requestId ?? ""}
						data-autofocus
						tabIndex={-1}
						style={{ outline: "none" }}
					>
						{form}
					</div>
				</Modal>
			) : null}
		</>
	);
}

function stateLabel(state: string, labels: ResolvedSubagentLabels) {
	switch (state) {
		case "started":
			return labels.launchStarted;
		case "launch-failed":
			return labels.launchFailed;
		case "starting":
			return labels.starting;
		default:
			return labels.statuses[state];
	}
}

function AgentStatus({ state, labels }: { state: string; labels: ResolvedSubagentLabels }) {
	const launch = state === "started" || state === "launch-failed";
	const text = stateLabel(state, labels);
	if (!text) return null;
	const failed = state === "failed" || state === "launch-failed" || state === "timeout";
	const color = failed
		? "red"
		: state === "completed"
			? "green"
			: state === "cancelled" || state === "paused"
				? "orange"
				: "blue";
	return (
		<span
			className={ROW_FLEX_CLASS}
			data-subagent-state={state}
			data-subagent-launch-status={launch ? (failed ? "failed" : "started") : undefined}
			style={{
				...rowFlexStyle(4),
				minWidth: 0,
				maxWidth: "38%",
				color: `var(--mantine-color-${color}-text)`,
			}}
			title={text}
		>
			{state === "completed" || failed || state === "cancelled" ? (
				<SubagentStatusGlyph status={failed ? "fail" : state} />
			) : null}
			<span className={ROW_TEXT_CLASS} data-truncate="end">
				{text}
			</span>
		</span>
	);
}

function fallbackState(
	measured: MeasuredSubagent,
	status: string | undefined,
	isActive: boolean | undefined,
) {
	if (measured.launchStatus === "failed") return "launch-failed";
	if (measured.launchStatus === "started" || measured.hasBackgroundNotice) return "started";
	const mark = resolveToolRowStatusMark(status);
	if (mark === "failed" || mark === "cancelled") return mark;
	if (isActive) return "starting";
	if (status !== "success" && status !== "completed") return "";
	// A historical synchronous conclusion really is the result. A bare success
	// without a conclusion only describes the operation of starting a session.
	return measured.hasResult || measured.isAgentUpdate ? "completed" : "started";
}

/** The panel clock belongs to the child. The duration on the launch RPC does not. */
function useDelegationState({ measured, status, isActive, resultPreview }: CardProps) {
	const fallback = fallbackState(measured, status, isActive);
	const disabled =
		measured.isAgentUpdate ||
		fallback === "launch-failed" ||
		fallback === "failed" ||
		fallback === "cancelled";
	const task = useAgentLifecycle(
		disabled ? null : measured.toolUseId,
		disabled ? undefined : measured.sessionId,
	);
	const state = task?.status ?? fallback;
	const active = isBackgroundTaskActiveStatus(state);
	const finished = task ? !active : !!state && state !== "starting" && state !== "started";
	const timing = !task && finished && state !== "launch-failed" ? measured.timing : undefined;
	const start = task ? Date.parse(task.startedAt) : NaN;
	const end = task?.completedAt ? Date.parse(task.completedAt) : NaN;
	// A continued session or surviving child may still have the original start
	// stamp. Do not present its age as the current run's elapsed time.
	const startedAt =
		state === "running" && Number.isFinite(start)
			? start
			: (timing?.startedAt ?? timing?.createdAt);
	const durationMs = end >= start ? end - start : timing?.durationMs;
	// A new run cannot inherit an old run's result or time. Only a historical
	// tool conclusion has a separate inline body; panel snippets open the session.
	const historical =
		finished && measured.hasResult && (!task || task.status === fallback) && !task?.output;
	const preview = historical ? resultPreview : task?.output?.slice(0, 320);
	return {
		state,
		active,
		startedAt,
		durationMs,
		timing,
		preview,
		historical,
		finished,
	};
}

function SubagentInner(props: CardProps) {
	const {
		measured,
		description,
		agentType = "agent",
		delegation,
		labels,
		onToggle,
		onOpenSession,
		permissionSlot,
		nestedAgents = [],
		onOpenNestedSession,
	} = props;
	const { state, active, startedAt, durationMs, timing, preview, historical, finished } =
		useDelegationState(props);
	const expanded = measured.effectiveExpanded;
	const canOpen = measured.hasRecentCallsButton && !!onOpenSession;
	const pending = !!permissionSlot || measured.hasPermission;
	const helper = nestedAgents.find((a) => a.awaitingPermission);
	const awaiting = !finished && measured.childAwaiting;
	const showCalls = !finished && measured.recentRowCount > 0 && !pending;
	const toggle = onToggle ? swallowSelectionClick(onToggle) : undefined;
	const Chevron = expanded ? IconChevronDown : IconChevronRight;
	return (
		<>
			<div className={ROW_FLEX_CLASS} style={headerStyle(measured.headerHeight)}>
				<button
					type="button"
					className={`${ROW_BUTTON_CLASS} ${ROW_FLEX_CLASS}`}
					data-subagent-toggle
					aria-expanded={expanded}
					title={description}
					onClick={toggle}
					disabled={!toggle}
					style={{ ...rowFlexStyle(6), minWidth: 0, flex: 1, height: "100%" }}
				>
					<Chevron size={CHEVRON_SIZE} style={{ flexShrink: 0 }} aria-hidden />
					<AgentIdentity agentType={agentType} description={description} />
				</button>
				{delegation?.late ? <LateBadge late={delegation.late} labels={labels} /> : null}
				{pending ? (
					<ApprovalAction {...props} />
				) : helper || awaiting ? (
					<UnstyledButton
						data-subagent-child-approval
						title={helper?.title ?? labels.waitingBadge}
						style={{
							color: cssColor("yellow", 7),
							maxWidth: "42%",
							minWidth: 0,
							textOverflow: "ellipsis",
							overflow: "hidden",
							whiteSpace: "nowrap",
							fontSize: "var(--mantine-font-size-xs)",
						}}
						disabled={!onOpenSession && !(helper && onOpenNestedSession)}
						onClick={
							helper && onOpenNestedSession
								? () => onOpenNestedSession(helper.subagentNarratorId)
								: onOpenSession
						}
					>
						{helper ? labels.nestedAwaiting : labels.waitingBadge}
					</UnstyledButton>
				) : (
					<AgentStatus state={state} labels={labels} />
				)}
				<ToolTimingArea
					running={active}
					startedAt={startedAt}
					durationMs={durationMs}
					timing={timing}
					labels={labels.timing}
				/>
				{canOpen ? (
					<UnstyledButton
						data-subagent-session
						aria-label={labels.openSession}
						title={labels.openSession}
						style={{
							display: "grid",
							placeItems: "center",
							width: 22,
							height: 22,
							flexShrink: 0,
							color: DIMMED,
						}}
						onClick={(e) => {
							e.stopPropagation();
							onOpenSession();
						}}
					>
						<IconArrowUpRight size={15} aria-hidden />
					</UnstyledButton>
				) : null}
			</div>
			{expanded ? (
				<>
					<Metadata {...props} />
					{measured.recentCallsHeight > 0 ? (
						<div
							data-subagent-summary
							style={{
								height: measured.recentCallsHeight,
								paddingInline: BLOCK_PADDING_X,
								paddingBottom: BLOCK_PADDING_BOTTOM,
								boxSizing: "border-box",
							}}
						>
							{showCalls ? (
								<RecentCalls {...props} />
							) : (
								<Summary
									{...props}
									preview={pending ? undefined : preview}
									inlineResult={!pending && historical}
									caption={
										pending
											? labels.pendingTitle
											: finished
												? canOpen
													? labels.openSession
													: labels.emptyDetail
												: labels.noCalls
									}
								/>
							)}
						</div>
					) : null}
					<SubagentBody {...props} />
				</>
			) : null}
		</>
	);
}

function Summary({
	measured,
	labels,
	preview,
	inlineResult,
	caption,
	onOpenSession,
	onToggleResult,
	onToggleFileChanges,
	fileChanges,
}: CardProps & { preview?: string; caption: string; inlineResult: boolean }) {
	const line = measured.fileChangeRowHeight;
	const showFiles = measured.hasFileChanges && fileChanges;
	const rows = showFiles ? 2 : 3;
	const action = inlineResult ? onToggleResult : onOpenSession;
	const text = preview || caption;
	return (
		<>
			<UnstyledButton
				data-subagent-preview
				aria-expanded={inlineResult ? measured.resultBlockHeight > 0 : undefined}
				disabled={!action}
				onClick={action ? swallowSelectionClick(action) : undefined}
				title={text}
				style={{
					display: "block",
					width: "100%",
					height: !preview && !showFiles ? line * rows : undefined,
					textAlign: !preview && !showFiles ? "center" : "start",
					color: preview ? "var(--mantine-color-text)" : DIMMED,
					cursor: action ? "pointer" : "default",
				}}
			>
				<span
					className={ROW_TEXT_CLASS}
					style={{
						display: "-webkit-box",
						WebkitLineClamp: rows,
						WebkitBoxOrient: "vertical",
						lineHeight: `${line}px`,
						maxHeight: rows * line,
						overflowWrap: "anywhere",
						overflow: "hidden",
					}}
				>
					{text}
				</span>
			</UnstyledButton>
			{showFiles ? (
				<UnstyledButton
					data-subagent-file-summary
					onClick={onToggleFileChanges ? swallowSelectionClick(onToggleFileChanges) : undefined}
					disabled={!onToggleFileChanges}
					aria-expanded={measured.fileChangesHeight > 0}
					style={{ display: "block", maxWidth: "100%", height: line }}
				>
					<Text
						component="span"
						size="xs"
						c="dimmed"
						truncate
						style={{ display: "block", lineHeight: `${line}px` }}
					>
						{labels.fileChanges} · {fileChanges.totalFiles}
						{fileChanges.countsTruncated ? "+" : ""}
						{fileChanges.bashTouchedCount
							? ` · ${withCount(labels.shellTouched, fileChanges.bashTouchedCount)}`
							: ""}
					</Text>
				</UnstyledButton>
			) : null}
		</>
	);
}

function Metadata(props: CardProps) {
	const {
		measured,
		model,
		modelInheritance,
		reasoningEffort,
		delegation,
		labels,
		onTogglePrompt,
		onToggleResult,
		onToggleFileChanges,
		nestedTotal,
		nestedAgents = [],
	} = props;
	const compact = measured.contentWidth < 480;
	const actions = [
		{
			id: "result",
			show: measured.hasResult || measured.resultBlockHeight,
			open: measured.resultBlockHeight > 0,
			toggle: onToggleResult,
			label: labels.result,
			Icon: IconFileText,
		},
		{
			id: "files",
			show: measured.hasFileChanges || measured.fileChangesHeight,
			open: measured.fileChangesHeight > 0,
			toggle: onToggleFileChanges,
			label: labels.fileChanges,
			Icon: IconFiles,
		},
	];
	return (
		<div
			className={ROW_FLEX_CLASS}
			data-subagent-meta
			style={{
				...rowFlexStyle(6),
				boxSizing: "border-box",
				height: measured.metadataHeight,
				paddingInline: BLOCK_PADDING_X,
				paddingBottom: SUMMARY_GAP,
			}}
		>
			{measured.hasPrompt || measured.promptBlockHeight > 0 ? (
				<UnstyledButton
					type="button"
					className={ROW_FLEX_CLASS}
					data-testid="subagent-prompt-toggle"
					aria-expanded={measured.promptBlockHeight > 0}
					aria-label={labels.prompt}
					onClick={onTogglePrompt ? swallowSelectionClick(onTogglePrompt) : undefined}
					disabled={!onTogglePrompt}
					style={{
						...rowFlexStyle(4),
						flexShrink: 0,
						height: "100%",
						color: measured.promptBlockHeight
							? "var(--mantine-color-anchor)"
							: "var(--mantine-color-text)",
					}}
				>
					{measured.promptBlockHeight ? (
						<IconChevronDown size={CHEVRON_SIZE} aria-hidden />
					) : (
						<IconChevronRight size={CHEVRON_SIZE} aria-hidden />
					)}
					<span className={ROW_TEXT_CLASS} style={{ fontWeight: 500, whiteSpace: "nowrap" }}>
						{labels.prompt}
					</span>
				</UnstyledButton>
			) : null}
			<div className={ROW_FLEX_CLASS} style={{ ...rowFlexStyle(5), minWidth: 0, flex: 1 }}>
				{model ? (
					<SubagentModelBadge model={model} inheritance={modelInheritance} labels={labels} />
				) : null}
				{reasoningEffort ? (
					<Badge
						data-testid="subagent-reasoning-effort"
						size="xs"
						variant="light"
						color="cyan"
						style={{ flexShrink: 0, maxWidth: "46%", minWidth: 0 }}
						title={reasoningEffort}
					>
						{reasoningEffort}
					</Badge>
				) : null}
				{delegation ? <DelegationRow delegation={delegation} labels={labels} /> : null}
			</div>
			{measured.nestedRowCount || measured.hasNestedOverflowRow ? (
				<Popover
					withinPortal
					width="min(320px, 85vw)"
					position="bottom-end"
					shadow="md"
					trapFocus
					returnFocus
				>
					<Popover.Target>
						<UnstyledButton
							className={ROW_FLEX_CLASS}
							data-subagent-helpers
							aria-label={labels.nestedTitle}
							title={labels.nestedTitle}
							style={{
								...rowFlexStyle(3),
								height: 22,
								color: DIMMED,
								fontSize: "var(--mantine-font-size-xs)",
							}}
						>
							<IconUsers size={14} />
							{nestedTotal ?? nestedAgents.length}
						</UnstyledButton>
					</Popover.Target>
					<Popover.Dropdown>
						<NestedAgentList {...props} />
					</Popover.Dropdown>
				</Popover>
			) : null}
			{actions.map(({ id, show, open, toggle, label, Icon }) =>
				show ? (
					<UnstyledButton
						key={id}
						className={ROW_FLEX_CLASS}
						data-testid={`subagent-${id}-toggle`}
						aria-label={label}
						aria-expanded={open}
						title={id === "files" && open ? labels.collapseFiles : label}
						disabled={!toggle}
						onClick={toggle ? swallowSelectionClick(toggle) : undefined}
						style={{
							...rowFlexStyle(3),
							height: 22,
							minWidth: 22,
							justifyContent: "center",
							color: open ? "var(--mantine-color-anchor)" : DIMMED,
						}}
					>
						<Icon size={14} aria-hidden />
						{compact ? null : (
							<span className={ROW_TEXT_CLASS} data-truncate="end">
								{label}
							</span>
						)}
					</UnstyledButton>
				) : null,
			)}
		</div>
	);
}

function RecentCalls({ recentCallNames = [], measured, labels, onOpenSession }: CardProps) {
	const rows = recentCallNames.slice(0, measured.recentRowCount);
	// Resolved once per row, ahead of the map: the mark decides BOTH whether the
	// 12px slot exists and which glyph fills it, and two separate evaluations of
	// that question are how a slot ends up reserved around nothing.
	const statusMarks = rows.map((_name, i) =>
		resolveToolRowStatusMark(measured.recentCallTimings[i]?.status),
	);
	return (
		<div role="group" aria-label={labels.recentCalls}>
			<div style={{ display: "flex", flexDirection: "column", gap: RECENT_STACK_GAP }}>
				{rows.map((name, i) => {
					const label = recentCallTitle(name, measured.recentCallSummaries[i] ?? null);
					return (
						<div
							key={i}
							className={ROW_FLEX_CLASS}
							data-testid="subagent-activity"
							style={{
								...rowFlexStyle(TRACE_ROW_GAP),
								height: bareRowMetrics().height,
								position: "relative",
							}}
						>
							{/* Keep navigation and the timing popover as sibling buttons. */}
							<button
								type="button"
								className={ROW_BUTTON_CLASS}
								data-subagent-activity-open
								disabled={!onOpenSession}
								aria-label={`${labels.openSession}: ${label.name} ${label.detail}`.trim()}
								style={{
									position: "absolute",
									inset: 0,
									cursor: onOpenSession ? "pointer" : "default",
								}}
								onClick={
									onOpenSession
										? (e) => {
												e.stopPropagation();
												onOpenSession();
											}
										: undefined
								}
							/>
							{/* Dot, not a chevron: an activity row has nothing to expand. */}
							<div style={TRACE_CHEVRON_SLOT_STYLE}>
								<span className={ROW_TEXT_CLASS} style={{ color: DIMMED, ...DOT_STYLE }}>
									•
								</span>
							</div>
							<RecentCallCategoryChip category={measured.recentCallCategories[i]} toolName={name} />
							{/* `flex: 0 1 auto` (not `flex: 1`) keeps the status + duration HUGGING
								    this label rather than pinned to the row's right edge — see the
								    trace row, whose layout this mirrors. */}
							<p
								data-testid="subagent-activity-label"
								className={ROW_TEXT_CLASS}
								data-truncate="end"
								style={{ color: DIMMED, flex: "0 1 auto", minWidth: 0 }}
							>
								<span
									style={{
										fontWeight: 600,
										...(label.detail ? { marginRight: HEADER_CELL_GAP } : {}),
									}}
								>
									{label.name}
								</span>
								{label.detail || null}
							</p>
							{/* Only DEVIATION is marked (in flight / queued / awaiting / failed /
								    cancelled); a successful call draws nothing, so the slot is absent
								    rather than blank — see @shared/tool-row-status.

								    No context is passed: this projection
								    (`SubagentToolCallHeader`) carries no upstream-queue verdict and no
								    gate status, so a queued child call still reads as in flight here.
								    `pending` is nonetheless corrected by the shared rule, which is the
								    case these rows actually hit. */}
							{statusMarks[i] ? (
								<div data-testid="trace-row-status-slot" style={TRACE_ROW_STATUS_SLOT_STYLE}>
									<TraceRowStatusGlyph
										mark={statusMarks[i] as ToolRowStatusMark}
										labels={labels.statusMark}
									/>
								</div>
							) : null}
							{/* Per-row timing (SubagentCard.tsx:684 parity). `recentCallTimings`
								    is sliced to the drawn rows by the measure layer, so index i
								    pairs with this row's name. */}
							<div style={{ position: "relative", display: "flex", flexShrink: 0 }}>
								<RecentCallTiming timing={measured.recentCallTimings[i]} labels={labels.timing} />
							</div>
							<div style={{ flex: 1, minWidth: 0 }} />
						</div>
					);
				})}
			</div>
		</div>
	);
}

export function NestedAgentList({
	nestedAgents = [],
	nestedTotal,
	measured,
	labels: overrides,
	onOpenNestedSession,
}: RenderSubagentProps) {
	const labels = { ...DEFAULT_LABELS, ...overrides };
	return (
		<div data-testid="subagent-nested">
			<Text size="xs" c="dimmed">
				{labels.nestedTitle}
			</Text>
			<div style={{ display: "flex", flexDirection: "column", gap: RECENT_STACK_GAP }}>
				{nestedAgents.slice(0, measured.nestedRowCount).map((agent) => (
					<NestedAgentRow
						key={agent.subagentNarratorId}
						agent={agent}
						labels={labels}
						onOpen={onOpenNestedSession}
					/>
				))}
				{measured.hasNestedOverflowRow ? (
					<p
						className={ROW_TEXT_CLASS}
						data-truncate="end"
						style={{ color: DIMMED, height: bareRowMetrics().height }}
					>
						{withCount(
							labels.nestedMore,
							Math.max(0, (nestedTotal ?? 0) - measured.nestedRowCount),
						)}
					</p>
				) : null}
			</div>
		</div>
	);
}

function SubagentBody({ measured, labels, fileChanges, viewTargets, viewControls }: CardProps) {
	const detail = (
		part: "prompt" | "result",
		height: number,
		body: MeasuredSubagent["promptMeasured"],
	) =>
		height ? (
			<div
				data-subagent-detail={part}
				style={{ height, paddingInline: BLOCK_PADDING_X, boxSizing: "border-box" }}
			>
				{body ? (
					<MermaidBodyPart part={`subagent:${part}`}>
						<RenderToolBody
							measured={body}
							viewTarget={findViewTarget(viewTargets, body.model.source)}
							viewControls={viewControls}
						/>
					</MermaidBodyPart>
				) : (
					<Text size="xs" c="dimmed">
						{labels.emptyDetail}
					</Text>
				)}
			</div>
		) : null;
	return (
		<>
			{detail("prompt", measured.promptBlockHeight, measured.promptMeasured)}
			{detail("result", measured.resultBlockHeight, measured.resultMeasured)}
			{measured.fileChangesHeight > 0 ? (
				<div
					style={{
						height: measured.fileChangesHeight,
						boxSizing: "border-box",
						paddingInline: BLOCK_PADDING_X,
						paddingBottom: BLOCK_PADDING_BOTTOM,
					}}
				>
					{fileChanges ? (
						<FileList measured={measured} labels={labels} fileChanges={fileChanges} />
					) : (
						<Text size="xs" c="dimmed">
							{labels.emptyDetail}
						</Text>
					)}
				</div>
			) : null}
		</>
	);
}

function FileList({
	measured,
	labels,
	fileChanges,
}: Pick<CardProps, "measured" | "labels"> & { fileChanges: SubagentFileChangesData }) {
	const fileDisplays = subagentFilePathDisplays(fileChanges.files, labels);
	const rows = fileChanges.files;
	const hidden = Math.max(0, fileChanges.totalFiles - rows.length);
	const summary = overflowSummary(fileChanges, hidden, labels);
	const scopeKey = subagentFileChangeScopeKey(fileChanges);
	const rowStyle = {
		height: measured.fileChangeRowHeight,
		lineHeight: `${measured.fileChangeRowHeight}px`,
	};
	// Legacy-only attribution is a caveat, not news: one quiet hint on the title
	// row, with the explanation and requested window in its hover text.
	const legacyHint =
		(fileChanges.attributionScope ?? "legacy_unscoped") === "legacy_unscoped" &&
		fileChanges.files.length > 0
			? legacyAttributionTitle(fileChanges.scope, labels)
			: null;
	return (
		<div
			key={scopeKey}
			data-testid="subagent-file-changes"
			data-file-change-scope={scopeKey}
			style={{
				height: measured.fileChangesHeight - BLOCK_PADDING_BOTTOM,
				overflowY: "auto",
				overflowX: "hidden",
			}}
		>
			<Group gap={6} wrap="nowrap" style={{ ...rowStyle, overflow: "hidden" }}>
				<Text size="xs" c="dimmed" fw={500} truncate style={{ minWidth: 0 }}>
					{labels.fileChanges} · {fileChanges.totalFiles}
				</Text>
				{legacyHint ? (
					<Text
						data-testid="subagent-file-changes-legacy"
						size="xs"
						c="dimmed"
						title={legacyHint}
						style={{
							flexShrink: 0,
							opacity: 0.7,
							cursor: "help",
							textDecoration: "underline dotted",
						}}
					>
						· {labels.fileChangeLegacyBadge}
					</Text>
				) : null}
			</Group>
			<div style={{ display: "flex", flexDirection: "column", gap: FILE_CHANGE_STACK_GAP }}>
				{rows.map((file, index) => (
					<Group
						key={subagentFileChangeIdentityKey(file)}
						data-testid="subagent-file-change"
						data-file-identity={subagentFileChangeIdentityKey(file)}
						title={fileDisplays[index].title}
						gap={6}
						wrap="nowrap"
						style={{ ...rowStyle, overflow: "hidden" }}
					>
						{fileDisplays[index].location ? (
							<Text
								data-testid="subagent-file-location"
								size="xs"
								c="dimmed"
								truncate
								ff="monospace"
								style={{ flex: "0 1 auto", minWidth: 0, maxWidth: "40%" }}
								title={fileDisplays[index].title}
							>
								{fileDisplays[index].location}
							</Text>
						) : null}
						<Text
							data-testid="subagent-file-path"
							size="xs"
							c="dimmed"
							truncate
							ff="monospace"
							style={{ flex: "0 1 auto", minWidth: 0 }}
							title={fileDisplays[index].title}
						>
							{fileDisplays[index].path}
						</Text>
						{/* Same green/red plain text the tool cards use, so one file reads
						    identically wherever it appears. */}
						<DiffStatsText
							stats={
								file.linesAdded == null || file.linesRemoved == null
									? null
									: { added: file.linesAdded, removed: file.linesRemoved }
							}
						/>
						{/* The churn qualifier: without it `+42 -3` reads as "this file is now
						    42 lines longer", which these figures do not measure. */}
						{file.editCount > 1 ? (
							<Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
								· {withCount(labels.fileEdits, file.editCount)}
							</Text>
						) : null}
						{file.linesAdded == null ||
						file.linesRemoved == null ||
						(file.unmeasuredCount ?? 0) > 0 ? (
							<Text size="xs" c="dimmed" style={{ flexShrink: 0, opacity: 0.7 }}>
								{labels.linesNotMeasured}
							</Text>
						) : null}
						{/* Location is not undo authority. null/missing must never read as inside. */}
						{file.outsideParentWorkspace === true ? (
							<Text size="xs" c="yellow" style={{ flexShrink: 0 }} title={file.filePath}>
								· {labels.outsideWorkspace}
							</Text>
						) : null}
						{file.outsideParentWorkspace == null || !file.deviceId || !file.workspacePath ? (
							<Text
								data-testid="subagent-file-coverage-unknown"
								size="xs"
								c="yellow"
								truncate
								style={{ flex: "0 1 auto", minWidth: 0 }}
								title={labels.unknownCoverage}
							>
								· {labels.unknownCoverage}
							</Text>
						) : null}
					</Group>
				))}
			</div>
			{measured.hasFileChangeOverflowRow ? (
				<Text
					data-testid="subagent-file-changes-overflow"
					size="xs"
					c="dimmed"
					truncate
					style={rowStyle}
					title={summary}
				>
					{summary}
				</Text>
			) : null}
		</div>
	);
}
