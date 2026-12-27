/**
 * measure-message-bubble.ts — Message-level measure TEMPLATE (batch-2 seed).
 *
 * Covers the two most common message shapes; subagents extend the block
 * dispatch (image / reasoning / web_search / system cards / tool blocks) by
 * delegating to the corresponding measure-*.ts.
 *
 *   - assistant text message: NO bubble frame; blocks stack with a small gap;
 *     text blocks flow through markdown (measure-markdown).
 *   - user message: a bubble (Paper p="sm") + a single header row (avatar +
 *     username + timestamp); body text is PLAIN pre-wrap (NOT markdown), and the
 *     bubble shrink-wraps to its widest line.
 *
 * Chrome constants come from the batch-1 exploration (see CONTRACT.md §4) and
 * pretext-fonts.ts. Zero DOM.
 */

import { measureLineStats, measureNaturalWidth, prepareWithSegments } from "@chenglou/pretext";
import {
	layoutNextRichInlineLineRange,
	materializeRichInlineLineRange,
	prepareRichInline,
	type RichInlineItem,
} from "@chenglou/pretext/rich-inline";
import { unescapeComposerText } from "@shared/composer-document";
import type { FileReference } from "@shared/file-reference";
import { fileReferenceLabel } from "@shared/file-reference-display";
import { fitImageBox, readImageIntrinsicSize } from "@shared/pretext-layout/image-fit";
import {
	MEDIA_ATTACHMENT_WIDTH,
	mediaAttachmentHeight,
} from "@shared/pretext-layout/media-attachment-layout";
import { getPreparedTextWithSegments } from "@shared/pretext-layout/prepared-markdown-cache";
import {
	type ComposerQuote,
	type ComposerTextSegment,
	parseComposerQuotePrefix,
	parseComposerSegments,
} from "../../composer/composer-quotes";
import {
	COMPOSER_IMAGE_HEIGHT,
	COMPOSER_IMAGE_MARGIN,
	COMPOSER_IMAGE_WIDTH,
} from "../../composer/image-caption";
import { richLineJoin } from "../line-join";
import {
	accumulateFrame,
	DEFAULT_RENDER_LOD,
	type ElementFrame,
	type MeasuredElement,
	type PreparedBlock,
	type PreparedCodeBlock,
	type PreparedFixedBlock,
	type RenderLod,
} from "../prepared-block";
import {
	FONT_SIZE,
	FONT_WEIGHT,
	LINE_HEIGHT,
	lineBoxHeight,
	MONO_FAMILY,
	SANS_FAMILY,
	SPACING,
	typographyMetrics,
} from "../pretext-fonts";
import { measureMarkdown } from "./measure-markdown";
import {
	IMAGE_FIXED_HEIGHT,
	IMAGE_MAX_DISPLAY_HEIGHT,
	TEXT_FILE_HEIGHT,
	textFileRowNaturalWidth,
} from "./measure-media";
import { pretextLineMetrics } from "./pretext-metrics";

// ── Chrome constants (px) — from CONTRACT.md §4 / Mantine defaults ───────────
/** assistant block-to-block vertical gap. */
export const ASSISTANT_BLOCK_GAP = 4;
/** user bubble inner padding (Paper p="sm" = 12px). */
export const USER_BUBBLE_PADDING = SPACING.sm;
/** user bubble header row height (avatar 20 / username xs / timestamp xs). */
export const USER_HEADER_HEIGHT = 20;
/** gap between header and body inside the user bubble (Stack gap={4}). */
export const USER_HEADER_BODY_GAP = 4;
/**
 * Minimum inner content width for a user bubble WITH a header, so the header row
 * (avatar 20 + gap 6 + username + auto-margin timestamp) is not squeezed by a
 * short body. Without this, a 2-char message ("hi") shrink-wraps to a bubble far
 * narrower than the header needs, clipping the name/time. Height-neutral: only
 * widens the bubble frame, never the body's wrap width.
 */
export const USER_HEADER_MIN_CONTENT_WIDTH = 140;
/** Stack gap between a user bubble's attachments and its body text (Stack gap={4}). */
export const USER_ATTACHMENT_GAP = 4;
/** Sent quote chips match the composer chip: one 24px row, wrapping onto the next. */
export const USER_QUOTE_CHIP_HEIGHT = 24;
export const USER_QUOTE_CHIP_GAP = 6;
/** Horizontal chrome around the label: padding, quote icon, and the gap before the text. */
const USER_QUOTE_CHIP_CHROME = 6 + 12 + 4 + 6;
/**
 * Chips that sit inside a text line when quotes or attachments are interleaved with it:
 * a shorter chip than the stacked rows, so it fits the body line box.
 */
export const USER_INLINE_CHIP_HEIGHT = 20;
/** Clear space kept on each side of an inline chip. */
export const USER_INLINE_CHIP_MARGIN = 2;
/** Horizontal chrome inside an inline chip: padding, icon/thumbnail, and the gap before the text. */
export const USER_INLINE_CHIP_CHROME = 1 + 5 + 14 + 4 + 5 + 1;
/** Inline chip labels are clipped to this many characters so one chip stays a short token. */
const USER_INLINE_CHIP_LABEL_CHARS = 18;
/** Stack gap between the reply quote strip and whatever follows it (Stack gap={4}). */
export const USER_QUOTE_GAP = 4;
/** Left rail width of the reply quote strip (the tinted vertical bar). */
export const USER_QUOTE_RAIL = 3;
/**
 * Minimum inner width for a bubble carrying attachments. A dimensionless image
 * paints at its intrinsic aspect ratio inside the reserved 200px-tall box, so
 * the measure layer cannot know its width; this floor keeps a short/absent
 * caption from shrink-wrapping the bubble narrower than the image it contains.
 * (An image WITH persisted dimensions reports its fitted width directly and
 * widens the bubble beyond this floor when wider.) Matches the classic
 * ImageBlock's Skeleton placeholder width (300). Height-neutral.
 */
export const USER_ATTACHMENT_MIN_CONTENT_WIDTH = 300;
/** assistant markdown wrapper: paddingInline = xs, paddingBlock = 0.25rem. */
export const ASSISTANT_PAD_X = SPACING.xs;
export const ASSISTANT_PAD_Y = 4; // 0.25rem ≈ 4px

/**
 * Baseline line box for the user/assistant body, exported for tests that assert
 * heights in multiples of a line. NOT used for measurement — that reads
 * `typographyMetrics().line.body`, which follows the reader's scale.
 */
const BODY_LINE_HEIGHT_BASELINE = lineBoxHeight(FONT_SIZE.sm, LINE_HEIGHT.sm);

// ── Slash-command bubble chrome ──────────────────────────────────────────────
/**
 * A user message produced by a slash command is stored EXPANDED: `commandText`
 * keeps the short `/name args` the user typed while the text block holds the full
 * prompt template the server substituted in. Painting that expansion as the body
 * turns a one-line command into a screen-tall block, so the bubble mirrors the
 * classic renderer instead: the command line, a single clamped preview line of
 * the expansion, and — only when the preview is actually clipped — a toggle row
 * that reveals the whole prompt on demand.
 *
 * Height consequence: a command bubble is a CONSTANT height until the user
 * clicks the toggle, regardless of how long the expansion is.
 */
/** Command line: sm monospace, weight 500, forced single line (truncate). */
export const COMMAND_LINE_HEIGHT_BASELINE = lineBoxHeight(FONT_SIZE.sm, LINE_HEIGHT.sm);
/** Clamped preview line of the expansion: xs, forced single line. */
export const COMMAND_PREVIEW_LINE_HEIGHT_BASELINE = lineBoxHeight(FONT_SIZE.xs, LINE_HEIGHT.xs);
/** "Show / hide expanded prompt" control row: xs single line. */
export const COMMAND_TOGGLE_HEIGHT = lineBoxHeight(FONT_SIZE.xs, LINE_HEIGHT.xs);
/**
 * Chevron glyph on the toggle row (12px, matching the reasoning / trace headers).
 * Height-neutral: it sits inside the xs line box, which is 17px tall.
 */
export const COMMAND_CHEVRON_SIZE = 12;
/** Stack gap={4} between the command line, the preview, and the toggle. */
export const COMMAND_ROW_GAP = 4;
/** Command line font (monospace sm, medium weight) — matches the render copy. */
export const COMMAND_LINE_FONT = `${FONT_WEIGHT.medium} ${FONT_SIZE.sm}px ${MONO_FAMILY}`;
/** Expansion preview / toggle font (xs sans). */
export const COMMAND_PREVIEW_FONT = `${FONT_WEIGHT.regular} ${FONT_SIZE.xs}px ${SANS_FAMILY}`;
/**
 * Chars of the expansion fed to the preview / expanded-body measurement.
 *
 * The collapsed preview only ever shows one line, so a bounded prefix is enough
 * to decide "does it overflow one line". The EXPANDED body is measured from the
 * same bounded prefix: a command expansion is a prompt template (observed at a
 * few KB), and capping keeps a pathological multi-megabyte expansion off the
 * synchronous layout path. Matching prefixes also guarantee the render copy
 * paints exactly the text that was measured.
 */
export const COMMAND_EXPANSION_MAX_CHARS = 32 * 1024;

export type MessageRole = "assistant" | "user";

/**
 * One attachment carried INSIDE a user bubble (image / text file). Mirrors
 * MessageBubble, which renders every block of a user message — not only the
 * text ones. `type` and (for images) the intrinsic `width`/`height` are the
 * height-relevant fields; the rest is render data.
 */
export interface MeasureUserAttachment {
	type: string;
	imageId?: string | null;
	mediaId?: string | null;
	previewUrl?: string | null;
	filename?: string | null;
	mediaType?: string | null;
	size?: number | null;
	/** Intrinsic pixel size persisted at upload time — drives aspect fitting. */
	width?: number | null;
	height?: number | null;
	uploadNarratorId?: string | null;
	/**
	 * Text-file attachment's on-disk path. HEIGHT-NEUTRAL passthrough: the row is
	 * always TEXT_FILE_HEIGHT, this only lets the render layer make it clickable.
	 */
	filePath?: string | null;
	/**
	 * Authenticated API path serving this attachment's bytes (e.g. a chat
	 * attachment's `/chat/attachments/:id`). HEIGHT-NEUTRAL passthrough: the box
	 * comes from the persisted dimensions; the render layer resolves the blob
	 * with the session token via VListImage's fetchUrl lane.
	 */
	fetchUrl?: string | null;
	/** Accepted locator only: snapshots never enter the layout payload. */
	reference?: FileReference;
}

export interface MeasureQuoteLine {
	/** Quoted author display name; null when the target cannot be attributed. */
	authorName: string | null;
	/** Single-line preview (already truncated by the caller to a bounded length). */
	text: string;
	/**
	 * Which label the strip shows: the quoted preview, a "message deleted" note,
	 * or an "unavailable" note when the target is outside the loaded window.
	 */
	state: "quoted" | "deleted" | "unavailable";
	/**
	 * Jump coordinates of the quoted message (render-only passthrough). Never
	 * read by the measure pass — a reply's target is immutable once posted, so
	 * these ride the data object for the integration layer's onQuoteClick
	 * closure without participating in the revision key.
	 */
	targetId?: string | null;
	targetSeq?: number | null;
}

export interface MeasureMessageInput {
	role: MessageRole;
	/** Visible text of the message (the common case). For assistant this is
	 * markdown; for user it is plain pre-wrap text. */
	text: string;
	/** Explicit opt-in for chat; absent keeps narrator user bodies plain. */
	bodyFormat?: "plain" | "markdown";
	/** True when the user header row (avatar/name/time) should be counted. */
	hasHeader?: boolean;
	/** User bubbles: image / text_file attachments stacked above the body text. */
	attachments?: readonly MeasureUserAttachment[];
	/** Leading composer images have no placeholder in the stored projection. */
	composerDocumentSource?: { messageId: string; revision: number };
	/**
	 * Slash command the user typed. When present the bubble switches to the
	 * command form: `commandText` on its own line and `text` (the server-side
	 * expansion) folded behind a toggle instead of painted as the body.
	 */
	commandText?: string | null;
	/**
	 * Reply quote strip (user bubbles), painted between the header and the
	 * attachments/body. One clamped line, exactly `line.xs` tall — the strip
	 * truncates to the bubble width instead of wrapping, so it never influences
	 * the shrink-wrap decision.
	 */
	quote?: MeasureQuoteLine | null;
	/**
	 * Tombstone form (user bubbles): the message was soft-deleted, so the body
	 * and attachments collapse to a single dimmed italic line. `text` is ignored
	 * in this form; `deletedLabel` carries the localized tombstone copy.
	 */
	deleted?: boolean;
	/** Localized "message deleted" line measured/painted in the tombstone form. */
	deletedLabel?: string;
}

/** Expand state for a slash-command bubble's folded expansion. */
export interface MessageBubbleExpandState {
	/** True when the user revealed the expanded prompt. */
	expanded?: boolean;
	/** Localized toggle labels (measured: the control row is a text line). */
	showLabel?: string;
	hideLabel?: string;
}

/** Geometry a command bubble's render copy needs, on top of MeasuredElement. */
export interface MeasuredCommandBubble extends MeasuredElement {
	/** Discriminates the command form from a plain bubble. */
	form: "command";
	/** The command line text (`/name args`). */
	commandText: string;
	/** Bounded expansion text that was measured (what the render copy paints). */
	expansionText: string;
	/** True when the expansion does not fit the single clamped preview line. */
	overflows: boolean;
	/** True when the expansion is currently revealed in full. */
	expanded: boolean;
	/** Top offset (px) of the command line inside the bubble. */
	commandTop: number;
	/** Top offset (px) of the preview / expanded body. */
	bodyTop: number;
	/** Top offset (px) of the toggle row; -1 when no toggle is shown. */
	toggleTop: number;
	/** Toggle row label for the current state. */
	toggleLabel: string;
}

/** True when a measured bubble is the slash-command form. */
export function isMeasuredCommandBubble(
	measured: MeasuredElement,
): measured is MeasuredCommandBubble {
	return (measured as MeasuredCommandBubble).form === "command";
}

/**
 * Measure a simple text message element. Returns total height including the
 * element's own chrome (bubble padding + header for user; markdown insets for
 * assistant).
 */
export function measureMessageBubble(
	input: MeasureMessageInput,
	contentWidth: number,
	_lod: RenderLod = DEFAULT_RENDER_LOD,
	expandState: MessageBubbleExpandState = {},
): MeasuredElement {
	if (input.role === "user" && input.commandText) {
		return measureCommandMessage(input, contentWidth, expandState);
	}
	return input.role === "user"
		? measureUserMessage(input, contentWidth)
		: measureAssistantMessage(input, contentWidth);
}

// ── assistant: markdown body, no bubble, small padding ───────────────────────
/**
 * Measure an assistant message: the markdown body plus this element's own insets.
 *
 * DELEGATES to `measureMarkdown` rather than re-running `accumulateFrame` here.
 * The two are painted by the SAME renderer — `RenderMessageBubble`'s assistant
 * branch hands the measured element straight to `RenderMarkdown`, whose code panel
 * reads `MEASURE_MARKDOWN_CODE_PADDING` — so a second copy of the code-chrome
 * constants is a divergence waiting to happen. It already had: this measured
 * fenced code at `codePaddingY: 8` while the renderer drew 11 (10 xs + 1 border,
 * per HighlightedCode.module.css), losing 6px per code block, and
 * `CODE_PANEL_BORDER`'s compensation assumed 11 as well.
 */
function measureAssistantMessage(
	input: MeasureMessageInput,
	contentWidth: number,
): MeasuredElement {
	const innerWidth = Math.max(1, contentWidth - ASSISTANT_PAD_X * 2);
	// Assistant text is the main markdown surface, so it is also where LaTeX shows
	// up. Math support is undefined until KaTeX loads; formulas then stay literal
	// text and the layout rebuilds once the runtime revision bumps. (Reached via
	// measureMarkdown's own preparedMarkdownBlocks call.)
	const measured = measureMarkdown(input.text, innerWidth);
	return {
		...measured,
		height: measured.height + ASSISTANT_PAD_Y * 2,
		usedWidth: measured.usedWidth + ASSISTANT_PAD_X * 2,
	};
}

/**
 * Build the fixed block reserving one user attachment's box. Heights mirror the
 * media measures the classic path renders with, so no DOM measurement is
 * involved: an image WITH persisted intrinsic dimensions reserves the
 * aspect-ratio-fitted box (the same `fitImageBox` formula the render layer
 * paints), an image WITHOUT them reserves the fixed 200px placeholder, and a
 * text file keeps its single row.
 *
 * The fitted image also reports its `displayWidth`: the bubble shrink-wraps
 * around it, so a wide screenshot widens the bubble up to the column instead
 * of being squeezed into whatever width the caption text happened to wrap to.
 */
function attachmentBlock(
	attachment: MeasureUserAttachment,
	marginTop: number,
	innerWidth: number,
): PreparedFixedBlock | null {
	if (attachment.type === "audio" || attachment.type === "video") {
		return {
			kind: "fixed",
			marginTop,
			height: mediaAttachmentHeight(attachment.type),
			tag: `user-${attachment.type}`,
			displayWidth: Math.min(innerWidth, MEDIA_ATTACHMENT_WIDTH),
			data: {
				type: attachment.type,
				mediaId: attachment.mediaId ?? null,
				previewUrl: attachment.previewUrl ?? null,
				filename: attachment.filename ?? null,
				mediaType: attachment.mediaType ?? null,
				size: attachment.size ?? null,
				uploadNarratorId: attachment.uploadNarratorId ?? null,
			},
			contentLeft: 0,
			quoteRailLefts: [],
			markerText: null,
			markerLeft: null,
			markerClassName: null,
		};
	}
	const isImage = attachment.type === "image";
	const isReference = attachment.type === "file_reference" && !!attachment.reference;
	if (!isImage && !isReference && attachment.type !== "text_file") return null;
	const filename =
		isReference && attachment.reference
			? fileReferenceLabel(attachment.reference)
			: attachment.filename;
	const natural = isImage ? readImageIntrinsicSize(attachment.width, attachment.height) : null;
	const fit = natural ? fitImageBox(natural, innerWidth, IMAGE_MAX_DISPLAY_HEIGHT) : null;
	// A text-file row is reserved at ONE line and truncates instead of wrapping, so
	// its painted width is a pure function of its data. Reporting it lets the bubble
	// widen around a long filename (up to the column) instead of shrink-wrapping to
	// the caption and pushing the row outside the box measure already committed to.
	const textFileWidth = isImage
		? null
		: Math.min(
				innerWidth,
				textFileRowNaturalWidth({
					filename: filename ?? undefined,
					size: typeof attachment.size === "number" ? attachment.size : undefined,
				}),
			);
	const displayWidth = fit?.displayWidth ?? textFileWidth;
	return {
		kind: "fixed",
		marginTop,
		height: isImage ? (fit?.displayHeight ?? IMAGE_FIXED_HEIGHT) : TEXT_FILE_HEIGHT,
		tag: isImage ? "user-image" : isReference ? "user-file-reference" : "user-text-file",
		...(displayWidth != null ? { displayWidth } : {}),
		data: {
			imageId: attachment.imageId ?? null,
			previewUrl: attachment.previewUrl ?? null,
			filename: filename ?? null,
			...(isReference ? { reference: attachment.reference } : {}),
			mediaType: attachment.mediaType ?? null,
			size: typeof attachment.size === "number" ? attachment.size : null,
			uploadNarratorId: attachment.uploadNarratorId ?? null,
			// Render-only (see MeasureUserAttachment.filePath / .fetchUrl): neither
			// touches height — the box comes from the persisted dimensions above.
			filePath: attachment.filePath ?? null,
			fetchUrl: attachment.fetchUrl ?? null,
			...(natural && fit
				? {
						width: natural.width,
						height: natural.height,
						displayWidth: fit.displayWidth,
						displayHeight: fit.displayHeight,
					}
				: {}),
		},
		contentLeft: 0,
		quoteRailLefts: [],
		markerText: null,
		markerLeft: null,
		markerClassName: null,
	};
}

// ── user: plain pre-wrap body inside a shrink-wrapping bubble ─────────────────
/** Pack quote chips into rows. Positions are what the bubble paints; nothing is remeasured there. */
function quoteChipLayout(quotes: readonly ComposerQuote[], innerWidth: number) {
	const chips: { x: number; y: number; width: number }[] = [];
	let x = 0;
	let y = 0;
	for (const quote of quotes) {
		const prepared = prepareWithSegments(quote.label, typographyMetrics().font.xs, {
			whiteSpace: "pre-wrap",
		});
		const textWidth = Math.ceil(measureNaturalWidth(prepared));
		const width = Math.min(
			innerWidth,
			Math.max(USER_QUOTE_CHIP_CHROME + 8, USER_QUOTE_CHIP_CHROME + textWidth),
		);
		if (x > 0 && x + width > innerWidth) {
			x = 0;
			y += USER_QUOTE_CHIP_HEIGHT + USER_QUOTE_CHIP_GAP;
		}
		chips.push({ x, y, width });
		x += width + USER_QUOTE_CHIP_GAP;
	}
	const used = chips.reduce((max, chip) => Math.max(max, chip.x + chip.width), 0);
	return {
		height: quotes.length ? y + USER_QUOTE_CHIP_HEIGHT : 0,
		used: Math.min(innerWidth, used),
		chips,
	};
}

function quoteChipBlock(
	quotes: readonly ComposerQuote[],
	innerWidth: number,
	marginTop: number,
): PreparedFixedBlock {
	const layout = quoteChipLayout(quotes, innerWidth);
	return {
		kind: "fixed",
		tag: "user-quote-chips",
		marginTop,
		height: layout.height,
		displayWidth: Math.max(1, layout.used),
		data: {
			quotes: quotes.map((quote) => ({
				label: quote.label,
				text: quote.text,
				anchor: quote.anchor ?? null,
			})),
			chips: layout.chips,
		},
		contentLeft: 0,
		quoteRailLefts: [],
		markerText: null,
		markerLeft: null,
		markerClassName: null,
	};
}

/** One chip inside an inline flow line. */
export type UserInlineAtom =
	| { kind: "quote"; label: string; quote: { label: string; text: string; anchor: string | null } }
	| { kind: "image" | "file"; label: string; attachment: MeasureUserAttachment };

/** A painted piece of an inline flow line: text, or the chip `atom` indexes. */
export interface UserInlineFragment {
	x: number;
	width: number;
	text?: string;
	atom?: number;
	/** Source between this fragment and the next one on the line (see line-join.ts). */
	join?: string;
}

export interface UserInlineLine {
	top: number;
	height: number;
	fragments: UserInlineFragment[];
	/** Source up to the next line where the line wrapped; undefined at a real newline. */
	join?: string;
}

/** Preserve composer image positions; legacy attachments keep their original rows. */
interface UserBodyLayout {
	leadingAttachments: MeasureUserAttachment[];
	leadingQuotes: ComposerQuote[];
	body: string;
	inline: ComposerTextSegment[] | null;
	trailingQuotes: ComposerQuote[];
	trailingAttachments: MeasureUserAttachment[];
}

function userBodyLayout(input: MeasureMessageInput): UserBodyLayout {
	const attachments = input.attachments ?? [];
	const prefix = parseComposerQuotePrefix(input.text);
	const legacy: UserBodyLayout = {
		leadingAttachments: [...attachments],
		leadingQuotes: prefix.quotes,
		body: input.text.slice(prefix.prefixLength),
		inline: null,
		trailingQuotes: [],
		trailingAttachments: [],
	};
	// Chat bodies are markdown and never carry composer placeholders.
	if (input.bodyFormat === "markdown") return legacy;
	legacy.body = unescapeComposerText(legacy.body);
	const images = attachments.filter((attachment) => attachment.type === "image");
	const files = attachments.filter((attachment) => attachment.type === "text_file");
	const segments = parseComposerSegments(input.text, {
		images: images.map((attachment) => attachment.filename ?? ""),
		files: files.map((attachment) => attachment.filename ?? ""),
	});
	const placed = new Set<MeasureUserAttachment>();
	for (const segment of segments)
		if (segment.type === "attachment")
			placed.add((segment.kind === "image" ? images : files)[segment.index]);
	// The composer omits placeholders if all images precede the body. Reconstruct
	// that prefix for authored drafts only, not for legacy, chat or tool images.
	if (input.composerDocumentSource && images.length && !placed.size) {
		segments.unshift(
			...images.map((image, index): ComposerTextSegment => {
				placed.add(image);
				return { type: "attachment", kind: "image", index };
			}),
		);
	}
	const quoteCount = segments.filter((segment) => segment.type === "quote").length;
	// Nothing positional beyond the historical quote prefix: keep the exact old body.
	if (!placed.size && quoteCount === prefix.quotes.length) return legacy;
	const unplaced = attachments.filter((attachment) => !placed.has(attachment));
	const isContent = (segment: ComposerTextSegment) =>
		segment.type === "text" && /\S/u.test(segment.text);
	const first = segments.findIndex(isContent);
	const last = segments.findLastIndex(isContent);
	const middle = segments.some(
		(segment, index) => segment.type !== "text" && index > first && index < last,
	);
	if (middle || images.some((image) => placed.has(image))) {
		return {
			...legacy,
			leadingAttachments: unplaced,
			leadingQuotes: [],
			body: "",
			inline: segments,
		};
	}
	const layout: UserBodyLayout = {
		leadingAttachments: unplaced,
		leadingQuotes: [],
		body: "",
		inline: null,
		trailingQuotes: [],
		trailingAttachments: [],
	};
	segments.forEach((segment, index) => {
		const trailing = first >= 0 && index > last;
		if (segment.type === "text") layout.body += segment.text;
		else if (segment.type === "quote")
			(trailing ? layout.trailingQuotes : layout.leadingQuotes).push(segment.quote);
		else
			(trailing ? layout.trailingAttachments : layout.leadingAttachments).push(
				(segment.kind === "image" ? images : files)[segment.index],
			);
	});
	// The projection pads blocks onto their own lines; that spacing is the rows' gap now.
	layout.body = layout.body.replace(/^(?:[^\S\n]*\n)+/u, "").trimEnd();
	return layout;
}

function inlineChipLabel(label: string): string {
	const flat = label.replace(/\s+/gu, " ").trim() || " ";
	return flat.length > USER_INLINE_CHIP_LABEL_CHARS
		? `${flat.slice(0, USER_INLINE_CHIP_LABEL_CHARS - 1)}…`
		: flat;
}

/**
 * Lay out an interleaved body: text wraps around chips that never break. Hard line breaks
 * start a new flow; the blank line that ends a quote block in the projection is dropped.
 */
function inlineFlowBlock(
	segments: readonly ComposerTextSegment[],
	attachments: { images: MeasureUserAttachment[]; files: MeasureUserAttachment[] },
	innerWidth: number,
	marginTop: number,
): PreparedFixedBlock {
	const metrics = typographyMetrics();
	const atoms: UserInlineAtom[] = [];
	const paragraphs: Array<Array<{ text: string } | { atom: number }>> = [[]];
	segments.forEach((segment, index) => {
		if (segment.type === "text") {
			let text = segment.text;
			// The projection always puts a line break before a quote block; drop just that one.
			if (segments[index + 1]?.type === "quote" && text.endsWith("\n")) text = text.slice(0, -1);
			text.split("\n").forEach((piece, line) => {
				if (line) paragraphs.push([]);
				if (piece) paragraphs[paragraphs.length - 1].push({ text: piece });
			});
			return;
		}
		if (segment.type === "quote") {
			atoms.push({
				kind: "quote",
				label: inlineChipLabel(segment.quote.label),
				quote: {
					label: segment.quote.label,
					text: segment.quote.text,
					anchor: segment.quote.anchor ?? null,
				},
			});
		} else {
			const attachment = (segment.kind === "image" ? attachments.images : attachments.files)[
				segment.index
			];
			atoms.push({
				kind: segment.kind,
				label: segment.kind === "image" ? "" : inlineChipLabel(attachment.filename ?? ""),
				attachment,
			});
		}
		paragraphs[paragraphs.length - 1].push({ atom: atoms.length - 1 });
	});
	// Trailing blank lines carry nothing to paint, matching the rows layout's trimEnd.
	while (paragraphs.length > 1 && !paragraphs[paragraphs.length - 1].length) paragraphs.pop();
	const lines: UserInlineLine[] = [];
	let height = 0;
	const addLine = (fragments: UserInlineFragment[], join?: string) => {
		const hasImage = fragments.some(
			({ atom }) => atom !== undefined && atoms[atom].kind === "image",
		);
		const lineHeight = hasImage
			? Math.max(metrics.line.body, COMPOSER_IMAGE_HEIGHT)
			: metrics.line.body;
		lines.push({ top: height, height: lineHeight, fragments, join });
		height += lineHeight;
	};
	// RichInline needs a nonempty token. Subtract its advance so the fixed frame
	// plus margins takes exactly the same space regardless of font or filename.
	const imageWidth = Math.min(innerWidth, COMPOSER_IMAGE_WIDTH + COMPOSER_IMAGE_MARGIN * 2);
	const imageToken = "x";
	const imageExtra = atoms.some((atom) => atom.kind === "image")
		? imageWidth - measureNaturalWidth(prepareWithSegments(imageToken, metrics.font.xs))
		: 0;
	let used = 0;
	for (const paragraph of paragraphs) {
		if (!paragraph.length) {
			addLine([]);
			continue;
		}
		const items = paragraph.map((piece): RichInlineItem => {
			if ("text" in piece)
				return { text: piece.text, font: metrics.font.body, break: "normal", extraWidth: 0 };
			const atom = atoms[piece.atom];
			return {
				text: atom.kind === "image" ? imageToken : atom.label,
				font: metrics.font.xs,
				break: "never",
				extraWidth:
					atom.kind === "image"
						? imageExtra
						: USER_INLINE_CHIP_CHROME + USER_INLINE_CHIP_MARGIN * 2,
			};
		});
		const flow = prepareRichInline(items);
		let cursor: Parameters<typeof layoutNextRichInlineLineRange>[2];
		for (;;) {
			const range = layoutNextRichInlineLineRange(flow, innerWidth, cursor);
			if (!range) break;
			const line = materializeRichInlineLineRange(flow, range);
			let x = 0;
			const fragments: UserInlineFragment[] = [];
			for (const fragment of line.fragments) {
				const previous = fragments[fragments.length - 1];
				if (previous) previous.join = fragment.gapBefore > 0 ? " " : "";
				x += fragment.gapBefore;
				const piece = paragraph[fragment.itemIndex];
				fragments.push(
					"text" in piece
						? { x, width: fragment.occupiedWidth, text: fragment.text }
						: { x, width: fragment.occupiedWidth, atom: piece.atom },
				);
				x += fragment.occupiedWidth;
			}
			addLine(fragments, richLineJoin(flow, range.end));
			used = Math.max(used, Math.ceil(line.width));
			cursor = range.end;
		}
	}
	return {
		kind: "fixed",
		tag: "user-inline-flow",
		marginTop,
		height: Math.max(metrics.line.body, height),
		displayWidth: Math.max(1, Math.min(innerWidth, used)),
		data: { lines, atoms, lineHeight: metrics.line.body },
		contentLeft: 0,
		quoteRailLefts: [],
		markerText: null,
		markerLeft: null,
		markerClassName: null,
	};
}

function measureUserMessage(input: MeasureMessageInput, contentWidth: number): MeasuredElement {
	// The stored text still carries quote blocks and attachment placeholders so a click
	// knows its source. The bubble shows them as chips or rows, never as raw text.
	const layout = userBodyLayout(input);
	const bodyText = layout.body;
	const innerWidth = Math.max(1, contentWidth - USER_BUBBLE_PADDING * 2);
	const blocks: PreparedBlock[] = [];
	// True when the bubble holds at least one attachment block (used for the
	// attachment min-width floor below); a quote strip alone does not count.
	let hasAttachments = false;
	// Reply quote strip: ONE clamped line between the header and the content. It
	// truncates to whatever width the bubble settles on, so it reports no
	// displayWidth and cannot widen the shrink-wrap (matching the chat list's
	// reply strip, whose box is likewise a fixed single line).
	if (input.quote) {
		blocks.push({
			kind: "fixed",
			marginTop: 0,
			height: typographyMetrics().line.xs,
			tag: "user-quote",
			data: {
				authorName: input.quote.authorName,
				text: input.quote.text,
				state: input.quote.state,
			},
			contentLeft: 0,
			quoteRailLefts: [],
			markerText: null,
			markerLeft: null,
			markerClassName: null,
		});
	}
	if (input.deleted) {
		// Tombstone form: body AND attachments collapse to one dimmed italic line.
		// The label is short localized copy ("message deleted"), but its natural
		// width still feeds the shrink-wrap so the bubble hugs the line instead of
		// clipping it or stretching a full column for one word.
		const label = input.deletedLabel ?? "";
		const prepared = prepareWithSegments(label, typographyMetrics().font.body, {
			whiteSpace: "pre-wrap",
		});
		const natural = Math.ceil(measureNaturalWidth(prepared));
		blocks.push({
			kind: "fixed",
			marginTop: blocks.length === 0 ? 0 : USER_QUOTE_GAP,
			height: typographyMetrics().line.body,
			tag: "user-deleted",
			displayWidth: Math.min(innerWidth, Math.max(1, natural)),
			data: { text: label },
			contentLeft: 0,
			quoteRailLefts: [],
			markerText: null,
			markerLeft: null,
			markerClassName: null,
		});
	} else {
		// Attachments (images / text files) stack ABOVE the body text, inside the same
		// bubble, unless the user put every one of them after the text (then below it).
		const pushAttachments = (attachments: readonly MeasureUserAttachment[]) => {
			for (const attachment of attachments) {
				const block = attachmentBlock(
					attachment,
					blocks.length === 0 ? 0 : USER_ATTACHMENT_GAP,
					innerWidth,
				);
				if (block) {
					blocks.push(block);
					hasAttachments = true;
				}
			}
		};
		const pushQuotes = (quotes: readonly ComposerQuote[]) => {
			if (quotes.length)
				blocks.push(
					quoteChipBlock(quotes, innerWidth, blocks.length === 0 ? 0 : USER_ATTACHMENT_GAP),
				);
		};
		pushAttachments(layout.leadingAttachments);
		// Trailing rows count toward the attachment width floor before the body is fitted.
		hasAttachments ||= layout.trailingAttachments.some((attachment) =>
			attachmentBlock(attachment, 0, innerWidth),
		);
		pushQuotes(layout.leadingQuotes);
		if (layout.inline) {
			const attachments = input.attachments ?? [];
			blocks.push(
				inlineFlowBlock(
					layout.inline,
					{
						images: attachments.filter((item) => item.type === "image"),
						files: attachments.filter((item) => item.type === "text_file"),
					},
					innerWidth,
					blocks.length ? USER_ATTACHMENT_GAP : 0,
				),
			);
		}
		// User body text is PLAIN pre-wrap (not markdown): a single pre-wrap block.
		// An attachment-only message has no text block at all (an empty pre-wrap block
		// would still reserve one line, leaving a blank gap under the image).
		if (input.bodyFormat === "markdown" && bodyText.length > 0) {
			let body = measureMarkdown(bodyText, innerWidth);
			// Paragraph-only chat messages should hug their content, like plain user
			// turns. A full-column bubble makes self/other alignment indistinguishable.
			// Keep structural Markdown (tables, code, media, etc.) at the column width.
			if (body.blocks.every((block) => block.kind === "inline")) {
				const bodyWidth = Math.min(
					innerWidth,
					Math.max(
						1,
						Math.ceil(body.usedWidth),
						input.hasHeader !== false ? USER_HEADER_MIN_CONTENT_WIDTH : 0,
						hasAttachments ? USER_ATTACHMENT_MIN_CONTENT_WIDTH : 0,
						...blocks.map((block) => (block.kind === "fixed" ? (block.displayWidth ?? 0) : 0)),
					),
				);
				// Re-measure at the width we actually paint. Rounding a natural width
				// down can otherwise introduce an extra line outside the reserved box.
				body = measureMarkdown(bodyText, bodyWidth, { preparedBlocks: body.blocks });
			}
			blocks.push({
				kind: "fixed",
				tag: "user-markdown",
				height: body.height,
				displayWidth: body.contentWidth,
				marginTop: blocks.length === 0 ? 0 : USER_ATTACHMENT_GAP,
				data: { measured: body },
				contentLeft: 0,
				quoteRailLefts: [],
				markerText: null,
				markerLeft: null,
				markerClassName: null,
			});
		} else if (
			!layout.inline &&
			(bodyText.length > 0 ||
				(!hasAttachments && !layout.leadingQuotes.length && !layout.trailingQuotes.length))
		) {
			const bodyBlock: PreparedCodeBlock = {
				kind: "code",
				// Cross-width memo (see prepared-markdown-cache): the segment precompute is
				// width-independent and is the dominant cost of a user bubble.
				prepared: getPreparedTextWithSegments(bodyText, typographyMetrics().font.body, "pre-wrap"),
				lineHeight: typographyMetrics().line.body,
				lang: null,
				marginTop: blocks.length === 0 ? 0 : USER_ATTACHMENT_GAP,
				contentLeft: 0,
				quoteRailLefts: [],
				markerText: null,
				markerLeft: null,
				markerClassName: null,
			};
			blocks.push(bodyBlock);
		}
		pushQuotes(layout.trailingQuotes);
		pushAttachments(layout.trailingAttachments);
	}
	// No code-box padding for plain user text (it's not a fenced block).
	const frame = accumulateFrame(blocks, innerWidth, pretextLineMetrics, {
		codePaddingX: 0,
		codePaddingY: 0,
		codeLangExtraTop: 0,
	});

	const hasHeader = input.hasHeader !== false;
	const headerHeight = hasHeader ? USER_HEADER_HEIGHT + USER_HEADER_BODY_GAP : 0;
	const height = USER_BUBBLE_PADDING * 2 + headerHeight + frame.contentHeight;
	// Shrink-wrap: bubble width = padding*2 + widest line (bounded by contentWidth).
	// With a header, floor the inner width at USER_HEADER_MIN_CONTENT_WIDTH so the
	// avatar/name/time row is not clipped by a short body. Height stays unchanged
	// (body wraps within `innerWidth`, which is unaffected). An attachment whose
	// display size is known from data (an image with persisted dimensions) reports
	// its fitted `displayWidth` through the frame, so the bubble WIDENS around a
	// wide screenshot up to the column; a dimensionless image keeps the
	// USER_ATTACHMENT_MIN_CONTENT_WIDTH floor instead.
	const innerUsed = Math.max(
		1,
		frame.usedWidth,
		hasHeader ? USER_HEADER_MIN_CONTENT_WIDTH : 0,
		hasAttachments ? USER_ATTACHMENT_MIN_CONTENT_WIDTH : 0,
	);
	const usedWidth = Math.min(contentWidth, USER_BUBBLE_PADDING * 2 + innerUsed);

	return {
		height,
		blocks,
		frame,
		contentWidth: innerWidth,
		usedWidth,
	};
}

// ── user + slash command: command line, folded expansion ─────────────────────
/**
 * Measure a slash-command bubble.
 *
 * Collapsed (the default) is a CONSTANT height: header + command line + one
 * clamped preview line + an optional toggle row. The expansion's real wrapped
 * height only enters the total once the user expands it, so a 5000-char prompt
 * template occupies the same space as a 20-char one until it is opened.
 */
function measureCommandMessage(
	input: MeasureMessageInput,
	contentWidth: number,
	expandState: MessageBubbleExpandState,
): MeasuredCommandBubble {
	const innerWidth = Math.max(1, contentWidth - USER_BUBBLE_PADDING * 2);
	const commandText = input.commandText ?? "";
	const expansionText = input.text.slice(0, COMMAND_EXPANSION_MAX_CHARS);
	const hasBody = expansionText.length > 0;
	const hasHeader = input.hasHeader !== false;
	const attachments = (input.attachments ?? []).flatMap((attachment, index) => {
		const block = attachmentBlock(attachment, index ? USER_ATTACHMENT_GAP : 0, innerWidth);
		return block ? [block] : [];
	});
	const attachmentFrame = accumulateFrame(attachments, innerWidth, pretextLineMetrics);

	// ── Width first, THEN overflow ──────────────────────────────────────────────
	// The bubble SHRINK-WRAPS, so the box the expansion is painted in is
	// `usedWidth - padding*2` (= `innerUsed`), not the full `innerWidth`. The
	// overflow decision and the reported `contentWidth` must both describe THAT
	// box, otherwise they describe a box that never exists on screen.
	//
	// No circular dependency: the width decision never reads the overflow flag. It
	// is a function of the command's natural width, the expansion's own widest
	// line, and the header floor — so it can be computed first, and the overflow
	// judgement then reads the settled width.
	//
	// One measurement pass is enough, and this is the invariant that makes it so:
	//   innerUsed >= min(innerWidth, expansion's widest line at innerWidth)
	// Greedy wrapping means every line already fits `maxLineWidth`, and the word
	// that ended each line did not fit `innerWidth >= maxLineWidth` either — so
	// re-wrapping at `innerUsed` reproduces exactly the same breaks. Measuring
	// twice would cost a second pretext pass for a provably identical answer.
	const expansionPrepared = prepareWithSegments(expansionText, typographyMetrics().font.xs, {
		whiteSpace: "pre-wrap",
	});
	const expansionStats = measureLineStats(expansionPrepared, innerWidth);
	// The command line is clamped to one line (truncate), so its NATURAL width is
	// what the bubble should try to accommodate; `min(innerWidth, …)` caps it when
	// the command is longer than the frame.
	const commandPrepared = prepareWithSegments(commandText, typographyMetrics().font.bodyMediumMono);
	const commandWidth = measureNaturalWidth(commandPrepared);
	const innerUsed = Math.min(
		innerWidth,
		Math.max(
			1,
			Math.min(innerWidth, commandWidth),
			hasBody ? Math.min(innerWidth, expansionStats.maxLineWidth) : 0,
			hasHeader ? USER_HEADER_MIN_CONTENT_WIDTH : 0,
			attachmentFrame.usedWidth,
			attachments.length ? USER_ATTACHMENT_MIN_CONTENT_WIDTH : 0,
		),
	);
	const usedWidth = Math.min(contentWidth, USER_BUBBLE_PADDING * 2 + innerUsed);
	// A toggle is needed whenever the collapsed single line cannot show everything:
	// either the expansion wraps, or it stays ONE line that is still wider than the
	// box (an unbreakable path / URL), which the render copy ellipsis-clips. The
	// second case is why this compares against `innerUsed` and not `innerWidth`:
	// without a toggle there would be no way to reveal the clipped tail.
	const overflows =
		hasBody && (expansionStats.lineCount > 1 || expansionStats.maxLineWidth > innerUsed);
	// Nothing to reveal when the whole expansion already fits the preview line.
	const expanded = overflows && expandState.expanded === true;

	const blocks: PreparedBlock[] = [...attachments];
	// After the attachments — the command line, forced to one line (truncate), so its height is
	// constant no matter how long the command is.
	blocks.push({
		kind: "fixed",
		marginTop: 0,
		height: typographyMetrics().line.body,
		tag: "command-line",
		data: { text: commandText },
		contentLeft: 0,
		quoteRailLefts: [],
		markerText: null,
		markerLeft: null,
		markerClassName: null,
	} satisfies PreparedFixedBlock);
	// Block 1 — the expansion body: one clamped line when collapsed, the real
	// wrapped text when expanded. Both use the same prepared handle so the render
	// copy paints exactly what was measured.
	const bodyBlock: PreparedCodeBlock = {
		kind: "code",
		prepared: expansionPrepared,
		lineHeight: typographyMetrics().line.xs,
		lang: null,
		marginTop: COMMAND_ROW_GAP,
		contentLeft: 0,
		quoteRailLefts: [],
		markerText: null,
		markerLeft: null,
		markerClassName: null,
	};
	if (hasBody) blocks.push(bodyBlock);

	const commandTop = attachments.length ? attachmentFrame.contentHeight + USER_ATTACHMENT_GAP : 0;
	const bodyTop = hasBody ? commandTop + typographyMetrics().line.body + COMMAND_ROW_GAP : -1;
	const bodyHeight = !hasBody
		? 0
		: expanded
			? expansionStats.lineCount * typographyMetrics().line.xs
			: typographyMetrics().line.xs;
	const toggleTop = overflows ? bodyTop + bodyHeight + COMMAND_ROW_GAP : -1;
	const toggleLabel = expanded
		? (expandState.hideLabel ?? "Hide expanded prompt")
		: (expandState.showLabel ?? "Show expanded prompt");

	const contentHeight =
		commandTop +
		typographyMetrics().line.body +
		(hasBody ? COMMAND_ROW_GAP + bodyHeight : 0) +
		(overflows ? COMMAND_ROW_GAP + typographyMetrics().line.xs : 0);

	const headerHeight = hasHeader ? USER_HEADER_HEIGHT + USER_HEADER_BODY_GAP : 0;
	const height = USER_BUBBLE_PADDING * 2 + headerHeight + contentHeight;

	// This form does NOT use the frame layer, and the frame it returns is
	// deliberately derived from the explicit geometry rather than from
	// `accumulateFrame`.
	//
	// Why: a collapsed body is clamped to ONE line no matter how many lines the
	// expansion wraps to, and a frame walk cannot express that — it would report
	// the fully-expanded body height. Running the walk anyway (as this used to)
	// produced a `frame.contentHeight` that disagreed with the `height` above, and
	// any consumer following CONTRACT.md §6 ("render absolutely from the frame")
	// would silently lay out at the wrong height. It also paid for a pretext line
	// count on every measure whose result nobody read.
	//
	// `blocks` is still the real block list (the render copy reads the code block's
	// `prepared` handle from it), and the frame now mirrors the collapsed geometry
	// the render copy actually paints.
	const frame: ElementFrame = {
		blocks: blocks.map(
			(_, index) =>
				attachmentFrame.blocks[index] ?? {
					index,
					top: index === attachments.length ? commandTop : bodyTop,
					height: index === attachments.length ? typographyMetrics().line.body : bodyHeight,
					usedWidth: innerUsed,
				},
		),
		contentHeight,
		usedWidth: innerUsed,
	};

	return {
		height,
		blocks,
		frame,
		contentWidth: innerUsed,
		usedWidth,
		form: "command",
		commandText,
		expansionText,
		overflows,
		expanded,
		commandTop,
		bodyTop,
		toggleTop,
		toggleLabel,
	};
}

export const MEASURE_MESSAGE_CONSTANTS = {
	ASSISTANT_BLOCK_GAP,
	USER_BUBBLE_PADDING,
	USER_HEADER_HEIGHT,
	USER_HEADER_BODY_GAP,
	USER_HEADER_MIN_CONTENT_WIDTH,
	USER_ATTACHMENT_GAP,
	USER_ATTACHMENT_MIN_CONTENT_WIDTH,
	USER_QUOTE_GAP,
	USER_QUOTE_CHIP_HEIGHT,
	USER_QUOTE_CHIP_GAP,
	USER_QUOTE_RAIL,
	USER_IMAGE_HEIGHT: IMAGE_FIXED_HEIGHT,
	USER_TEXT_FILE_HEIGHT: TEXT_FILE_HEIGHT,
	ASSISTANT_PAD_X,
	ASSISTANT_PAD_Y,
	BODY_LINE_HEIGHT_BASELINE,
	COMMAND_LINE_HEIGHT_BASELINE,
	COMMAND_PREVIEW_LINE_HEIGHT_BASELINE,
	COMMAND_TOGGLE_HEIGHT,
	COMMAND_ROW_GAP,
	COMMAND_EXPANSION_MAX_CHARS,
} as const;
