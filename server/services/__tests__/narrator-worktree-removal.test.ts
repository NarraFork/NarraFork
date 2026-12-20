import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorktreeDependent } from "@shared/narrator-worktrees";
import { sqlite } from "../../db";
import { LocalBackend } from "../../lib/agent/execution/local-backend";
import { createAgentWorktreeTools } from "../../lib/agent/tools/worktree";
import type { ToolContext } from "../../lib/agent/types";
import { getNarraforkPath } from "../../lib/narrafork-home";
import { safeSpawn } from "../../lib/spawn";
import { worktreeProposalHash } from "../narrator-worktree-journal";
import {
	NarratorWorktreeService,
	WORKTREE_MAX_OUTPUT_BYTES,
	type WorktreeRegistrationSnapshot,
	type WorktreeRetirementPorts,
	type WorktreeServicePorts,
	type WorktreeTarget,
} from "../narrator-worktree-service";
import { maintainProtectionIndex } from "../resource-protection-index";
import { type LifecycleGuardPorts, withLifecycleGuardPorts } from "../worktree-lifecycle-guard";

let temporary: string;
let source: string;
let worktreePath: string;
let target: WorktreeTarget;
let ports: WorktreeServicePorts<string>;
let service: NarratorWorktreeService<string>;
let calls: string[];
let dependents: WorktreeDependent[];
let registration: {
	id: string;
	createRequestId?: string;
	state: "preparing" | "ready" | "unknown";
} | null;
let containers: number;
let failGit: boolean;
let snapshot: WorktreeRegistrationSnapshot | null;
let revision: number;
const signal = () => new AbortController().signal;

async function git(args: string[], cwd = source) {
	const result = await safeSpawn({
		cmd: ["git", "-C", cwd, ...args],
		timeout: 10_000,
		maxOutputBytes: WORKTREE_MAX_OUTPUT_BYTES,
	});
	if (result.exitCode !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

/** The guard's real protection index must never be consulted by a fixture test. */
const guardPorts: LifecycleGuardPorts = {
	readClaims: async () => ({ complete: true, claims: [] }),
	canonicalPath: async (path) => path,
	pathIdentity: async (path) => {
		const node = await lstat(path).catch(() => null);
		return node ? `${node.dev}:${node.ino}` : null;
	},
};

beforeEach(async () => {
	temporary = await mkdtemp(join(await realpath(tmpdir()), "narrafork-worktree-removal-"));
	source = join(temporary, "repo");
	worktreePath = join(source, ".worktrees", "feature");
	await mkdir(source);
	await git(["init", "-b", "main"]);
	await writeFile(join(source, "tracked.txt"), "committed\n");
	await git(["add", "tracked.txt"]);
	await git(["-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "-m", "initial"]);
	await mkdir(join(source, ".worktrees"));
	await writeFile(join(source, ".gitignore"), ".worktrees/\n");
	await git(["worktree", "add", "-b", "feature", worktreePath]);
	target = {
		workspace: {
			deviceId: "local",
			cwd: source,
			rootPath: source,
			workspaceKey: "workspace",
			repositoryKey: "repository",
			state: "ready",
			capabilities: { read: true, write: true },
		},
		backend: new LocalBackend(),
		repositoryPath: join(source, ".git"),
	};
	calls = [];
	dependents = [];
	registration = { id: "registration", createRequestId: "request", state: "ready" };
	containers = 0;
	failGit = false;
	snapshot = null;
	revision = 4;
	const retirement: WorktreeRetirementPorts = {
		inspect: async () => {
			calls.push("inspect");
			return {
				registration,
				dependents,
				inventory: {
					backgroundTasks: 0,
					browserSessions: 0,
					terminals: 0,
					containers,
					volumeSnapshots: 0,
					treeSnapshots: 2,
				},
				truncated: false,
				revision,
			};
		},
		relocate: async (input) => {
			calls.push(`relocate:${input.mode}:${input.dependent.id}`);
			return { relocated: true };
		},
		stopRuntime: async (input) => {
			calls.push(`stopRuntime:${input.dependent.id}`);
			return { cancelledTasks: 1, closedBrowsers: 0 };
		},
		archiveSubagent: async (dependent) => {
			calls.push(`archive:${dependent.id}`);
		},
		releaseAttachments: async () => {
			calls.push("releaseAttachments");
			return { closedTerminals: 1 };
		},
		releaseRegistration: async (input) => {
			calls.push("releaseRegistration");
			snapshot = {
				id: input.registrationId,
				ownerNarratorId: "narrator",
				deviceId: "local",
				repositoryKey: "repository",
				worktreePath: input.worktreePath,
				createRequestId: "request",
				scopeKind: "standalone",
				scopeProjectId: null,
				scopeOwnerUserId: "user",
				ownershipRevision: 0,
				state: "ready",
				containerConfig: null,
				createdAt: new Date().toISOString(),
			};
			return snapshot;
		},
		assertRetirementReady: () => {},
		prepareUnregistered: async () => {},
		markDispatching: async () => {},
		markGitRemoved: async () => {},
		finishRetirement: async () => {},
		restoreRetirement: async () => {
			calls.push("restoreRegistration");
		},
		pendingRetirement: async () => null,
		markVerifiedReady: async () => {},
		releasePathRows: async () => {
			calls.push("releasePathRows");
			return 2;
		},
	};
	ports = {
		authorize: async () => target,
		withRevision: async (_id, expected, action) => {
			expect(expected).toBe(revision);
			return action();
		},
		withRepositoryLock: async (_key, action) => action(),
		journal: {
			read: async () => null,
			claim: async () => {
				throw new Error("removal must not claim a creation receipt");
			},
			save: async () => undefined,
		},
		runGit: (workspace, args, abort, writing, scope, env, stdoutStream) => {
			if (writing) calls.push(`git:${args.join(" ")}`);
			if (failGit && writing)
				return Promise.resolve({ stdout: "", stderr: "fatal: nope", exitCode: 1 });
			const cwd =
				scope?.kind === "directory"
					? scope.path
					: scope?.kind === "repository"
						? source
						: (workspace.workspace.rootPath ?? source);
			return safeSpawn({
				cmd: ["git", "--no-optional-locks", "-C", cwd, ...args],
				// As the production runner: the service's extra environment on top of the host's.
				...(env ? { env: { ...process.env, ...env } } : {}),
				timeout: 10_000,
				maxOutputBytes: WORKTREE_MAX_OUTPUT_BYTES,
				stdoutStream,
				signal: abort,
			});
		},
		retirement,
	};
	service = new NarratorWorktreeService(ports);
});

afterEach(async () => {
	await rm(temporary, { recursive: true, force: true });
});

const run = <T>(action: () => Promise<T>): Promise<T> =>
	withLifecycleGuardPorts(guardPorts, action);

const removalPlan = () =>
	run(() =>
		service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		),
	);
describe("RemoveWorktree agent tool", () => {
	async function invoke(
		preview = false,
		fence = () => {
			calls.push("approved");
		},
	) {
		const tool = createAgentWorktreeTools(service, async (ctx) => ctx.userId ?? "").find(
			(item) => item.name === "RemoveWorktree",
		);
		if (!tool) throw new Error("Missing RemoveWorktree");
		const digest = preview ? undefined : (await removalPlan()).digest;
		const ctx: ToolContext = {
			narratorId: "narrator",
			userId: "actor",
			cwd: source,
			locale: "en",
			signal: signal(),
			requestPermission: async () => ({ behavior: "deny" }),
			worktreeRemovalAuthorization: digest
				? { mode: "user", path: worktreePath, digest }
				: undefined,
			assertFinalExecutionPermission: fence,
			workspaceContext: {
				revision: 4,
				deviceId: "local",
				cwd: source,
				pathFlavor: process.platform === "win32" ? "windows" : "posix",
				contextKey: "context",
				git: { workspaceKey: "workspace", repositoryKey: "repository", rootPath: source },
				capabilities: { switchDirectory: true },
			},
		};
		const result = await run(async () => tool.execute({ path: worktreePath, preview }, ctx));
		return JSON.parse(result.output);
	}
	test("previews without writing and retires only the exact checkout, keeping its branch", async () => {
		const head = await git(["rev-parse", "feature"]);
		expect(await invoke(true)).toMatchObject({
			preview: true,
			canRemove: true,
			worktree: { path: worktreePath, head },
		});
		expect(calls).toEqual(["inspect"]);
		expect(await invoke()).toMatchObject({ outcome: "removed", worktree: { path: worktreePath } });
		expect(calls.slice(0, 5)).toEqual([
			"inspect",
			"inspect",
			"inspect",
			"approved",
			"releaseAttachments",
		]);
		expect(await lstat(worktreePath).catch(() => null)).toBeNull();
		expect(await git(["rev-parse", "feature"])).toBe(head);
	});
	test("rejects changed, unregistered and uncertain worktrees without a force path", async () => {
		expect((await invoke(true)).canRemove).toBe(true);
		registration = null;
		expect((await invoke(true)).canRemove).toBe(false);
		expect((await invoke()).error.code).toBe("WORKTREE_REMOVAL_ACKNOWLEDGEMENT_REQUIRED");
		registration = { id: "registration", state: "unknown" };
		expect((await invoke()).error.code).toBe("WORKTREE_REMOVAL_RECOVERY_REQUIRED");
		registration.state = "ready";
		await writeFile(join(worktreePath, "new.txt"), "new");
		expect((await invoke()).error.code).toBe("WORKTREE_REMOVAL_FORCE_REQUIRED");
		expect(calls.every((step) => step === "inspect")).toBe(true);
	});
	test("a queued team work item blocks both preview and a previously approved removal", async () => {
		const retirement = ports.retirement;
		if (!retirement) throw new Error("Missing retirement fixture");
		expect((await invoke(true)).canRemove).toBe(true);
		const inspect = retirement.inspect;
		retirement.inspect = async (input) => {
			const plan = await inspect(input);
			if (plan.registration) plan.registration = { ...plan.registration, unfinishedTeamItem: true };
			return plan;
		};
		expect((await invoke(true)).canRemove).toBe(false);
		expect((await invoke()).error.code).toBe("TEAM_WORK_ITEM_NOT_FINISHED");
		expect(calls).toEqual(Array(4).fill("inspect"));
	});

	test("initialized submodules block clean removal before dependents or registration change", async () => {
		const nested = join(temporary, "nested");
		await mkdir(nested);
		await git(["init", "-q", "-b", "main"], nested);
		await git(
			["-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "--allow-empty", "-m", "base"],
			nested,
		);
		await git(
			["-c", "protocol.file.allow=always", "submodule", "add", "-q", "--", nested, "sub"],
			worktreePath,
		);
		await git(
			["-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "-m", "add submodule"],
			worktreePath,
		);
		expect(await git(["status", "--porcelain"], worktreePath)).toBe("");
		expect(await invoke(true)).toMatchObject({
			canRemove: false,
			blockers: [{ code: "WORKTREE_REMOVAL_SUBMODULES" }],
		});
		expect((await invoke()).error.code).toBe("WORKTREE_REMOVAL_SUBMODULES");
		expect(calls).toEqual(Array(3).fill("inspect"));
		expect(await git(["rev-parse", "--is-inside-work-tree"], worktreePath)).toBe("true");
		// A dirty checkout still has a separate, explicitly confirmed UI path. The tool
		// never supplies force or loss evidence on the user's behalf.
		await writeFile(join(worktreePath, "unstaged"), "uncommitted");
		const plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
		expect(plan.status).toBe("ready");
		expect(plan.confirmations).toEqual(["force"]);
		expect((await invoke()).error.code).toBe("WORKTREE_REMOVAL_FORCE_REQUIRED");
		expect(
			(
				await run(() =>
					service.remove(
						"actor",
						"narrator",
						{
							workspaceKey: "workspace",
							path: worktreePath,
							expectedRevision: plan.expectedRevision,
							force: true,
							planDigest: plan.digest,
							confirmedLoss: {
								digest: plan.digest,
								head: plan.worktree.head,
								dirtyFileCount: 1,
								unreachableCommits: 0,
							},
						},
						signal(),
					),
				)
			).outcome,
		).toBe("removed");
	});
	test("large ordinary index entries do not consume the gitlink budget; split and incomplete records are checked", async () => {
		await writeFile(join(worktreePath, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n');
		await git(["add", ".gitmodules"], worktreePath);
		await git(
			["-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "-m", "submodule declaration"],
			worktreePath,
		);
		const original = ports.runGit;
		if (!original) throw new Error("Missing Git fixture");
		const regular = Buffer.from(`H 100644 ${"a".repeat(40)} 0\tregular-file\0`.repeat(1000));
		const link = Buffer.from(`H 160000 ${"b".repeat(40)} 0\tsub\0`);
		let incomplete = false;
		ports.runGit = async (...args) => {
			if (args[1][0] !== "ls-files") return original(...args);
			const stream = args[6];
			if (!stream) throw new Error("The index must be streamed");
			for (let i = 0; i < 100; i++) expect(await stream.onChunk(regular)).not.toBe(false);
			await stream.onChunk(link.subarray(0, 3));
			if (!incomplete) await stream.onChunk(link.subarray(3));
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		expect((await invoke(true)).canRemove).toBe(true);
		incomplete = true;
		expect((await invoke(true)).blockers[0]?.code).toBe("WORKTREE_REMOVAL_STATUS_UNAVAILABLE");
		incomplete = false;
		await mkdir(join(worktreePath, "sub", ".git"), { recursive: true });
		expect((await invoke(true)).blockers[0]?.code).toBe("WORKTREE_REMOVAL_SUBMODULES");
	});
	test("rechecks the human approval, workspace revision and live inventory before retirement", async () => {
		const result = await invoke(false, () => {
			throw new Error("approval revoked");
		});
		expect(result.error).toBeDefined();
		revision++;
		expect((await invoke()).error.code).toBe("WORKTREE_REMOVAL_STALE");
		revision--;
		const retirement = ports.retirement;
		if (!retirement) throw new Error("Missing retirement fixture");
		const inspect = retirement.inspect;
		retirement.inspect = async (input) => {
			const plan = await inspect(input);
			plan.inventory.terminals = 1;
			return plan;
		};
		expect((await invoke()).error.code).toBe("WORKTREE_REMOVAL_BUSY");
		expect(calls).toEqual(Array(6).fill("inspect"));
	});
});
describe("worktree removal plan", () => {
	test("reports state, effects and dependents without writing anything", async () => {
		dependents = [
			{ id: "narrator", title: "Self", status: "idle", kind: "self", running: false },
			{
				id: "sub",
				title: "Sub",
				status: "archived",
				kind: "subagent",
				running: false,
			},
		];
		const plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
		expect(plan.status).toBe("ready");
		expect(plan.worktree).toMatchObject({
			mode: "remove",
			present: true,
			registered: true,
			registrationId: "registration",
			dirty: false,
		});
		expect(plan.worktree.branch).toBe("refs/heads/feature");
		expect(plan.dependents).toHaveLength(2);
		expect(plan.inventory.treeSnapshots).toBe(2);
		expect(plan.confirmations).toEqual([]);
		expect(plan.expectedRevision).toBe(4);
		expect(calls).toEqual(["inspect"]);
		expect(await lstat(worktreePath).then(() => true)).toBe(true);
	});

	test("blocks on a root conversation that still records the directory", async () => {
		dependents = [
			{ id: "narrator", title: "Self", status: "idle", kind: "self", running: false },
			{ id: "other", title: "Other", status: "idle", kind: "primary", running: false },
		];
		const plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
		expect(plan.status).toBe("blocked");
		expect(plan.blockers[0]).toMatchObject({
			code: "WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED",
			params: { count: 1 },
		});
		expect(plan.blockers[0]?.dependents?.map((item) => item.id)).toEqual(["other"]);
	});

	test("blocks on a running subagent and on the requesting session itself", async () => {
		dependents = [
			{ id: "narrator", title: "Self", status: "working", kind: "self", running: true },
			{ id: "sub", title: "Sub", status: "working", kind: "subagent", running: true },
		];
		const plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
		expect(plan.blockers.map((blocker) => blocker.code)).toEqual([
			"WORKTREE_REMOVAL_BUSY",
			"WORKTREE_REMOVAL_DEPENDENT_RUNNING",
		]);
	});

	test("blocks while a container or volume snapshot still owns the resource", async () => {
		containers = 1;
		const plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
		expect(plan.blockers[0]?.code).toBe("WORKTREE_REMOVAL_RESOURCE_IN_USE");
	});

	test("asks for confirmation only when the checkout is dirty or unregistered", async () => {
		await writeFile(join(worktreePath, "dirty.txt"), "uncommitted\n");
		let plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
		expect(plan.worktree.dirty).toBe(true);
		expect(plan.worktree.dirtyFileCount).toBeGreaterThan(0);
		expect(plan.confirmations).toEqual(["force"]);
		registration = null;
		plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
		expect(plan.confirmations).toEqual(["force", "acknowledgeUnregistered"]);
	});

	test("refuses the repository's own working tree", async () => {
		await git(["worktree", "add", "-b", "second", join(temporary, "second")]);
		const plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: source },
			signal(),
		);
		expect(plan.blockers[0]?.code).toBe("WORKTREE_REMOVAL_MAIN_ROOT");
	});
});

describe("worktree removal", () => {
	test("retires sessions and runtime before Git, then cleans path rows", async () => {
		dependents = [
			{ id: "narrator", title: "Self", status: "idle", kind: "self", running: false },
			{ id: "sub", title: "Sub", status: "archived", kind: "subagent", running: false },
			{ id: "old", title: "Old", status: "archived", kind: "primary", running: false },
		];
		const { digest } = await removalPlan();
		const result = await run(() =>
			service.remove(
				"actor",
				"narrator",
				{
					expectedRevision: 4,
					planDigest: digest,
					workspaceKey: "workspace",
					path: worktreePath,
				},
				signal(),
			),
		);
		expect(result.outcome).toBe("removed");
		expect(result.effects).toMatchObject({
			relocated: 3,
			archivedSubagents: 1,
			closedTerminals: 1,
			removedTreeSnapshots: 2,
		});
		expect(result.relocatedTo).toBe(source);
		// The checkout is gone, and the requesting session left it through a real switch.
		expect(await lstat(worktreePath).catch(() => null)).toBeNull();
		expect(calls).toEqual([
			"inspect",
			"inspect",
			"stopRuntime:narrator",
			"relocate:switch:narrator",
			"stopRuntime:sub",
			"archive:sub",
			"relocate:repair:sub",
			"stopRuntime:old",
			"relocate:repair:old",
			"releaseAttachments",
			"releaseRegistration",
			`git:worktree remove -- ${worktreePath}`,
			"releasePathRows",
		]);
	});

	test("a stale expected revision is refused before anything is written", async () => {
		revision = 9;
		await expect(
			run(() =>
				service.remove(
					"actor",
					"narrator",
					{ expectedRevision: 4, workspaceKey: "workspace", path: worktreePath },
					signal(),
				),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_STALE" });
		expect(calls).toEqual(["inspect"]);
	});

	test("uncommitted changes need the explicit force confirmation", async () => {
		await writeFile(join(worktreePath, "dirty.txt"), "uncommitted\n");
		await expect(
			run(() =>
				service.remove(
					"actor",
					"narrator",
					{ expectedRevision: 4, workspaceKey: "workspace", path: worktreePath },
					signal(),
				),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_FORCE_REQUIRED" });
		const head = await git(["rev-parse", "HEAD"], worktreePath);
		const { digest } = await removalPlan();
		const result = await run(() =>
			service.remove(
				"actor",
				"narrator",
				{
					expectedRevision: 4,
					workspaceKey: "workspace",
					path: worktreePath,
					force: true,
					planDigest: digest,
					confirmedLoss: { digest, head, dirtyFileCount: 1, unreachableCommits: 0 },
				},
				signal(),
			),
		);
		expect(result.outcome).toBe("removed");
		expect(calls).toContain(`git:worktree remove --force -- ${worktreePath}`);
	});

	test("an unregistered checkout needs an explicit acknowledgement", async () => {
		registration = null;
		await expect(
			run(() =>
				service.remove(
					"actor",
					"narrator",
					{ expectedRevision: 4, workspaceKey: "workspace", path: worktreePath },
					signal(),
				),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_ACKNOWLEDGEMENT_REQUIRED" });
		const { digest } = await removalPlan();
		const result = await run(() =>
			service.remove(
				"actor",
				"narrator",
				{
					expectedRevision: 4,
					workspaceKey: "workspace",
					path: worktreePath,
					acknowledgeUnregistered: true,
					planDigest: digest,
				},
				signal(),
			),
		);
		expect(result.outcome).toBe("removed");
	});

	test("a deleted checkout only loses its Git entry, removed by path", async () => {
		await rm(worktreePath, { recursive: true, force: true });
		const { digest } = await removalPlan();
		const result = await run(() =>
			service.remove(
				"actor",
				"narrator",
				{ planDigest: digest, expectedRevision: 4, workspaceKey: "workspace", path: worktreePath },
				signal(),
			),
		);
		expect(result.outcome).toBe("removed");
		expect(result.effects.prunedRegistrations).toBe(1);
		expect(calls).toContain(`git:worktree remove -- ${worktreePath}`);
		expect(await git(["worktree", "list", "--porcelain"])).not.toContain(worktreePath);
	});

	test("a failed Git removal restores the owner row when the original checkout is intact", async () => {
		failGit = true;
		const { digest } = await removalPlan();
		await expect(
			run(() =>
				service.remove(
					"actor",
					"narrator",
					{
						planDigest: digest,
						expectedRevision: 4,
						workspaceKey: "workspace",
						path: worktreePath,
					},
					signal(),
				),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_FAILED" });
		expect(calls).toContain("restoreRegistration");
		expect(calls).not.toContain("releasePathRows");
		expect(await lstat(worktreePath).then(() => true)).toBe(true);
	});

	test("a path that is already fully gone reports already_absent", async () => {
		await rm(worktreePath, { recursive: true, force: true });
		await git(["worktree", "prune"]);
		registration = null;
		const result = await run(() =>
			service.remove(
				"actor",
				"narrator",
				{ expectedRevision: 4, workspaceKey: "workspace", path: worktreePath },
				signal(),
			),
		);
		expect(result.outcome).toBe("already_absent");
		expect(calls).not.toContain("releaseRegistration");
		expect(calls).not.toContain("releasePathRows");
	});

	test("a known protection conflict blocks before any retirement side effects", async () => {
		const protectedPorts: LifecycleGuardPorts = {
			...guardPorts,
			readClaims: async () => ({
				complete: true,
				claims: [{ kind: "narrator", id: "late", deviceId: "local", path: worktreePath }],
			}),
		};
		await expect(
			withLifecycleGuardPorts(protectedPorts, () =>
				service.remove(
					"actor",
					"narrator",
					{ expectedRevision: 4, workspaceKey: "workspace", path: worktreePath },
					signal(),
				),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_PROTECTED" });
		expect(calls).toEqual(["inspect"]);
		expect(calls).not.toContain("releasePathRows");
		expect(await lstat(worktreePath).then((node) => node.isDirectory())).toBe(true);
	});

	test("a checkout Git no longer lists is left on disk and only its rows are retired", async () => {
		registration = null;
		// Losing the admin entry is what makes Git forget a checkout that is still there.
		await rm(join(source, ".git", "worktrees", "feature"), { recursive: true, force: true });
		expect(await git(["worktree", "list", "--porcelain"])).not.toContain(worktreePath);
		expect(await lstat(worktreePath).then((node) => node.isDirectory())).toBe(true);
		const plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
		expect(plan.worktree.mode).toBe("rows");
		expect(plan.confirmations).toEqual([]);
	});

	test("refuses a path Git never listed and NarraFork never registered", async () => {
		// `rows` removal still closes terminals and moves sessions, so an ordinary directory
		// must not reach it: only the managed namespace or a durable owner row is a target.
		registration = null;
		const plain = join(source, "src");
		await mkdir(plain, { recursive: true });
		const plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: plain },
			signal(),
		);
		expect(plan.worktree.mode).toBe("rows");
		expect(plan.status).toBe("blocked");
		expect(plan.blockers.map((item) => item.code)).toContain("WORKTREE_REMOVAL_UNKNOWN_PATH");
		await expect(
			service.remove(
				"actor",
				"narrator",
				{ expectedRevision: 4, workspaceKey: "workspace", path: plain },
				signal(),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_UNKNOWN_PATH" });
		expect(calls).not.toContain("releaseAttachments");
		expect(calls).not.toContain("releasePathRows");
		expect(await lstat(plain).then((node) => node.isDirectory())).toBe(true);
	});

	test("an unregistered deleted checkout is cleared by path; sibling stale entries stay", async () => {
		// `git worktree prune` has no path argument, so it is never used.
		registration = null;
		const other = join(source, ".worktrees", "other");
		await git(["worktree", "add", "-b", "other", other]);
		await rm(worktreePath, { recursive: true, force: true });
		await rm(other, { recursive: true, force: true });
		const plan = await service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
		expect(plan.worktree.mode).toBe("prune");
		expect(plan.worktree.pruneSiblings).toBe(0);
		const result = await service.remove(
			"actor",
			"narrator",
			{
				expectedRevision: 4,
				workspaceKey: "workspace",
				path: worktreePath,
				acknowledgeUnregistered: true,
				planDigest: plan.digest,
			},
			signal(),
		);
		expect(result.outcome).toBe("removed");
		expect(result.effects.prunedRegistrations).toBe(1);
		expect(await git(["worktree", "list", "--porcelain"])).toContain(other);
	});

	test("a session that had already left is not reported as relocated", async () => {
		dependents = [{ id: "old", title: "Old", status: "archived", kind: "primary", running: false }];
		const retirement = ports.retirement;
		if (!retirement) throw new Error("fixture must wire retirement");
		const original = retirement.relocate;
		retirement.relocate = async (input) => {
			calls.push(`relocate:${input.mode}:${input.dependent.id}`);
			return { relocated: false };
		};
		try {
			const result = await service.remove(
				"actor",
				"narrator",
				{
					planDigest: (await removalPlan()).digest,
					expectedRevision: 4,
					workspaceKey: "workspace",
					path: worktreePath,
				},
				signal(),
			);
			expect(result.effects.relocated).toBe(0);
		} finally {
			retirement.relocate = original;
		}
	});
});

/**
 * Holes the Teams G1 reviews found in a parallel removal design, checked against this
 * channel. Each test fails on the channel as first merged (#493).
 */
describe("worktree removal hardening", () => {
	const removeRequest = (extra: Record<string, unknown> = {}) => ({
		expectedRevision: 4,
		workspaceKey: "workspace",
		path: worktreePath,
		...extra,
	});

	test("self relocation still checks the Git list against the common repository after removal", async () => {
		target.workspace.rootPath = worktreePath;
		target.workspace.cwd = worktreePath;
		dependents = [{ id: "narrator", kind: "self", running: false, title: null, status: "idle" }];
		const { digest } = await removalPlan();
		const result = await run(() =>
			service.remove("actor", "narrator", removeRequest({ planDigest: digest }), signal()),
		);
		expect(result.outcome).toBe("removed");
		expect(result.effects.relocated).toBe(1);
		expect(result.relocatedTo).toBe(source);
	});

	test("an already-clean checkout is not authority to remove its replacement", async () => {
		const { digest } = await removalPlan();
		const missing = await run(() =>
			service.remove("actor", "narrator", removeRequest(), signal()),
		).catch((error: unknown) => error);
		expect(missing).toMatchObject({ code: "WORKTREE_REMOVAL_CHANGED" });
		registration = { id: "registration", state: "ready", createRequestId: "replacement" };
		const stale = await run(() =>
			service.remove("actor", "narrator", removeRequest({ planDigest: digest }), signal()),
		).catch((error: unknown) => error);
		expect(stale).toMatchObject({ code: "WORKTREE_REMOVAL_CHANGED" });
		expect(calls.every((step) => step === "inspect")).toBe(true);
	});

	test("a new claim at the final reservation rolls back before Git", async () => {
		const { digest } = await removalPlan();
		const guard: LifecycleGuardPorts = {
			...guardPorts,
			readClaims: async () => ({
				complete: true,
				claims: calls.includes("releaseRegistration")
					? [{ kind: "narrator", id: "late", deviceId: "local", path: worktreePath }]
					: [],
			}),
		};
		const failure = await withLifecycleGuardPorts(guard, () =>
			service.remove("actor", "narrator", removeRequest({ planDigest: digest }), signal()),
		).catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "RESOURCE_PROTECTED" });
		expect(calls).toContain("restoreRegistration");
		expect(calls.some((step) => step.startsWith("git:"))).toBe(false);
	});
	test("a request cancelled after Git was dispatched still finishes; the row is not restored", async () => {
		const controller = new AbortController();
		const runGit = ports.runGit;
		if (!runGit) throw new Error("fixture must wire runGit");
		ports.runGit = async (workspace, args, abort, writing, scope, ...rest) => {
			const result = await runGit(workspace, args, abort, writing, scope, ...rest);
			// The client disconnects while Git deletes the checkout.
			if (writing && args[0] === "worktree") controller.abort();
			return result;
		};
		const { digest } = await removalPlan();
		const result = await run(() =>
			service.remove("actor", "narrator", removeRequest({ planDigest: digest }), controller.signal),
		);
		expect(result.outcome).toBe("removed");
		expect(calls).not.toContain("restoreRegistration");
		expect(calls).toContain("releasePathRows");
		expect(await lstat(worktreePath).catch(() => null)).toBeNull();
	});

	test("force removes exactly the loss the person confirmed; anything that grew is refused", async () => {
		await writeFile(join(worktreePath, "dirty.txt"), "uncommitted\n");
		const plan = await run(() =>
			service.planRemoval(
				"actor",
				"narrator",
				{ workspaceKey: "workspace", path: worktreePath },
				signal(),
			),
		);
		expect(plan.worktree).toMatchObject({ dirtyFileCount: 1, dirtyExact: true });
		const confirmedLoss = {
			digest: plan.digest,
			head: plan.worktree.head,
			dirtyFileCount: 1,
			unreachableCommits: 0,
		};
		// A bare force is not a confirmation of anything in particular.
		await expect(
			run(() => service.remove("actor", "narrator", removeRequest({ force: true }), signal())),
		).rejects.toThrow();
		await writeFile(join(worktreePath, "late.txt"), "written after the confirmation\n");
		await expect(
			run(() =>
				service.remove(
					"actor",
					"narrator",
					removeRequest({ force: true, confirmedLoss }),
					signal(),
				),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_CHANGED" });
		// An inflated confirmation is not the report either.
		await expect(
			run(() =>
				service.remove(
					"actor",
					"narrator",
					removeRequest({ force: true, confirmedLoss: { ...confirmedLoss, dirtyFileCount: 99 } }),
					signal(),
				),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_CHANGED" });
		expect(calls).not.toContain("releaseRegistration");
		expect(await lstat(join(worktreePath, "late.txt")).then(() => true)).toBe(true);
		const { digest } = await removalPlan();
		const result = await run(() =>
			service.remove(
				"actor",
				"narrator",
				removeRequest({
					force: true,
					planDigest: digest,
					confirmedLoss: { ...confirmedLoss, digest, dirtyFileCount: 2 },
				}),
				signal(),
			),
		);
		expect(result.outcome).toBe("removed");
	});

	test("a status probe that fails or is killed blocks removal instead of reading as clean", async () => {
		await writeFile(join(worktreePath, "unsaved.txt"), "x\n");
		const runGit = ports.runGit;
		if (!runGit) throw new Error("fixture must wire runGit");
		ports.runGit = async (workspace, args, abort, writing, scope, ...rest) =>
			args[0] === "status"
				? { stdout: "", stderr: "", exitCode: 143 }
				: runGit(workspace, args, abort, writing, scope, ...rest);
		const plan = await run(() =>
			service.planRemoval(
				"actor",
				"narrator",
				{ workspaceKey: "workspace", path: worktreePath },
				signal(),
			),
		);
		expect(plan.status).toBe("blocked");
		expect(plan.blockers.map((item) => item.code)).toContain("WORKTREE_REMOVAL_STATUS_UNAVAILABLE");
		await expect(
			run(() => service.remove("actor", "narrator", removeRequest(), signal())),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_STATUS_UNAVAILABLE" });
		expect(calls).not.toContain("releaseRegistration");
		expect(await lstat(join(worktreePath, "unsaved.txt")).then(() => true)).toBe(true);
	});

	test("commits only a detached HEAD reaches are a loss that must be confirmed", async () => {
		await git(["checkout", "-q", "--detach"], worktreePath);
		await writeFile(join(worktreePath, "only-here.txt"), "x\n");
		await git(["add", "only-here.txt"], worktreePath);
		await git(
			["-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "-qm", "detached"],
			worktreePath,
		);
		const head = await git(["rev-parse", "HEAD"], worktreePath);
		const plan = await run(() =>
			service.planRemoval(
				"actor",
				"narrator",
				{ workspaceKey: "workspace", path: worktreePath },
				signal(),
			),
		);
		expect(plan.worktree).toMatchObject({
			detached: true,
			dirtyFileCount: 0,
			unreachableCommits: 1,
		});
		expect(plan.confirmations).toContain("force");
		await expect(
			run(() => service.remove("actor", "narrator", removeRequest(), signal())),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_FORCE_REQUIRED" });
		expect(await lstat(worktreePath).then(() => true)).toBe(true);
		const result = await run(() =>
			service.remove(
				"actor",
				"narrator",
				removeRequest({
					force: true,
					planDigest: plan.digest,
					confirmedLoss: { digest: plan.digest, head, dirtyFileCount: 0, unreachableCommits: 1 },
				}),
				signal(),
			),
		);
		expect(result.outcome).toBe("removed");
	});

	test("a replacement ref claiming a branch reaches the detached commit still needs confirmation", async () => {
		await git(["checkout", "-q", "--detach"], worktreePath);
		await writeFile(join(worktreePath, "only-here.txt"), "x\n");
		await git(["add", "only-here.txt"], worktreePath);
		await git(
			["-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "-qm", "detached"],
			worktreePath,
		);
		const head = await git(["rev-parse", "HEAD"], worktreePath);
		// main's tip replaced by a copy that also lists the detached commit as a parent: git with
		// replacements would say a branch keeps it.
		const tip = await git(["rev-parse", "main"]);
		const body = await git(["cat-file", "commit", tip]);
		const fake = join(temporary, "replacement-commit");
		await writeFile(fake, `${body.replace(/^(tree [0-9a-f]+)$/m, `$1\nparent ${head}`)}\n`);
		await git(["replace", tip, await git(["hash-object", "-t", "commit", "-w", "--", fake])]);
		expect(await git(["rev-list", "--count", head, "--not", "--branches"])).toBe("0");
		const plan = await run(() =>
			service.planRemoval(
				"actor",
				"narrator",
				{ workspaceKey: "workspace", path: worktreePath },
				signal(),
			),
		);
		expect(plan.worktree).toMatchObject({ detached: true, unreachableCommits: 1 });
		expect(plan.confirmations).toContain("force");
		await expect(
			run(() => service.remove("actor", "narrator", removeRequest(), signal())),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_FORCE_REQUIRED" });
		expect(await lstat(worktreePath).then(() => true)).toBe(true);
	});

	test("commits a branch still holds are not a loss", async () => {
		await writeFile(join(worktreePath, "kept.txt"), "x\n");
		await git(["add", "kept.txt"], worktreePath);
		await git(
			["-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "-qm", "on branch"],
			worktreePath,
		);
		const plan = await run(() =>
			service.planRemoval(
				"actor",
				"narrator",
				{ workspaceKey: "workspace", path: worktreePath },
				signal(),
			),
		);
		expect(plan.worktree.unreachableCommits).toBe(0);
		expect(plan.confirmations).toEqual([]);
	});

	test("a deleted checkout removes only its own Git entry; other stale entries stay", async () => {
		const other = join(source, ".worktrees", "other");
		await git(["worktree", "add", "-b", "other", other]);
		await rm(worktreePath, { recursive: true, force: true });
		await rm(other, { recursive: true, force: true });
		const plan = await run(() =>
			service.planRemoval(
				"actor",
				"narrator",
				{ workspaceKey: "workspace", path: worktreePath },
				signal(),
			),
		);
		expect(plan.worktree).toMatchObject({ mode: "prune", pruneSiblings: 0 });
		const result = await run(() =>
			service.remove("actor", "narrator", removeRequest({ planDigest: plan.digest }), signal()),
		);
		expect(result.effects.prunedRegistrations).toBe(1);
		expect(calls).not.toContain("git:worktree prune");
		const listing = await git(["worktree", "list", "--porcelain"]);
		expect(listing).not.toContain(worktreePath);
		expect(listing).toContain(other);
	});

	test("rows mode never asks Git about a directory it does not list", async () => {
		// R1: a registered directory outside any repository. `git status` there fails, but
		// rows mode deletes nothing on disk, so there is nothing to measure.
		const sibling = join(temporary, "sibling");
		await mkdir(sibling);
		await writeFile(join(sibling, "data.txt"), "x");
		const runGit = ports.runGit;
		if (!runGit) throw new Error("fixture must wire runGit");
		const probes: string[][] = [];
		ports.runGit = async (workspace, args, abort, writing, scope) => {
			if (scope?.kind === "directory") probes.push(args);
			return runGit(workspace, args, abort, writing, scope);
		};
		const outside = await run(() =>
			service.planRemoval(
				"actor",
				"narrator",
				{ workspaceKey: "workspace", path: sibling },
				signal(),
			),
		);
		expect(outside.worktree.mode).toBe("rows");
		expect(outside.status).toBe("ready");
		expect(outside.blockers).toEqual([]);
		expect(outside.confirmations).toEqual([]);
		expect(outside.worktree).toMatchObject({ dirtyFileCount: 0, unreachableCommits: 0 });
		// R2: a plain directory under `.worktrees/` that Git does not list. `git status`
		// would walk up to the main checkout and report ITS changes as this path's loss.
		registration = null;
		const old = join(source, ".worktrees", "chapter-old");
		await mkdir(old);
		await writeFile(join(old, "notes.md"), "x");
		await writeFile(join(source, "tracked.txt"), "main edit\n");
		const legacy = await run(() =>
			service.planRemoval("actor", "narrator", { workspaceKey: "workspace", path: old }, signal()),
		);
		expect(legacy.worktree.mode).toBe("rows");
		expect(legacy.worktree).toMatchObject({ dirty: false, dirtyFileCount: 0 });
		expect(legacy.confirmations).toEqual([]);
		expect(probes).toEqual([]);
	});

	test("a session at the main checkout of the same repository does not block the removal", async () => {
		// Every session in this repository carries its repository key; only a claim inside
		// the checkout (or one that cannot be told apart from it) may protect it.
		const sameRepository: LifecycleGuardPorts = {
			...guardPorts,
			readClaims: async () => ({
				complete: true,
				claims: [
					{
						kind: "narrator",
						id: "root",
						deviceId: "local",
						path: source,
						repositoryKey: "repository",
					},
				],
			}),
			probeGitRoot: async (path) => ({ root: path, common: join(source, ".git") }),
		};
		const result = await withLifecycleGuardPorts(sameRepository, async () =>
			service.remove(
				"actor",
				"narrator",
				removeRequest({ planDigest: (await removalPlan()).digest }),
				signal(),
			),
		);
		expect(result.outcome).toBe("removed");
	});

	test("only the worktree's own creation receipt is waived, matched by its recorded request", async () => {
		const receipt = (requestId: string): LifecycleGuardPorts => ({
			...guardPorts,
			readClaims: async () => ({
				complete: true,
				claims: [
					{
						kind: "receipt",
						id: "/journal/creation.json",
						deviceId: "local",
						path: worktreePath,
						repositoryKey: "repository",
					},
				],
			}),
			receiptRequest: async () => ({ requestId, destination: worktreePath }),
		});
		// The fixture snapshot's createRequestId is "request".
		await expect(
			withLifecycleGuardPorts(receipt("someone-else"), () =>
				service.remove("actor", "narrator", removeRequest(), signal()),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_PROTECTED" });
		expect(calls).not.toContain("restoreRegistration");
		// An unreadable receipt proves nothing and keeps protecting.
		await expect(
			withLifecycleGuardPorts({ ...receipt("request"), receiptRequest: async () => null }, () =>
				service.remove("actor", "narrator", removeRequest(), signal()),
			),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_PROTECTED" });
		const result = await withLifecycleGuardPorts(receipt("request"), async () =>
			service.remove(
				"actor",
				"narrator",
				removeRequest({ planDigest: (await removalPlan()).digest }),
				signal(),
			),
		);
		expect(result.outcome).toBe("removed");
	});

	test("through the real protection index: its own legacy receipt is waived without an owner", async () => {
		// The receipt is matched by the request it records, so a deleted owner session
		// (owner_narrator_id set to null) cannot make the worktree unremovable.
		const directory = getNarraforkPath("worktree-requests");
		await mkdir(directory, { recursive: true });
		const file = join(directory, `${createHash("sha256").update(worktreePath).digest("hex")}.json`);
		const importReceipts = async () => {
			sqlite.exec(`UPDATE resource_protection_sources SET complete = 0, cursor = NULL
				WHERE source = 'receipt' AND source_id = ''`);
			for (let batch = 0; batch < 8; batch++) {
				await maintainProtectionIndex(performance.now() + 5000);
				const state = sqlite
					.query<{ complete: number }, []>(
						"SELECT complete FROM resource_protection_sources WHERE source = 'receipt' AND source_id = ''",
					)
					.get();
				if (state?.complete) return;
			}
			throw new Error("Receipt import did not complete");
		};
		const receipt = (requestId: string) =>
			JSON.stringify({
				proposalHash: "fixture",
				request: { requestId, destinationPath: worktreePath },
				repositoryKey: "repository",
				deviceId: "local",
				destination: worktreePath,
				expectedHead: "",
				dispatchState: "started",
			});
		try {
			await writeFile(file, receipt("someone-else"));
			await importReceipts();
			const failure = await service.remove("actor", "narrator", removeRequest(), signal()).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(failure).toMatchObject({ code: "WORKTREE_REMOVAL_PROTECTED" });
			await writeFile(file, receipt("request"));
			sqlite.exec("DELETE FROM resource_protection_paths WHERE source = 'receipt'");
			sqlite.exec(
				"DELETE FROM resource_protection_sources WHERE source = 'receipt' AND source_id != ''",
			);
			await importReceipts();
			const result = await service.remove(
				"actor",
				"narrator",
				removeRequest({ planDigest: (await removalPlan()).digest }),
				signal(),
			);
			expect(result.outcome).toBe("removed");
		} finally {
			await rm(file, { force: true });
			sqlite.exec("DELETE FROM resource_protection_paths WHERE source = 'receipt'");
			sqlite.exec(
				"DELETE FROM resource_protection_sources WHERE source = 'receipt' AND source_id != ''",
			);
		}
	});
});

// These exercises deliberately use the production retirement ports and protection index,
// not the fake inventory used in the individual command/permission tests above.
test("production preflight binds a clean session-owned checkout; an ignored file requires review", async () => {
	const { db } = await import("../../db");
	const { generateId } = await import("../../lib/id");
	const { narrators, users, narratorWhitelistDirs } = await import("../../db/schema");
	const { narratorWorktreeService: runtime } = await import("../narrator-worktree-runtime");
	const { prepareWorktreeRemovalDecision } = await import("../worktree-removal-decision");
	const { workspaceContextService } = await import("../workspace-context-service");
	const userId = generateId();
	const narratorId = generateId();
	const actor = { userId, isAdmin: false };
	const now = new Date().toISOString();
	await db
		.insert(users)
		.values({ id: userId, username: userId, passwordHash: "fixture", createdAt: now });
	await db.insert(narrators).values({
		id: narratorId,
		cwd: source,
		ownerUserId: userId,
		visibility: "private",
		writeAudience: "owner",
		title: "local fixture",
		createdAt: now,
		updatedAt: now,
	});
	const workspace = await workspaceContextService.get(narratorId);
	if (!workspace.git?.workspaceKey) throw Error("no git workspace");
	const path = join(source, ".worktrees", "production");
	const request = {
		workspaceKey: workspace.git.workspaceKey,
		expectedRevision: workspace.revision,
	};
	const created = await runtime.create(
		actor,
		narratorId,
		{
			...request,
			destinationPath: path,
			branch: { kind: "new", name: "isolated" },
			requestId: generateId(),
		},
		signal(),
	);
	expect(created).toMatchObject({ outcome: "created" });
	for (let n = 0; n < 3; n++) await maintainProtectionIndex(performance.now() + 5000);
	const check = () =>
		prepareWorktreeRemovalDecision({
			narratorId,
			userId,
			toolName: "RemoveWorktree",
			input: { path },
			locale: "zh-CN",
		});
	// A full grant for only the linked checkout should not require root-wide Git permissions.
	await db.insert(narratorWhitelistDirs).values({
		id: generateId(),
		narratorId,
		path,
		targetKind: "host",
		accessLevel: "full",
		createdAt: now,
	});
	(await import("../execution-policy/engine")).executionPolicyEngine.invalidate(narratorId);
	const decision = await check();
	expect(decision).toMatchObject({
		path,
		managedRoot: join(source, ".worktrees"),
		autoEligible: true,
	});
	await writeFile(join(source, ".git", "info", "exclude"), ".env\n");
	await writeFile(join(path, ".env"), "sample");
	const rejected = await check().catch((error: unknown) => error);
	expect(rejected).toMatchObject({ code: "WORKTREE_REMOVAL_IGNORED_CONFIRMATION_REQUIRED" });
	await rm(join(path, ".env"));
	await git(["switch", "-c", "replacement"], path);
	expect((await check()).autoEligible).toBe(false);
	await git(["switch", "isolated"], path);
	const result = await runtime.remove(
		actor,
		narratorId,
		{ ...request, path, planDigest: decision.digest },
		signal(),
		undefined,
		{ kind: "standalone", mode: "auto", digest: decision.digest, path, assertCurrent: () => {} },
	);
	expect(result.outcome).toBe("removed");
	expect(await git(["rev-parse", "isolated"])).toBe(await git(["rev-parse", "main"]));
}, 15000);
describe("registered checkout retirement with real SQLite claims", () => {
	const id = "retiring-checkout";
	const now = new Date().toISOString();
	const request = () => ({
		workspaceKey: "workspace",
		path: worktreePath,
		expectedRevision: revision,
	});
	const preview = () =>
		service.planRemoval(
			"actor",
			"narrator",
			{ workspaceKey: "workspace", path: worktreePath },
			signal(),
		);
	const ownerState = () =>
		sqlite.query("SELECT state FROM narrator_worktree_resources WHERE id=?").get(id);
	const pending = () =>
		sqlite
			.query("SELECT phase FROM narrator_worktree_retirements WHERE worktree_path=?")
			.get(worktreePath);
	beforeEach(async () => {
		const { db } = await import("../../db");
		const { narrators, narratorWorktreeResources } = await import("../../db/schema");
		const { createWorktreeRetirementPorts } = await import("../narrator-worktree-retirement");
		await db.insert(narrators).values({
			id: "narrator",
			title: "Owner",
			workspaceRevision: revision,
			cwd: source,
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(narratorWorktreeResources).values({
			id,
			ownerNarratorId: "narrator",
			scopeKind: "standalone",
			deviceId: "local",
			repositoryKey: "repository",
			worktreePath,
			createRequestId: "initial",
			state: "ready",
		});
		for (let n = 0; n < 3; n++) await maintainProtectionIndex(performance.now() + 5000);
		ports.retirement = createWorktreeRetirementPorts();
		service = new NarratorWorktreeService(ports);
	});
	afterEach(() => {
		sqlite.run("DELETE FROM narrator_worktree_retirements WHERE worktree_path=?", [worktreePath]);
		sqlite.run("DELETE FROM port_allocations WHERE worktree_resource_id=?", [id]);
		sqlite.run("DELETE FROM narrator_worktree_resources WHERE id=?", [id]);
		sqlite.run("DELETE FROM narrators WHERE id IN ('narrator','other')");
	});
	for (const scenario of ["idle", "archived", "missing"]) {
		test(`ancestor session does not claim child linked checkout: ${scenario}`, async () => {
			if (scenario === "missing") await rm(worktreePath, { recursive: true });
			sqlite.run(
				"INSERT INTO narrators(id,title,cwd,status,created_at,updated_at) VALUES ('other','Parent',?,?,?,?)",
				[temporary, scenario === "archived" ? "archived" : "idle", now, now],
			);
			await maintainProtectionIndex(performance.now() + 5000);
			const plan = await preview();
			expect(plan.blockers).toEqual([]);
			expect(plan.dependents).toHaveLength(0);
			const assertCurrent = (retired?: boolean) => {
				expect(!!ownerState()).toBe(!retired);
			};
			const result = await service.remove("actor", "narrator", request(), signal(), undefined, {
				kind: "standalone",
				mode: "user",
				path: worktreePath,
				digest: plan.digest ?? "",
				assertCurrent,
			});
			expect(result.outcome).toBe("removed");
			expect(ownerState()).toBeNull();
			expect(pending()).toBeNull();
			expect(calls.filter((step) => step.startsWith("git:"))).toHaveLength(1);
			expect(plan.worktree.head).toBe(await git(["rev-parse", "feature"]));
		});
	}
	test("permission revoked at dispatch restores registration and port, then a new attempt works", async () => {
		sqlite.run(
			"INSERT INTO port_allocations(port,worktree_resource_id,allocated_at) VALUES (32782,?,?)",
			[id, now],
		);
		const plan = await preview();
		const refusal = await service
			.remove("actor", "narrator", request(), signal(), undefined, {
				kind: "standalone",
				mode: "user",
				path: worktreePath,
				digest: plan.digest ?? "",
				assertCurrent(retired) {
					if (retired) throw new Error("permission withdrawn");
				},
			})
			.catch((error: unknown) => error);
		expect(refusal).toMatchObject({ message: "permission withdrawn" });
		expect(ownerState()).toEqual({ state: "ready" });
		expect(
			sqlite.query("SELECT port FROM port_allocations WHERE worktree_resource_id=?").get(id),
		).toEqual({ port: 32782 });
		expect(pending()).toBeNull();
		expect(calls).toEqual([]);
		expect(
			(
				await service.remove(
					"actor",
					"narrator",
					{ ...request(), planDigest: (await preview()).digest },
					signal(),
				)
			).outcome,
		).toBe("removed");
	});
	test("incomplete listing never becomes rows mode", async () => {
		const original = ports.runGit;
		if (!original) throw Error("fixture");
		ports.runGit = (...args) =>
			args[1][1] === "list"
				? Promise.resolve({
						stdout: `worktree ${source}\0\0`,
						stderr: "",
						exitCode: 0,
						stdoutTruncated: true,
					})
				: original(...args);
		await expect(preview()).rejects.toMatchObject({ code: "WORKTREE_LIST_TRUNCATED" });
		await expect(service.remove("actor", "narrator", request(), signal())).rejects.toMatchObject({
			code: "WORKTREE_LIST_TRUNCATED",
		});
		expect(ownerState()).toEqual({ state: "ready" });
		expect(calls).toEqual([]);
	});
	for (const stage of ["before submit", "after detaching the owner"]) {
		test(`overwriting the same ignored file ${stage} invalidates the loss confirmation`, async () => {
			const path = join(worktreePath, "notes.local");
			await writeFile(join(source, ".git", "info", "exclude"), "*.local\n");
			await writeFile(path, "old");
			const plan = await preview();
			expect(plan.confirmations).toEqual(["ignored"]);
			const change = () => writeFile(path, "new");
			if (stage === "before submit") await change();
			else {
				const base = ports.retirement;
				if (!base) throw new Error("Missing retirement ports");
				service = new NarratorWorktreeService({
					...ports,
					retirement: {
						...base,
						async releaseRegistration(input) {
							const snapshot = await base.releaseRegistration(input);
							await change();
							return snapshot;
						},
					},
				});
			}
			const result = await service
				.remove(
					"actor",
					"narrator",
					{ ...request(), acknowledgeIgnored: true, planDigest: plan.digest },
					signal(),
				)
				.catch((error: unknown) => error);
			expect(result).toMatchObject({ code: "WORKTREE_REMOVAL_CHANGED" });
			expect(await Bun.file(path).text()).toBe("new");
			expect(ownerState()).toEqual({ state: "ready" });
			expect(pending()).toBeNull();
			expect(calls).toEqual([]);
		});
	}
	async function sparseCheckout() {
		for (const directory of ["frontend", "server"]) {
			await mkdir(join(worktreePath, directory));
			await writeFile(join(worktreePath, directory, "index.ts"), "export {};\n");
		}
		await git(["add", "frontend", "server"], worktreePath);
		await git(
			["-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "-qm", "sparse fixture"],
			worktreePath,
		);
		await git(["sparse-checkout", "set", "--cone", "frontend"], worktreePath);
		const excluded = join(worktreePath, "server", "index.ts");
		expect(await Bun.file(excluded).exists()).toBe(false);
		expect(await git(["ls-files", "-v", "server/index.ts"], worktreePath)).toBe(
			"S server/index.ts",
		);
		const plan = await preview();
		expect(plan.status).toBe("ready");
		expect(plan.confirmations).toEqual(["ignored"]);
		expect(plan.worktree).toMatchObject({ hiddenCount: 1, dirtyFileCount: 0 });
		return {
			excluded,
			confirmed: { ...request(), planDigest: plan.digest, acknowledgeIgnored: true },
		};
	}

	test("sparse checkout can be removed after confirming the hidden index entries", async () => {
		const { confirmed } = await sparseCheckout();
		const result = await service.remove("actor", "narrator", confirmed, signal());
		expect(result.outcome).toBe("removed");
		expect(ownerState()).toBeNull();
	});

	test("sparse checkout rejects the previous confirmation after an excluded path reappears", async () => {
		const { excluded, confirmed } = await sparseCheckout();
		await mkdir(join(worktreePath, "server"), { recursive: true });
		await writeFile(excluded, "export {};\n");
		expect((await preview()).digest).not.toBe(confirmed.planDigest);
		const stale = await service
			.remove("actor", "narrator", confirmed, signal())
			.catch((error: unknown) => error);
		expect(stale).toMatchObject({ code: "WORKTREE_REMOVAL_CHANGED" });
		expect(calls).toEqual([]);
		expect(await Bun.file(excluded).exists()).toBe(true);
		expect(ownerState()).toEqual({ state: "ready" });
	});
	test("same count with different ignored paths invalidates a confirmation", async () => {
		await writeFile(join(source, ".git", "info", "exclude"), "*.local\n");
		await writeFile(join(worktreePath, "a.local"), "keep");
		const plan = await preview();
		expect(plan.confirmations).toEqual(["ignored"]);
		await rm(join(worktreePath, "a.local"));
		await writeFile(join(worktreePath, "b.local"), "other");
		const failure = await service
			.remove(
				"actor",
				"narrator",
				{ ...request(), acknowledgeIgnored: true, planDigest: plan.digest },
				signal(),
			)
			.catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "WORKTREE_REMOVAL_CHANGED" });
		expect(ownerState()).toEqual({ state: "ready" });
		expect(calls).toEqual([]);
	});
	test("an unknown checkout needs its own creation evidence and permits committed history to advance", async () => {
		const original = await git(["rev-parse", "HEAD"], worktreePath);
		const proposal = {
			requestId: "initial",
			workspaceKey: "workspace",
			expectedRevision: 0,
			branch: { kind: "new" as const, name: "feature" },
			destinationPath: worktreePath,
		};
		sqlite.run("UPDATE narrator_worktree_resources SET state='unknown' WHERE id=?", [id]);
		const blocked = await preview();
		expect(blocked.recovery).toBe("unknown");
		const missing = await service
			.reconcileRemoval("actor", "narrator", request(), signal())
			.catch((error: unknown) => error);
		expect(missing).toMatchObject({ code: "WORKTREE_REMOVAL_RECOVERY_CONFLICT" });
		ports.journal.read = async () => ({
			actorKey: "actor",
			deviceId: "local",
			repositoryKey: "repository",
			request: proposal,
			proposalHash: worktreeProposalHash(proposal),
			expectedHead: original,
			destination: worktreePath,
			commandSucceeded: true,
			dispatchState: "started",
			result: {
				outcome: "created",
				worktree: {
					path: worktreePath,
					branch: "refs/heads/feature",
					head: original,
					detached: false,
					prunable: false,
					locked: false,
				},
				residuals: { destinationExists: true, branchExists: true },
			},
		});
		await git(
			["-c", "user.name=F", "-c", "user.email=f@e.test", "commit", "--allow-empty", "-qm", "next"],
			worktreePath,
		);
		const foreign = await service
			.reconcileRemoval("other", "narrator", request(), signal())
			.catch((error: unknown) => error);
		expect(foreign).toMatchObject({ code: "WORKTREE_REMOVAL_RECOVERY_CONFLICT" });
		expect(ownerState()).toEqual({ state: "unknown" });
		expect(await service.reconcileRemoval("actor", "narrator", request(), signal())).toEqual({
			outcome: "restored",
		});
		expect(ownerState()).toEqual({ state: "ready" });
		expect((await preview()).status).toBe("ready");
		expect(calls).toEqual([]);
	});

	test("disposable artifact grants are exact and rechecked even after approval", async () => {
		await writeFile(join(source, ".git", "info", "exclude"), "*.disposable\n");
		await writeFile(join(worktreePath, "compiled.disposable"), "generated");
		ports.trustedArtifacts = (key) =>
			key === "repository" ? new Set(["compiled.disposable"]) : undefined;
		const plan = await preview();
		expect(plan.confirmations).toEqual([]);
		ports.trustedArtifacts = () => undefined;
		const failure = await service
			.remove("actor", "narrator", { ...request(), planDigest: plan.digest }, signal())
			.catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "WORKTREE_REMOVAL_IGNORED_CONFIRMATION_REQUIRED" });
		expect(ownerState()).toEqual({ state: "ready" });
		expect(calls).toEqual([]);
	});
	test("a post-Git failure is finalized on restart without replaying removal", async () => {
		const real = ports.retirement;
		if (!real) throw Error("fixture");
		service = new NarratorWorktreeService({
			...ports,
			retirement: {
				...real,
				finishRetirement: async () => {
					throw Error("interrupted");
				},
			},
		});
		const failure = await service
			.remove("actor", "narrator", { ...request(), planDigest: (await preview()).digest }, signal())
			.catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "WORKTREE_REMOVAL_RECOVERY_REQUIRED" });
		expect(pending()).toEqual({ phase: "git_removed" });
		service = new NarratorWorktreeService(ports);
		expect((await preview()).recovery).toBe("pending");
		expect(await service.reconcileRemoval("actor", "narrator", request(), signal())).toEqual({
			outcome: "finalized",
		});
		expect(pending()).toBeNull();
		expect(calls).toHaveLength(1);
	});
});
