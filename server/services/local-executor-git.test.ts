import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { ExecutionBackend } from "../lib/agent/execution/backend";
import type {
	GitWorkspaceRequest,
	GitWorkspaceResult,
} from "../lib/agent/execution/git-workspace-rpc";
import { targetPathSemantics } from "../lib/agent/execution/path-semantics";
import { eventBus } from "../lib/event-bus";

const calls: GitWorkspaceRequest[] = [];
let routed = true;
let release: (() => void) | undefined;
const executor = {
	kind: "remote",
	deviceId: "local-executor",
	supportsGitWorkspace: true,
	async gitWorkspace(request: GitWorkspaceRequest): Promise<GitWorkspaceResult> {
		calls.push(request);
		if (request.operation === "stage" && release === undefined) {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		}
		return { outputs: { status: "?? a\0", head: "abc", branch: "main" }, stdout: "" };
	},
} as unknown as ExecutionBackend;
mock.module("./local-executor-git", () => ({
	localExecutorGitBackend: async () => (routed ? executor : null),
}));
const { gitManagementService, getGitWorkspaceStatus, localExecutorGitStatusQueryKey } =
	await import("./git-management-service");
const { gitService, withWorktreeLock } = await import("./git-service");
const { clearStatusCache, invalidateStatus } = await import("./git-status-cache");
const { getLocalGitStatusQueryKey } = await import("./git-status-query");

const root = "/tmp/local-executor-git-fixture";
const target = {
	backend: { kind: "local", deviceId: "local", paths: targetPathSemantics("posix") },
	workspace: { deviceId: "local", cwd: root, rootPath: root },
} as unknown as Parameters<typeof gitManagementService>[0];

afterAll(() => mock.restore());
const releaseStage = () => release?.();
beforeEach(() => {
	calls.length = 0;
	routed = true;
	release = () => {};
});
afterEach(clearStatusCache);

test("a local target stays in-process unless git.workspace routes to the executor", async () => {
	routed = false;
	expect(await gitManagementService(target)).toBe(gitService);
	routed = true;
	expect(await gitManagementService(target)).not.toBe(gitService);
});

test("executor status results are scoped locally and dropped by local invalidation", async () => {
	expect(JSON.parse(localExecutorGitStatusQueryKey(root))).toEqual([
		...JSON.parse(getLocalGitStatusQueryKey(root)),
		"local-executor",
	]);
	const first = await getGitWorkspaceStatus(target);
	expect(first.files.map((file) => file.path)).toEqual(["a"]);
	await getGitWorkspaceStatus(target);
	expect(calls.map((call) => call.operation)).toEqual(["status"]);
	// An in-process write to the tree (a tool edit) must reach the executor's result.
	invalidateStatus(root);
	await getGitWorkspaceStatus(target);
	expect(calls.map((call) => call.operation)).toEqual(["status", "status"]);
	expect(calls[0]).toMatchObject({ cwd: root, expectedRoot: root });
});

test("executor writes wait for the in-process worktree lock and invalidate local results", async () => {
	release = undefined;
	const events: string[] = [];
	const listener = (event: { queryKey: string }) => {
		events.push(event.queryKey);
	};
	eventBus.on("git:workspace_invalidated", listener);
	try {
		const git = await gitManagementService(target);
		const order: string[] = [];
		let unlock: () => void = () => {};
		const held = withWorktreeLock(root, async () => {
			order.push("in-process");
			await new Promise<void>((resolve) => {
				unlock = resolve;
			});
		});
		const write = git.stageFiles(root, ["a"]).then(() => order.push("executor"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(calls).toHaveLength(0);
		unlock();
		await held;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(calls.map((call) => call.operation)).toEqual(["stage"]);
		releaseStage();
		await write;
		expect(order).toEqual(["in-process", "executor"]);
		expect(events).toContain(getLocalGitStatusQueryKey(root));
		expect(events).toContain(localExecutorGitStatusQueryKey(root));
	} finally {
		eventBus.off("git:workspace_invalidated", listener);
	}
});
