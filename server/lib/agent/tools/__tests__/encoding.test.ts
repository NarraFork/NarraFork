import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "@server/db";
import { narrators } from "@server/db/schema";
import { settings } from "@server/lib/settings";
import chardet from "chardet";
import { eq } from "drizzle-orm";
import iconv from "iconv-lite";
import type { ToolContext } from "../../types";
import { editTool } from "../edit";
import { createStreamDecoder, decodeFileBytes } from "../encoding";
import { grepTool, isRgAvailable } from "../grep";
import { readTool } from "../read";
import { writeTool } from "../write";

const TEST_RUN_ID = Date.now().toString(36);
const TEST_NARRATOR_ID = `encoding-test-${TEST_RUN_ID}`;
const TEST_DIR = join(tmpdir(), `narrafork-encoding-test-${TEST_RUN_ID}`);

function makeCtx(cwd = TEST_DIR): ToolContext {
	return {
		narratorId: TEST_NARRATOR_ID,
		cwd,
		signal: new AbortController().signal,
		locale: "en",
		requestPermission: async () => ({ behavior: "allow" as const }),
	};
}

beforeAll(async () => {
	const now = new Date().toISOString();
	await db.insert(narrators).values({
		id: TEST_NARRATOR_ID,
		title: "Encoding test narrator",
		createdAt: now,
		updatedAt: now,
	});
	mkdirSync(TEST_DIR, { recursive: true });
});

afterAll(async () => {
	await db.delete(narrators).where(eq(narrators.id, TEST_NARRATOR_ID));
	rmSync(TEST_DIR, { recursive: true, force: true });
	// Restore setting
	settings.agent.legacyEncoding = false;
});

describe("Legacy encoding support", () => {
	const GBK_FILE = join(TEST_DIR, "gbk-test.txt");
	const GBK_CONTENT = "你好世界\n这是GBK编码的文件\n";

	beforeEach(() => {
		// Write a GBK-encoded file
		const gbkBuffer = iconv.encode(GBK_CONTENT, "gbk");
		writeFileSync(GBK_FILE, gbkBuffer);
	});

	test("read garbles GBK when legacyEncoding is off", async () => {
		settings.agent.legacyEncoding = false;
		const result = await readTool.execute({ file_path: GBK_FILE }, makeCtx());
		// UTF-8 decoding of GBK bytes produces garbled text
		expect(result.output).not.toContain("你好世界");
	});

	test("read decodes GBK correctly when legacyEncoding is on", async () => {
		settings.agent.legacyEncoding = true;
		const result = await readTool.execute({ file_path: GBK_FILE }, makeCtx());
		expect(result.output).toContain("你好世界");
		expect(result.output).toContain("这是GBK编码的文件");
	});

	test("reading two lines of a 5 MiB GBK file bounds synchronous charset analysis", async () => {
		settings.agent.legacyEncoding = true;
		const bytes = Buffer.alloc(5 * 1024 * 1024, iconv.encode(GBK_CONTENT, "gbk"));
		writeFileSync(GBK_FILE, bytes);
		const analyse = spyOn(chardet, "analyse");
		try {
			const result = await readTool.execute({ file_path: GBK_FILE, limit: 2 }, makeCtx());
			expect(result.output).toContain("这是GBK编码的文件");
			expect(analyse).toHaveBeenCalledTimes(1);
			for (const [sample] of analyse.mock.calls)
				expect(sample.byteLength).toBeLessThanOrEqual(16 * 1024);
		} finally {
			analyse.mockRestore();
		}
	});

	test("a long ASCII header does not hide GBK from a short line read", async () => {
		settings.agent.legacyEncoding = true;
		const content = `${"a".repeat(80_000)}\n好\n${GBK_CONTENT.repeat(50)}`;
		writeFileSync(GBK_FILE, iconv.encode(content, "gbk"));
		const result = await readTool.execute({ file_path: GBK_FILE, offset: 2, limit: 1 }, makeCtx());
		expect(result.output).toBe("     2│好");
	});

	test("edit preserves GBK encoding when legacyEncoding is on", async () => {
		settings.agent.legacyEncoding = true;
		const result = await editTool.execute(
			{ file_path: GBK_FILE, old_string: "你好世界", new_string: "再见世界" },
			makeCtx(),
		);
		expect(result.isError).toBeFalsy();

		// Verify the file is still GBK-encoded
		const rawBuffer = Buffer.from(await Bun.file(GBK_FILE).arrayBuffer());
		const decoded = iconv.decode(rawBuffer, "gbk");
		expect(decoded).toContain("再见世界");
		expect(decoded).toContain("这是GBK编码的文件");
	});

	test("edit with legacyEncoding off corrupts GBK file", async () => {
		settings.agent.legacyEncoding = false;
		// This will fail to find the old_string because UTF-8 decoding garbles it
		const result = await editTool.execute(
			{ file_path: GBK_FILE, old_string: "你好世界", new_string: "再见世界" },
			makeCtx(),
		);
		expect(result.isError).toBe(true);
	});

	test("UTF-8 files work normally regardless of legacyEncoding setting", async () => {
		const UTF8_FILE = join(TEST_DIR, "utf8-test.txt");
		writeFileSync(UTF8_FILE, "你好世界\nUTF-8编码\n");

		settings.agent.legacyEncoding = true;
		const readResult = await readTool.execute({ file_path: UTF8_FILE }, makeCtx());
		expect(readResult.output).toContain("你好世界");

		const editResult = await editTool.execute(
			{ file_path: UTF8_FILE, old_string: "你好世界", new_string: "再见世界" },
			makeCtx(),
		);
		expect(editResult.isError).toBeFalsy();

		const content = await Bun.file(UTF8_FILE).text();
		expect(content).toContain("再见世界");
	});

	test("write preserves GBK encoding when overwriting existing file", async () => {
		settings.agent.legacyEncoding = true;
		const result = await writeTool.execute(
			{ file_path: GBK_FILE, content: "新的内容\n第二行\n" },
			makeCtx(),
		);
		expect(result.isError).toBeFalsy();

		// Verify the file is still GBK-encoded (not UTF-8)
		const rawBuffer = Buffer.from(await Bun.file(GBK_FILE).arrayBuffer());
		const decoded = iconv.decode(rawBuffer, "gbk");
		expect(decoded).toContain("新的内容");
		expect(decoded).toContain("第二行");
	});

	test("Chinese added to an English file is written as UTF-8", async () => {
		settings.agent.legacyEncoding = true;
		const file = join(TEST_DIR, "english.txt");
		const english = "This is a file that contains plain text for the test of the reader.\n";
		writeFileSync(file, english.repeat(10));
		const result = await editTool.execute(
			{ file_path: file, old_string: "This is", new_string: "这是", replace_all: true },
			makeCtx(),
		);
		expect(result.isError).toBeFalsy();
		expect(await Bun.file(file).text()).toStartWith("这是 a file");
	});

	test("edit rejects ISO-2022-JP without mixing in UTF-8, but accepts ANSI colors", async () => {
		settings.agent.legacyEncoding = true;
		const file = join(TEST_DIR, "escapes.txt");
		const edit = () =>
			editTool.execute({ file_path: file, old_string: "old", new_string: "中文" }, makeCtx());
		const jis = `old\n${'\x1b$B$"\x1b(B\n'.repeat(3)}`;
		writeFileSync(file, jis);
		const rejected = await edit();
		expect(await Bun.file(file).text()).toBe(jis);
		expect(rejected.isError).toBe(true);
		expect(rejected.output).toMatch(/ISO-2022-JP/i);
		expect(() => decodeFileBytes(Buffer.from(jis), "utf-8")).toThrow(/ISO-2022-JP/);

		writeFileSync(file, "\x1b[31mold\x1b[0m\n");
		expect((await edit()).isError).toBeFalsy();
		expect(await Bun.file(file).text()).toBe("\x1b[31m中文\x1b[0m\n");
	});

	test("an edited UTF-16 file can still be recognized", async () => {
		settings.agent.legacyEncoding = true;
		const file = join(TEST_DIR, "utf16.txt");
		writeFileSync(file, iconv.encode(GBK_CONTENT, "utf-16le", { addBOM: true }));
		const result = await editTool.execute(
			{ file_path: file, old_string: "你好世界", new_string: "再见世界" },
			makeCtx(),
		);
		expect(result.isError).toBeFalsy();
		const read = await readTool.execute({ file_path: file }, makeCtx());
		expect(read.output).toContain("     1│再见世界\n     2│这是GBK编码的文件");
	});

	test("write uses UTF-8 for new files even with legacyEncoding on", async () => {
		settings.agent.legacyEncoding = true;
		const NEW_FILE = join(TEST_DIR, "new-file.txt");
		const result = await writeTool.execute(
			{ file_path: NEW_FILE, content: "全新文件\n" },
			makeCtx(),
		);
		expect(result.isError).toBeFalsy();

		// New files should be UTF-8
		const content = await Bun.file(NEW_FILE).text();
		expect(content).toContain("全新文件");
	});

	test.skipIf(!isRgAvailable)(
		"grep finds content in GBK file when legacyEncoding is on",
		async () => {
			settings.agent.legacyEncoding = true;
			// Use files_with_matches mode — rg should not skip the GBK file
			const result = await grepTool.execute(
				{
					pattern: "GBK",
					path: TEST_DIR,
					output_mode: "files_with_matches",
				},
				makeCtx(),
			);
			expect(result.isError).toBeFalsy();
			expect(result.output).toContain("gbk-test.txt");
		},
	);
});

describe("Shell output stream decoder", () => {
	test("decodes UTF-8 output when detection is enabled", () => {
		settings.agent.legacyEncoding = true;
		const dec = createStreamDecoder();
		const buf = Buffer.from("你好世界 hello\n", "utf-8");
		let out = dec.write(buf);
		out += dec.end();
		expect(out).toContain("你好世界");
		expect(out).toContain("hello");
	});

	test("decodes GBK output when detection is enabled", () => {
		settings.agent.legacyEncoding = true;
		const dec = createStreamDecoder();
		// Repeat to give chardet enough confidence on the GBK byte distribution.
		const gbk = iconv.encode("Windows 命令行工具 这是GBK编码的输出内容\n".repeat(6), "gbk");
		let out = dec.write(gbk);
		out += dec.end();
		expect(out).toContain("命令行工具");
		expect(out).toContain("这是GBK编码的输出内容");
	});

	test("handles multibyte chars split across chunks (UTF-8)", () => {
		settings.agent.legacyEncoding = true;
		const dec = createStreamDecoder();
		const full = Buffer.from("中文测试输出内容需要足够长以触发检测逻辑分支\n".repeat(4), "utf-8");
		// Split at an arbitrary point that may land mid-codepoint.
		const mid = 17;
		let out = dec.write(full.subarray(0, mid));
		out += dec.write(full.subarray(mid));
		out += dec.end();
		expect(out).toContain("中文测试输出内容");
	});

	test("plain UTF-8 fast path when detection disabled (non-Windows)", () => {
		// On non-Windows with legacyEncoding off, behaves like StringDecoder("utf-8").
		settings.agent.legacyEncoding = false;
		const dec = createStreamDecoder();
		let out = dec.write(Buffer.from("plain ascii output\n", "utf-8"));
		out += dec.end();
		expect(out).toBe("plain ascii output\n");
	});
});
