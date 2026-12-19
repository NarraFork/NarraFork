import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { GitBranches } from "@shared/git-branches";
import type { ExecutionBackend } from "../lib/agent/execution/backend";
import type { GitWorkspaceRequest } from "../lib/agent/execution/git-workspace-rpc";
import { markRpcNotSent, wasRpcNotSent } from "../lib/device-rpc-not-sent";
import { GitError } from "../lib/errors";

const fallbacks: Array<{ reason: string; detail?: string }> = [];
mock.module("../lib/local-executor/routes", () => ({
	executorRouteChoice: () => "auto",
	recordExecutorFallback: (_capability: string, reason: string, detail?: string) => {
		fallbacks.push({ reason, detail });
	},
}));
const { createRemoteGitService, LocalExecutorGitNotServedError } = await import(
	"./remote-git-service"
);
const { withInProcessGitFallback } = await import("./local-executor-git");

afterAll(() => mock.restore());
beforeEach(() => {
	fallbacks.length = 0;
});

function named(name: string, message = name): Error {
	const error = new Error(message);
	error.name = name;
	return error;
}

function executorFailing(error: Error) {
	const requests: GitWorkspaceRequest[] = [];
	const backend = {
		kind: "remote",
		deviceId: "local-executor",
		supportsGitWorkspace: true,
		supportsGitBranches: true,
		async gitWorkspace(request: GitWorkspaceRequest) {
			requests.push(request);
			throw error;
		},
	} as unknown as ExecutionBackend;
	return { backend, requests };
}

function localService(backend: ExecutionBackend, fallBack: boolean) {
	return createRemoteGitService(backend, {
		local: {
			statusKey: (cwd) => JSON.stringify(["local", cwd, "executor"]),
			serializeWrite: (_cwd, write) => write(),
			afterWrite: () => {},
			hostIdentity: async () => ({
				GIT_AUTHOR_NAME: "a",
				GIT_AUTHOR_EMAIL: "a@example.invalid",
				GIT_COMMITTER_NAME: "a",
				GIT_COMMITTER_EMAIL: "a@example.invalid",
			}),
			fallBack,
		},
	});
}

test("only calls that were refused before sending are marked as not sent", () => {
	expect(wasRpcNotSent(markRpcNotSent(named("DeviceOfflineError")))).toBe(true);
	expect(wasRpcNotSent(named("DeviceOfflineError"))).toBe(false);
	expect(wasRpcNotSent("offline")).toBe(false);
});

test("a write the executor never received may run in-process; one in flight stays uncertain", async () => {
	const unsent = executorFailing(markRpcNotSent(named("DeviceOfflineError", "offline")));
	const unsentError = await localService(unsent.backend, true)
		.stageAll("/repo")
		.catch((e: unknown) => e);
	expect(unsentError).toBeInstanceOf(LocalExecutorGitNotServedError);
	expect((unsentError as InstanceType<typeof LocalExecutorGitNotServedError>).reason).toBe(
		"unavailable",
	);

	const lacking = executorFailing(markRpcNotSent(named("DeviceCapabilityError")));
	const lackingError = await localService(lacking.backend, true)
		.discardAll("/repo")
		.catch((e: unknown) => e);
	expect((lackingError as InstanceType<typeof LocalExecutorGitNotServedError>).reason).toBe(
		"missingFeature",
	);

	// Disconnected while the write was in flight: it may have happened.
	const inFlight = executorFailing(named("DeviceOfflineError", "offline"));
	const inFlightError = await localService(inFlight.backend, true)
		.stageAll("/repo")
		.catch((e: unknown) => e);
	expect(inFlightError).toBeInstanceOf(GitError);
	expect(String((inFlightError as Error).message)).toContain("uncertain");
});

test("a read whose executor went away may run in-process; the executor's own answer may not", async () => {
	const lost = executorFailing(named("DeviceConnectionChangedError"));
	expect(
		await localService(lost.backend, true)
			.getBranches("/repo")
			.catch((e: unknown) => e),
	).toBeInstanceOf(LocalExecutorGitNotServedError);

	const answered = executorFailing(named("DeviceRpcError", "fatal: not a git repository"));
	const error = await localService(answered.backend, true)
		.getBranches("/repo")
		.catch((e: unknown) => e);
	expect(error).not.toBeInstanceOf(LocalExecutorGitNotServedError);
	expect((error as Error).message).toContain("not a git repository");

	const slow = executorFailing(named("DeviceRpcTimeoutError"));
	expect(
		await localService(slow.backend, true)
			.getBranches("/repo")
			.catch((e: unknown) => e),
	).not.toBeInstanceOf(LocalExecutorGitNotServedError);
});

test("without fallBack (the executor route), no failure is handed to this process", async () => {
	const unsent = executorFailing(markRpcNotSent(named("DeviceOfflineError", "offline")));
	const writeError = await localService(unsent.backend, false)
		.stageAll("/repo")
		.catch((e: unknown) => e);
	expect(writeError).toBeInstanceOf(GitError);
	const readError = await localService(unsent.backend, false)
		.getBranches("/repo")
		.catch((e: unknown) => e);
	expect(readError).not.toBeInstanceOf(LocalExecutorGitNotServedError);
});

test("the in-process service serves what the executor could not, and the fallback is counted", async () => {
	const unsent = executorFailing(markRpcNotSent(named("DeviceOfflineError", "offline")));
	const served: string[][] = [];
	const inProcess = {
		async stageFiles(cwd: string, files: string[]) {
			served.push([cwd, ...files]);
		},
	};
	const service = withInProcessGitFallback(localService(unsent.backend, true), inProcess);
	await service.stageFiles("/repo", ["a.txt"]);
	expect(unsent.requests).toHaveLength(1);
	expect(served).toEqual([["/repo", "a.txt"]]);
	expect(fallbacks).toEqual([{ reason: "unavailable", detail: "offline" }]);

	// A method the in-process service lacks fails as the executor's call did.
	expect(await service.getBranches("/repo").catch((e: unknown) => e)).toBeInstanceOf(
		LocalExecutorGitNotServedError,
	);
	expect(fallbacks).toHaveLength(1);
});

test("an operation an older local executor lacks runs in-process; a device's keeps its error", async () => {
	const older = {
		kind: "remote",
		deviceId: "local-executor",
		supportsGitWorkspace: true,
		async gitWorkspace() {
			throw new Error("must not be sent");
		},
	} as unknown as ExecutionBackend;
	const branches: GitBranches = {
		headSha: null,
		branch: "main",
		detached: false,
		local: [],
		remote: [],
		remotes: [],
		defaultRemote: null,
		truncated: false,
	};
	const inProcess = { getBranches: async () => branches };
	const service = withInProcessGitFallback(localService(older, true), inProcess);
	expect(await service.getBranches("/repo")).toEqual(branches);
	expect(fallbacks).toEqual([{ reason: "missingFeature", detail: "git.workspace.branches.v1" }]);
	const device = await createRemoteGitService(older)
		.getBranches("/repo")
		.catch((e: unknown) => e);
	expect((device as { code?: string }).code).toBe("GIT_BRANCHES_UNSUPPORTED");
});

test("other failures pass through the fallback untouched", async () => {
	const answered = executorFailing(named("DeviceRpcError", "fatal: pathspec"));
	const inProcess = {
		async stageFiles() {
			throw new Error("must not run");
		},
	};
	const service = withInProcessGitFallback(localService(answered.backend, true), inProcess);
	const error = await service.stageFiles("/repo", ["a.txt"]).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(GitError);
	expect((error as Error).message).toContain("pathspec");
	expect(fallbacks).toEqual([]);
});
