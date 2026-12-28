import { describe, expect, spyOn, test } from "bun:test";
import iconv from "iconv-lite";
import { settings } from "../../../settings";
import type { ExecutionBackend, ReadLinesOptions } from "../../execution/backend";
import { scanEncodedLineRange, scanLineRange } from "../../execution/line-range";
import { posixPathSemantics } from "../../execution/path-semantics";
import type { ToolContext } from "../../types";
import { readTool } from "../read";

function remoteRead(content: string | Uint8Array, maxRpcBytes = Number.POSITIVE_INFINITY) {
	const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
	const ranges: ReadLinesOptions[] = [];
	const backend = {
		kind: "remote",
		deviceId: "read-device",
		paths: posixPathSemantics,
		pathFlavor: "posix",
		runtimeGeneration: 1,
		defaultCwd: "/remote",
		statFile: async () => ({
			isDirectory: false,
			isFile: true,
			size: bytes.byteLength,
		}),
		readFileBytes: async () => ({
			bytes,
			truncated: false,
			totalSize: bytes.byteLength,
		}),
		readLines: async (_path: string, opts: ReadLinesOptions) => {
			ranges.push(opts);
			let next = bytes;
			const range = await (opts.detectEncoding ? scanEncodedLineRange : scanLineRange)(
				async () => {
					const chunk = next;
					next = new Uint8Array();
					return chunk;
				},
				{ ...opts, maxBytes: Math.min(opts.maxBytes, maxRpcBytes) },
			);
			return { ...range, totalSize: bytes.byteLength };
		},
	} as unknown as ExecutionBackend;
	const stat = spyOn(backend, "statFile");
	const readBytes = spyOn(backend, "readFileBytes");
	const ctx: ToolContext = {
		narratorId: "read-remote-test",
		cwd: "/remote",
		signal: new AbortController().signal,
		locale: "en",
		requestPermission: async () => ({ behavior: "allow" }),
		resolveBackend: () => backend,
	};
	const read = (args: { offset?: number; limit?: number } = {}) =>
		readTool.execute({ file_path: "notes.txt", ...args }, ctx);
	return { ctx, stat, readBytes, ranges, read };
}

/** 7 MB in 100-byte lines. */
const LARGE_LINES = 70_000;
const largeFile = () =>
	Array.from({ length: LARGE_LINES }, (_, i) => `${`row ${i + 1}`.padEnd(99, ".")}\n`).join("");

describe("Read over a remote backend", () => {
	test("a text read stats the file once", async () => {
		const { stat, read } = remoteRead("alpha\nbeta\n");
		const result = await read({ limit: 1 });
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("alpha");
		expect(stat).toHaveBeenCalledTimes(1);
	});

	test("a routed read uses the metadata read with the target identity", async () => {
		const { ctx, stat, read } = remoteRead("alpha\nbeta\n");
		ctx.executionStat = { isFile: true, isDirectory: false, size: 11 };
		const result = await read();
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("beta");
		expect(stat).not.toHaveBeenCalled();
	});

	test("asks the device for the requested lines only", async () => {
		const { ranges, readBytes, read } = remoteRead("alpha\nbeta\ngamma\n");
		const result = await read({ offset: 2, limit: 1 });
		expect(result.output).toBe("     2│beta");
		expect(result.metadata).toMatchObject({ totalLines: 4, readLines: 1 });
		expect(ranges).toMatchObject([{ startLine: 2, maxLines: 1 }]);
		expect(readBytes).not.toHaveBeenCalled();
	});

	test("a range past the end says where the file ends", async () => {
		const result = await remoteRead("alpha\nbeta").read({ offset: 9 });
		expect(result.isError).toBeFalsy();
		expect(result.output).toBe("(no lines in requested range: the file ends at line 2)");
	});

	test("reads lines past the first 5 MB of a large file", async () => {
		const { read } = remoteRead(largeFile());
		const middle = await read({ offset: 60_000, limit: 2 });
		expect(middle.output).toContain(" 60000│row 60000.");
		expect(middle.output).toContain(" 60001│row 60001.");
		expect(middle.output).toEndWith("...output limited to 2 lines. Continue with offset=60002.");
		const end = await read({ offset: LARGE_LINES, limit: 50 });
		expect(end.output).toBe(` ${LARGE_LINES}│${`row ${LARGE_LINES}`.padEnd(99, ".")}`);
	});

	test("a large file without a limit shows a window and where to continue", async () => {
		const { read, ranges } = remoteRead(largeFile());
		const result = await read();
		expect(result.truncated).toBe(true);
		expect(result.output.length).toBeLessThan(110_000);
		const next = Number(/Continue with offset=(\d+)/.exec(result.output)?.[1]);
		expect(next).toBe((result.metadata?.readLines as number) + 1);
		expect((await read({ offset: next, limit: 1 })).output).toContain(`│row ${next}.`);
		expect(ranges[0].maxBytes).toBe(1024 * 1024);
	});

	test("read-all is capped like a local one", async () => {
		const result = await remoteRead("x".repeat(99).concat("\n").repeat(20_000)).read({ limit: -1 });
		expect(result.truncated).toBe(true);
		expect(result.output.length).toBeLessThan(110_000);
		expect(result.output).toContain("output capped at");
		expect(result.output).toMatch(/Continue with offset=\d+/);
	});

	test("a device that returns less than the whole file yields a window, not a silent cut", async () => {
		const result = await remoteRead("0123456789\n".repeat(100), 256).read();
		expect(result.output).toContain("    23│0123456789\n");
		expect(result.output).not.toContain("    24│");
		expect(result.output).toContain("Continue with offset=24.");
	});

	test("one line longer than a device returns is marked, and reading goes on after it", async () => {
		const result = await remoteRead(`${"y".repeat(3000)}\nend`, 2500).read();
		expect(result.output).toContain("… [line truncated, more than 2500 chars]");
		expect(result.output).toContain("Continue with offset=2.");
	});

	test("long lines cost only the part that is shown, and the lines after them still are", async () => {
		const content = `${"y".repeat(3_000_000)}\n${"字".repeat(1_500_000)}\r\nend\n`;
		const { read, ranges, ctx } = remoteRead(content);
		const lines = (await read()).output.split("\n");
		expect(lines).toEqual([
			`     1│${"y".repeat(2000)}… [line truncated, 3000000 bytes total]`,
			`     2│${"字".repeat(2000)}… [line truncated, 4500001 bytes total]`,
			"     3│end",
		]);
		expect(ranges[0].maxLineBytes).toBe(8000);
		ctx.fromScript = true;
		expect((await read({ limit: 1 })).isError).toBe(true);
		expect((await read({ offset: 3, limit: 1 })).scriptValue).toBe("end");
	});

	test("decodes the lines like the whole file", async () => {
		const { read } = remoteRead(
			new Uint8Array([0xef, 0xbb, 0xbf, 97, 13, 10, 0xff, 10, 0xef, 0xbb, 0xbf, 98]),
		);
		expect((await read()).output).toBe("     1│a\r\n     2│\uFFFD\n     3│\uFEFFb");
		expect((await read({ offset: 3 })).output).toBe("     3│\uFEFFb");
	});

	test("with legacy encodings on, the backend judges the encoding and returns only the lines", async () => {
		const previous = settings.agent.legacyEncoding;
		settings.agent.legacyEncoding = true;
		try {
			const content = "这是一个用来判断编码的文件。\n第二行也是中文。\n".repeat(20);
			for (const encoding of ["gbk", "utf-16le", "utf-8"]) {
				const { readBytes, ranges, read } = remoteRead(
					iconv.encode(content, encoding, { addBOM: encoding === "utf-16le" }),
				);
				expect((await read({ offset: 2, limit: 1 })).output).toBe("     2│第二行也是中文。");
				expect(readBytes).not.toHaveBeenCalled();
				expect(ranges[0]).toMatchObject({ startLine: 2, maxLines: 1, detectEncoding: true });
			}
			// A large file that starts as plain ASCII.
			const late = iconv.encode(`${"plain text\n".repeat(600_000)}${content}`, "gbk");
			const { read } = remoteRead(late);
			expect((await read({ offset: 600_001, limit: 40 })).output).toContain("第二行也是中文。");
		} finally {
			settings.agent.legacyEncoding = previous;
		}
	});

	test("a script gets whole lines, or an error for more than it can take", async () => {
		const large = remoteRead(largeFile());
		large.ctx.fromScript = true;
		const part = await large.read({ offset: 60_000, limit: 1 });
		expect(part.scriptValue).toBe("row 60000".padEnd(99, "."));
		const whole = await large.read();
		expect(whole.isError).toBe(true);
		expect(whole.output).toContain("Read it in parts with offset and limit");

		const cut = remoteRead("0123456789\n".repeat(100), 256);
		cut.ctx.fromScript = true;
		expect((await cut.read()).isError).toBe(true);
	});
});
