import { describe, expect, mock, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../../../logger";
import { cleanupTruncatedOutputs, MAX_BYTES, MAX_LINES, truncateOutput } from "../../truncate";

// ============================================================
// truncateOutput — dual limits + file persistence
// ============================================================

describe("truncateOutput", () => {
	test("returns content unchanged when within limits", () => {
		const text = "line one\nline two\nline three";
		const result = truncateOutput(text);
		expect(result.truncated).toBe(false);
		expect(result.content).toBe(text);
		expect(result.outputPath).toBeUndefined();
	});

	test("truncates when line count exceeds MAX_LINES", () => {
		const lines = Array.from({ length: MAX_LINES + 500 }, (_, i) => `line ${i}`);
		const text = lines.join("\n");
		const result = truncateOutput(text);

		expect(result.truncated).toBe(true);
		expect(result.outputPath).toBeDefined();
		expect(result.content).toContain("truncated");
		expect(result.content).toContain("You MUST use Read (path: the file above)");
		expect(result.content).toContain("then use Read with a small offset/limit range");
		expect(result.content).toContain(result.outputPath as string);
		expect(readFileSync(result.outputPath as string, "utf-8")).toBe(text);

		// The kept portion (between the "...N truncated..." header and the "⚠️" hint)
		// should not exceed MAX_LINES lines.
		const previewPart = result.content.split("⚠️")[0];
		const previewLines = previewPart.trim().split("\n").length;
		// Header line + up to MAX_LINES kept lines
		expect(previewLines).toBeLessThanOrEqual(MAX_LINES + 2);
	});

	test("truncates when byte size exceeds MAX_BYTES", () => {
		// Create a small number of very long lines
		const longLine = "x".repeat(10_000);
		const lines = Array.from({ length: 20 }, () => longLine);
		const text = lines.join("\n");
		expect(Buffer.byteLength(text, "utf-8")).toBeGreaterThan(MAX_BYTES);

		const result = truncateOutput(text);
		expect(result.truncated).toBe(true);
		expect(result.outputPath).toBeDefined();
		expect(result.content).toContain("bytes truncated");
		const preview = result.content.split("\n\n")[1];
		expect(Buffer.byteLength(preview, "utf-8")).toBeLessThanOrEqual(MAX_BYTES);
		expect(preview.split("\n").length).toBeLessThanOrEqual(MAX_LINES);
		const outputPath = result.outputPath;
		if (!outputPath) throw new Error("Byte-truncated output has no saved file");
		expect(readFileSync(outputPath, "utf-8")).toBe(text);
	});

	test("persists full output to a file when truncated", () => {
		const lines = Array.from({ length: MAX_LINES + 100 }, (_, i) => `persisted line ${i}`);
		const text = lines.join("\n");
		const result = truncateOutput(text);

		expect(result.truncated).toBe(true);
		expect(result.outputPath).toBeDefined();
		// guarded by toBeDefined above
		expect(existsSync(result.outputPath!)).toBe(true);

		// guarded by toBeDefined above
		const saved = readFileSync(result.outputPath!, "utf-8");
		expect(saved).toBe(text);
	});

	test("respects custom maxLines option", () => {
		const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
		const text = lines.join("\n");

		const result = truncateOutput(text, { maxLines: 10 });
		expect(result.truncated).toBe(true);
		expect(result.content).toContain("truncated");
	});

	test("respects custom maxBytes option", () => {
		const text = "a".repeat(2000);
		const result = truncateOutput(text, { maxBytes: 500 });
		expect(result.truncated).toBe(true);
		expect(result.content).toContain("bytes truncated");
	});

	test("does not truncate when exactly at limits", () => {
		// Exactly MAX_LINES lines, each short enough to stay under MAX_BYTES
		const lines = Array.from({ length: MAX_LINES }, (_, i) => `${i}`);
		const text = lines.join("\n");
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(MAX_BYTES);
		const result = truncateOutput(text);
		expect(result.truncated).toBe(false);
	});

	test("empty string is not truncated", () => {
		const result = truncateOutput("");
		expect(result.truncated).toBe(false);
		expect(result.content).toBe("");
	});

	test("single line within byte limit is not truncated", () => {
		const result = truncateOutput("hello world");
		expect(result.truncated).toBe(false);
		expect(result.content).toBe("hello world");
	});

	test("keeps partial first line when single line exceeds MAX_BYTES", () => {
		// Simulate a minified file: one huge line
		const hugeLine = "x".repeat(MAX_BYTES * 3);
		const result = truncateOutput(hugeLine);

		expect(result.truncated).toBe(true);
		expect(result.outputPath).toBeDefined();
		// The preview should contain some content, not be empty
		expect(result.content).toContain("truncated");
		expect(result.content).toContain("[line truncated,");
		expect(result.content).toContain(`${hugeLine.length} chars total`);
	});

	test("keeps partial first line for multi-line file where first line exceeds MAX_BYTES", () => {
		// e.g. a file with a very long first line followed by short lines
		const longFirst = "y".repeat(MAX_BYTES * 2);
		const text = `${longFirst}\nshort line 2\nshort line 3`;
		const result = truncateOutput(text);

		expect(result.truncated).toBe(true);
		expect(result.content).toContain("truncated");
	});

	test("output path contains narrafork-tool-output directory", () => {
		const lines = Array.from({ length: MAX_LINES + 10 }, (_, i) => `x${i}`);
		const result = truncateOutput(lines.join("\n"));
		expect(result.outputPath).toContain("narrafork-tool-output");
	});
});

describe("truncated output cleanup timing", () => {
	test("reports scan/stat/unlink work and keeps unexpired or unrelated files", () => {
		const directory = mkdtempSync(join(tmpdir(), "nf-truncate-cleanup-test-"));
		const info = spyOn(logger, "info").mockImplementation(() => {});
		spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
			for (const [filename, text] of [
				["tool_old", "abc"],
				["toolcall_old", "xy"],
				["unrelated", "keep"],
			]) {
				const path = join(directory, filename);
				writeFileSync(path, text);
				utimesSync(path, old, old);
			}
			writeFileSync(join(directory, "tool_new"), "new");
			const oldDirectory = join(directory, "tool_directory");
			mkdirSync(oldDirectory);
			utimesSync(oldDirectory, old, old);
			cleanupTruncatedOutputs(directory);
			expect(existsSync(join(directory, "tool_old"))).toBe(false);
			expect(existsSync(join(directory, "toolcall_old"))).toBe(false);
			expect(existsSync(join(directory, "tool_new"))).toBe(true);
			expect(existsSync(join(directory, "unrelated"))).toBe(true);
			expect(existsSync(oldDirectory)).toBe(true);
			const completed = info.mock.calls.find(
				([message]) => message === "Truncated output cleanup completed",
			)?.[1];
			expect(completed).toMatchObject({
				directoryAvailable: true,
				entries: 5,
				scanned: 4,
				deleted: 2,
				deletedBytes: 5,
				errors: 1,
			});
			for (const field of ["durationMs", "readDirectoryMs", "statMs", "unlinkMs"]) {
				expect(completed?.[field]).toBeGreaterThanOrEqual(0);
			}
		} finally {
			mock.restore();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("missing output directory is still non-fatal and records a skipped scan", () => {
		const directory = mkdtempSync(join(tmpdir(), "nf-truncate-cleanup-test-"));
		const info = spyOn(logger, "info").mockImplementation(() => {});
		try {
			expect(() => cleanupTruncatedOutputs(join(directory, "missing"))).not.toThrow();
			expect(
				info.mock.calls.find(([message]) => message === "Truncated output cleanup completed")?.[1],
			).toMatchObject({ directoryAvailable: false, entries: 0, scanned: 0, deleted: 0 });
		} finally {
			mock.restore();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("slow cleanup emits a warning with phase durations", () => {
		const directory = mkdtempSync(join(tmpdir(), "nf-truncate-cleanup-test-"));
		spyOn(logger, "info").mockImplementation(() => {});
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		let elapsed = 0;
		spyOn(performance, "now").mockImplementation(() => (elapsed += 100));
		try {
			cleanupTruncatedOutputs(directory);
			expect(
				warn.mock.calls.find(([message]) => message === "Truncated output cleanup completed")?.[1],
			).toMatchObject({ durationMs: 300, readDirectoryMs: 100 });
		} finally {
			mock.restore();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
