import { createReadStream } from "node:fs";
import { extname } from "node:path";
import {
	MAX_MEDIA_FILE_SIZE,
	mediaModality,
	mediaRefToContentBlock,
} from "@shared/media-attachments";
import { z } from "zod/v4";
import { specVfsService } from "../../../services/spec-vfs-service";
import { isSecretPlatformPath, SECRET_PATH_TOOL_REFUSAL } from "../../fs-secret-paths";
import { deleteUploadedMedia, saveUploadedMedia, validateMediaBytes } from "../../media-uploads";
import { settings } from "../../settings";
import { toolSpecPathError } from "../../spec-uri";
import { imageBytesToBase64, imageToBase64, sanitizeParsedDimensions } from "../../uploads";
import type { ExecutionBackend, FileStat } from "../execution/backend";
import { withDeviceParam } from "../execution/device-schema";
import { resolveBackendPath, toolBaseCwd } from "../execution/path-resolve";
import { getToolBackend } from "../execution/tool-backend";
import type { ToolDefinition, ToolResult } from "../types";
import { decodeFileBytes } from "./encoding";
import { looseNumber, normalizeNumber } from "./number-param";

/**
 * When limit = -1 (read-all mode), cap output at ≈100 KB of text
 * to avoid blowing up the context window.
 */
const READ_ALL_MAX_CHARS = 100_000;

/** For large text files, never fall back to whole-file `.text()` + `.split()`. */
const FULL_READ_STREAM_THRESHOLD_BYTES = 5 * 1024 * 1024;

/** Default number of lines shown when a large file is read without offset/limit. */
const DEFAULT_LARGE_FILE_LINES = 2000;

/** Long physical lines can otherwise dominate memory and UI rendering. */
const MAX_LINE_CHARS = 2000;

/** What one read hands to a script: whole lines, and an error rather than a cut file. */
const SCRIPT_READ_MAX_CHARS = 2_000_000;

/** Image extensions → format string for the API (Anthropic media_type = `image/${format}`). */
const IMAGE_EXTENSIONS: Record<string, string> = {
	".png": "png",
	".jpg": "jpeg",
	".jpeg": "jpeg",
	".gif": "gif",
	".webp": "webp",
};

/** Extension routing only; format and MIME validation belongs to media-uploads. */
const MEDIA_EXTENSIONS = new Set([
	".wav",
	".mp3",
	".m4a",
	".m4b",
	".mp4",
	".aac",
	".flac",
	".ogg",
	".oga",
	".webm",
	".mov",
	".mpeg",
	".mpg",
]);

/** Max raw image size we'll base64-encode (~5 MB, safe for all providers). */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const readTool: ToolDefinition = {
	name: "Read",
	executionRouting: {
		kind: "single",
		resolve(input) {
			const path = typeof input.file_path === "string" ? input.file_path : undefined;
			return {
				key: "primary",
				operation: "read",
				...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				...(path ? { path } : {}),
				...(path?.startsWith("spec://") ? { hostOnly: true, pathFlavor: "spec" as const } : {}),
			};
		},
	},
	description: `Read a file. Paths may be absolute, relative to the working directory, or spec:// URIs.

- Read only the lines you need: locate them with Grep, then pass offset (1-based) and a small limit, and page on from there. Use limit: -1 only when the user asks for the whole file or a complete rewrite needs it. Large files are cut when no limit is given.
- For a large source file, StructView (report, outline, extract) costs far fewer tokens.
- Output lines look like \`   12│text\`; the number and │ are not part of the file. Lines over 2000 characters are cut.
- Images come back as images. Audio and video (up to 100 MiB) come back as media, not transcripts; if the model cannot take them you are told they were not read. A directory path returns its listing.
- PDF files are not parsed. Extract their text with a command-line tool first.`,
	rawJsonSchema: withDeviceParam({
		type: "object",
		properties: {
			file_path: {
				description: "File to read",
				type: "string",
			},
			offset: {
				description: "First line, 1-based",
				type: "number",
			},
			limit: {
				description: "Number of lines; -1 reads to the end",
				type: "number",
			},
		},
		required: ["file_path"],
		additionalProperties: false,
	}),
	parameters: z.object({
		file_path: z.string(),
		offset: looseNumber(),
		limit: looseNumber(),
		// PDFs were never parsed: accepted for old calls, no longer advertised.
		pages: z.string().optional(),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		const specError = toolSpecPathError("Read", args);
		if (specError) return { output: specError, isError: true };
		const { file_path } = args as {
			file_path: string;
			offset?: number;
			limit?: number;
		};

		// Coerce offset/limit to integers and clamp to sane values so that
		// slightly-off model outputs (floats, string-encoded numbers, 0, negative)
		// don't cause hard errors.
		const offset = normalizeNumber((args as { offset?: unknown }).offset, { min: 1 });
		// -1 is the "read all" sentinel; any other value <= 0 means "no limit".
		const normalizedLimit = normalizeNumber((args as { limit?: unknown }).limit, {
			sentinel: -1,
		});
		const limit =
			normalizedLimit != null && normalizedLimit <= 0 && normalizedLimit !== -1
				? undefined
				: normalizedLimit;

		const readAll = limit === -1;

		if (specVfsService.isSpecUri(file_path)) {
			try {
				const file = await specVfsService.readSpecFile(ctx.narratorId, file_path);
				const lines = file.content.split("\n");
				const start = Math.max(0, (offset ?? 1) - 1);
				const end = limit && limit !== -1 ? start + limit : lines.length;
				const slice = lines.slice(start, end);
				const numbered = formatNumberedLines(slice, start + 1);
				let tasks: unknown;
				if (file_path === "spec://tasks.json") {
					try {
						const parsed = JSON.parse(file.content);
						if (parsed && Array.isArray(parsed.tasks)) {
							tasks = parsed.tasks;
						}
					} catch {
						// ignore parse error
					}
				}
				return {
					output: numbered || "(empty file)",
					...(ctx.fromScript && { scriptValue: slice.join("\n") }),
					title: file.uri,
					metadata: {
						totalLines: lines.length,
						readLines: slice.length,
						readAll,
						specPath: file.path,
						readonly: file.readonly,
						builtin: file.builtin,
						tasks,
					},
				};
			} catch (err) {
				return {
					output: `Error reading ${file_path}: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
		}

		let backend: ExecutionBackend;
		let resolvedPath: string;
		try {
			ctx.signal.throwIfAborted();
			backend = getToolBackend(ctx, (args as { device?: string }).device);
			resolvedPath =
				ctx.executionTarget?.lexicalPath ??
				resolveBackendPath(backend, toolBaseCwd(backend, ctx.cwd), file_path);
		} catch (err) {
			return {
				output: `Error reading ${file_path}: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
		const canonicalPath = ctx.executionTarget?.canonicalPath;
		const ioPath = canonicalPath ?? resolvedPath;

		// Application authorization guard, not an OS sandbox: refuse platform secrets on
		// the NarraFork host in EVERY permission mode (bypassPermissions included). The
		// real resolved path is checked so a symlink into ~/.narrafork is caught too.
		if (backend.kind === "local" && isSecretPlatformPath(ioPath)) {
			return { output: SECRET_PATH_TOOL_REFUSAL, isError: true };
		}

		// ── Directory handling: list contents instead of erroring ──
		let initialStat: FileStat | null | undefined = ctx.executionStat;
		try {
			if (initialStat === undefined) {
				initialStat = await backend.statFile(ioPath);
			}
			if (initialStat?.isDirectory) {
				return await listDirectory(file_path, ioPath, backend);
			}
		} catch {
			// Path doesn't exist or can't be stat'd — fall through to normal read,
			// which will produce the appropriate error message.
		}

		const ext = extname(resolvedPath).toLowerCase();
		// ── Native audio/video: identical bounded, authorized IO on every device ──
		if (MEDIA_EXTENSIONS.has(ext)) {
			try {
				ctx.signal.throwIfAborted();
				if (!ctx.narratorId) {
					throw new Error(
						"A narratorId is required to persist native media for conversation replay.",
					);
				}
				const { bytes, truncated, totalSize } = await backend.readFileBytes(ioPath, {
					maxBytes: MAX_MEDIA_FILE_SIZE,
					expectedResolvedPath: canonicalPath,
					signal: ctx.signal,
				});
				ctx.signal.throwIfAborted();
				if (totalSize > MAX_MEDIA_FILE_SIZE || bytes.byteLength > MAX_MEDIA_FILE_SIZE) {
					throw new Error("Media file too large. Maximum supported size is 100 MiB.");
				}
				if (truncated || totalSize !== bytes.byteLength) {
					throw new Error(
						`Incomplete media read: truncated or missing bytes (${bytes.byteLength} of ${totalSize}). Native media requires the complete file.`,
					);
				}
				const filename = backend.paths.basename(resolvedPath);
				const mediaType = validateMediaBytes(bytes, filename);
				const type = mediaModality(mediaType);
				if (!type) throw new Error(`Unsupported media MIME type: ${mediaType}`);
				ctx.signal.throwIfAborted();
				const ref = await saveUploadedMedia(
					ctx.narratorId,
					new File([new Uint8Array(bytes)], filename, { type: mediaType }),
				);
				if (ctx.signal.aborted) {
					deleteUploadedMedia(ctx.narratorId, ref.mediaId);
					ctx.signal.throwIfAborted();
				}
				return {
					output: `[Native ${type}: ${file_path} (${(bytes.byteLength / 1024).toFixed(1)} KB, ${mediaType})]`,
					title: file_path,
					media: [{ type, mediaType, base64: Buffer.from(bytes).toString("base64"), filename }],
					mediaRefs: [mediaRefToContentBlock(ref, ctx.narratorId)],
					metadata: { isMedia: true, mediaType, filePath: resolvedPath, size: bytes.byteLength },
				};
			} catch (err) {
				return {
					output: `Error reading media ${file_path}: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
		}

		// ── Image file handling ──
		const imageFormat = IMAGE_EXTENSIONS[ext];
		if (imageFormat) {
			try {
				let size: number;
				let base64: string;
				let detectedMediaType: string | undefined;
				let dimensions: { width: number; height: number } | undefined;
				const MIME_TO_FORMAT: Record<string, string> = {
					"image/png": "png",
					"image/jpeg": "jpeg",
					"image/gif": "gif",
					"image/webp": "webp",
				};

				if (backend.kind === "local") {
					const file = Bun.file(ioPath);
					size = file.size;
					if (size > MAX_IMAGE_BYTES) {
						return {
							output: `Image file too large (${(size / 1024 / 1024).toFixed(1)} MB). Maximum supported size is ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`,
							isError: true,
						};
					}
					({ base64, detectedMediaType, dimensions } = await imageToBase64(ioPath));
				} else {
					// Remote image: fetch the bytes over the device RPC (capped at the
					// same limit) and base64-encode them here, so remote images work
					// transparently without the model transferring the file first.
					const { bytes, truncated, totalSize } = await backend.readFileBytes(ioPath, {
						maxBytes: MAX_IMAGE_BYTES,
						expectedResolvedPath: canonicalPath,
						signal: ctx.signal,
					});
					if (truncated) {
						return {
							output: `Image file too large (${(totalSize / 1024 / 1024).toFixed(1)} MB). Maximum supported size is ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`,
							isError: true,
						};
					}
					size = totalSize || bytes.byteLength;
					({ base64, detectedMediaType, dimensions } = imageBytesToBase64(bytes));
				}

				// Prefer the real format detected from file content magic bytes
				const actualFormat =
					(detectedMediaType && MIME_TO_FORMAT[detectedMediaType]) || imageFormat;
				const safeDimensions = sanitizeParsedDimensions(dimensions);
				return {
					output: `[Image: ${file_path} (${(size / 1024).toFixed(1)} KB, ${actualFormat})]`,
					title: file_path,
					images: [{ format: actualFormat, base64 }],
					metadata: {
						isImage: true,
						imageFormat: actualFormat,
						filePath: resolvedPath,
						sizeKB: Number.parseFloat((size / 1024).toFixed(1)),
						// Intrinsic pixel size: the frontend reserves an aspect-ratio box
						// from these instead of a fixed placeholder height. Sanitized first —
						// this tool reads arbitrary files, so the header's declared size is
						// attacker-controlled, and an absurd ratio (a PNG claiming
						// 4294967295x4294967295) would collapse the reserved box to ~1px
						// while looking like real data. Out-of-bounds sizes are dropped so
						// the frontend falls back to the placeholder height instead.
						...(safeDimensions
							? { width: safeDimensions.width, height: safeDimensions.height }
							: {}),
					},
				};
			} catch (err) {
				return {
					output: `Error reading image ${file_path}: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
		}

		// ── Text file handling ──
		try {
			// The directory check already stat'd this path; retry only if that call failed.
			const stat = initialStat !== undefined ? initialStat : await backend.statFile(ioPath);
			const fileSize = stat?.size ?? Bun.file(ioPath).size;
			// Large-file streaming reads from a local fs stream; only reachable for
			// the local backend. Remote backends use the bounded byte-read path.
			const canStream = backend.kind === "local";
			const shouldStream =
				canStream && ((readAll && !ctx.fromScript) || fileSize > FULL_READ_STREAM_THRESHOLD_BYTES);

			if (shouldStream) {
				const startLine = offset ?? 1;
				const largeFileAutoLimited =
					fileSize > FULL_READ_STREAM_THRESHOLD_BYTES && limit == null && !readAll;
				const effectiveLimit = readAll
					? undefined
					: (limit ?? (largeFileAutoLimited ? DEFAULT_LARGE_FILE_LINES : undefined));
				const streamResult = await readTextLinesStream(
					ioPath,
					startLine,
					ctx.fromScript ? (readAll ? undefined : limit) : effectiveLimit,
					ctx.fromScript ? SCRIPT_READ_MAX_CHARS : READ_ALL_MAX_CHARS,
					ctx.signal,
					ctx.fromScript ? Number.POSITIVE_INFINITY : MAX_LINE_CHARS,
				);
				if (ctx.fromScript) return scriptRead(file_path, streamResult);
				const numbered = formatNumberedLines(streamResult.lines, startLine, {
					truncateLines: false,
				});
				const suffix = buildStreamSuffix({
					readAll,
					largeFileAutoLimited,
					startLine,
					effectiveLimit,
					streamResult,
				});

				return {
					output: (numbered || "(no lines in requested range)") + suffix,
					title: file_path,
					truncated:
						readAll ||
						streamResult.cappedByChars ||
						streamResult.cappedByLines ||
						(fileSize > FULL_READ_STREAM_THRESHOLD_BYTES && limit == null),
					metadata: {
						readLines: streamResult.lines.length,
						readAll,
						startLine,
						fileSize,
						totalLines: streamResult.totalLinesKnown ? streamResult.scannedLines : undefined,
						totalLinesKnown: streamResult.totalLinesKnown,
					},
				};
			}

			// The non-streaming path is only taken for files within the streaming
			// threshold (local backend) or for remote reads; cap at the same
			// threshold so local behaviour matches the previous whole-file read.
			const start = Math.max(0, (offset ?? 1) - 1);
			const end = limit && !readAll ? start + limit : undefined;
			const scriptTooLarge = {
				output: `${file_path} is larger than 5 MB, the most a script can read from a device at once.`,
				isError: true,
			};
			const textRead =
				backend.readTextFile && backend.supportsFsReadText && !settings.agent.legacyEncoding
					? await backend.readTextFile(ioPath, {
							offsetLine: start + 1,
							...(end !== undefined ? { limit: end - start } : {}),
							maxBytes: FULL_READ_STREAM_THRESHOLD_BYTES,
							expectedResolvedPath: canonicalPath,
							signal: ctx.signal,
						})
					: undefined;
			let lines: string[];
			let totalLines: number;
			if (textRead && !textRead.encodingUnsupported) {
				// Trust the read, not the earlier size: the file may have grown in between.
				if (ctx.fromScript && textRead.truncated) return scriptTooLarge;
				lines = textRead.lines;
				totalLines = textRead.totalLines;
			} else {
				const { bytes, truncated } = await backend.readFileBytes(ioPath, {
					maxBytes: FULL_READ_STREAM_THRESHOLD_BYTES,
					expectedResolvedPath: canonicalPath,
					signal: ctx.signal,
				});
				// Trust the read, not the earlier size: the file may have grown in between.
				if (ctx.fromScript && truncated) return scriptTooLarge;
				const { text } = decodeFileBytes(bytes);
				const allLines = text.split("\n");
				totalLines = allLines.length;
				lines = allLines.slice(start, end);
			}
			const numbered = formatNumberedLines(lines, start + 1);

			return {
				output: numbered || "(empty file)",
				...(ctx.fromScript && { scriptValue: lines.join("\n") }),
				title: file_path,
				metadata: {
					totalLines,
					readLines: lines.length,
					readAll,
				},
			};
		} catch (err) {
			return {
				output: `Error reading ${file_path}: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	},
};

type StreamReadResult = {
	lines: string[];
	scannedLines: number;
	totalLinesKnown: boolean;
	cappedByChars: boolean;
	cappedByLines: boolean;
};

function truncateDisplayLine(line: string): string {
	if (line.length <= MAX_LINE_CHARS) return line;
	return `${line.slice(0, MAX_LINE_CHARS)}… [line truncated, ${line.length} chars total]`;
}

function formatNumberedLines(
	lines: string[],
	startLine: number,
	options: { truncateLines?: boolean } = {},
): string {
	const truncateLines = options.truncateLines ?? true;
	return lines
		.map(
			(line, i) =>
				`${String(startLine + i).padStart(6)}│${truncateLines ? truncateDisplayLine(line) : line}`,
		)
		.join("\n");
}

async function readTextLinesStream(
	filePath: string,
	startLine: number,
	limit: number | undefined,
	maxChars: number,
	signal: AbortSignal,
	maxLineChars = MAX_LINE_CHARS,
): Promise<StreamReadResult> {
	const stream = createReadStream(filePath, { encoding: "utf-8" });
	const lines: string[] = [];
	let scannedLines = 0;
	let chars = 0;
	let cappedByChars = false;
	let cappedByLines = false;
	let totalLinesKnown = true;
	let stopped = false;

	let currentLine = "";
	let currentLineChars = 0;
	let currentLineTruncated = false;

	const resetCurrentLine = () => {
		currentLine = "";
		currentLineChars = 0;
		currentLineTruncated = false;
	};

	const shouldCaptureCurrentLine = () => scannedLines + 1 >= startLine;
	const lineLimitReached = () =>
		limit != null && shouldCaptureCurrentLine() && lines.length >= limit;

	const appendLineSegment = (segment: string) => {
		if (lineLimitReached()) {
			cappedByLines = true;
			totalLinesKnown = false;
			stopped = true;
			return;
		}

		currentLineChars += segment.length;
		if (!shouldCaptureCurrentLine()) return;
		if (currentLine.length >= maxLineChars) {
			if (segment.length > 0) currentLineTruncated = true;
			return;
		}

		const remaining = maxLineChars - currentLine.length;
		const captured = segment.slice(0, remaining);
		currentLine += captured;
		if (captured.length < segment.length) currentLineTruncated = true;
	};

	const finalizeCurrentLine = () => {
		if (stopped) return;
		if (lineLimitReached()) {
			cappedByLines = true;
			totalLinesKnown = false;
			stopped = true;
			resetCurrentLine();
			return;
		}

		scannedLines++;
		if (scannedLines < startLine) {
			resetCurrentLine();
			return;
		}

		let displayLine = currentLine;
		let physicalChars = currentLineChars;
		if (displayLine.endsWith("\r")) {
			displayLine = displayLine.slice(0, -1);
			physicalChars = Math.max(0, physicalChars - 1);
		}
		if (currentLineTruncated || physicalChars > displayLine.length) {
			displayLine = `${displayLine}… [line truncated, ${physicalChars} chars total]`;
		}

		const projectedChars = chars + displayLine.length + 16;
		if (projectedChars > maxChars) {
			cappedByChars = true;
			totalLinesKnown = false;
			stopped = true;
			resetCurrentLine();
			return;
		}

		lines.push(displayLine);
		chars = projectedChars;
		resetCurrentLine();
	};

	const onAbort = () => {
		stream.destroy(new Error("Read aborted"));
	};
	signal.addEventListener("abort", onAbort, { once: true });

	try {
		for await (const chunk of stream) {
			if (signal.aborted) throw new Error("Read aborted");
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
			let start = 0;
			while (start < text.length) {
				const newlineIndex = text.indexOf("\n", start);
				const end = newlineIndex === -1 ? text.length : newlineIndex;
				appendLineSegment(text.slice(start, end));
				if (stopped) break;
				if (newlineIndex === -1) break;
				finalizeCurrentLine();
				if (stopped) break;
				start = newlineIndex + 1;
			}
			if (stopped) break;
		}

		if (!stopped && currentLineChars > 0) {
			finalizeCurrentLine();
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
		stream.destroy();
	}

	return { lines, scannedLines, totalLinesKnown, cappedByChars, cappedByLines };
}

/** A part of a file too large to read whole, for a script. */
function scriptRead(path: string, read: StreamReadResult): ToolResult {
	if (read.cappedByChars)
		return {
			output: `${path} is too large to read at once (over ${SCRIPT_READ_MAX_CHARS} characters). Read it in parts with offset and limit.`,
			isError: true,
		};
	return {
		output: `(${read.lines.length} lines for the script)`,
		title: path,
		scriptValue: read.lines.join("\n"),
		metadata: { readLines: read.lines.length },
	};
}

function buildStreamSuffix(options: {
	readAll: boolean;
	largeFileAutoLimited: boolean;
	startLine: number;
	effectiveLimit: number | undefined;
	streamResult: StreamReadResult;
}): string {
	const suffix: string[] = [];
	const { readAll, largeFileAutoLimited, startLine, effectiveLimit, streamResult } = options;

	if (streamResult.cappedByChars) {
		suffix.push(
			`output capped at ${READ_ALL_MAX_CHARS} chars. Use offset/limit to read a smaller range.`,
		);
	}
	if (streamResult.cappedByLines && effectiveLimit != null) {
		const nextOffset = startLine + streamResult.lines.length;
		suffix.push(`output limited to ${effectiveLimit} lines. Continue with offset=${nextOffset}.`);
	}
	if (largeFileAutoLimited && !readAll && effectiveLimit != null) {
		suffix.push(
			`large file detected; streamed only the first ${effectiveLimit} lines. Use offset/limit for more.`,
		);
	}
	if (readAll && !streamResult.totalLinesKnown) {
		suffix.push("read-all mode stops after the safe output cap instead of loading the whole file.");
	}

	return suffix.length > 0 ? `\n\n...${suffix.join(" ")}` : "";
}

// ── Directory listing helper ──

const MAX_DIR_ENTRIES = 500;

async function listDirectory(
	displayPath: string,
	resolvedPath: string,
	backend: ExecutionBackend,
): Promise<ToolResult> {
	const entries = await backend.listDir(resolvedPath);

	// Sort: directories first, then files, alphabetical within each group
	const sorted = entries.toSorted((a, b) => {
		const aDir = a.isDirectory ? 0 : 1;
		const bDir = b.isDirectory ? 0 : 1;
		if (aDir !== bDir) return aDir - bDir;
		return a.name.localeCompare(b.name);
	});

	const truncated = sorted.length > MAX_DIR_ENTRIES;
	const visible = truncated ? sorted.slice(0, MAX_DIR_ENTRIES) : sorted;

	const lines = visible.map((e) => `  ${e.name}${e.isDirectory ? "/" : ""}`);
	const header = `Directory listing for ${displayPath}\n`;
	const footer = `\n(${entries.length} entries${truncated ? `, showing first ${MAX_DIR_ENTRIES}` : ""})`;

	return {
		output: header + lines.join("\n") + footer,
		title: displayPath,
		scriptValue: sorted.map((e) => `${e.name}${e.isDirectory ? "/" : ""}`),
	};
}
