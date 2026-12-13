/**
 * Which plain-text pastes become a text attachment, under which threshold, and what
 * the generated file is called. Pure functions, no DOM: the composer's paste handler
 * (frontend/components/narrator/composer/InlineComposerEditor.tsx) is the only caller
 * that matters, and it must agree with the persisted preference and its validator.
 */
import { describe, expect, test } from "bun:test";
import { MAX_COMPOSER_DOCUMENT_TEXT } from "./composer-document";
import {
	DEFAULT_PASTE_ATTACHMENT_CHARS,
	PASTE_ATTACHMENT_CHARS_MAX,
	PASTE_ATTACHMENT_CHARS_MIN,
	pastedTextFilename,
	resolvePasteAttachmentChars,
	shouldPasteAsAttachment,
} from "./composer-paste";

describe("resolvePasteAttachmentChars", () => {
	test("keeps an in-range integer threshold", () => {
		expect(resolvePasteAttachmentChars(0)).toBe(0);
		expect(resolvePasteAttachmentChars(1)).toBe(1);
		expect(resolvePasteAttachmentChars(PASTE_ATTACHMENT_CHARS_MAX)).toBe(
			PASTE_ATTACHMENT_CHARS_MAX,
		);
	});

	test("falls back to the default for absent or corrupted values", () => {
		for (const value of [undefined, null, "5000", 5000.5, Number.NaN, -1, {}, []]) {
			expect(resolvePasteAttachmentChars(value)).toBe(DEFAULT_PASTE_ATTACHMENT_CHARS);
		}
	});

	test("falls back above the inline document cap", () => {
		expect(resolvePasteAttachmentChars(MAX_COMPOSER_DOCUMENT_TEXT + 1)).toBe(
			DEFAULT_PASTE_ATTACHMENT_CHARS,
		);
		expect(PASTE_ATTACHMENT_CHARS_MAX).toBe(MAX_COMPOSER_DOCUMENT_TEXT);
		expect(PASTE_ATTACHMENT_CHARS_MIN).toBe(0);
	});
});

describe("shouldPasteAsAttachment", () => {
	const at = (length: number) => "x".repeat(length);

	test("converts only pastes strictly above the threshold", () => {
		expect(shouldPasteAsAttachment(at(4_999), 5_000)).toBe(false);
		expect(shouldPasteAsAttachment(at(5_000), 5_000)).toBe(false);
		expect(shouldPasteAsAttachment(at(5_001), 5_000)).toBe(true);
	});

	test("uses the shared default when no threshold is given", () => {
		expect(shouldPasteAsAttachment(at(DEFAULT_PASTE_ATTACHMENT_CHARS))).toBe(false);
		expect(shouldPasteAsAttachment(at(DEFAULT_PASTE_ATTACHMENT_CHARS + 1))).toBe(true);
	});

	test("0 disables the behaviour, and never converts an empty paste", () => {
		expect(shouldPasteAsAttachment(at(100_000), 0)).toBe(false);
		expect(shouldPasteAsAttachment("", 0)).toBe(false);
		expect(shouldPasteAsAttachment("")).toBe(false);
	});

	test("counts UTF-16 length, so CJK text converts at the same character count", () => {
		expect(shouldPasteAsAttachment("汉".repeat(5_001), 5_000)).toBe(true);
		// An astral character is two units; the threshold is about size, not glyphs.
		expect(shouldPasteAsAttachment("😀".repeat(2_501), 5_000)).toBe(true);
	});
});

describe("pastedTextFilename", () => {
	test("is an ASCII, millisecond-resolution .txt name in local time", () => {
		expect(pastedTextFilename(new Date(2026, 11, 10, 3, 4, 5, 67))).toBe(
			"pasted-text-20261210-030405-067.txt",
		);
	});

	test("two pastes within one second get different names", () => {
		expect(pastedTextFilename(new Date(2026, 11, 10, 3, 4, 5, 1))).not.toBe(
			pastedTextFilename(new Date(2026, 11, 10, 3, 4, 5, 2)),
		);
	});

	test("pads single digits so names stay sortable", () => {
		expect(pastedTextFilename(new Date(2027, 0, 1, 0, 0, 0))).toBe(
			"pasted-text-20270101-000000-000.txt",
		);
	});
});
