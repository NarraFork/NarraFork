import {
	accessSync,
	chmodSync,
	constants,
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { AppError, ValidationError } from "./errors";
import { generateShortId } from "./id";
import { logger } from "./logger";
import { getNarraforkPath } from "./narrafork-home";

let uploadsDirTestOverride: string | null = null;

export function isWithinDir(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Tests only: override the uploads root for this process. */
export function setUploadsDirForTests(dir?: string | null): void {
	uploadsDirTestOverride = dir ? resolve(dir) : null;
}

/**
 * The uploads root.
 *
 * Resolved per call, not captured at module load. `getNarraforkPath` reads
 * `NARRAFORK_HOME` lazily on purpose — "so test preloads and embedded runtimes can set the
 * override before application modules are imported" — and freezing its answer in a
 * module-level constant defeated exactly that, because the constant is evaluated whenever
 * this module happens to be imported first.
 *
 * The visible symptom was a test that failed only in combination: a suite that sets
 * `NARRAFORK_HOME` at module scope changes what the default SHOULD be, but a module already
 * imported by an earlier suite had baked in the previous value. Resolving here makes the
 * default a function of the environment at the moment it is read, which is what every other
 * consumer of `getNarraforkPath` already assumes.
 *
 * Cost is a `resolve()` per call; callers that touch the filesystem afterwards dwarf it.
 */
export function getUploadsDir(): string {
	return uploadsDirTestOverride ?? getNarraforkPath("uploads");
}

function getAvatarsDir(): string {
	return resolve(getUploadsDir(), "avatars");
}

export function contentJsonHasImageBlocks(contentJson: unknown): boolean {
	if (!Array.isArray(contentJson)) return false;
	return contentJson.some((block) => {
		if (!block || typeof block !== "object") return false;
		const candidate = block as { type?: unknown; imageId?: unknown };
		return candidate.type === "image" && typeof candidate.imageId === "string";
	});
}

export const MIME_TO_EXT: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

export const MAX_IMAGE_SIZE = 20 * 1024 * 1024; // 20MB — images are loaded into memory for processing
const MAX_AVATAR_SIZE = 2 * 1024 * 1024; // 2MB
/** Only this prefix is inspected, keeping JPEG marker scans and metadata reads bounded. */
export const MAX_IMAGE_HEADER_SIZE = 256 * 1024;
export const MAX_IMAGE_DIMENSION = 32_768;
export const MAX_IMAGE_PIXELS = 100_000_000;
/**
 * Hard cap on how many JPEG markers / WebP chunks the header parsers will walk
 * before giving up. A malicious file can pack the 256 KiB header prefix with
 * thousands of tiny segments; bounding the loop keeps parsing O(bounded) on the
 * main thread. Normal images use only a handful of segments, so exceeding this
 * count means the input is pathological and is treated as unparseable.
 */
export const MAX_IMAGE_SEGMENT_SCANS = 4096;

export interface ImageRef {
	imageId: string;
	filename: string;
	mediaType: string;
	size?: number;
	sourceMimeType?: string;
	width?: number;
	height?: number;
	/** Original narrator that owns the uploaded image file. */
	uploadNarratorId?: string;
}

export interface ImageDimensions {
	width: number;
	height: number;
}

/**
 * The canonical persisted user-message image block. `width`/`height` carry the
 * intrinsic pixel size parsed at upload time, so the frontend measure layer can
 * reserve an aspect-ratio-fitted box as pure arithmetic (no DOM measurement).
 */
export type PersistedUserImageBlock = {
	type: "image";
	imageId: string;
	filename: string;
	mediaType: string;
	size?: number;
	sourceMimeType?: string;
	width?: number;
	height?: number;
	uploadNarratorId?: string;
};

/**
 * Type guard for a usable pixel count (positive finite number). Exported for
 * call sites that rebuild an ImageRef from an untrusted persisted block.
 */
export function validImageDimension(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Convert an uploads ImageRef into the canonical persisted user-message block. */
export function imageRefToContentBlock(
	image: ImageRef,
	fallbackUploadNarratorId?: string | null,
): PersistedUserImageBlock {
	const uploadNarratorId = image.uploadNarratorId ?? fallbackUploadNarratorId;
	const dimensions =
		validImageDimension(image.width) && validImageDimension(image.height)
			? { width: image.width, height: image.height }
			: {};
	return {
		type: "image",
		imageId: image.imageId,
		filename: image.filename,
		mediaType: image.mediaType,
		...(image.size !== undefined ? { size: image.size } : {}),
		...(image.sourceMimeType !== undefined ? { sourceMimeType: image.sourceMimeType } : {}),
		...dimensions,
		...(uploadNarratorId ? { uploadNarratorId } : {}),
	};
}

function readUint24LE(buf: Buffer, offset: number): number | undefined {
	if (offset < 0 || offset + 3 > buf.length) return undefined;
	return buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16);
}

function parsePngDimensions(buf: Buffer): ImageDimensions | undefined {
	if (
		buf.length < 24 ||
		buf[0] !== 0x89 ||
		buf[1] !== 0x50 ||
		buf[2] !== 0x4e ||
		buf[3] !== 0x47 ||
		buf[4] !== 0x0d ||
		buf[5] !== 0x0a ||
		buf[6] !== 0x1a ||
		buf[7] !== 0x0a ||
		buf.toString("ascii", 12, 16) !== "IHDR"
	) {
		return undefined;
	}
	return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function parseGifDimensions(buf: Buffer): ImageDimensions | undefined {
	if (buf.length < 10) return undefined;
	const signature = buf.toString("ascii", 0, 6);
	if (signature !== "GIF87a" && signature !== "GIF89a") return undefined;
	return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function parseWebpDimensions(buf: Buffer): ImageDimensions | undefined {
	if (
		buf.length < 20 ||
		buf.toString("ascii", 0, 4) !== "RIFF" ||
		buf.toString("ascii", 8, 12) !== "WEBP"
	) {
		return undefined;
	}

	let offset = 12;
	let scans = 0;
	while (offset + 8 <= buf.length) {
		if (++scans > MAX_IMAGE_SEGMENT_SCANS) return undefined;
		const chunkType = buf.toString("ascii", offset, offset + 4);
		const chunkSize = buf.readUInt32LE(offset + 4);
		const dataOffset = offset + 8;
		const availableSize = Math.min(chunkSize, buf.length - dataOffset);

		if (chunkType === "VP8X" && availableSize >= 10) {
			const width = readUint24LE(buf, dataOffset + 4);
			const height = readUint24LE(buf, dataOffset + 7);
			if (width !== undefined && height !== undefined) {
				return { width: width + 1, height: height + 1 };
			}
		}
		if (
			chunkType === "VP8 " &&
			availableSize >= 10 &&
			buf[dataOffset + 3] === 0x9d &&
			buf[dataOffset + 4] === 0x01 &&
			buf[dataOffset + 5] === 0x2a
		) {
			return {
				width: buf.readUInt16LE(dataOffset + 6) & 0x3fff,
				height: buf.readUInt16LE(dataOffset + 8) & 0x3fff,
			};
		}
		if (chunkType === "VP8L" && availableSize >= 5 && buf[dataOffset] === 0x2f) {
			const b1 = buf[dataOffset + 1];
			const b2 = buf[dataOffset + 2];
			const b3 = buf[dataOffset + 3];
			const b4 = buf[dataOffset + 4];
			return {
				width: 1 + b1 + ((b2 & 0x3f) << 8),
				height: 1 + (b2 >> 6) + (b3 << 2) + ((b4 & 0x0f) << 10),
			};
		}

		const nextOffset = dataOffset + chunkSize + (chunkSize & 1);
		if (nextOffset <= offset || nextOffset > buf.length) break;
		offset = nextOffset;
	}
	return undefined;
}

function parseExifOrientation(
	buf: Buffer,
	dataOffset: number,
	dataLength: number,
): number | undefined {
	const dataEnd = dataOffset + dataLength;
	if (
		dataLength < 14 ||
		dataEnd > buf.length ||
		buf.toString("ascii", dataOffset, dataOffset + 6) !== "Exif\0\0"
	) {
		return undefined;
	}

	const tiffOffset = dataOffset + 6;
	const byteOrder = buf.toString("ascii", tiffOffset, tiffOffset + 2);
	const littleEndian = byteOrder === "II";
	if (!littleEndian && byteOrder !== "MM") return undefined;

	const read16 = (offset: number): number | undefined => {
		if (offset < tiffOffset || offset + 2 > dataEnd) return undefined;
		return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
	};
	const read32 = (offset: number): number | undefined => {
		if (offset < tiffOffset || offset + 4 > dataEnd) return undefined;
		return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
	};

	if (read16(tiffOffset + 2) !== 42) return undefined;
	const ifdRelativeOffset = read32(tiffOffset + 4);
	if (ifdRelativeOffset === undefined) return undefined;
	const ifdOffset = tiffOffset + ifdRelativeOffset;
	const entryCount = read16(ifdOffset);
	if (entryCount === undefined) return undefined;

	const maxEntries = Math.min(entryCount, Math.floor((dataEnd - (ifdOffset + 2)) / 12));
	for (let i = 0; i < maxEntries; i++) {
		const entryOffset = ifdOffset + 2 + i * 12;
		if (read16(entryOffset) !== 0x0112) continue;
		if (read16(entryOffset + 2) !== 3 || read32(entryOffset + 4) !== 1) return undefined;
		const orientation = read16(entryOffset + 8);
		return orientation !== undefined && orientation >= 1 && orientation <= 8
			? orientation
			: undefined;
	}
	return undefined;
}

function isJpegStartOfFrame(marker: number): boolean {
	return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function parseJpegDimensions(buf: Buffer): ImageDimensions | undefined {
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;

	let offset = 2;
	let scans = 0;
	let orientation: number | undefined;
	let dimensions: ImageDimensions | undefined;
	while (offset < buf.length) {
		if (++scans > MAX_IMAGE_SEGMENT_SCANS) return undefined;
		while (offset < buf.length && buf[offset] !== 0xff) offset++;
		while (offset < buf.length && buf[offset] === 0xff) offset++;
		if (offset >= buf.length) break;

		const marker = buf[offset++];
		if (marker === 0xd9 || marker === 0xda) break;
		if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
		if (offset + 2 > buf.length) break;

		const segmentLength = buf.readUInt16BE(offset);
		if (segmentLength < 2 || offset + segmentLength > buf.length) break;
		const dataOffset = offset + 2;
		const dataLength = segmentLength - 2;

		if (marker === 0xe1 && orientation === undefined) {
			orientation = parseExifOrientation(buf, dataOffset, dataLength);
		}
		if (isJpegStartOfFrame(marker) && dataLength >= 6) {
			dimensions = {
				width: buf.readUInt16BE(dataOffset + 3),
				height: buf.readUInt16BE(dataOffset + 1),
			};
		}
		offset += segmentLength;
	}

	if (!dimensions) return undefined;
	if (orientation !== undefined && orientation >= 5) {
		return { width: dimensions.height, height: dimensions.width };
	}
	return dimensions;
}

/**
 * A Buffer view over the bounded header prefix of an image, without copying the
 * (up to 20 MiB) payload. `Buffer.from(uint8array)` copies the whole array, so
 * we build a view over the underlying ArrayBuffer instead — parsing only ever
 * touches this bounded prefix on the main thread.
 */
function imageHeaderView(bytes: Uint8Array): Buffer {
	const headerLen = Math.min(bytes.length, MAX_IMAGE_HEADER_SIZE);
	return Buffer.isBuffer(bytes)
		? bytes.subarray(0, headerLen)
		: Buffer.from(bytes.buffer, bytes.byteOffset, headerLen);
}

/** Parse dimensions from a bounded PNG/JPEG/GIF/WebP byte prefix. */
export function parseImageDimensions(bytes: Uint8Array): ImageDimensions | undefined {
	const buf = imageHeaderView(bytes);
	return (
		parsePngDimensions(buf) ??
		parseJpegDimensions(buf) ??
		parseGifDimensions(buf) ??
		parseWebpDimensions(buf)
	);
}

/**
 * Whether parsed dimensions are plausible enough to hand to a layout consumer.
 *
 * The bound matters because the numbers come from the file's own header: a PNG
 * IHDR can declare 4294967295x4294967295 and the parser will read it faithfully.
 * The frontend's `readImageIntrinsicSize` only checks for a positive finite
 * number, so an absurd aspect ratio survives into `fitImageBox`, whose division
 * then collapses the reserved box to ~1px — a layout that pretends to know the
 * image's shape while being wrong.
 */
function areImageDimensionsPlausible(dimensions: ImageDimensions): boolean {
	const { width, height } = dimensions;
	return (
		Number.isSafeInteger(width) &&
		Number.isSafeInteger(height) &&
		width > 0 &&
		height > 0 &&
		width <= MAX_IMAGE_DIMENSION &&
		height <= MAX_IMAGE_DIMENSION &&
		width * height <= MAX_IMAGE_PIXELS
	);
}

/**
 * Drop dimensions that fail the safety bounds instead of throwing.
 *
 * For the *upload* path a rejection is correct: the user is storing a file we
 * refuse to serve. But the Read and share-file tools parse arbitrary files
 * already on disk, where the header is fully attacker-controlled and the only
 * thing at stake is a layout hint. There the honest answer is "no trustworthy
 * intrinsic size", which callers already handle by falling back to a fixed
 * placeholder height — so this returns undefined rather than failing the whole
 * read or share.
 */
export function sanitizeParsedDimensions(
	dimensions: ImageDimensions | undefined,
): ImageDimensions | undefined {
	if (!dimensions) return undefined;
	return areImageDimensionsPlausible(dimensions) ? dimensions : undefined;
}

function validateImageDimensions(dimensions: ImageDimensions | undefined): void {
	if (!dimensions) return;
	if (!areImageDimensionsPlausible(dimensions)) {
		const { width, height } = dimensions;
		throw new ValidationError(
			`Image dimensions too large: ${width}x${height}. Max side: ${MAX_IMAGE_DIMENSION}px; max pixels: ${MAX_IMAGE_PIXELS}.`,
		);
	}
}

// Check the byte budget before reading; processImageUpload validates the actual image format.
export function validateUploadedImage(file: File): void {
	if (file.size > MAX_IMAGE_SIZE) {
		throw new ValidationError(
			`Image too large: ${(file.size / 1024 / 1024).toFixed(1)}MB. Max: 20MB`,
		);
	}
}

export interface ProcessedImageUpload {
	/** The image payload, read from the File exactly once and reused for the write. */
	bytes: Uint8Array;
	dimensions: ImageDimensions;
	/** Real media type sniffed from the content magic bytes. */
	detectedMediaType: string;
}

/**
 * Read an uploaded image's bytes exactly once and derive everything needed to
 * persist it: the content-sniffed media type and the pixel dimensions. The
 * returned {@link ProcessedImageUpload.bytes} are reused for the write to disk,
 * so the (up to 20 MiB) payload is never read from the File twice — only a
 * bounded header prefix is ever scanned on the main thread.
 *
 * Reject unsupported signatures and unparseable dimensions. The detected format is
 * authoritative: client declarations and multipart MIME inference may be inaccurate.
 * Callers must validate the byte budget *before* calling this.
 */
export async function processImageUpload(file: File): Promise<ProcessedImageUpload> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	const detectedMediaType = detectImageMime(imageHeaderView(bytes));
	if (!detectedMediaType) {
		throw new ValidationError(
			"Unrecognized image content: file does not match a supported PNG, JPEG, GIF, or WebP signature.",
		);
	}
	const dimensions = parseImageDimensions(bytes);
	if (!dimensions) {
		throw new ValidationError("Unable to parse image dimensions from file content.");
	}
	validateImageDimensions(dimensions);
	return { bytes, dimensions, detectedMediaType };
}

/**
 * Upload directories hold user images, so only the owner needs access. Repairs
 * restore that, and never widen a directory to group- or world-readable.
 */
const UPLOAD_DIR_MODE = 0o700;

/**
 * Make sure this process can write into an upload directory, repairing it if possible.
 *
 * A directory left with a mode the server cannot write (a stale run, a bad umask)
 * would otherwise fail every upload forever. chmod only requires ownership, so
 * restoring the mode fixes the case this process owns; a directory owned by another
 * user cannot be repaired here.
 *
 * That unrepairable case is a server misconfiguration, not a bad request, so it
 * surfaces as a 500-class AppError. Reporting 400 would tell the client its request
 * was wrong and hide a real operator problem from error-rate monitoring.
 */
export function ensureUploadDirWritable(dir: string): void {
	try {
		accessSync(dir, constants.W_OK);
		return;
	} catch {
		// Fall through to the repair attempt below.
	}
	try {
		chmodSync(dir, UPLOAD_DIR_MODE);
		logger.warn("Fixed upload directory permissions", { dir });
	} catch (chmodErr) {
		logger.error("Upload directory not writable and cannot fix permissions", {
			dir,
			error: String(chmodErr),
		});
		throw new AppError(
			"Image upload failed: storage directory is not writable. Please check server file permissions.",
			500,
			"UPLOAD_STORAGE_NOT_WRITABLE",
		);
	}
}

/**
 * Translate a permission-denied write into an actionable server error; pass anything
 * else through unchanged.
 *
 * Matches on `error.code`, the field Node guarantees for syscall failures. Matching
 * on the message text would break on a localized or reworded message, and would also
 * match a file whose *contents* merely mention EACCES.
 */
export function toUploadPermissionError(error: unknown, filePath: string): unknown {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	if (code !== "EACCES" && code !== "EPERM") return error;
	logger.error("Image write permission denied", { filePath, error: String(error) });
	return new AppError(
		"Image upload failed: permission denied. Please check server file permissions.",
		500,
		"UPLOAD_PERMISSION_DENIED",
	);
}

export async function saveUploadedImage(narratorId: string, file: File): Promise<ImageRef> {
	validateUploadedImage(file);
	const { bytes, dimensions, detectedMediaType } = await processImageUpload(file);

	const imageId = generateShortId();
	const ext = MIME_TO_EXT[detectedMediaType] ?? (extname(file.name) || ".bin");
	const uploadsDir = getUploadsDir();
	const dir = resolve(uploadsDir, narratorId);
	if (!isWithinDir(uploadsDir, dir)) {
		throw new ValidationError("Invalid narrator ID");
	}
	mkdirSync(dir, { recursive: true });
	ensureUploadDirWritable(dir);

	// Self-heal: if the directory was created by another user (e.g. root),
	// attempt to fix permissions so the current process can write into it.
	try {
		accessSync(dir, constants.W_OK);
	} catch {
		try {
			chmodSync(dir, 0o755);
			logger.warn("Fixed upload directory permissions", { dir });
		} catch (chmodErr) {
			logger.error("Upload directory not writable and cannot fix permissions", {
				dir,
				error: String(chmodErr),
			});
			throw new ValidationError(
				"Image upload failed: storage directory is not writable. Please check server file permissions.",
			);
		}
	}

	const filePath = resolve(dir, `${imageId}${ext}`);
	try {
		await Bun.write(filePath, bytes);
	} catch (error) {
		rmSync(filePath, { force: true });
		throw toUploadPermissionError(error, filePath);
	}

	logger.info("Image uploaded", { narratorId, imageId, size: file.size });

	return {
		imageId,
		filename: file.name,
		mediaType: detectedMediaType,
		uploadNarratorId: narratorId,
		...dimensions,
	};
}

const IMAGE_FILE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp"];

function validUploadIdentifier(id: string): boolean {
	return /^[A-Za-z0-9_-]{1,100}$/.test(id);
}

export function getImagePath(narratorId: string, imageId: string): string | null {
	if (!validUploadIdentifier(narratorId) || !validUploadIdentifier(imageId)) return null;
	const uploadsDir = getUploadsDir();
	const dir = resolve(uploadsDir, narratorId);
	if (!isWithinDir(uploadsDir, dir)) return null; // prevent path traversal
	if (!existsSync(dir)) return null;

	// A fixed number of exact candidates avoids an unbounded directory scan.
	const match = IMAGE_FILE_EXTENSIONS.find((ext) => existsSync(resolve(dir, `${imageId}${ext}`)));
	if (!match) return null;

	const filePath = resolve(dir, `${imageId}${match}`);
	if (!isWithinDir(dir, filePath)) return null; // belt-and-suspenders
	return filePath;
}

export function getUploadedImageInfo(
	narratorId: string,
	imageId: string,
): { filePath: string; size: number } | null {
	const filePath = getImagePath(narratorId, imageId);
	if (!filePath) return null;
	try {
		const stat = statSync(filePath);
		if (!stat.isFile()) return null;
		return { filePath, size: stat.size };
	} catch {
		return null;
	}
}

/** Delete one image created during a failed pre-commit attachment edit. */
export function deleteUploadedImage(narratorId: string, imageId: string): void {
	const filePath = getImagePath(narratorId, imageId);
	if (filePath) rmSync(filePath, { force: true });
}

/** Delete worktree attachment files created during a failed pre-commit edit. */
export function deleteCreatedAttachmentFiles(filePaths: Iterable<string>): void {
	for (const filePath of filePaths) rmSync(filePath, { force: true });
}

/**
 * Detect the real image MIME type from file content magic bytes.
 * Returns undefined if the format is unrecognized.
 */
function detectImageMime(buf: Buffer): string | undefined {
	if (buf.length < 4) return undefined;
	// PNG: 89 50 4E 47
	if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
		return "image/png";
	}
	// JPEG: FF D8 FF
	if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return "image/jpeg";
	}
	// GIF: 47 49 46 38
	if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
		return "image/gif";
	}
	// WebP: RIFF....WEBP
	if (
		buf.length >= 12 &&
		buf[0] === 0x52 &&
		buf[1] === 0x49 &&
		buf[2] === 0x46 &&
		buf[3] === 0x46 &&
		buf[8] === 0x57 &&
		buf[9] === 0x45 &&
		buf[10] === 0x42 &&
		buf[11] === 0x50
	) {
		return "image/webp";
	}
	return undefined;
}

export interface ImageBase64Result {
	base64: string;
	/** The real media type detected from file content (may differ from the stored mediaType). */
	detectedMediaType?: string;
	/**
	 * Intrinsic pixel size parsed from the (bounded) header prefix — undefined
	 * when the content is not a parseable PNG/JPEG/GIF/WebP. The base64 encoding
	 * of the payload dwarfs this scan, so it runs unconditionally; consumers
	 * that surface an image preview (the Read tool's metadata) forward it so the
	 * frontend can reserve an aspect-ratio box without measuring.
	 */
	dimensions?: ImageDimensions;
}

/**
 * Encode already-read image bytes to base64 + detect the real format from the
 * content magic bytes. Used both by {@link imageToBase64} (local files) and by
 * the Read tool when it fetches image bytes from a remote execution device, so
 * remote images are handled identically without a filesystem round trip.
 */
export function imageBytesToBase64(bytes: Uint8Array): ImageBase64Result {
	// Header inspection goes through the bounded view, never a copy. `Buffer.from(bytes)`
	// on a Uint8Array duplicates the entire (up to 20 MiB) payload, and the Read tool's
	// remote branch hands us exactly that shape — so the old `Buffer.isBuffer(bytes) ? …`
	// preamble added a full synchronous memcpy on the main thread purely to parse 256 KiB.
	const header = imageHeaderView(bytes);
	// Encoding needs the whole payload, but a *view* over it is enough — this is the
	// same zero-copy construction `imageHeaderView` uses, just unbounded.
	const full = Buffer.isBuffer(bytes)
		? bytes
		: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return {
		base64: full.toString("base64"),
		detectedMediaType: detectImageMime(header),
		dimensions: parseImageDimensions(header),
	};
}

/**
 * Read an image file and return its base64 encoding + detected real format.
 * The returned `detectedMediaType` reflects the actual file content (e.g. a
 * file named `.jpg` that is really PNG will return `image/png`). Callers
 * should prefer this over the stored mediaType when sending to AI providers.
 */
export async function imageToBase64(filePath: string): Promise<ImageBase64Result> {
	const buf = Buffer.from(await Bun.file(filePath).arrayBuffer());
	const result = imageBytesToBase64(buf);
	if (result.detectedMediaType) {
		const ext = extname(filePath).toLowerCase();
		const extMime: Record<string, string> = {
			".png": "image/png",
			".jpg": "image/jpeg",
			".jpeg": "image/jpeg",
			".gif": "image/gif",
			".webp": "image/webp",
		};
		if (extMime[ext] && extMime[ext] !== result.detectedMediaType) {
			logger.debug("Image format mismatch: extension vs content", {
				filePath,
				extension: ext,
				detected: result.detectedMediaType,
			});
		}
	}
	return result;
}

// === Text file uploads ===

import {
	isTextFile,
	MAX_BUFFERED_TEXT_FILE_BYTES,
	MAX_TEXT_FILE_SIZE,
} from "@shared/text-file-types";
import { releaseStagedAttachment } from "./attachment-staging";

export { MAX_TEXT_FILE_SIZE };

export interface TextFileRef {
	filename: string;
	/** Absolute path where the file was saved (inside the worktree). */
	filePath: string;
	size: number;
}

function isMissingFile(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** Reject symlink components even when they currently point inside the worktree. */
async function checkedImageAttachmentDir(root: string): Promise<string> {
	let dir = root;
	for (const part of [".narrafork", "attached"]) {
		dir = resolve(dir, part);
		try {
			await mkdir(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
		}
		const info = await lstat(dir);
		if (!info.isDirectory() || info.isSymbolicLink() || !isWithinDir(root, await realpath(dir))) {
			throw new ValidationError("Unsafe image attachment directory");
		}
	}
	return dir;
}

async function existingImageCopy(root: string, filePath: string): Promise<number | null> {
	try {
		const info = await lstat(filePath);
		if (!info.isFile() || info.isSymbolicLink() || !isWithinDir(root, await realpath(filePath))) {
			throw new ValidationError("Unsafe image attachment file");
		}
		if (info.size > MAX_IMAGE_SIZE) throw new ValidationError("Image attachment too large");
		return info.size;
	} catch (error) {
		if (isMissingFile(error)) return null;
		throw error;
	}
}

export interface ImageWorktreeCopyBudget {
	remainingCopies: number;
	remainingBytes: number;
	deadlineAt: number;
}

/**
 * Materialize an image in the active worktree; keep any existing user-edited copy.
 * Uses a 64 KiB buffer, a hard byte cap, and a cooperative 10 second copy deadline.
 * In-flight filesystem calls cannot be cancelled; the deadline is checked between
 * reads/writes, along with the optional session abort signal. Rejects static symlinks;
 * portable Node APIs cannot prevent a hostile concurrent parent-directory rename.
 */
export async function ensureImageWorktreeCopy(
	cwd: string,
	image: ImageRef,
	fallbackUploadNarratorId?: string,
	signal?: AbortSignal,
	budget?: ImageWorktreeCopyBudget,
): Promise<TextFileRef | null> {
	signal?.throwIfAborted();
	const owner = image.uploadNarratorId ?? fallbackUploadNarratorId;
	if (!owner || !validUploadIdentifier(owner) || !validUploadIdentifier(image.imageId)) {
		throw new ValidationError("Invalid image owner or ID");
	}
	const root = await realpath(cwd);
	const dir = await checkedImageAttachmentDir(root);
	// Length-prefixing the owner prevents collisions between IDs containing hyphens.
	const stem = `${owner.length}-${owner}-${image.imageId}`;
	for (const ext of IMAGE_FILE_EXTENSIONS) {
		const filePath = resolve(dir, `${stem}${ext}`);
		const size = await existingImageCopy(root, filePath);
		if (size !== null) return { filename: image.filename, filePath, size };
	}

	if (budget && (budget.remainingCopies <= 0 || Date.now() >= budget.deadlineAt)) return null;
	let sourcePath: string | null = null;
	const uploadsRoot = await realpath(getUploadsDir()).catch((error) => {
		if (isMissingFile(error)) return null;
		throw error;
	});
	if (!uploadsRoot) return null;
	const sourceDir = resolve(uploadsRoot, owner);
	try {
		if ((await lstat(sourceDir)).isSymbolicLink()) {
			throw new ValidationError("Unsafe image upload directory");
		}
		for (const ext of IMAGE_FILE_EXTENSIONS) {
			const candidate = resolve(sourceDir, `${image.imageId}${ext}`);
			try {
				const info = await lstat(candidate);
				if (!info.isFile() || info.isSymbolicLink()) {
					throw new ValidationError("Unsafe image upload file");
				}
				if (!isWithinDir(uploadsRoot, await realpath(candidate))) {
					throw new ValidationError("Unsafe image upload path");
				}
				sourcePath = candidate;
				break;
			} catch (error) {
				if (!isMissingFile(error)) throw error;
			}
		}
	} catch (error) {
		if (!isMissingFile(error)) throw error;
	}
	if (!sourcePath) return null;

	const source = await open(
		sourcePath,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	).catch((error) => {
		if (isMissingFile(error)) return null;
		throw error;
	});
	if (!source) return null;
	let temporaryPath: string | undefined;
	try {
		const info = await source.stat();
		if (!info.isFile() || info.size > MAX_IMAGE_SIZE) {
			throw new ValidationError("Image attachment too large or not a regular file");
		}
		if (budget && info.size > budget.remainingBytes) return null;
		const maxBytes = Math.min(MAX_IMAGE_SIZE, budget?.remainingBytes ?? MAX_IMAGE_SIZE);
		const header = Buffer.alloc(12);
		const { bytesRead } = await source.read(header, 0, header.length, 0);
		const mediaType = detectImageMime(header.subarray(0, bytesRead));
		if (!mediaType) throw new ValidationError("Unrecognized image attachment format");
		const filePath = resolve(dir, `${stem}${MIME_TO_EXT[mediaType]}`);
		await checkedImageAttachmentDir(root);
		const allocatedPath = resolve(dir, `.image-${generateShortId()}.tmp`);
		const target = await open(
			allocatedPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		temporaryPath = allocatedPath;
		let copiedBytes = 0;
		const deadline =
			performance.now() + (budget ? Math.max(0, budget.deadlineAt - Date.now()) : 10_000);
		const checkDeadline = () => {
			signal?.throwIfAborted();
			if (performance.now() > deadline || (budget && Date.now() >= budget.deadlineAt))
				throw new ValidationError("Image attachment copy timed out");
		};
		try {
			const buffer = Buffer.alloc(64 * 1024);
			while (true) {
				checkDeadline();
				const { bytesRead: count } = await source.read(buffer, 0, buffer.length, copiedBytes);
				checkDeadline();
				if (count === 0) break;
				if (copiedBytes + count > maxBytes) {
					throw new ValidationError("Image attachment too large");
				}
				let written = 0;
				while (written < count) {
					checkDeadline();
					const { bytesWritten } = await target.write(
						buffer,
						written,
						count - written,
						copiedBytes + written,
					);
					checkDeadline();
					if (bytesWritten === 0) throw new ValidationError("Image attachment write stalled");
					written += bytesWritten;
				}
				copiedBytes += count;
			}
		} finally {
			await target.close();
		}
		signal?.throwIfAborted();
		await checkedImageAttachmentDir(root);
		signal?.throwIfAborted();
		try {
			// Atomic publication without overwriting a concurrently created copy.
			await link(temporaryPath, filePath);
			if (budget) {
				budget.remainingCopies--;
				budget.remainingBytes -= copiedBytes;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
		}
		const size = await existingImageCopy(root, filePath);
		if (size === null) throw new ValidationError("Image attachment disappeared");
		return { filename: image.filename, filePath, size };
	} finally {
		try {
			await source.close();
		} finally {
			if (temporaryPath) await unlink(temporaryPath).catch(() => {});
		}
	}
}

/**
 * Validate a text file upload (type + size). Does NOT save the file.
 * Saving happens later in feedMessage when the worktree cwd is known.
 *
 * Bounded by the BUFFERED ceiling, not the streaming one: this runs on a
 * `multipart/form-data` upload that Bun has already materialised in full, so the
 * file's bytes are on the heap before this check is reached. Anything larger has
 * to arrive through the streaming staging endpoint, which is why the two limits
 * are separate values rather than one shared constant.
 */
export function validateTextFile(file: File): void {
	if (!isTextFile(file.name)) {
		throw new ValidationError(
			`Unsupported text file type: ${file.name}. Only common text and code files are allowed.`,
		);
	}
	if (file.size > MAX_BUFFERED_TEXT_FILE_BYTES) {
		throw new ValidationError(
			`Text file too large: ${(file.size / 1024 / 1024).toFixed(1)}MB. Max: ${(
				MAX_BUFFERED_TEXT_FILE_BYTES /
				1024 /
				1024
			).toFixed(0)}MB`,
		);
	}
}

export function allocateWorktreeAttachmentPath(cwd: string, filename: string): string {
	const dir = resolve(cwd, ".narrafork", "attached");
	mkdirSync(dir, { recursive: true });

	const safeName = (filename.split("/").pop() ?? filename).replace(/[\\/:*?"<>|]/g, "_");
	let filePath = resolve(dir, safeName);
	if (existsSync(filePath)) {
		const base = safeName.replace(/(\.[^.]+)$/, "");
		const ext2 = extname(safeName) || "";
		filePath = resolve(dir, `${base}_${generateShortId()}${ext2}`);
	}
	if (!isWithinDir(dir, filePath)) throw new ValidationError("Invalid filename");
	return filePath;
}

export function isFileWithinWorktree(cwd: string, filePath: string): boolean {
	return isWithinDir(resolve(cwd), resolve(filePath));
}

/**
 * Save a text file into the worktree's `.narrafork/attached/` directory
 * using the original filename. Returns the absolute path.
 *
 * The copy is a STREAM, not `file.arrayBuffer()`: an attachment may be
 * disk-backed staging rather than memory (see `attachment-staging.ts`), and
 * `Bun.write(dest, blob)` copies it chunk by chunk either way. Materialising it
 * here would put the whole file back on the heap at the last step of a path that
 * was designed end to end to keep it off the heap.
 */
export async function saveTextFileToWorktree(cwd: string, file: File): Promise<TextFileRef> {
	// Resolved BEFORE the copy and before any release: a disk-backed File reports
	// its size from the file's stat, so once the staged original is deleted the
	// same `file.size` reads 0. Capturing it here keeps the persisted record honest.
	const size = file.size;
	const filePath = allocateWorktreeAttachmentPath(cwd, file.name);
	try {
		// `Bun.write` streams a disk-backed staged file and writes an in-memory
		// multipart Blob directly; neither needs an extra `arrayBuffer()` copy.
		await Bun.write(filePath, file);
	} catch (error) {
		rmSync(filePath, { force: true });
		throw error;
	}
	// Only after the bytes are durable in the worktree. A failed copy keeps the
	// staging entry so the caller's retry still has something to read. No-op for
	// multipart files, which never entered the staging area.
	releaseStagedAttachment(file);

	logger.info("Text file saved to worktree", {
		cwd,
		filename: file.name,
		filePath,
		size,
	});

	return { filename: file.name, filePath, size };
}

/** Copy a modern text attachment into the active worktree without loading it all into JS memory. */
export async function copyTextFileToWorktree(
	cwd: string,
	source: TextFileRef,
): Promise<TextFileRef> {
	const sourceFile = Bun.file(source.filePath);
	if (!(await sourceFile.exists())) {
		throw new ValidationError(`Attached file not found: ${source.filename}`);
	}
	const filePath = allocateWorktreeAttachmentPath(cwd, source.filename);
	try {
		await Bun.write(filePath, sourceFile);
	} catch (error) {
		rmSync(filePath, { force: true });
		throw error;
	}
	return { filename: source.filename, filePath, size: source.size };
}

export async function deleteNarratorUploads(narratorId: string): Promise<void> {
	const uploadsDir = getUploadsDir();
	const dir = resolve(uploadsDir, narratorId);
	if (!isWithinDir(uploadsDir, dir)) return;
	if (existsSync(dir)) {
		rmSync(dir, { recursive: true, force: true });
		logger.info("Narrator uploads cleaned up", { narratorId });
	}
}

// === Avatar uploads ===

const AVATAR_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export async function saveAvatarImage(userId: string, file: File): Promise<ImageRef> {
	if (file.size > MAX_AVATAR_SIZE) {
		throw new ValidationError(
			`Avatar too large: ${(file.size / 1024 / 1024).toFixed(1)}MB. Max: 2MB`,
		);
	}
	// Shares the upload pipeline: bytes are read once, the content is sniffed
	// and dimensions parsed (fail-closed), and the same buffer is written to disk.
	const { bytes, dimensions, detectedMediaType } = await processImageUpload(file);
	if (!AVATAR_MIME_TYPES.has(detectedMediaType)) {
		throw new ValidationError(
			`Unsupported avatar type: ${detectedMediaType}. Supported: PNG, JPEG, WebP`,
		);
	}

	const imageId = generateShortId();
	const ext = MIME_TO_EXT[detectedMediaType] ?? ".bin";
	const avatarsDir = getAvatarsDir();
	const dir = resolve(avatarsDir, userId);
	if (!isWithinDir(avatarsDir, dir)) {
		throw new ValidationError("Invalid user ID");
	}

	// Keep the current avatar in place until the caller has durably switched the
	// database reference. The auth route removes the old file only after that write
	// succeeds; a failed write can therefore clean up just this new file.
	mkdirSync(dir, { recursive: true });
	ensureUploadDirWritable(dir);

	const filePath = resolve(dir, `${imageId}${ext}`);
	try {
		await Bun.write(filePath, bytes);
	} catch (error) {
		rmSync(filePath, { force: true });
		throw toUploadPermissionError(error, filePath);
	}

	logger.info("Avatar uploaded", { userId, imageId, size: file.size });
	return { imageId, filename: file.name, mediaType: detectedMediaType, ...dimensions };
}

export function getAvatarPath(userId: string, imageId: string): string | null {
	const avatarsDir = getAvatarsDir();
	const dir = resolve(avatarsDir, userId);
	if (!isWithinDir(avatarsDir, dir)) return null;
	if (!existsSync(dir)) return null;

	const files = readdirSync(dir);
	const match = files.find((f) => f === imageId || f.startsWith(`${imageId}.`));
	if (!match) return null;

	const filePath = resolve(dir, match);
	if (!isWithinDir(dir, filePath)) return null;
	return filePath;
}

export function deleteAvatarImage(userId: string, imageId?: string): void {
	const avatarsDir = getAvatarsDir();
	const dir = resolve(avatarsDir, userId);
	if (!isWithinDir(avatarsDir, dir)) return;
	if (imageId !== undefined) {
		const filePath = getAvatarPath(userId, imageId);
		if (filePath) {
			rmSync(filePath, { force: true });
			logger.info("Avatar file deleted", { userId, imageId });
		}
		return;
	}
	if (existsSync(dir)) {
		rmSync(dir, { recursive: true, force: true });
		logger.info("Avatar deleted", { userId });
	}
}
