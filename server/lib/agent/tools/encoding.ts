import { StringDecoder } from "node:string_decoder";
import { IS_WINDOWS } from "@server/lib/platform";
import { settings } from "@server/lib/settings";
import chardet from "chardet";
import iconv from "iconv-lite";
import {
	CONFIDENCE_THRESHOLD,
	detectEncoding,
	hasJisShift,
	isUtf8,
	normalizeEncoding,
} from "./encoding-core";

// Settings-independent primitives live in encoding-core.ts; re-exported so importers of this
// module see the same API as before the split.
export {
	decodeFileBytesAs,
	detectEncoding,
	detectFileEncoding,
	encodeFileBytesAs,
} from "./encoding-core";

/**
 * Encoding-aware file reading.
 * When `settings.agent.legacyEncoding` is enabled, detects the file encoding
 * (e.g. GBK, Shift_JIS) and decodes accordingly. Otherwise falls back to
 * Bun's default UTF-8 `.text()`.
 *
 * Returns `{ text, encoding }` so callers can write back in the same encoding.
 */
export async function readFileText(path: string): Promise<{ text: string; encoding: string }> {
	const file = Bun.file(path);

	if (!settings.agent.legacyEncoding) {
		return { text: await file.text(), encoding: "utf-8" };
	}

	const buffer = Buffer.from(await file.arrayBuffer());
	return decodeFileBytes(buffer);
}

/**
 * Decode already-read file bytes into text, applying the same charset detection
 * as {@link readFileText}. Used by tools that obtain bytes from an execution
 * backend (local or remote) so encoding handling stays identical regardless of
 * where the file physically lives. `known` is the encoding the backend already judged.
 */
export function decodeFileBytes(
	bytes: Uint8Array,
	known?: string,
): { text: string; encoding: string } {
	if (!settings.agent.legacyEncoding) {
		return { text: new TextDecoder().decode(bytes), encoding: "utf-8" };
	}
	const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	const encoding = known ?? detectEncoding(buffer);
	// Earlier executors may have reported 7-bit ISO-2022-JP as UTF-8. iconv-lite cannot
	// round-trip it, so do not let an edit introduce UTF-8 into a shifted file.
	if (encoding === "iso-2022-jp" || (known && isUtf8(known) && hasJisShift(buffer))) {
		throw new Error("Unsupported ISO-2022-JP encoding. Convert the file to UTF-8 first.");
	}
	const text = iconv.decode(buffer, encoding);
	return { text, encoding };
}

/**
 * Encode text back to bytes using the same rules as {@link writeFileText}.
 * Returns UTF-8 bytes unless legacy encoding is enabled and the target encoding
 * is non-UTF-8.
 */
export function encodeFileBytes(content: string, encoding = "utf-8"): Uint8Array {
	if (!settings.agent.legacyEncoding || isUtf8(encoding)) {
		return new TextEncoder().encode(content);
	}
	return encodeWholeFile(content, encoding);
}

/** Without its byte order mark, which decoding took off, UTF-16 is recognized only in Latin text. */
function encodeWholeFile(content: string, encoding: string): Buffer {
	return iconv.encode(content, encoding, { addBOM: encoding.startsWith("utf-16") });
}

/**
 * Collapse CRLF to LF so text can be matched against model-authored strings.
 *
 * Always pair with {@link detectLineEnding} + {@link applyLineEnding} on the way
 * back out; normalizing without restoring is what rewrote entire files.
 */
export function normalizeLineEndings(text: string): string {
	return text.replaceAll("\r\n", "\n");
}

/** The two line endings a text file can be written with. */
export type LineEnding = "\n" | "\r\n";

/**
 * The line ending a file already uses.
 *
 * Editing tools normalize to LF before matching, because a model writes LF in
 * its `old_string` and a CRLF file would otherwise never match. What they then
 * wrote back was the normalized text — so on Windows a one-line edit rewrote
 * every line in the file, and `git diff` showed the whole thing as changed. That
 * is not cosmetic: it destroys review and blame, and it overrides a repository's
 * `.gitattributes eol=crlf`.
 *
 * Majority wins rather than "any CRLF": one stray CRLF inside an otherwise-LF
 * file must not convert the whole file, and vice versa. A tie goes to CRLF,
 * which can only happen when exactly half the lines already carry it.
 */
export function detectLineEnding(text: string): LineEnding {
	const crlf = text.split("\r\n").length - 1;
	if (crlf === 0) return "\n";
	const total = text.split("\n").length - 1;
	return crlf * 2 >= total ? "\r\n" : "\n";
}

/**
 * Restore `ending` on LF-normalized text, immediately before it is encoded.
 *
 * The input must already be LF-only (the normalization every edit path performs),
 * or a CRLF file would come back with a doubled carriage return.
 */
export function applyLineEnding(text: string, ending: LineEnding): string {
	return ending === "\n" ? text : text.replaceAll("\n", "\r\n");
}

/** Bytes inspected when sniffing for binary content. */
const BINARY_SNIFF_BYTES = 8000;

/**
 * Heuristic binary check, matching what git does: a NUL byte within the first
 * few KB means the content is not text.
 *
 * Callers that persist file contents as TEXT must consult this first. Decoding
 * binary bytes into a string and later re-encoding them does not round-trip, so
 * such files can only be restored from a byte-exact source (a git tree object),
 * never from a stored text snapshot.
 */
export function looksBinary(bytes: Uint8Array): boolean {
	const limit = Math.min(bytes.length, BINARY_SNIFF_BYTES);
	for (let i = 0; i < limit; i++) {
		if (bytes[i] === 0) return true;
	}
	return false;
}

/**
 * Encoding-aware file writing.
 * When legacy encoding is enabled and the encoding is not UTF-8, encodes the
 * content back to the original encoding before writing.
 */
export async function writeFileText(
	path: string,
	content: string,
	encoding = "utf-8",
): Promise<void> {
	if (!settings.agent.legacyEncoding || isUtf8(encoding)) {
		await Bun.write(path, content);
		return;
	}

	await Bun.write(path, encodeWholeFile(content, encoding));
}

/**
 * Streaming decoder for child-process stdout/stderr.
 *
 * Problem: native Windows CLIs (e.g. .NET tools) write redirected output in the
 * system OEM code page (cp936/GBK on Chinese Windows), not UTF-8. Decoding those
 * bytes as UTF-8 produces replacement characters (锟斤拷 / �).
 *
 * Behaviour:
 *   - When charset auto-detection is disabled (see {@link shouldAutoDetectShellEncoding}),
 *     this is a thin wrapper over `StringDecoder("utf-8")` — identical to the old behaviour.
 *   - When enabled, the decoder buffers the first chunks until it has enough bytes
 *     (or the stream ends) to run chardet once. If a confident non-UTF-8 encoding is
 *     detected, all output (buffered + subsequent) is decoded with iconv-lite using
 *     that fixed encoding. Otherwise it falls back to streaming UTF-8 decoding.
 *
 * The detected encoding is locked in after the first detection so live output and the
 * final buffer stay consistent and we never re-run chardet per chunk.
 */
export interface StreamDecoder {
	/** Decode a chunk, returning whatever text can be emitted so far. */
	write(chunk: Buffer): string;
	/** Flush any buffered/partial bytes at end of stream. */
	end(): string;
}

/** Buffer at least this many bytes before running chardet (unless the stream ends first). */
const DETECT_MIN_BYTES = 256;

/**
 * Whether shell output should be charset-auto-detected.
 *
 * Enabled when the user turns on `legacyEncoding`, OR automatically on Windows
 * (where the OEM console code page is the common source of garbled CLI output).
 */
export function shouldAutoDetectShellEncoding(): boolean {
	return settings.agent.legacyEncoding || IS_WINDOWS;
}

export function createStreamDecoder(): StreamDecoder {
	// Fast path: plain UTF-8 streaming, no detection overhead.
	if (!shouldAutoDetectShellEncoding()) {
		const utf8 = new StringDecoder("utf-8");
		return {
			write: (chunk) => utf8.write(chunk),
			end: () => utf8.end(),
		};
	}

	let detected: string | null = null;
	let pending: Buffer[] = [];
	let pendingBytes = 0;
	// iconv-lite stream decoder, created once the encoding is locked in.
	let iconvDecoder: ReturnType<typeof iconv.getDecoder> | null = null;
	const utf8 = new StringDecoder("utf-8");

	/** Run chardet on buffered bytes and lock in a decoder. */
	const detect = (): string => {
		const buf = Buffer.concat(pending);
		pending = [];
		pendingBytes = 0;

		const results = chardet.analyse(buf);
		const best = results[0];
		const name =
			best && best.confidence >= CONFIDENCE_THRESHOLD ? normalizeEncoding(best.name) : "utf-8";
		detected = name;

		if (isUtf8(name)) {
			// Stream the buffered bytes through the UTF-8 decoder (handles split multibyte).
			return utf8.write(buf);
		}
		iconvDecoder = iconv.getDecoder(name);
		return iconvDecoder.write(buf);
	};

	return {
		write(chunk: Buffer): string {
			if (detected) {
				if (iconvDecoder) return iconvDecoder.write(chunk);
				return utf8.write(chunk);
			}
			pending.push(chunk);
			pendingBytes += chunk.byteLength;
			if (pendingBytes >= DETECT_MIN_BYTES) return detect();
			return "";
		},
		end(): string {
			let out = "";
			if (!detected) {
				if (pendingBytes > 0) {
					out += detect();
				} else {
					detected = "utf-8";
				}
			}
			out += iconvDecoder ? iconvDecoder.end() : utf8.end();
			return out;
		},
	};
}
