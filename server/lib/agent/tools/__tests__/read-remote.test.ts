import { describe, expect, spyOn, test } from "bun:test";
import { settings } from "../../../settings";
import type { ExecutionBackend, ReadTextOptions } from "../../execution/backend";
import { posixPathSemantics } from "../../execution/path-semantics";
import type { ToolContext } from "../../types";
import { readTool } from "../read";

function remoteRead(
	text: string,
	options?: { textRange?: boolean; encodingUnsupported?: boolean; truncated?: boolean },
) {
	const bytes = new TextEncoder().encode(text);
	const rows = text.split("\n");
	const calls: ReadTextOptions[] = [];
	const backend = {
		kind: "remote",
		deviceId: "read-device",
		paths: posixPathSemantics,
		pathFlavor: "posix",
		runtimeGeneration: 1,
		defaultCwd: "/remote",
		statFile: async () => ({
			isFile: true,
			isDirectory: false,
			size: bytes.byteLength,
		}),
		readFileBytes: async () => ({
			bytes,
			truncated: false,
			totalSize: bytes.byteLength,
		}),
		...(options?.textRange
			? {
					supportsFsReadText: true,
					readTextFile: async (_path: string, opts?: ReadTextOptions) => {
						calls.push(opts ?? {});
						const truncated = options.truncated === true;
						if (options.encodingUnsupported)
							return {
								lines: [],
								totalLines: 0,
								truncated,
								encodingUnsupported: true,
							};
						const start = Math.max(0, (opts?.offsetLine ?? 1) - 1);
						const end = opts?.limit !== undefined ? start + opts.limit : rows.length;
						return {
							lines: rows.slice(start, end),
							totalLines: rows.length,
							truncated,
							encodingUnsupported: false,
						};
					},
				}
			: {}),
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
	return { ctx, stat, readBytes, backend, calls };
}

describe("Read over a remote backend", () => {
	test("stats a text file once", async () => {
		const { ctx, stat } = remoteRead("alpha\nbeta\n");
		const result = await readTool.execute({ file_path: "notes.txt" }, ctx);
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("alpha");
		expect(stat).toHaveBeenCalledTimes(1);
		stat.mockRestore();
	});

	test("uses the metadata the executor just read", async () => {
		const { ctx, stat } = remoteRead("alpha\nbeta\n");
		ctx.executionStat = { isFile: true, isDirectory: false, size: 11 };
		const result = await readTool.execute({ file_path: "notes.txt" }, ctx);
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("alpha");
		expect(stat).not.toHaveBeenCalled();
		stat.mockRestore();
	});

	test("a script gets an error, not a partial file, when the file outgrew the earlier stat", async () => {
		const { ctx, backend } = remoteRead("alpha\nbeta\n");
		ctx.fromScript = true;
		ctx.executionStat = { isFile: true, isDirectory: false, size: 11 };
		backend.readFileBytes = async (_path, opts) => ({
			bytes: new Uint8Array(opts?.maxBytes ?? 0).fill(97),
			truncated: true,
			totalSize: (opts?.maxBytes ?? 0) + 1,
		});
		const result = await readTool.execute({ file_path: "notes.txt" }, ctx);
		expect(result.isError).toBe(true);
		expect(result.output).toContain("larger than 5 MB");
	});

	test("reads a line range with fs.readText instead of fs.read", async () => {
		const { ctx, stat, readBytes, calls } = remoteRead("alpha\nbeta\ngamma\n", { textRange: true });
		ctx.executionStat = { isFile: true, isDirectory: false, size: 17 };
		const result = await readTool.execute({ file_path: "notes.txt", offset: 2, limit: 1 }, ctx);
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("beta");
		expect(result.output).not.toContain("alpha");
		expect(result.metadata).toMatchObject({ totalLines: 4, readLines: 1 });
		expect(stat).not.toHaveBeenCalled();
		expect(readBytes).not.toHaveBeenCalled();
		expect(calls[0]).toMatchObject({ offsetLine: 2, limit: 1, maxBytes: 5 * 1024 * 1024 });
		stat.mockRestore();
	});

	test("a script gets an error when fs.readText reports a truncated scan", async () => {
		const { ctx, readBytes } = remoteRead("alpha\nbeta\n", { textRange: true, truncated: true });
		ctx.fromScript = true;
		ctx.executionStat = { isFile: true, isDirectory: false, size: 11 };
		const result = await readTool.execute({ file_path: "notes.txt" }, ctx);
		expect(result.isError).toBe(true);
		expect(result.output).toContain("larger than 5 MB");
		expect(readBytes).not.toHaveBeenCalled();
	});

	test("keeps fs.read when legacy encoding detection is enabled", async () => {
		const previous = settings.agent.legacyEncoding;
		settings.agent.legacyEncoding = true;
		try {
			const { ctx, readBytes } = remoteRead("alpha\nbeta\n", { textRange: true });
			ctx.executionStat = { isFile: true, isDirectory: false, size: 11 };
			const result = await readTool.execute({ file_path: "notes.txt" }, ctx);
			expect(result.isError).toBeFalsy();
			expect(readBytes).toHaveBeenCalledTimes(1);
		} finally {
			settings.agent.legacyEncoding = previous;
		}
	});

	test("falls back to fs.read when the executor reports an unsupported encoding", async () => {
		const { ctx, readBytes } = remoteRead("alpha\nbeta\n", {
			textRange: true,
			encodingUnsupported: true,
		});
		ctx.executionStat = { isFile: true, isDirectory: false, size: 11 };
		const result = await readTool.execute({ file_path: "notes.txt" }, ctx);
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("alpha");
		expect(readBytes).toHaveBeenCalledTimes(1);
	});
});
