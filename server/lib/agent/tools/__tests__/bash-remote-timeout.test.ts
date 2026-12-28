import { describe, expect, test } from "bun:test";
import type { ExecParams, ExecutionBackend } from "../../execution/backend";
import { posixPathSemantics } from "../../execution/path-semantics";
import type { ToolContext } from "../../types";
import { bashTool } from "../bash";

// A remote device whose commands exit at once: only the parameters handed to the backend matter.
function remoteBackend(seen: ExecParams[]): ExecutionBackend {
	const unexpected = async (): Promise<never> => {
		throw new Error("Unexpected backend operation in Bash timeout test");
	};
	return {
		kind: "remote",
		deviceId: "dev-timeout",
		defaultCwd: "/work",
		paths: posixPathSemantics,
		pathFlavor: "posix",
		runtimeGeneration: 1,
		resolvePathIdentity: unexpected,
		statFile: unexpected,
		readFileBytes: unexpected,
		readLines: unexpected,
		writeFileBytes: unexpected,
		removeFile: unexpected,
		mkdirp: unexpected,
		listDir: unexpected,
		fileExists: unexpected,
		glob: unexpected,
		grep: unexpected,
		gitStatus: unexpected,
		gitDiff: unexpected,
		execCommand: async (params: ExecParams) => {
			seen.push(params);
			return {
				onData: (callback: (chunk: Uint8Array) => void) =>
					callback(new TextEncoder().encode("ok\n")),
				exited: Promise.resolve(0),
				isExited: () => true,
				kill: async () => {},
			};
		},
	} as ExecutionBackend;
}

function context(backend: ExecutionBackend): ToolContext {
	return {
		narratorId: "bash-remote-timeout",
		cwd: "/work",
		locale: "en",
		signal: new AbortController().signal,
		requestPermission: async () => ({ behavior: "allow" as const }),
		resolveBackend: () => backend,
	};
}

// The longest a foreground timeout can be extended to while the command runs.
const MAX_FOREGROUND_TIMEOUT_MS = 86_400_000;

describe("foreground Bash on a remote device", () => {
	test("hands the backend the longest timeout the command can be extended to", async () => {
		const seen: ExecParams[] = [];
		const result = await bashTool.execute(
			{ command: "sleep 135", timeout: 200_000 },
			context(remoteBackend(seen)),
		);
		expect(result.isError).toBeFalsy();
		expect(seen).toHaveLength(1);
		expect(seen[0]?.timeoutMs).toBe(MAX_FOREGROUND_TIMEOUT_MS);
	});

	test("hands the same cap when the default timeout applies", async () => {
		const seen: ExecParams[] = [];
		await bashTool.execute({ command: "true" }, context(remoteBackend(seen)));
		expect(seen[0]?.timeoutMs).toBe(MAX_FOREGROUND_TIMEOUT_MS);
	});
});
