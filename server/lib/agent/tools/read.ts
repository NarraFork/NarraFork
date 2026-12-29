import { isUtf8 } from "node:buffer";
import { extname } from "node:path";
import {
	MAX_MEDIA_FILE_SIZE,
	mediaModality,
	mediaRefToContentBlock,
} from "@shared/media-attachments";
import { z } from "zod/v4";
import { specVfsService } from "../../../services/spec-vfs-service";
import { encodeBase64 } from "../../base64";
import { isSecretPlatformPath, SECRET_PATH_TOOL_REFUSAL } from "../../fs-secret-paths";
import { deleteUploadedMedia, saveUploadedMedia, validateMediaBytes } from "../../media-uploads";
import { settings } from "../../settings";
import { toolSpecPathError } from "../../spec-uri";
import { imageBytesToBase64, imageToBase64, sanitizeParsedDimensions } from "../../uploads";
import type { ExecutionBackend, FileStat, ReadLinesOptions } from "../execution/backend";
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

/** Files up to this size are read as asked; larger ones only through a capped window. */
const WHOLE_READ_MAX_BYTES = 5 * 1024 * 1024;

/** Bytes fetched for a capped window: READ_ALL_MAX_CHARS of text in any script, with room for long lines. */
const WINDOW_READ_MAX_BYTES = 1024 * 1024;

/** Default number of lines shown when a large file is read without offset/limit. */
const DEFAULT_LARGE_FILE_LINES = 2000;

/** Long physical lines can otherwise dominate memory and UI rendering. */
const MAX_LINE_CHARS = 2000;

/** Bytes that hold more than MAX_LINE_CHARS characters: what is worth fetching of one line. */
const MAX_LINE_BYTES = 4 * MAX_LINE_CHARS;

/** What one read hands to a script: whole lines, and an error rather than a cut file. */
const SCRIPT_READ_MAX_CHARS = 2_000_000;

/** Bytes that can hold SCRIPT_READ_MAX_CHARS: UTF-8 needs at most 3 per UTF-16 unit. */
const SCRIPT_READ_MAX_BYTES = 3 * SCRIPT_READ_MAX_CHARS;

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
		const offset = normalizeNumber((args as { offset?: unknown }).offset, {
			min: 1,
			max: Number.MAX_SAFE_INTEGER,
		});
		// -1 is the "read all" sentinel; any other value <= 0 means "no limit".
		const normalizedLimit = normalizeNumber((args as { limit?: unknown }).limit, {
			sentinel: -1,
			max: Number.MAX_SAFE_INTEGER,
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
				const shown = displayLines({ lines: slice, truncated: false }, start + 1);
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
					output: numberedOutput(shown, start + 1) ?? "(empty file)",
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
					media: [{ type, mediaType, base64: encodeBase64(bytes), filename }],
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
			// A missing file has no size; the read below reports it.
			const fileSize = stat?.size ?? 0;
			const startLine = offset ?? 1;
			const maxLines = readAll ? undefined : limit;
			const largeFile = fileSize > WHOLE_READ_MAX_BYTES;
			const range = {
				startLine,
				maxLines,
				...(!ctx.fromScript && { maxLineBytes: MAX_LINE_BYTES }),
				expectedResolvedPath: canonicalPath,
				signal: ctx.signal,
			};

			if (ctx.fromScript) {
				const read = largeFile
					? await readDecodedLines(backend, ioPath, { ...range, maxBytes: SCRIPT_READ_MAX_BYTES })
					: await readSmallFile(backend, ioPath, range);
				if (largeFile || read.truncated) return scriptRead(file_path, read);
				return {
					output:
						numberedOutput(displayLines(read, startLine), startLine) ??
						pastEndMessage(read.totalLines),
					scriptValue: read.lines.join("\n"),
					title: file_path,
					metadata: { totalLines: read.totalLines, readLines: read.lines.length, readAll },
				};
			}

			const autoLimited = largeFile && limit == null;
			const read = largeFile
				? await readDecodedLines(backend, ioPath, {
						...range,
						maxLines: maxLines ?? (autoLimited ? DEFAULT_LARGE_FILE_LINES : undefined),
						maxBytes: WINDOW_READ_MAX_BYTES,
					})
				: await readSmallFile(backend, ioPath, range);
			// A small file is shown as asked, unless all of it was asked for or the read came
			// back short (a device with a lower RPC limit, or a file that grew since its stat).
			if (!largeFile && !readAll && !read.truncated)
				return {
					output:
						numberedOutput(displayLines(read, startLine), startLine) ??
						pastEndMessage(read.totalLines),
					title: file_path,
					metadata: { totalLines: read.totalLines, readLines: read.lines.length, readAll },
				};

			const window = capWindow(read, startLine);
			return {
				output:
					(numberedOutput(window.lines, startLine) ?? pastEndMessage(window.totalLines)) +
					windowSuffix({ window, startLine, readAll, autoLimited }),
				title: file_path,
				truncated: readAll || autoLimited || window.endedBy !== undefined,
				metadata: {
					readLines: window.lines.length,
					readAll,
					startLine,
					fileSize,
					totalLines: window.totalLines,
					totalLinesKnown: window.totalLines !== undefined,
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

interface DecodedLines {
	lines: string[];
	/** Lines in the file, when the scan reached its end. */
	totalLines?: number;
	/** The byte limit ended the range; the last line may be incomplete. */
	truncated: boolean;
	/** Lines the backend shortened, by line number, with their whole length in bytes. */
	cutLines?: { line: number; bytes: number }[];
}

type LineReadOptions = Omit<ReadLinesOptions, "maxBytes">;

async function readDecodedLines(
	backend: ExecutionBackend,
	path: string,
	opts: ReadLinesOptions,
): Promise<DecodedLines> {
	const { bytes, lineCount, totalLines, truncated, cutLines } = await backend.readLines(path, opts);
	const text =
		settings.agent.legacyEncoding && !isUtf8(bytes)
			? decodeFileBytes(bytes).text
			: // Only a byte order mark that starts the file is not text.
				new TextDecoder("utf-8", { ignoreBOM: opts.startLine !== 1 }).decode(bytes);
	return { lines: lineCount === 0 ? [] : text.split("\n"), totalLines, truncated, cutLines };
}

/** Lines of a file small enough to hold whole. */
async function readSmallFile(
	backend: ExecutionBackend,
	path: string,
	opts: LineReadOptions,
): Promise<DecodedLines> {
	if (!settings.agent.legacyEncoding)
		return readDecodedLines(backend, path, { ...opts, maxBytes: WHOLE_READ_MAX_BYTES });
	// Charset detection needs the whole file, and UTF-16 newlines are not single bytes.
	const { bytes, truncated } = await backend.readFileBytes(path, {
		maxBytes: WHOLE_READ_MAX_BYTES,
		expectedResolvedPath: opts.expectedResolvedPath,
		signal: opts.signal,
	});
	const all = decodeFileBytes(bytes).text.split("\n");
	const start = opts.startLine - 1;
	const end = opts.maxLines === undefined ? undefined : start + opts.maxLines;
	const lines = all.slice(start, end);
	const reachesEnd = start + lines.length >= all.length;
	return { lines, totalLines: all.length, truncated: truncated && reachesEnd };
}

interface LineWindow {
	lines: string[];
	totalLines?: number;
	/** What ended the window before the end of the file. */
	endedBy?: "size" | "lines";
}

/** Stop at READ_ALL_MAX_CHARS, for a file too large to show whole. */
function capWindow(read: DecodedLines, startLine: number): LineWindow {
	// Re-read an incomplete line whole with the next window, unless it is the only one.
	const source = displayLines(read, startLine, "\r");
	if (read.truncated && source.length > 1) source.pop();
	// The empty line after a final newline is not worth a line of output.
	const atEnd = !read.truncated && startLine + source.length - 1 === read.totalLines;
	const finalNewline = atEnd && source.at(-1) === "";
	if (finalNewline) source.pop();
	const totalLines =
		read.totalLines !== undefined && finalNewline ? read.totalLines - 1 : read.totalLines;

	const lines: string[] = [];
	let chars = 0;
	for (const line of source) {
		chars += line.length + 16;
		if (chars > READ_ALL_MAX_CHARS) return { lines, totalLines, endedBy: "size" };
		lines.push(line);
	}
	if (read.truncated) return { lines, totalLines, endedBy: "size" };
	return { lines, totalLines, endedBy: atEnd || source.length === 0 ? undefined : "lines" };
}

function pastEndMessage(totalLines: number | undefined): string {
	if (totalLines === 0) return "(empty file)";
	return `(no lines in requested range${totalLines === undefined ? "" : `: the file ends at line ${totalLines}`})`;
}

/** Long lines shortened for display, optionally without a trailing `strip` character. */
function displayLines(read: DecodedLines, startLine: number, strip?: string): string[] {
	const wholeBytes = new Map(read.cutLines?.map(({ line, bytes }) => [line, bytes]));
	const incomplete = read.truncated ? read.lines.length - 1 : undefined;
	return read.lines.map((raw, i) => {
		if (i === incomplete) return truncateLine(raw, `more than ${raw.length} chars`);
		const bytes = wholeBytes.get(startLine + i);
		if (bytes !== undefined) return truncateLine(raw, `${bytes} bytes total`);
		const line = strip && raw.endsWith(strip) ? raw.slice(0, -strip.length) : raw;
		return line.length > MAX_LINE_CHARS ? truncateLine(line, `${line.length} chars total`) : line;
	});
}

function truncateLine(line: string, total: string): string {
	return `${line.slice(0, MAX_LINE_CHARS)}… [line truncated, ${total}]`;
}

/** The lines with their numbers; undefined when there are none. */
function numberedOutput(lines: string[], startLine: number): string | undefined {
	if (lines.length === 0) return undefined;
	return lines.map((line, i) => `${String(startLine + i).padStart(6)}│${line}`).join("\n");
}

/** Part of a file too large to read whole, for a script: complete, or an error. */
function scriptRead(path: string, read: DecodedLines): ToolResult {
	const scriptValue = read.lines.join("\n");
	if (read.truncated || scriptValue.length > SCRIPT_READ_MAX_CHARS)
		return {
			output: `${path} is too large to read at once (over ${SCRIPT_READ_MAX_CHARS} characters). Read it in parts with offset and limit.`,
			isError: true,
		};
	return {
		output: `(${read.lines.length} lines for the script)`,
		title: path,
		scriptValue,
		metadata: { readLines: read.lines.length },
	};
}

function windowSuffix(options: {
	window: LineWindow;
	startLine: number;
	readAll: boolean;
	autoLimited: boolean;
}): string {
	const { window, startLine, readAll, autoLimited } = options;
	if (!window.endedBy) return "";
	const shown = window.lines.length;
	const next = `Continue with offset=${startLine + shown}.`;
	const suffix =
		window.endedBy === "size"
			? [
					`output capped at ${READ_ALL_MAX_CHARS} chars. Use offset/limit to read a smaller range.`,
					next,
				]
			: [`output limited to ${shown} lines. ${next}`];
	if (autoLimited && window.endedBy === "lines")
		suffix.push(`large file detected; showing only ${shown} lines. Use offset/limit for more.`);
	if (readAll)
		suffix.push("read-all mode stops after the safe output cap instead of loading the whole file.");
	return `\n\n...${suffix.join(" ")}`;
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
