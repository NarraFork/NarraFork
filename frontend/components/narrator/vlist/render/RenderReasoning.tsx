/**
 * RenderReasoning.tsx — Render copy for the reasoning/thinking block.
 *
 * Pairs with measure-reasoning.ts. Draws the exact form the measure layer chose
 * (streaming / count / collapsed / expanded) at the predicted geometry, with
 * zero DOM measurement for ordinary text. Visual parity target: MessageBubble.tsx
 * ReasoningBlock + ReasoningCountLine.
 *
 *   - streaming : dimmed italic "thinking…" row (chevron + brain icon + text).
 *   - count     : ReasoningCountLine — brain badge + "reasoning" + "N steps".
 *   - collapsed : header row — chevron + brain badge + "reasoning" + char count
 *                 + a truncated 80-char preview.
 *   - expanded  : header row + a left-bordered body that renders the markdown
 *                 via RenderMarkdown (measured at sm — see measure note), plus
 *                 an optional translation switch inside the header.
 *
 * Rebuilt to match measure-reasoning form geometry. Body markdown uses
 * RenderMarkdown with the same fonts the measure layer used.
 */

import { formatLocaleNumber } from "@frontend/lib/intl-format";
import { Box, Group, Text, ThemeIcon } from "@mantine/core";
import type { ReasoningTranslationEvidence } from "@shared/pretext-layout/reasoning-translation-sources";
import type { ReasoningTranslationVisibilityTarget } from "@shared/reasoning-translation";
import { TRACE_SHIMMER_CLASS } from "@shared/tool-shimmer";
import { IconBrain, IconChevronDown, IconChevronRight, IconLanguage } from "@tabler/icons-react";
import { TOOL_HEADER_SELECT_ATTR } from "../../message/MessageSelectionCtx";
import {
	type MeasuredReasoning,
	REASONING_BODY_BORDER_LEFT,
	REASONING_BODY_PADDING_LEFT,
	REASONING_BODY_PADDING_Y,
	REASONING_CHEVRON_SIZE,
	REASONING_ICON_SIZE,
	REASONING_ROW_PADDING_Y,
	reasoningHeaderRowHeight,
} from "../measure/measure-reasoning";
import type { MeasuredElement } from "../prepared-block";
import { typographyMetrics } from "../pretext-fonts";
import {
	ReasoningTranslationIndicator,
	useVisibleReasoningSource,
} from "../reasoning-translation-visibility";
import { activateOnKey, swallowSelectionClick } from "./key-activate";
import { RenderTextPreview, type TextPreviewLabels } from "./RenderTextPreview";

/**
 * i18n-facing labels, injected by the dispatch/registry layer.
 *
 * `countLabel` / `charsLabel` are BUILDERS rather than plain strings: their text
 * embeds a per-element number (step count / char count), so the shell supplies a
 * formatter and this module passes the measured value (same pattern as
 * RenderToolRun's `showEarlier`).
 */
export interface ReasoningLabels {
	reasoning?: string;
	thinking?: string;
	countLabel?: (stepCount: number) => string;
	charsLabel?: (formatted: string) => string;
	/** Shown while the TRANSLATION is on screen (click → original). */
	translationLabel?: string;
	/** Shown while the ORIGINAL is on screen (click → translation). */
	originalLabel?: string;
}

interface RenderReasoningProps {
	translationSource?: ReasoningTranslationVisibilityTarget;
	translationEvidence?: ReasoningTranslationEvidence[];
	textPreviewLabels?: TextPreviewLabels;
	onToggleTextExpanded?: (bodyKey?: string) => void;
	measured: MeasuredReasoning;
	labels?: ReasoningLabels;
	/**
	 * Show the run's raw text instead of the rendered markdown (viewer toggle).
	 *
	 * Only the EXPANDED form has a body to swap; the other three are single header
	 * rows, which is why the shell only advertises the toggle for an expanded run.
	 */
	showSource?: boolean;
	/** The raw text, needed only while `showSource` holds. */
	sourceText?: string;
	onToggle?: () => void;
	onToggleTranslation?: () => void;
	/** Streaming per-grapheme fade-in for the expanded body (streaming tail only). */
	animateStreaming?: boolean;
	/** Stable per-element key base (the vlist item's spec.key) for anim memory. */
	animKeyBase?: string;
	/** The anim store's scope (narratorId); see RenderMarkdown.animScope. */
	animScope?: string;
}

const BRAIN_ICON_SIZE = 10;

function BrainBadge() {
	return (
		<ThemeIcon size={REASONING_ICON_SIZE} variant="light" color="grape" radius="sm">
			<IconBrain size={BRAIN_ICON_SIZE} />
		</ThemeIcon>
	);
}

export function RenderReasoning({
	translationSource,
	translationEvidence,
	measured,
	labels = {},
	showSource,
	sourceText,
	onToggle,
	onToggleTranslation,
	animateStreaming,
	animKeyBase,
	animScope,
	textPreviewLabels,
	onToggleTextExpanded,
}: RenderReasoningProps) {
	switch (measured.form) {
		case "streaming":
			return <StreamingRow labels={labels} />;
		case "count":
			return <CountLine measured={measured} labels={labels} onExpand={onToggle} />;
		case "collapsed":
			return <CollapsedHeader measured={measured} labels={labels} onToggle={onToggle} />;
		case "expanded":
			return (
				<ExpandedView
					translationSource={translationSource}
					translationEvidence={translationEvidence}
					measured={measured}
					labels={labels}
					showSource={showSource}
					sourceText={sourceText}
					onToggle={onToggle}
					onToggleTranslation={onToggleTranslation}
					animateStreaming={animateStreaming}
					animKeyBase={animKeyBase}
					animScope={animScope}
					textPreviewLabels={textPreviewLabels}
					onToggleTextExpanded={onToggleTextExpanded}
				/>
			);
	}
}

function StreamingRow({ labels }: { labels: ReasoningLabels }) {
	const thinking = labels.thinking ?? "thinking…";
	return (
		<Group
			gap={6}
			py={REASONING_ROW_PADDING_Y}
			wrap="nowrap"
			style={{ height: reasoningHeaderRowHeight(), opacity: 0.7 }}
		>
			<IconChevronRight size={REASONING_CHEVRON_SIZE} style={{ flexShrink: 0, opacity: 0.5 }} />
			<BrainBadge />
			<Text
				size="xs"
				fs="italic"
				c="dimmed"
				className={TRACE_SHIMMER_CLASS.streaming}
				style={{ lineHeight: `${typographyMetrics().line.xs}px` }}
			>
				{thinking}
			</Text>
		</Group>
	);
}

function CountLine({
	measured,
	labels,
	onExpand,
}: {
	measured: MeasuredReasoning;
	labels: ReasoningLabels;
	onExpand?: () => void;
}) {
	const reasoning = labels.reasoning ?? "reasoning";
	const countLabel = labels.countLabel?.(measured.stepCount) ?? `${measured.stepCount} steps`;
	return (
		<Group
			gap={6}
			py={REASONING_ROW_PADDING_Y}
			wrap="nowrap"
			{...{ [TOOL_HEADER_SELECT_ATTR]: "" }}
			role={onExpand ? "button" : undefined}
			tabIndex={onExpand ? 0 : undefined}
			aria-expanded={onExpand ? false : undefined}
			style={{ height: reasoningHeaderRowHeight(), cursor: onExpand ? "pointer" : undefined }}
			// A modified click selects the block; only a plain click expands.
			onClick={onExpand ? swallowSelectionClick(onExpand) : undefined}
			onKeyDown={onExpand ? activateOnKey(onExpand) : undefined}
		>
			<BrainBadge />
			<Text size="xs" c="dimmed" style={{ lineHeight: `${typographyMetrics().line.xs}px` }}>
				{reasoning}
			</Text>
			<Text size="xs" c="dimmed" style={{ lineHeight: `${typographyMetrics().line.xs}px` }}>
				{countLabel}
			</Text>
			<IconChevronRight
				size={REASONING_CHEVRON_SIZE}
				style={{ marginLeft: "auto", opacity: 0.6 }}
			/>
		</Group>
	);
}

function CollapsedHeader({
	measured,
	labels,
	onToggle,
}: {
	measured: MeasuredReasoning;
	labels: ReasoningLabels;
	onToggle?: () => void;
}) {
	return (
		<ReasoningHeaderRow expanded={false} labels={labels} measured={measured} onToggle={onToggle} />
	);
}

function ReasoningHeaderRow({
	expanded,
	labels,
	measured,
	onToggle,
}: {
	expanded: boolean;
	labels: ReasoningLabels;
	measured: MeasuredReasoning;
	onToggle?: () => void;
}) {
	const reasoning = labels.reasoning ?? "reasoning";
	const formattedChars = formatLocaleNumber(measured.charCount);
	const charsLabel = labels.charsLabel?.(formattedChars) ?? `${formattedChars} chars`;
	const preview =
		!expanded && measured.displayText ? measured.displayText.replace(/\s+/g, " ").slice(0, 80) : "";
	const Chevron = expanded ? IconChevronDown : IconChevronRight;
	return (
		<Group
			gap={6}
			py={REASONING_ROW_PADDING_Y}
			wrap="nowrap"
			{...{ [TOOL_HEADER_SELECT_ATTR]: "" }}
			role={onToggle ? "button" : undefined}
			tabIndex={onToggle ? 0 : undefined}
			aria-expanded={onToggle ? expanded : undefined}
			style={{
				height: reasoningHeaderRowHeight(),
				cursor: onToggle ? "pointer" : undefined,
			}}
			// A modified click selects the block; only a plain click toggles.
			onClick={onToggle ? swallowSelectionClick(onToggle) : undefined}
			onKeyDown={onToggle ? activateOnKey(onToggle) : undefined}
		>
			{onToggle ? (
				<Chevron size={REASONING_CHEVRON_SIZE} style={{ flexShrink: 0, opacity: 0.7 }} />
			) : (
				<span style={{ width: REASONING_CHEVRON_SIZE, flexShrink: 0 }} />
			)}
			<BrainBadge />
			<Text size="xs" c="dimmed" style={{ lineHeight: `${typographyMetrics().line.xs}px` }}>
				{reasoning}
			</Text>
			{/* Monospace keeps digit advances equal, so a growing count does not
			    reflow the preview on every digit-width change (streaming jitter). */}
			<Text
				size="xs"
				c="dimmed"
				ff="monospace"
				style={{ lineHeight: `${typographyMetrics().line.xs}px` }}
			>
				{charsLabel}
			</Text>
			{preview ? (
				<Text
					size="xs"
					c="dimmed"
					lineClamp={1}
					style={{
						flex: 1,
						minWidth: 0,
						lineHeight: `${typographyMetrics().line.xs}px`,
						opacity: 0.75,
					}}
				>
					{preview}
				</Text>
			) : null}
		</Group>
	);
}

function ExpandedView({
	translationSource,
	translationEvidence,
	measured,
	labels,
	showSource,
	sourceText,
	onToggle,
	onToggleTranslation,
	animateStreaming,
	animKeyBase,
	animScope,
	textPreviewLabels,
	onToggleTextExpanded,
}: {
	translationSource?: ReasoningTranslationVisibilityTarget;
	translationEvidence?: ReasoningTranslationEvidence[];
	textPreviewLabels?: TextPreviewLabels;
	onToggleTextExpanded?: (bodyKey?: string) => void;
	measured: MeasuredReasoning;
	labels: ReasoningLabels;
	showSource?: boolean;
	sourceText?: string;
	onToggle?: () => void;
	onToggleTranslation?: () => void;
	animateStreaming?: boolean;
	animKeyBase?: string;
	/** The anim store's scope (narratorId); see RenderMarkdown.animScope. */
	animScope?: string;
}) {
	const visibleRef = useVisibleReasoningSource<HTMLDivElement>(
		translationSource,
		translationEvidence,
		translationEvidence ? measured : undefined,
		translationEvidence ? showSource : undefined,
	);
	const showToggle = !measured.isStreaming;
	const bodyMeasured: MeasuredElement = {
		textPreview: measured.textPreview,
		height: measured.frame.contentHeight + (measured.textPreview?.buttonHeight ?? 0),
		blocks: measured.blocks,
		frame: measured.frame,
		contentWidth: measured.contentWidth,
		usedWidth: measured.usedWidth,
	};
	// The toggle names the OTHER side, so its wording follows what is displayed.
	const translationLabel = measured.showingOriginal
		? (labels.originalLabel ?? "Show translated")
		: (labels.translationLabel ?? "Show original");
	return (
		<div style={{ position: "relative", height: measured.height }}>
			<Group gap={6} wrap="nowrap" style={{ height: measured.headerHeight }}>
				<div style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
					<ReasoningHeaderRow
						expanded
						labels={labels}
						measured={measured}
						onToggle={showToggle ? onToggle : undefined}
					/>
				</div>
				{measured.hasTranslationToggle ? (
					<button
						type="button"
						data-vlist-reasoning-language
						title={translationLabel}
						disabled={!onToggleTranslation}
						style={{
							display: "flex",
							alignItems: "center",
							gap: 4,
							whiteSpace: "nowrap",
							maxWidth: "50%",
							border: 0,
							background: "none",
							padding: 0,
							color: "var(--mantine-color-dimmed)",
							cursor: "pointer",
							font: typographyMetrics().font.xs,
						}}
						onClick={(event) => {
							event.stopPropagation();
							onToggleTranslation?.();
						}}
					>
						<IconLanguage size={12} style={{ flexShrink: 0 }} />
						<span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{translationLabel}</span>
					</button>
				) : null}
			</Group>
			<Box
				data-vlist-reasoning-viewport
				ref={visibleRef}
				py={REASONING_BODY_PADDING_Y}
				style={{
					position: "relative",
					height: measured.height - measured.headerHeight,
					boxSizing: "border-box",
					overflow: "auto",
					scrollbarWidth: "thin",
					// Match the measured body geometry (pl="md" = 16px + 2px rail).
					paddingLeft: REASONING_BODY_PADDING_LEFT,
					borderLeft: `${REASONING_BODY_BORDER_LEFT}px solid var(--mantine-color-grape-9)`,
					opacity: 0.75,
					marginTop: 0,
				}}
			>
				{translationSource || translationEvidence ? (
					<ReasoningTranslationIndicator
						target={translationSource}
						evidence={translationEvidence}
					/>
				) : null}
				{/* Source view swaps the render for the raw text inside the SAME reserved
				    body geometry, so the card cannot move (RenderMarkdown pins the box). */}
				<RenderTextPreview
					textPreviewLabels={textPreviewLabels}
					onToggleTextExpanded={onToggleTextExpanded}
					measured={bodyMeasured}
					showSource={showSource}
					sourceText={sourceText}
					observeSourceRanges={!!translationEvidence && sourceText === measured.displayText}
					animateStreaming={animateStreaming}
					sealOnMount
					animKeyBase={animKeyBase != null ? `${animKeyBase}:reasoning` : undefined}
					animScope={animScope}
				/>
			</Box>
		</div>
	);
}
