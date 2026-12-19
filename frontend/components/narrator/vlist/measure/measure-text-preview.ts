import { prepareWithSegments, walkLineRanges } from "@chenglou/pretext";
import {
	constrainTextPreview,
	selectTextPreview,
	TEXT_PREVIEW_LINES,
} from "@shared/pretext-layout/text-preview";
import { letterSpacingForFont } from "@shared/pretext-layout/typography";
import { marked } from "marked";
import { accumulateFrame, type MeasuredElement, type PreparedBlock } from "../prepared-block";
import { typographyMetrics } from "../pretext-fonts";
import { measureMarkdown } from "./measure-markdown";
import { pretextLineMetrics } from "./pretext-metrics";

export interface TextPreviewOptions {
	textExpanded?: boolean;
	direction?: "head" | "tail";
	preparedBlocks?: PreparedBlock[] | (() => PreparedBlock[]);
	sourceRanges?: boolean;
}

/** A long unstyled final paragraph may already overflow on its own. Confirm
 * that it really is a top-level text token (not a fence, URL or other syntax)
 * and count its actual wrapped lines in the literal handle we need for paint.
 * No whitespace normalization or letter spacing difference is admissible. */
function probeLiteralTail(text: string, width: number, font: string) {
	const start = text.lastIndexOf("\n") + 1;
	// A cost gate, not an estimate of overflow. Don't double-lex short bodies.
	if (text.length - start < 1024 || letterSpacingForFont(font) || /[$\\\r]/.test(text)) return;
	const last = text.slice(start);
	if (/[\s&<>]/.test(last)) return;
	const token = marked.lexer(text, { gfm: true }).at(-1);
	if (
		token?.type !== "paragraph" ||
		token.raw !== last ||
		token.tokens?.length !== 1 ||
		token.tokens[0]?.type !== "text" ||
		token.tokens[0].text !== last
	)
		return;
	const prepared = prepareWithSegments(text, font, { whiteSpace: "pre-wrap" });
	const firstSegment = prepared.segments.lastIndexOf("\n") + 1;
	if (start > 0 && firstSegment === 0) return { prepared, overflow: false };
	let lines = 0;
	walkLineRanges(prepared, width, ({ start }) => {
		if (start.segmentIndex >= firstSegment) lines++;
	});
	return { prepared, overflow: lines > TEXT_PREVIEW_LINES };
}
/** Long live tails are plain text: no guessing the omitted Markdown context. */
export function measureTextPreview(
	sourceText: string,
	contentWidth: number,
	opts: TextPreviewOptions = {},
): MeasuredElement {
	const expanded = opts.textExpanded === true;
	const direction = opts.direction ?? "head";
	const selected = selectTextPreview(sourceText, expanded, direction);
	const metrics = typographyMetrics();
	let measured: MeasuredElement;
	const livePreview = !expanded && direction === "tail";
	const probe =
		livePreview && !selected.truncated && !Array.isArray(opts.preparedBlocks)
			? probeLiteralTail(selected.text, contentWidth, metrics.font.body)
			: undefined;
	const prepared = opts.preparedBlocks;
	const md =
		livePreview && (selected.truncated || probe?.overflow)
			? null
			: measureMarkdown(selected.text, contentWidth, {
					sourceRanges: opts.sourceRanges,
					preparedBlocks: selected.truncated
						? undefined
						: typeof prepared === "function"
							? prepared()
							: prepared,
				});
	const plainText = livePreview && (!md || md.height > metrics.line.body * TEXT_PREVIEW_LINES);
	if (plainText) {
		const blocks: PreparedBlock[] = [
			{
				kind: "code",
				prepared:
					probe?.prepared ??
					prepareWithSegments(selected.text, metrics.font.body, { whiteSpace: "pre-wrap" }),
				lang: null,
				lineHeight: metrics.line.body,
				marginTop: 0,
				contentLeft: 0,
				quoteRailLefts: [],
				markerText: null,
				markerLeft: null,
				markerClassName: null,
			},
		];
		const frame = accumulateFrame(blocks, contentWidth, pretextLineMetrics);
		measured = {
			blocks,
			frame,
			height: frame.contentHeight,
			contentWidth,
			usedWidth: frame.usedWidth,
		};
	} else {
		measured = md ?? measureMarkdown(selected.text, contentWidth);
	}
	if (selected.truncated) {
		measured = {
			...measured,
			blocks: measured.blocks.map((block) =>
				block.kind === "code" ? { ...block, copyText: null } : block,
			),
		};
	}
	return constrainTextPreview(
		measured,
		{
			sourceText,
			previewText: selected.text,
			charCount: sourceText.length,
			expanded,
			direction,
			plainText,
			sourceStart: selected.start,
		},
		metrics.line.body * TEXT_PREVIEW_LINES,
		metrics.line.xs,
	);
}
