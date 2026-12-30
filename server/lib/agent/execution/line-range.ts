/**
 * Line ranges of a file as raw bytes.
 *
 * Lines are what splitting the file on `\n` gives: a file that ends in a newline has an
 * empty last line, and an empty file has one empty line. The executor's
 * `fs.readLines` (executor/internal/handlers/fs_read_lines.go) is the same scan;
 * backend-consistency.cases.ts holds both to the same answers.
 */
import iconv from "iconv-lite";
import { detectEncoding } from "../tools/encoding-core";

/**
 * A scan that already has its lines keeps going to the end of files up to this size, so
 * the caller learns the line count. `lineCountMaxBytes` in the executor is the same limit.
 */
const LINE_COUNT_MAX_BYTES = 5 * 1024 * 1024;

/** How much of a file its encoding is judged from; `encodingSampleBytes` in the executor. */
export const ENCODING_SAMPLE_BYTES = 5 * 1024 * 1024;

const NEWLINE = 0x0a;

export interface LineRangeOptions {
	/** First line to return, from 1. */
	startLine: number;
	/** Lines to return; absent means to the end of the file. */
	maxLines?: number;
	/** Upper bound on returned bytes. */
	maxBytes: number;
	/** Bytes to keep of each line; absent means whole lines. */
	maxLineBytes?: number;
}

export interface LineRange {
	/** The lines joined by `\n`, undecoded, without the newline after the last one. */
	bytes: Uint8Array;
	/** Lines in `bytes`; 0 when the file ends before `startLine`. */
	lineCount: number;
	/** Lines in the file; absent when the scan stopped early because more follow. */
	totalLines?: number;
	/** `maxBytes` ended the range before its last line; that line may be incomplete. */
	truncated: boolean;
	/** Returned lines that `maxLineBytes` shortened, with their whole length in bytes. */
	cutLines?: { line: number; bytes: number }[];
}

/**
 * {@link scanLineRange} for a file in any encoding, judged from its start. UTF-16 and UTF-32
 * are converted to UTF-8, because their newlines are not single bytes; `encoding` is what the
 * returned bytes are in.
 */
export async function scanEncodedLineRange(
	nextChunk: () => Promise<Uint8Array>,
	opts: LineRangeOptions,
): Promise<LineRange & { encoding: string }> {
	const start: Uint8Array[] = [];
	for (let size = 0; size < ENCODING_SAMPLE_BYTES;) {
		const chunk = await nextChunk();
		if (chunk.byteLength === 0) break;
		start.push(chunk.slice());
		size += chunk.byteLength;
	}
	const sample = Buffer.concat(start);
	const encoding = detectEncoding(
		sample.subarray(0, ENCODING_SAMPLE_BYTES),
		sample.byteLength >= ENCODING_SAMPLE_BYTES,
	);
	let pending: Uint8Array | undefined = sample;
	const next = async () => {
		const chunk = pending ?? (await nextChunk());
		pending = undefined;
		// An empty chunk means the end, which an empty file reaches at once.
		return chunk;
	};
	if (!/^utf-(16|32)/.test(encoding)) return { ...(await scanLineRange(next, opts)), encoding };

	// iconv-lite's UTF-16BE decoder can emit a high surrogate before its low
	// surrogate arrives. TextDecoder keeps the pair together across chunks.
	const decoder = encoding.startsWith("utf-16")
		? new TextDecoder(encoding)
		: iconv.getDecoder(encoding);
	const converted = async () => {
		while (true) {
			const chunk = await next();
			const eof = chunk.byteLength === 0;
			const text =
				decoder instanceof TextDecoder
					? decoder.decode(chunk, { stream: !eof })
					: eof
						? decoder.end()
						: decoder.write(Buffer.from(chunk));
			if (text || eof) return Buffer.from(text ?? "");
		}
	};
	return { ...(await scanLineRange(converted, opts)), encoding: "utf-8" };
}

/**
 * Keep only the requested lines of a byte stream: memory depends on the result, not on
 * the file or on where the range starts. `nextChunk` returns an empty chunk at the end;
 * it may reuse its buffer.
 */
export async function scanLineRange(
	nextChunk: () => Promise<Uint8Array>,
	{
		startLine,
		maxLines = Number.POSITIVE_INFINITY,
		maxBytes,
		maxLineBytes = Number.POSITIVE_INFINITY,
	}: LineRangeOptions,
): Promise<LineRange> {
	const parts: Uint8Array[] = [];
	const cutLines: { line: number; bytes: number }[] = [];
	let length = 0;
	let line = 1; // the line the next byte belongs to
	let lineSize = 0; // bytes of that line seen so far, when it is in the range
	let lineCount = 0;
	let done = false; // the range is complete; what follows is only counted
	let truncated = false;
	let scanned = 0;
	let totalLines: number | undefined;

	const endLine = () => {
		if (lineSize > maxLineBytes) cutLines.push({ line, bytes: lineSize });
		lineSize = 0;
	};

	while (true) {
		const chunk = await nextChunk();
		if (chunk.byteLength === 0) {
			totalLines = line;
			if (!done) endLine();
			break;
		}
		scanned += chunk.byteLength;
		let position = 0;
		while (line < startLine) {
			const newline = chunk.indexOf(NEWLINE, position);
			if (newline < 0) {
				position = chunk.byteLength;
				break;
			}
			line++;
			position = newline + 1;
		}
		// Kept bytes are copied in runs, which only the end of a chunk or a cut line ends.
		let runStart = position;
		const endRun = (end: number) => {
			if (end === runStart) return;
			parts.push(chunk.slice(runStart, end));
			length += end - runStart;
		};
		while (!done && position < chunk.byteLength) {
			const newline = chunk.indexOf(NEWLINE, position);
			const end = newline < 0 ? chunk.byteLength : newline;
			const kept = Math.min(end - position, Math.max(0, maxLineBytes - lineSize));
			const room = maxBytes - length - (position - runStart);
			if (kept > room) {
				position += room;
				truncated = true;
				done = true;
				break;
			}
			lineSize += end - position;
			if (position + kept < end) {
				endRun(position + kept);
				runStart = end;
			}
			position = end;
			if (newline < 0) break;
			endLine();
			if (line - startLine + 1 >= maxLines) {
				done = true; // the newline is counted below: another line follows
			} else if (length + position - runStart >= maxBytes) {
				truncated = true;
				done = true;
			} else {
				position++;
				lineCount++;
				line++;
			}
		}
		endRun(position);
		if (!done) continue;
		for (
			let newline = chunk.indexOf(NEWLINE, position);
			newline >= 0;
			newline = chunk.indexOf(NEWLINE, newline + 1)
		)
			line++;
		if (scanned >= LINE_COUNT_MAX_BYTES) break;
	}
	// The line the range stopped in: every other line was counted at its newline.
	if (done || line >= startLine) lineCount++;

	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const part of parts) {
		bytes.set(part, offset);
		offset += part.byteLength;
	}
	return {
		bytes,
		lineCount,
		...(totalLines !== undefined && { totalLines }),
		truncated,
		...(cutLines.length > 0 && { cutLines }),
	};
}
