import { describe, expect, test } from "bun:test";
import { pastedTextFile } from "./paste-attachment";

describe("pastedTextFile", () => {
	test("is a text/plain file named after the paste time", () => {
		const file = pastedTextFile("hello", new Date(2026, 11, 10, 3, 4, 5));
		expect(file.name).toBe("pasted-text-20261210-030405-000.txt");
		// Bun appends `;charset=utf-8`; browsers do not. The ingest path only cares that
		// the type is neither an image nor audio/video, which either form satisfies.
		expect(file.type.startsWith("text/plain")).toBe(true);
		expect(file.size).toBe(5);
	});

	test("carries the pasted text unchanged, including blank lines and emoji", async () => {
		// The paste handler normalizes CRLF before calling in; the file must not rewrite
		// anything else — indentation, trailing whitespace and astral characters survive.
		const text = "  first line\n\n\tindented\r😀 末尾 \n";
		const file = pastedTextFile(text, new Date(2026, 0, 1));
		expect(file.size).toBe(new TextEncoder().encode(text).length);
		expect(await file.text()).toBe(text);
	});

	test("counts size in UTF-8 bytes, not characters", () => {
		expect(pastedTextFile("汉").size).toBe(3);
	});
});
