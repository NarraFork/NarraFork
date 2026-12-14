/**
 * An `Agent` approval on a session that runs on a remote device compares the directories the
 * subagent will really use: the device's, in the device's grammar (`subagentDirectory`). The
 * session's directory on this server, which on a Linux server can read like a device path, is
 * never the base.
 */
import { describe, expect, mock, test } from "bun:test";
import { posixPathSemantics } from "../../lib/agent/execution/path-semantics";
import type { SubagentDecisionDirectory } from "../../lib/agent/execution/subagent-directory";
import { loadSubagentDecision, resolvePermissionDecision } from "../narrator-permission";

const serverCwd = "/srv/narrafork/sessions/one";

function device(
	workdir: string | null,
	base: string | null = "/home/me/project",
): SubagentDecisionDirectory {
	return { deviceId: "linux-box", paths: posixPathSemantics, base, workdir };
}

function decide(
	input: Record<string, unknown>,
	permMode: string,
	subagentDirectory?: SubagentDecisionDirectory,
) {
	return resolvePermissionDecision({
		toolName: "Agent",
		input,
		permMode,
		cwd: serverCwd,
		subagentDirectory,
	});
}

const explore = (workdir?: string) => ({
	subagent_type: "explore",
	prompt: "look",
	...(workdir !== undefined && { workdir }),
});

describe("Agent approval on a remote device", () => {
	test("a workdir below the device directory stays inside it", () => {
		const workdir = "/home/me/project/src";
		expect(decide(explore(workdir), "readOnly", device(workdir))).toBe("allow");
		// Compared with the server's directory, the same call looked outside.
		expect(decide(explore(workdir), "readOnly")).toBe("ask");
	});

	test("a device path that only reads like the server directory is outside", () => {
		const workdir = `${serverCwd}/x`;
		expect(decide(explore(workdir), "readOnly", device(workdir))).toBe("ask");
		expect(decide(explore(workdir), "default", device(workdir))).toBe("ask");
		expect(decide(explore(workdir), "readOnly")).toBe("allow");
	});

	test("the device directory itself is not a different directory", () => {
		expect(decide(explore("."), "default", device("/home/me/project"))).toBe("allow");
	});

	test("an unknown device directory is treated as a different one", () => {
		const unknown = device(null, null);
		expect(decide(explore("sub"), "default", unknown)).toBe("ask");
		expect(decide(explore("sub"), "readOnly", unknown)).toBe("ask");
		expect(decide(explore("sub"), "dontAsk", unknown)).toBe("deny");
		expect(decide(explore("sub"), "bypassPermissions", unknown)).toBe("allow");
	});

	test("this server's directory whitelist never covers a device directory", () => {
		const workdir = "/srv/data/x";
		const whitelistDirs = [{ path: "/srv/data", accessLevel: "full" as const, enabled: true }];
		const worker = { subagent_type: "general", prompt: "work", workdir };
		const onServer = resolvePermissionDecision({
			toolName: "Agent",
			input: worker,
			permMode: "default",
			cwd: serverCwd,
			whitelistDirs,
		});
		expect(onServer).toBe("allow");
		const onDevice = resolvePermissionDecision({
			toolName: "Agent",
			input: worker,
			permMode: "default",
			cwd: serverCwd,
			whitelistDirs,
			subagentDirectory: device(workdir),
		});
		expect(onDevice).toBe("ask");
	});

	test("no workdir: nothing to compare", () => {
		expect(decide(explore(), "default", device(null, null))).toBe("allow");
	});
});

// A workdir that names one of the coordinator's unclaimed team worktrees starts its worker on this
// server, in the worktree as recorded (task.ts matches it the same way, through symlinks), so the
// approval judges that directory with this server's rules.
describe("a coordinator's team worktree is judged as the launch will run it", () => {
	const worktree = "/srv/narrafork/teams/item-1";

	async function load(workdir: string, workItem: { workerNarratorId: string | null } | null) {
		const workspace = "@server/services/workspace-context-service";
		const membership = "@server/services/teams/team-membership";
		const items = "@server/services/teams/work-items";
		const real = {
			workspace: { ...(await import(workspace)) },
			membership: { ...(await import(membership)) },
			items: { ...(await import(items)) },
		};
		const looked: string[] = [];
		mock.module(workspace, () => ({
			...real.workspace,
			workspaceContextService: {
				...real.workspace.workspaceContextService,
				get: async () => ({ deviceId: "linux-box", cwd: "/home/me/project", pathFlavor: "posix" }),
			},
		}));
		mock.module(membership, () => ({ ...real.membership, coordinatedTeamId: () => "team-1" }));
		mock.module(items, () => ({
			...real.items,
			workItemAtWorktree: async (_teamId: string, path: string) => {
				looked.push(path);
				return workItem;
			},
			worktreePathOf: () => worktree,
		}));
		try {
			const decision = await loadSubagentDecision(
				"coordinator",
				"Agent",
				explore(workdir),
				serverCwd,
			);
			return { ...decision, looked };
		} finally {
			mock.module(workspace, () => real.workspace);
			mock.module(membership, () => real.membership);
			mock.module(items, () => real.items);
		}
	}

	function decideWith(
		loaded: Awaited<ReturnType<typeof load>>,
		permMode: string,
	): ReturnType<typeof resolvePermissionDecision> {
		return resolvePermissionDecision({
			toolName: "Agent",
			input: loaded.input,
			permMode,
			cwd: serverCwd,
			subagentDirectory: loaded.directory,
		});
	}

	test("an unclaimed work item's worktree uses this server's paths and approval", async () => {
		const loaded = await load("../../teams/item-1", { workerNarratorId: null });
		expect(loaded.looked).toEqual([worktree]);
		expect(loaded.directory).toBeNull();
		// Outside the session's server directory: a read-only coordinator is asked.
		expect(decideWith(loaded, "readOnly")).toBe("ask");
	});

	test("a symlink inside the session's directory is judged as the worktree it names", async () => {
		const loaded = await load("item-link", { workerNarratorId: null });
		expect(loaded.looked).toEqual([`${serverCwd}/item-link`]);
		expect(loaded.input.workdir).toBe(worktree);
		expect(decideWith(loaded, "readOnly")).toBe("ask");
	});

	test("a claimed item's worktree stays a device directory", async () => {
		const loaded = await load("../../teams/item-1", { workerNarratorId: "worker-1" });
		expect(loaded.directory?.deviceId).toBe("linux-box");
		expect(loaded.input.workdir).toBe("../../teams/item-1");
	});
});
