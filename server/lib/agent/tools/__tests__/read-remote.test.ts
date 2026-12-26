import { describe, expect, spyOn, test } from "bun:test";
import type { ExecutionBackend } from "../../execution/backend";
import { posixPathSemantics } from "../../execution/path-semantics";
import type { ToolContext } from "../../types";
import { readTool } from "../read";

function remoteRead(text: string) {
	const bytes = new TextEncoder().encode(text);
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
	} as unknown as ExecutionBackend;
	const stat = spyOn(backend, "statFile");
	const ctx: ToolContext = {
		narratorId: "read-remote-test",
		cwd: "/remote",
		signal: new AbortController().signal,
		locale: "en",
		requestPermission: async () => ({ behavior: "allow" }),
		resolveBackend: () => backend,
	};
	return { ctx, stat };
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

	test("uses the target's stat instead of reading the file again", async () => {
		const { ctx, stat } = remoteRead("alpha\nbeta\n");
		ctx.executionStat = { isFile: true, isDirectory: false, size: 11 };
		const result = await readTool.execute({ file_path: "notes.txt" }, ctx);
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("alpha");
		expect(stat).not.toHaveBeenCalled();
		stat.mockRestore();
	});
});
