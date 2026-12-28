/**
 * RenderMessageBubble.tsx — Message-level render TEMPLATE (batch-2 seed).
 *
 * Pairs with measure-message-bubble.ts. Renders the two common message shapes
 * from a MeasuredElement using absolute positioning at the measured geometry:
 *
 *   - assistant: no bubble; markdown body via RenderMarkdown, offset by the
 *     small markdown padding.
 *   - user: a bubble (Paper-like) with a single header row and a PLAIN pre-wrap
 *     body (rendered as positioned monospace-free text lines, NOT a code box).
 *
 * CRITICAL: body text is painted with the exact font measured
 * (measure-message-bubble uses SANS 14px), so rendered wrapping matches the
 * predicted height. Zero DOM measurement.
 */

import { Tooltip } from "@mantine/core";
import type { FileReference } from "@shared/file-reference";
import { IconChevronDown, IconChevronRight, IconFileText, IconQuote } from "@tabler/icons-react";
import { useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
	FileReferenceScopeProvider,
	useFileReferenceScope,
} from "../../composer/FileReferenceScope";
import { COMPOSER_IMAGE_HEIGHT, COMPOSER_IMAGE_MARGIN } from "../../composer/image-caption";
import { revealComposerQuote, revealQuotedFile } from "../../composer/quote-jump";
import { QUOTE_ROLE_ATTR } from "../../composer/quote-source-attrs";
import { useNarratorDockContext } from "../../dock/NarratorDockContext";
import { MediaAttachment } from "../../message/MediaAttachment";
import { TOOL_HEADER_SELECT_ATTR } from "../../message/MessageSelectionCtx";
import type { ContentBlock } from "../../narrator-panel-types";
import { layoutTextLines, lineJoinProps } from "../line-join";
import {
	ASSISTANT_PAD_X,
	ASSISTANT_PAD_Y,
	COMMAND_CHEVRON_SIZE,
	isMeasuredCommandBubble,
	type MeasuredCommandBubble,
	USER_BUBBLE_PADDING,
	USER_HEADER_BODY_GAP,
	USER_HEADER_HEIGHT,
	USER_INLINE_CHIP_HEIGHT,
	USER_INLINE_CHIP_MARGIN,
	USER_QUOTE_CHIP_HEIGHT,
	type UserInlineAtom,
	type UserInlineLine,
} from "../measure/measure-message-bubble";
import type { MeasuredElement, PreparedCodeBlock, PreparedFixedBlock } from "../prepared-block";
import { typographyMetrics } from "../pretext-fonts";
import { CaretFiller } from "./caret-filler";
import { swallowSelectionClick } from "./key-activate";
import { SoftHyphen } from "./line-fragments";
import { RenderMarkdown } from "./RenderMarkdown";
import { readExactDisplayBox, VListImage } from "./vlist-image";
import { TextFileRow } from "./vlist-text-file-row";

/**
 * Bubble side + tint for a human-authored message.
 *
 * NarraFork is a shared deployment: one narrator can be driven by several people, so
 * "a user typed this" and "YOU typed this" are different facts. The right-hand indigo
 * bubble is a claim of authorship — painting a teammate's turn there tells the reader
 * they wrote something they did not.
 *
 * `isSelf` is resolved by the INTEGRATION layer (it compares `creator.id` against the
 * signed-in user), never by the adapter: both sides are the same height, so folding
 * viewer identity into the measured data would fork the measure cache per user for a
 * purely cosmetic difference. Same seam the header node already uses.
 */
function bubbleSurface(isSelf: boolean): {
	justifyContent: "flex-end" | "flex-start";
	background: string;
} {
	return isSelf
		? { justifyContent: "flex-end", background: "var(--mantine-color-indigo-light)" }
		: {
				justifyContent: "flex-start",
				// Neutral, but more solid than a system notice card so the three tiers stay
				// distinguishable: right indigo = you, left tinted = another person,
				// unframed grey = a system note.
				background: "light-dark(var(--mantine-color-gray-2), var(--mantine-color-dark-5))",
			};
}

/**
 * The name and time row, and what makes the rest of the bubble select the BODY.
 *
 * A bubble is often much wider than its text. A drag that starts or ends on a blank part
 * resolves to the nearest box holding text, which used to be this row. So:
 *
 *   - The row is no text to select, and lets the pointer through (its own controls opt back in).
 *   - A filler under it reads as "just before the body", so a drag that drifts up keeps going.
 *   - The body's text boxes reach the bubble's other three edges: they take its padding as
 *     their own, so the text does not move and no measured height changes.
 */
function BubbleHeader({ header, contentTop }: { header: React.ReactNode; contentTop: number }) {
	return (
		<>
			{header != null ? (
				<div
					style={{
						position: "absolute",
						top: USER_BUBBLE_PADDING,
						left: USER_BUBBLE_PADDING,
						right: USER_BUBBLE_PADDING,
						height: USER_HEADER_HEIGHT,
						// Above the filler, for the controls that take the pointer.
						zIndex: 1,
						pointerEvents: "none",
						userSelect: "none",
						WebkitUserSelect: "none",
					}}
				>
					{header}
				</div>
			) : null}
			<CaretFiller top={0} height={contentTop} />
		</>
	);
}

interface RenderMessageBubbleProps {
	role: "assistant" | "user";
	measured: MeasuredElement;
	/** Optional header content for user messages (username + timestamp). */
	header?: React.ReactNode;
	hasHeader?: boolean;
	/**
	 * Did the signed-in user author this turn? Drives side + tint only.
	 *
	 * Defaults to `true` so a caller that has not resolved identity yet keeps the
	 * historical right-hand rendering instead of flipping every bubble to the left
	 * for one frame while `useCurrentUser()` resolves.
	 */
	isSelf?: boolean;
	/** Panel narrator id — lets user-bubble image attachments resolve their blob. */
	narratorId?: string;
	/** Forwarded for mermaid/katex local-measure refinement. */
	onUnknownHeight?: (height: number) => void;
	/** Slash-command bubbles: reveal / fold the expanded prompt. */
	onToggle?: () => void;
	/**
	 * Open a text-file attachment in a read-only file panel. Injected by the
	 * integration layer (the pure render layer owns no dock knowledge); absent →
	 * attachments stay non-interactive. HEIGHT-NEUTRAL.
	 */
	onOpenAttachment?: (filePath: string) => void;
	/** Localized label for the clickable attachment row (tooltip / aria). */
	openAttachmentLabel?: string;
	/**
	 * Reply quote strip clicked — the integration layer owns the "load until
	 * reachable" jump policy; absent → the strip renders non-interactive.
	 * HEIGHT-NEUTRAL (the strip's box is reserved by the measure pass).
	 */
	onQuoteClick?: () => void;
	/**
	 * Activate an attachment whose bytes live behind a caller-named authenticated
	 * path (`fetchUrl`, e.g. a chat attachment). The integration layer owns the
	 * action (a download with the session token); absent → such rows stay
	 * non-interactive. HEIGHT-NEUTRAL.
	 */
	onFetchAttachment?: (fetchUrl: string, filename: string) => void;
}

export function RenderMessageBubble({
	role,
	measured,
	header,
	hasHeader = true,
	isSelf = true,
	narratorId,
	onUnknownHeight,
	onToggle,
	onOpenAttachment,
	openAttachmentLabel,
	onQuoteClick,
	onFetchAttachment,
}: RenderMessageBubbleProps) {
	if (role === "assistant") {
		return (
			<div
				{...{ [QUOTE_ROLE_ATTR]: "assistant" }}
				style={{
					position: "relative",
					paddingInline: ASSISTANT_PAD_X,
					paddingBlock: ASSISTANT_PAD_Y,
				}}
			>
				<FileReferenceScopeProvider value={{ context: null }}>
					<RenderMarkdown measured={measured} onUnknownHeight={onUnknownHeight} />
				</FileReferenceScopeProvider>
			</div>
		);
	}
	if (isMeasuredCommandBubble(measured)) {
		return (
			<CommandBubble
				measured={measured}
				header={header}
				hasHeader={hasHeader}
				isSelf={isSelf}
				onToggle={onToggle}
				narratorId={narratorId}
				onOpenAttachment={onOpenAttachment}
				openAttachmentLabel={openAttachmentLabel}
			/>
		);
	}
	return (
		<UserBubble
			measured={measured}
			header={header}
			hasHeader={hasHeader}
			isSelf={isSelf}
			narratorId={narratorId}
			onOpenAttachment={onOpenAttachment}
			openAttachmentLabel={openAttachmentLabel}
			onQuoteClick={onQuoteClick}
			onFetchAttachment={onFetchAttachment}
		/>
	);
}

/**
 * Slash-command bubble: the command line, then the server-side expansion either
 * as one clamped preview line or in full, plus a toggle when it overflows.
 *
 * Every offset comes from the measure layer, and both text roles are painted with
 * the exact fonts that were measured — the collapsed preview relies on a CSS
 * single-line clamp whose box is the measured line height, so the rendered height
 * cannot drift from the prediction.
 */
function CommandBubble({
	measured,
	header,
	hasHeader,
	isSelf,
	onToggle,
	narratorId,
	onOpenAttachment,
	openAttachmentLabel,
}: {
	measured: MeasuredCommandBubble;
	header?: React.ReactNode;
	hasHeader: boolean;
	isSelf: boolean;
	onToggle?: () => void;
	narratorId?: string;
	onOpenAttachment?: (filePath: string) => void;
	openAttachmentLabel?: string;
}) {
	const bodyBlock = measured.blocks.find((block) => block.kind === "code") as
		PreparedCodeBlock | undefined;
	const lines = useMemo(() => {
		if (!bodyBlock || !measured.expanded) return [];
		return layoutTextLines(bodyBlock.prepared, measured.contentWidth);
	}, [bodyBlock, measured.contentWidth, measured.expanded]);
	// The toggle is an expand/collapse control, so it must name the region it
	// governs (`aria-controls`) and announce its state (`aria-expanded`); a screen
	// reader otherwise hears only the label text and cannot tell open from closed.
	const bodyId = useId();

	const headerBlock = hasHeader ? USER_HEADER_HEIGHT + USER_HEADER_BODY_GAP : 0;
	const contentTop = USER_BUBBLE_PADDING + headerBlock;

	const surface = bubbleSurface(isSelf);

	return (
		<div
			{...{ [QUOTE_ROLE_ATTR]: "user" }}
			style={{ display: "flex", justifyContent: surface.justifyContent }}
		>
			<div
				style={{
					position: "relative",
					width: measured.usedWidth,
					height: measured.height,
					padding: USER_BUBBLE_PADDING,
					borderRadius: 8,
					background: surface.background,
					boxSizing: "border-box",
					// The header's z-index stays inside the bubble.
					isolation: "isolate",
				}}
			>
				<BubbleHeader header={hasHeader ? header : null} contentTop={contentTop} />
				{measured.blocks.map((block, index) => {
					if (block.kind !== "fixed" || !block.tag.startsWith("user-")) return null;
					const frame = measured.frame.blocks[index];
					if (!frame) return null;
					return (
						<UserAttachmentView
							// immutable message attachment order
							key={`${block.tag}-${index}`}
							block={block}
							top={contentTop + frame.top}
							left={USER_BUBBLE_PADDING}
							narratorId={narratorId}
							onOpenAttachment={onOpenAttachment}
							openAttachmentLabel={openAttachmentLabel}
						/>
					);
				})}
				<div
					style={{
						position: "absolute",
						top: contentTop + measured.commandTop,
						left: USER_BUBBLE_PADDING,
						right: USER_BUBBLE_PADDING,
						height: typographyMetrics().line.body,
						font: typographyMetrics().font.bodyMediumMono,
						// `c="indigo"` equivalent: indigo-4 on dark, indigo-filled on
						// light (indigo-4 is unreadable on the light bubble).
						color: "var(--mantine-color-indigo-text)",
						whiteSpace: "nowrap",
						overflow: "hidden",
						textOverflow: "ellipsis",
					}}
				>
					{measured.commandText}
				</div>
				{measured.bodyTop >= 0 ? (
					<div
						id={bodyId}
						style={{
							position: "absolute",
							top: contentTop + measured.bodyTop,
							left: USER_BUBBLE_PADDING,
							width: measured.contentWidth,
						}}
					>
						{measured.expanded ? (
							lines.map((line, i) => (
								<div
									// expansion lines are a stable ordered list
									key={i}
									{...lineJoinProps(line.join)}
									style={{
										position: "absolute",
										top: i * typographyMetrics().line.xs,
										left: 0,
										height: typographyMetrics().line.xs,
										whiteSpace: "pre",
										font: typographyMetrics().font.xs,
										color: "var(--mantine-color-dimmed)",
									}}
								>
									{line.text}
									<SoftHyphen line={line} />
								</div>
							))
						) : (
							<div
								style={{
									height: typographyMetrics().line.xs,
									font: typographyMetrics().font.xs,
									color: "var(--mantine-color-dimmed)",
									whiteSpace: "pre",
									overflow: "hidden",
									textOverflow: "ellipsis",
								}}
							>
								{measured.expansionText}
							</div>
						)}
					</div>
				) : null}
				{measured.toggleTop >= 0 ? (
					<button
						type="button"
						// Selectable surface: a native <button> would be excluded from block
						// selection, and an unguarded toggle would collapse the bubble under
						// the user's Ctrl/Cmd/Shift+Click — guard both.
						{...{ [TOOL_HEADER_SELECT_ATTR]: "" }}
						onClick={onToggle ? swallowSelectionClick(onToggle) : undefined}
						// Without a handler the control cannot do anything, so it must not
						// be focusable / clickable either (it used to accept both and do
						// nothing).
						disabled={onToggle == null}
						aria-expanded={measured.expanded}
						aria-controls={measured.bodyTop >= 0 ? bodyId : undefined}
						style={{
							position: "absolute",
							top: contentTop + measured.toggleTop,
							left: USER_BUBBLE_PADDING,
							height: typographyMetrics().line.xs,
							display: "flex",
							alignItems: "center",
							gap: 4,
							padding: 0,
							border: "none",
							background: "none",
							font: typographyMetrics().font.xs,
							color: "var(--mantine-color-indigo-4)",
							cursor: onToggle ? "pointer" : "default",
							textAlign: "left",
							whiteSpace: "nowrap",
							// A control, not message text: a copy across it leaves the label out.
							userSelect: "none",
						}}
					>
						{measured.expanded ? (
							<IconChevronDown size={COMMAND_CHEVRON_SIZE} style={{ flexShrink: 0 }} />
						) : (
							<IconChevronRight size={COMMAND_CHEVRON_SIZE} style={{ flexShrink: 0 }} />
						)}
						{measured.toggleLabel}
					</button>
				) : null}
			</div>
		</div>
	);
}

function UserBubble({
	measured,
	header,
	hasHeader,
	isSelf,
	narratorId,
	onOpenAttachment,
	openAttachmentLabel,
	onQuoteClick,
	onFetchAttachment,
}: {
	measured: MeasuredElement;
	header?: React.ReactNode;
	hasHeader: boolean;
	isSelf: boolean;
	narratorId?: string;
	onOpenAttachment?: (filePath: string) => void;
	openAttachmentLabel?: string;
	onQuoteClick?: () => void;
	onFetchAttachment?: (fetchUrl: string, filename: string) => void;
}) {
	// A user bubble is [attachment…, body?]: attachment blocks are fixed boxes,
	// the body (when present) is the trailing pre-wrap code block.
	const bodyIndex = measured.blocks.findIndex((block) => block.kind === "code");
	const bodyBlock = bodyIndex >= 0 ? (measured.blocks[bodyIndex] as PreparedCodeBlock) : undefined;
	const bodyFrame = bodyIndex >= 0 ? measured.frame.blocks[bodyIndex] : undefined;
	const lines = useMemo(() => {
		if (!bodyBlock) return [];
		return layoutTextLines(bodyBlock.prepared, measured.contentWidth);
	}, [bodyBlock, measured.contentWidth]);

	const headerBlock = hasHeader ? USER_HEADER_HEIGHT + USER_HEADER_BODY_GAP : 0;
	const contentTop = USER_BUBBLE_PADDING + headerBlock;
	// With nothing between them, the first line also lies under the header: where a platform
	// keeps the pointer's column above a line, a drag drifting up then still follows it.
	const blankAbove = bodyIndex === 0 ? contentTop : 0;
	const lastBlock = measured.blocks.at(-1);
	// The bubble's bottom padding, for the last line of whichever body block is last.
	const blankBelow = (index: number) =>
		index === measured.blocks.length - 1 ? USER_BUBBLE_PADDING : 0;
	const lineHeight = bodyBlock?.lineHeight ?? 20;

	const surface = bubbleSurface(isSelf);

	return (
		<div
			{...{ [QUOTE_ROLE_ATTR]: "user" }}
			style={{ display: "flex", justifyContent: surface.justifyContent }}
		>
			<div
				style={{
					position: "relative",
					width: measured.usedWidth,
					height: measured.height,
					padding: USER_BUBBLE_PADDING,
					borderRadius: 8,
					background: surface.background,
					boxSizing: "border-box",
					// The header's z-index stays inside the bubble.
					isolation: "isolate",
				}}
			>
				<BubbleHeader header={hasHeader ? header : null} contentTop={contentTop} />
				{measured.blocks.map((block, index) => {
					if (block.kind !== "fixed") return null;
					const frame = measured.frame.blocks[index];
					if (!frame) return null;
					const top = contentTop + frame.top;
					if (block.tag === "user-quote") {
						return (
							<QuoteStrip key="user-quote" block={block} top={top} onQuoteClick={onQuoteClick} />
						);
					}
					if (block.tag === "user-markdown") {
						const body = block.data?.measured as MeasuredElement;
						return (
							<div
								key="user-markdown"
								// Its lines reach into the side padding (vlist-markdown.css).
								data-vlist-bubble-markdown
								style={{
									position: "absolute",
									top,
									left: 0,
									width: body.contentWidth,
									boxSizing: "content-box",
									paddingInline: USER_BUBBLE_PADDING,
									height: block.height,
									// This is an exact-height body, not a scroll viewport. Native
									// scrollbars consume its reserved text line on classic-scrollbar
									// platforms. Tables/code own their overflow inside Markdown.
									overflow: "hidden",
								}}
							>
								<FileReferenceScopeProvider value={{ context: null }}>
									<RenderMarkdown measured={body} />
								</FileReferenceScopeProvider>
							</div>
						);
					}
					if (block.tag === "user-deleted") {
						return <TombstoneLine key="user-deleted" block={block} top={top} />;
					}
					if (block.tag === "user-quote-chips") {
						return (
							<UserQuoteChips
								// chip rows sit before or after the body
								key={`user-quote-chips-${index}`}
								block={block}
								top={top}
								left={USER_BUBBLE_PADDING}
							/>
						);
					}
					if (block.tag === "user-inline-flow") {
						return (
							<UserInlineFlow
								key="user-inline-flow"
								block={block}
								top={top}
								blankBelow={blankBelow(index)}
								narratorId={narratorId}
								onOpenAttachment={onOpenAttachment}
								onFetchAttachment={onFetchAttachment}
							/>
						);
					}
					return (
						<UserAttachmentView
							// attachment blocks are a stable ordered list (message body order)
							key={index}
							block={block}
							top={top}
							left={USER_BUBBLE_PADDING}
							narratorId={narratorId}
							onOpenAttachment={onOpenAttachment}
							openAttachmentLabel={openAttachmentLabel}
							onFetchAttachment={onFetchAttachment}
						/>
					);
				})}
				{/* Markdown lines take in only the sides; below them reads as the end of the body. */}
				{lastBlock?.kind === "fixed" && lastBlock.tag === "user-markdown" ? (
					<CaretFiller top={measured.height - USER_BUBBLE_PADDING} height={USER_BUBBLE_PADDING} />
				) : null}
				{bodyBlock ? (
					<div
						style={{
							position: "absolute",
							top: contentTop + (bodyFrame?.top ?? 0),
							left: 0,
							right: 0,
						}}
					>
						{lines.map((line, i) => (
							<div
								// body lines are a stable ordered list
								key={i}
								{...lineJoinProps(line.join)}
								style={{
									position: "absolute",
									top: i === 0 ? -blankAbove : i * lineHeight,
									left: 0,
									right: 0,
									height: lineHeight,
									boxSizing: "content-box",
									paddingInline: USER_BUBBLE_PADDING,
									paddingTop: i === 0 ? blankAbove : 0,
									paddingBottom: i === lines.length - 1 ? blankBelow(bodyIndex) : 0,
									whiteSpace: "pre",
									font: typographyMetrics().font.body,
									color: "var(--mantine-color-text)",
								}}
							>
								{line.text}
								<SoftHyphen line={line} />
							</div>
						))}
					</div>
				) : null}
			</div>
		</div>
	);
}

interface StoredQuoteChip {
	label: string;
	text: string;
	anchor: string | null;
}

interface StoredQuoteChipBox {
	x: number;
	y: number;
	width: number;
}

/**
 * Quote chips for a sent user message. The measured box already wrapped them;
 * this only paints those positions. The quoted paragraphs stay in the chip
 * metadata so a click can highlight the source.
 */
function UserQuoteChips({
	block,
	top,
	left,
}: {
	block: PreparedFixedBlock;
	top: number;
	left: number;
}) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	const data = block.data ?? {};
	const quotes = Array.isArray(data.quotes) ? (data.quotes as StoredQuoteChip[]) : [];
	const chips = Array.isArray(data.chips) ? (data.chips as StoredQuoteChipBox[]) : [];
	return (
		<div
			style={{
				position: "absolute",
				top,
				left,
				width: block.displayWidth,
				height: block.height,
			}}
		>
			{quotes.map((quote, index) => {
				const box = chips[index];
				if (!box) return null;
				const preview = quote.text.length > 600 ? `${quote.text.slice(0, 600)}…` : quote.text;
				return (
					<Tooltip
						// chip order is the stored quote order
						key={index}
						label={
							<span style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{preview}</span>
						}
						multiline
						w={360}
						openDelay={300}
						withinPortal
					>
						<button
							type="button"
							aria-label={t("quote.open")}
							disabled={!quote.anchor}
							onClick={(event) => {
								if (!quote.anchor) return;
								if (window.getSelection()?.isCollapsed === false) return;
								event.stopPropagation();
								revealComposerQuote(
									dock,
									{ label: quote.label, text: quote.text, anchor: quote.anchor },
									event.currentTarget,
								);
							}}
							style={{
								position: "absolute",
								left: box.x,
								top: box.y,
								width: box.width,
								height: USER_QUOTE_CHIP_HEIGHT,
								boxSizing: "border-box",
								display: "flex",
								alignItems: "center",
								gap: 4,
								padding: "0 6px",
								border: "1px solid var(--mantine-color-default-border)",
								borderRadius: "var(--mantine-radius-sm)",
								background: "var(--mantine-color-default-hover)",
								color: "inherit",
								font: typographyMetrics().font.xs,
								overflow: "hidden",
								cursor: quote.anchor ? "pointer" : "default",
								textAlign: "left",
							}}
						>
							<IconQuote size={12} style={{ flexShrink: 0 }} />
							<span
								style={{
									overflow: "hidden",
									textOverflow: "ellipsis",
									whiteSpace: "nowrap",
									minWidth: 0,
								}}
							>
								{quote.label}
							</span>
						</button>
					</Tooltip>
				);
			})}
		</div>
	);
}

/** Inline chip look, matching the stacked quote chips. */
const CHIP_STYLE = {
	boxSizing: "border-box",
	display: "flex",
	alignItems: "center",
	gap: 4,
	border: "1px solid var(--mantine-color-default-border)",
	borderRadius: "var(--mantine-radius-sm)",
	background: "var(--mantine-color-default-hover)",
	color: "inherit",
	overflow: "hidden",
	textAlign: "left",
} as const;

/**
 * An interleaved body: text and chips at the positions the measure pass laid out, one
 * absolutely positioned line at a time. Quote chips jump to their source and file
 * chips open the file. Rows with images use the composer's taller thumbnail box.
 */
function UserInlineFlow({
	block,
	top,
	blankBelow,
	narratorId,
	onOpenAttachment,
	onFetchAttachment,
}: {
	block: PreparedFixedBlock;
	top: number;
	/** Bubble padding under the flow, taken in by its last line. */
	blankBelow: number;
	narratorId?: string;
	onOpenAttachment?: (filePath: string) => void;
	onFetchAttachment?: (fetchUrl: string, filename: string) => void;
}) {
	const { t } = useTranslation("narrator");
	const dock = useNarratorDockContext();
	const data = block.data ?? {};
	const lines = Array.isArray(data.lines) ? (data.lines as UserInlineLine[]) : [];
	const atoms = Array.isArray(data.atoms) ? (data.atoms as UserInlineAtom[]) : [];
	const lineHeight = typeof data.lineHeight === "number" ? data.lineHeight : 20;
	const renderAtom = (atom: UserInlineAtom, width: number) => {
		if (atom.kind === "image") {
			const { attachment } = atom;
			return (
				<VListImage
					composerThumbnail
					media={{
						previewUrl: attachment.previewUrl ?? undefined,
						imageId: attachment.imageId ?? undefined,
						filename: attachment.filename ?? undefined,
						uploadNarratorId: attachment.uploadNarratorId ?? undefined,
						fetchUrl: attachment.fetchUrl ?? undefined,
					}}
					narratorId={narratorId}
					maxHeight={COMPOSER_IMAGE_HEIGHT}
					displayWidth={Math.max(1, width - COMPOSER_IMAGE_MARGIN * 2)}
				/>
			);
		}
		const label = (
			<span
				style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}
			>
				{atom.label}
			</span>
		);
		const style = {
			...CHIP_STYLE,
			width: width - USER_INLINE_CHIP_MARGIN * 2,
			height: USER_INLINE_CHIP_HEIGHT,
			padding: "0 5px",
			font: typographyMetrics().font.xs,
		};
		if (atom.kind === "quote") {
			const { quote } = atom;
			const preview = quote.text.length > 600 ? `${quote.text.slice(0, 600)}…` : quote.text;
			return (
				<Tooltip
					label={<span style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{preview}</span>}
					multiline
					w={360}
					openDelay={300}
					withinPortal
				>
					<button
						type="button"
						aria-label={t("quote.open")}
						disabled={!quote.anchor}
						onClick={(event) => {
							if (!quote.anchor) return;
							if (window.getSelection()?.isCollapsed === false) return;
							event.stopPropagation();
							revealComposerQuote(
								dock,
								{ label: quote.label, text: quote.text, anchor: quote.anchor },
								event.currentTarget,
							);
						}}
						style={{ ...style, cursor: quote.anchor ? "pointer" : "default" }}
					>
						<IconQuote size={14} style={{ flexShrink: 0 }} />
						{label}
					</button>
				</Tooltip>
			);
		}
		const attachment = atom.attachment;
		const filename = attachment.filename ?? "";
		const open =
			attachment.fetchUrl && onFetchAttachment
				? () => onFetchAttachment(attachment.fetchUrl ?? "", filename)
				: attachment.filePath && onOpenAttachment
					? () => onOpenAttachment(attachment.filePath ?? "")
					: undefined;
		return (
			<button
				type="button"
				disabled={!open}
				title={filename}
				onClick={(event) => {
					if (!open || window.getSelection()?.isCollapsed === false) return;
					event.stopPropagation();
					open();
				}}
				style={{ ...style, cursor: open ? "pointer" : "default" }}
			>
				<IconFileText size={14} style={{ flexShrink: 0 }} />
				{label}
			</button>
		);
	};
	return (
		<div
			style={{
				position: "absolute",
				top,
				left: 0,
				right: 0,
				height: block.height,
			}}
		>
			{lines.map(({ fragments, top: rowTop, height, join }, lineIndex) => (
				<div
					// lines are a stable ordered list
					key={lineIndex}
					{...lineJoinProps(join)}
					style={{
						position: "absolute",
						top: rowTop,
						left: 0,
						right: 0,
						height,
						// A blank line has no text box of its own; this keeps it in a copy.
						whiteSpace: fragments.length ? undefined : "pre",
					}}
				>
					{fragments.map((fragment, index) => {
						const atom = fragment.atom === undefined ? undefined : atoms[fragment.atom];
						const image = atom?.kind === "image";
						const fragmentHeight = image
							? COMPOSER_IMAGE_HEIGHT
							: atom
								? USER_INLINE_CHIP_HEIGHT
								: lineHeight;
						const margin = image ? COMPOSER_IMAGE_MARGIN : atom ? USER_INLINE_CHIP_MARGIN : 0;
						const left = USER_BUBBLE_PADDING + fragment.x + margin;
						// Text at either end of a line reaches the bubble's edge.
						const toLeftEdge = !atom && index === 0;
						const toRightEdge = !atom && index === fragments.length - 1;
						return (
							<div
								// fragments are a stable ordered list
								key={index}
								{...lineJoinProps(fragment.join)}
								style={{
									position: "absolute",
									left: toLeftEdge ? 0 : left,
									right: toRightEdge ? 0 : undefined,
									top: Math.max(0, (height - fragmentHeight) / 2),
									height: fragmentHeight,
									boxSizing: "content-box",
									paddingLeft: toLeftEdge ? left : 0,
									paddingBottom: !atom && lineIndex === lines.length - 1 ? blankBelow : 0,
									whiteSpace: "pre",
									font: typographyMetrics().font.body,
									color: "var(--mantine-color-text)",
								}}
							>
								{atom ? renderAtom(atom, fragment.width) : fragment.text}
							</div>
						);
					})}
				</div>
			))}
		</div>
	);
}

/**
 * The reply quote strip above a bubble's content: who was quoted, what they
 * said, click to jump. ONE clamped line inside the exact box the measure pass
 * reserved — everything truncates rather than wrapping, so no quoted text or
 * username length can push the row past its reserved line.
 */
function QuoteStrip({
	block,
	top,
	onQuoteClick,
}: {
	block: PreparedFixedBlock;
	top: number;
	onQuoteClick?: () => void;
}) {
	const data = block.data ?? {};
	const authorName =
		typeof data.authorName === "string" && data.authorName ? data.authorName : null;
	const text = typeof data.text === "string" ? data.text : "";
	const state = data.state;
	const style: React.CSSProperties = {
		position: "absolute",
		top,
		left: USER_BUBBLE_PADDING,
		right: USER_BUBBLE_PADDING,
		height: block.height,
		display: "flex",
		alignItems: "center",
		gap: 4,
		paddingLeft: 6,
		borderLeft: "3px solid var(--mantine-primary-color-filled)",
		overflow: "hidden",
		cursor: onQuoteClick ? "pointer" : "default",
		boxSizing: "border-box",
	};
	const body = (
		<>
			{authorName ? (
				<span
					style={{
						flexShrink: 0,
						maxWidth: "45%",
						overflow: "hidden",
						textOverflow: "ellipsis",
						whiteSpace: "nowrap",
						font: typographyMetrics().font.xs,
						fontWeight: 600,
						color: "var(--mantine-color-dimmed)",
					}}
				>
					{authorName}
				</span>
			) : null}
			<span
				style={{
					minWidth: 0,
					overflow: "hidden",
					textOverflow: "ellipsis",
					whiteSpace: "nowrap",
					font: typographyMetrics().font.xs,
					fontStyle: state === "quoted" ? undefined : "italic",
					color: "var(--mantine-color-dimmed)",
				}}
			>
				{text}
			</span>
		</>
	);
	if (onQuoteClick == null) return <div style={style}>{body}</div>;
	return (
		<button
			type="button"
			onClick={(event) => {
				event.stopPropagation();
				onQuoteClick();
			}}
			style={{
				...style,
				padding: 0,
				paddingLeft: 6,
				border: "none",
				borderLeft: "3px solid var(--mantine-primary-color-filled)",
				background: "none",
				font: typographyMetrics().font.xs,
				textAlign: "left",
			}}
		>
			{body}
		</button>
	);
}

/**
 * The tombstone line of a soft-deleted message: one dimmed italic line inside
 * the reserved box, replacing body AND attachments.
 */
function TombstoneLine({ block, top }: { block: PreparedFixedBlock; top: number }) {
	const data = block.data ?? {};
	const text = typeof data.text === "string" ? data.text : "";
	return (
		<div
			style={{
				position: "absolute",
				top,
				left: USER_BUBBLE_PADDING,
				height: block.height,
				font: typographyMetrics().font.body,
				fontStyle: "italic",
				color: "var(--mantine-color-dimmed)",
				whiteSpace: "pre",
				overflow: "hidden",
				textOverflow: "ellipsis",
			}}
		>
			{text}
		</div>
	);
}

/**
 * Paint one user attachment inside the box the measure layer reserved. Images
 * resolve their blob through VListImage (previewUrl → uploads-by-id); text files
 * draw the same single icon+name+size row as the media render copy.
 */
function UserAttachmentView({
	block,
	top,
	left,
	narratorId,
	onOpenAttachment,
	openAttachmentLabel,
	onFetchAttachment,
}: {
	block: PreparedFixedBlock;
	top: number;
	left: number;
	narratorId?: string;
	onOpenAttachment?: (filePath: string) => void;
	openAttachmentLabel?: string;
	onFetchAttachment?: (fetchUrl: string, filename: string) => void;
}) {
	const scope = useFileReferenceScope();
	const dock = useNarratorDockContext();
	const data = block.data ?? {};
	const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
	if (block.tag === "user-audio" || block.tag === "user-video") {
		return (
			<div
				style={{
					position: "absolute",
					top,
					left,
					height: block.height,
					width: block.displayWidth,
					maxWidth: "100%",
				}}
			>
				<MediaAttachment narratorId={narratorId ?? ""} block={data as ContentBlock} />
			</div>
		);
	}
	if (block.tag === "user-text-file" || block.tag === "user-file-reference") {
		// The path is a height-neutral passthrough from measure; when both it and a
		// host handler exist the row becomes clickable WITHOUT changing its box.
		const filePath = str(data.filePath);
		const fetchUrl = str(data.fetchUrl);
		const filename = str(data.filename) ?? "";
		const reference = data.reference as FileReference | undefined;
		const openFile =
			block.tag === "user-file-reference"
				? reference
					? scope.openFile
						? () => scope.openFile?.(reference)
						: dock
							? () => revealQuotedFile(dock, reference)
							: undefined
					: undefined
				: fetchUrl && onFetchAttachment
					? () => onFetchAttachment(fetchUrl, filename)
					: filePath && onOpenAttachment
						? () => onOpenAttachment(filePath)
						: undefined;
		return (
			<div style={{ position: "absolute", top, left, height: block.height, maxWidth: "100%" }}>
				<TextFileRow
					filename={filename}
					size={typeof data.size === "number" ? data.size : null}
					height={block.height}
					// The exact box measure reserved. Without it the row is unbounded
					// inside this absolutely positioned host, so a long filename wraps
					// out of its single reserved line.
					width={block.displayWidth}
					onOpen={openFile}
					openLabel={openAttachmentLabel}
				/>
			</div>
		);
	}
	// An image whose intrinsic dimensions were persisted reserves an aspect-
	// fitted box and stashes the exact display size in `data`; paint exactly that
	// rectangle (the bubble shrink-wrapped around it). Dimensionless images keep
	// the legacy centred-in-fixed-box behaviour. The predicate is shared with
	// every other paint site (see readExactDisplayBox).
	const exactBox = readExactDisplayBox(data);
	return (
		<div
			style={{
				position: "absolute",
				top,
				left,
				maxWidth: "100%",
				width: exactBox ? exactBox.displayWidth : "fit-content",
			}}
		>
			<VListImage
				media={{
					previewUrl: str(data.previewUrl),
					imageId: str(data.imageId),
					filename: str(data.filename),
					uploadNarratorId: str(data.uploadNarratorId),
					fetchUrl: str(data.fetchUrl),
				}}
				narratorId={narratorId}
				maxHeight={block.height}
				{...(exactBox ?? {})}
			/>
		</div>
	);
}
