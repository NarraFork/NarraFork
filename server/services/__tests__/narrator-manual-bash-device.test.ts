import { afterEach, describe, expect, test } from "bun:test";
import { db } from "../../db";
import { narrators } from "../../db/schema";
import type { ExecParams, ExecutionBackend } from "../../lib/agent/execution/backend";
import { posixPathSemantics } from "../../lib/agent/execution/path-semantics";
import { localBackend, setExecutorBackendResolver } from "../../lib/agent/execution/registry";
import { generateId } from "../../lib/id";
import { handleBashCommand } from "../narrator-service";

const now = new Date().toISOString();

function remoteBackend(deviceId: string, seen: ExecParams[]): ExecutionBackend {
	const unexpected = async (): Promise<never> => {
		throw new Error("Unexpected backend operation in manual Bash test");
	};
	return {
		kind: "remote",
		deviceId,
		defaultCwd: "/device-default",
		paths: posixPathSemantics,
		pathFlavor: "posix",
		runtimeGeneration: 1,
		resolvePathIdentity: unexpected,
		statFile: unexpected,
		readFileBytes: unexpected,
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
					callback(new TextEncoder().encode("from remote\n")),
				exited: Promise.resolve(0),
				isExited: () => true,
				kill: async () => {},
			};
		},
	} as ExecutionBackend;
}

afterEach(() => {
	setExecutorBackendResolver(null);
});

describe("manual Bash on a remote-device session", () => {
	test("runs /bash on the session's device in the recorded workspace directory", async () => {
		const narratorId = `manual-bash-${generateId()}`;
		const deviceId = `manual-bash-device-${generateId()}`;
		const remoteWorkspace = "/remote-manual-bash-workspace";
		db.insert(narrators)
			.values({
				id: narratorId,
				title: "manual bash device",
				status: "idle",
				visibility: "public",
				cwd: remoteWorkspace,
				defaultDeviceId: deviceId,
				workspaceRevision: 1,
				workspaceContext: {
					revision: 1,
					deviceId,
					cwd: remoteWorkspace,
					pathFlavor: "posix",
					contextKey: `fixture:${deviceId}:${remoteWorkspace}`,
					capabilities: { switchDirectory: true },
				},
				workspaceDirectories: {
					[deviceId]: { cwd: remoteWorkspace, pathFlavor: "posix" },
				},
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const seen: ExecParams[] = [];
		const local = localBackend.execCommand;
		localBackend.execCommand = async () => {
			throw new Error("local backend must not run a remote session's /bash");
		};
		setExecutorBackendResolver((id) => (id === deviceId ? remoteBackend(deviceId, seen) : null));
		try {
			const result = await handleBashCommand(narratorId, "pwd", "/bash pwd", undefined, {
				skipUserMessage: true,
			});
			expect(result.isError).toBe(false);
			expect(result.output).toContain("from remote");
			expect(seen).toHaveLength(1);
			expect(seen[0]?.cwd).toBe(remoteWorkspace);
		} finally {
			localBackend.execCommand = local;
		}
	});
});
