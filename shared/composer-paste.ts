/**
 * Threshold for turning a long plain-text paste into a text-file attachment.
 *
 * Shared because three layers must agree on the same number: the persisted account
 * preference default, the validator range, and the composer that decides at paste time.
 * A per-layer literal would let the API accept a threshold the composer never honours.
 */
import { MAX_COMPOSER_DOCUMENT_TEXT } from "./composer-document";

/**
 * Long enough to be content rather than a sentence (roughly a screenful of prose,
 * ~800 English words or ~1200 CJK characters), yet far below the inline document cap
 * that used to swallow these pastes without a trace.
 */
export const DEFAULT_PASTE_ATTACHMENT_CHARS = 5_000;
/** 0 disables the behaviour instead of converting every single keystroke-sized paste. */
export const PASTE_ATTACHMENT_CHARS_MIN = 0;
/** Above this the paste could never be inline text anyway (`MAX_COMPOSER_DOCUMENT_TEXT`). */
export const PASTE_ATTACHMENT_CHARS_MAX = MAX_COMPOSER_DOCUMENT_TEXT;

/**
 * A stored or absent threshold as the number the composer must use.
 *
 * Corrupt or out-of-range values fall back to the default rather than reaching the
 * comparison: a NaN would make every paste convert, and a negative value would too.
 */
export function resolvePasteAttachmentChars(value?: unknown): number {
	return typeof value === "number" &&
		Number.isInteger(value) &&
		value >= PASTE_ATTACHMENT_CHARS_MIN &&
		value <= PASTE_ATTACHMENT_CHARS_MAX
		? value
		: DEFAULT_PASTE_ATTACHMENT_CHARS;
}

/** Whether a plain-text paste must become a text attachment instead of inline text. */
export function shouldPasteAsAttachment(text: string, chars?: unknown): boolean {
	const threshold = resolvePasteAttachmentChars(chars);
	return threshold > 0 && text.length > threshold;
}

/**
 * Attachment name for pasted text: ASCII, millisecond-resolution, and obviously not a
 * project file. Milliseconds keep two quick pastes from showing the same name in one
 * composer; the server still dedupes a cross-tab collision with a short id.
 */
export function pastedTextFilename(now: Date): string {
	const pad = (value: number, width = 2) => String(value).padStart(width, "0");
	const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
	const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	return `pasted-text-${date}-${time}-${pad(now.getMilliseconds(), 3)}.txt`;
}
