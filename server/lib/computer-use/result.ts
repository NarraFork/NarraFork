import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readPngImageDimensions } from "../agent/image-generation";
import type { ToolResult } from "../agent/types";
import { generateShortId } from "../id";
import { logger } from "../logger";
import { createShare, getShareDir } from "../shares";

/** Minimal shape of an MCP `tools/call` result we consume. */
export interface ComputerUseMcpContent {
	type: string;
	text?: string;
	data?: string;
	mimeType?: string;
}

export interface ComputerUseMcpResult {
	content: ComputerUseMcpContent[];
	structuredContent?: unknown;
	isError?: boolean;
}

export interface FormatComputerUseResultOptions {
	/** App the action targeted, stored in screenshot metadata for the UI. */
	app?: string;
	action?: string;
}

/** Same cap as the generic MCP bridge (`server/lib/mcp/manager.ts`). */
const MAX_OUTPUT_CHARS = 80_000;
/** Keep tool results and the next provider request bounded; larger screenshots stay share-only. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * A preview link opens without signing in, and this one shows the host user's real desktop: a day
 * (the shortest `isDurablePreviewExpiry` allows) instead of the week of Browser screenshots.
 */
const DESKTOP_PREVIEW_EXPIRY_HOURS = 24;

const IMAGE_FORMATS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpeg",
	"image/webp": "webp",
};

function imageFormatFromMime(mimeType: string | undefined): string | undefined {
	if (!mimeType) return undefined;
	const base = mimeType.toLowerCase().split(";")[0] ?? "";
	return IMAGE_FORMATS[base.trim()];
}

function imageFilename(format: string): string {
	return `screenshot.${format}`;
}

/**
 * Shape one MCP tool result into a NarraFork tool result.
 *
 * Text is concatenated in order; the first image (the only one `get_app_state` returns)
 * becomes an inline image plus a share preview for the frontend. Error results are
 * mapped as-is — the upstream error text explains whether an action may have been
 * delivered, and we never retry actions here.
 */
export async function formatComputerUseResult(
	result: ComputerUseMcpResult,
	opts: FormatComputerUseResultOptions = {},
): Promise<ToolResult> {
	const parts: string[] = [];
	for (const item of result.content) {
		if (item.type === "text" && typeof item.text === "string" && item.text.length > 0) {
			parts.push(item.text);
		}
	}
	if (parts.length === 0 && result.structuredContent !== undefined) {
		const json = JSON.stringify(result.structuredContent);
		if (json) parts.push(json);
	}

	const image = result.content.find(
		(item) => item.type === "image" && typeof item.data === "string" && item.data.length > 0,
	);

	let images: ToolResult["images"];
	let metadata: Record<string, unknown> | undefined;
	if (image?.data) {
		const format = imageFormatFromMime(image.mimeType);
		if (!format) {
			parts.push(`[screenshot omitted: unsupported image type "${image.mimeType ?? "unknown"}"]`);
		} else {
			const bytes = Buffer.from(image.data, "base64");
			const oversized = bytes.length > MAX_IMAGE_BYTES;
			if (oversized) {
				parts.push(
					`[screenshot omitted from the model context: the image is ${bytes.length} bytes, over the 5 MiB limit. ` +
						"Retry with include_screenshot=false, or resize the window to a smaller size.]",
				);
			} else {
				images = [{ format, base64: image.data }];
			}
			// The person still sees an oversized screenshot: only the model request is bounded.
			// A failed action gets no preview, so no share is minted for nothing.
			if (result.isError !== true) {
				const dimensions = format === "png" ? readPngImageDimensions(bytes) : undefined;
				metadata = await createScreenshotPreview(bytes, format, dimensions, opts);
			}
		}
	}

	let output = parts.join("\n\n") || "(no output)";
	let truncated: true | undefined;
	if (output.length > MAX_OUTPUT_CHARS) {
		output = `[output truncated: first ${MAX_OUTPUT_CHARS} of ${output.length} chars]\n${output.slice(0, MAX_OUTPUT_CHARS)}`;
		truncated = true;
	}

	return {
		output,
		...(result.isError === true ? { isError: true } : {}),
		...(images ? { images } : {}),
		...(metadata ? { metadata } : {}),
		...(truncated ? { truncated } : {}),
	};
}

async function createScreenshotPreview(
	bytes: Buffer,
	format: string,
	dimensions: { width: number; height: number } | undefined,
	opts: FormatComputerUseResultOptions,
): Promise<Record<string, unknown> | undefined> {
	try {
		const shareId = generateShortId();
		const shareDir = getShareDir(shareId);
		const filename = imageFilename(format);
		const filePath = resolve(shareDir, filename);
		await writeFile(filePath, bytes);
		createShare({
			id: shareId,
			originalName: filename,
			storagePath: filePath,
			size: bytes.length,
			createdBy: "computer-use",
			expiryHours: DESKTOP_PREVIEW_EXPIRY_HOURS,
		});
		const app = typeof opts.app === "string" && opts.app.length > 0 ? opts.app : undefined;
		return {
			screenshotPreview: true,
			previewUrl: `/api/shares/${shareId}/preview`,
			...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
			...(app ? { app } : {}),
		};
	} catch (error) {
		// A failed preview must not hide the action result; the model still gets the text.
		logger.warn("Failed to create ComputerUse screenshot share", {
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}
