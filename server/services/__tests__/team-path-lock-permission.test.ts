/**
 * Q4: the permission engine refuses an agent's file write under an exclusive path whose lock it
 * does not hold, in every permission mode, at the decision and again before the tool body runs.
 *
 *  - the holder itself writes (the normal decision follows);
 *  - another member of the writer's team holds it: refused, naming the holder and a ready Send
 *    line (another wording when Send from the writer cannot reach it);
 *  - another team holds it: refused, the change goes into the delivery notes or report;
 *  - nobody holds it: refused, the coordinator assigns it with lock.assign;
 *  - paths outside the exclusive paths, remote devices and people's own file operations are not
 *    affected; worktree paths are matched relative to the worktree (the longest root);
 *  - shell commands: the obvious write targets are refused the same way (best-effort);
 *  - a helper subagent the holder started (up its `parent` chain) writes as the holder; a work
 *    item's worker is judged as itself only (a coordinator's lock never lets its workers write);
 *  - when the lock state cannot be read, a write that may touch an exclusive path is refused
 *    (try again), one that cannot is let through; a write no exclusive path can touch reads
 *    neither worktrees nor locks;
 *  - a lock that moves between the recheck and the body start stops the body.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { cleanDb, getFileTestDb } from "../../../tests/setup";
import { narratorMessages, narratorToolCalls } from "../../db/schema";
import { generateId } from "../../lib/id";

const { db, sqlite, dispose } = getFileTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const realNarratorService = { ...(await import("../narrator-service")) };
mock.module("../narrator-service", () => ({
	...realNarratorService,
	narratorService: { ...realNarratorService.narratorService, updateStatus: async () => {} },
}));
// Whether Send reaches a holder is the communication layer's own check; here it is a switch.
let sendReaches = true;
const realAccess = { ...(await import("../narrator-communication/access")) };
mock.module("../narrator-communication/access", () => ({
	...realAccess,
	assertCommunicationSendAuthorizedTx: () => {
		if (!sendReaches) throw new Error("unreachable");
	},
}));
const { localBackend } = await import("../../lib/agent/execution/local-backend");
mock.module("../worktree-removal-decision", () => ({
	prepareWorktreeRemovalDecision: async () => ({
		path: outside,
		digest: "a".repeat(64),
		autoEligible: true,
	}),
}));
const { analyzeShellCommand } = await import("../../lib/agent/bash-analyze");
const {
	handlePermission,
	pathLockWriteTargets,
	recheckFinalToolExecutionPermission,
	resolvePermissionDecision,
} = await import("../narrator-permission");
const { appendMessageRef, narratorPersistence: persistence } = await import(
	"../narrator-persistence"
);
const guard = await import("../teams/team-path-lock-guard");
const locks = await import("../teams/team-path-locks");

const NOW = "2026-12-01T00:00:00.000Z";
let repo: string;
let outside: string;

/**
 * Team `lead` (workers w1, w2, each on a work item), team `lead2` (worker x1), and `solo` in no
 * team.
 */
function seed() {
	sqlite.run(
		`INSERT INTO projects (id, name, git_path, root_key, chapter_settings, created_at, updated_at)
		VALUES ('p', 'p', ?, ?, ?, ?, ?)`,
		[
			repo,
			repo,
			JSON.stringify({
				teams: {
					exclusivePaths: [
						"drizzle/**",
						"server/db/schema.ts",
						"src/**",
						"src/generated/**",
						"lib/**/*.ts",
					],
				},
			}),
			NOW,
			NOW,
		],
	);
	for (const lead of ["lead", "lead2"]) {
		sqlite.run(
			`INSERT INTO narrators (id, type, title, traits, cwd, permission_mode, created_at, updated_at)
			VALUES (?, 'primary', ?, '["team"]', ?, 'bypassPermissions', ?, ?)`,
			[lead, `Team ${lead}`, repo, NOW, NOW],
		);
		sqlite.run(
			`INSERT INTO project_teams (narrator_id, project_id, base_branch, created_at, updated_at)
			VALUES (?, 'p', 'main', ?, ?)`,
			[lead, NOW, NOW],
		);
	}
	for (const [id, lead] of [
		["w1", "lead"],
		["w2", "lead"],
		["x1", "lead2"],
	])
		sqlite.run(
			`INSERT INTO narrators (id, type, title, cwd, permission_mode, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
			VALUES (?, 'subagent', ?, ?, 'bypassPermissions', ?, ?, ?, ?)`,
			[id, `worker ${id}`, repo, lead, lead, NOW, NOW],
		);
	for (const [worker, lead] of [
		["w1", "lead"],
		["w2", "lead"],
		["x1", "lead2"],
	])
		sqlite.run(
			`INSERT INTO team_work_items (id, team_id, project_id, title, state, worker_narrator_id, created_at, updated_at)
			VALUES (?, ?, 'p', ?, 'in_progress', ?, ?, ?)`,
			[`item-${worker}`, lead, `Item of ${worker}`, worker, NOW, NOW],
		);
	sqlite.run(
		`INSERT INTO narrators (id, type, title, cwd, permission_mode, created_at, updated_at)
		VALUES ('solo', 'primary', 'solo', ?, 'bypassPermissions', ?, ?)`,
		[repo, NOW, NOW],
	);
}

function registerWorktree(worktree: string) {
	sqlite.run(
		`INSERT INTO narrator_worktree_resources (id, device_id, repository_key, worktree_path, state, create_request_id, scope_kind, scope_project_id)
		VALUES ('wt-root', 'local', 'repo', ?, 'ready', 'wt-root', 'project', 'p')`,
		[worktree],
	);
}

const assign = (lead: string, path: string, holder: string) =>
	locks.assignPathLock({
		coordinatorId: lead,
		path,
		holderId: holder,
		actor: { kind: "agent", id: lead },
	});

/** The refusal (or null) of `writer` calling `toolName`, as the decision reads it. */
async function refusal(
	writer: string,
	toolName: string,
	input: Record<string, unknown>,
	locale: "en" | "zh-CN" = "en",
) {
	const analysis =
		toolName === "Bash" && typeof input.command === "string"
			? await analyzeShellCommand(input.command, repo, "bash")
			: undefined;
	const targets = pathLockWriteTargets(toolName, input, repo, analysis, null);
	const loaded = await guard.loadTeamPathLockGuard({ narratorId: writer, targets, locale });
	return guard.resolveTeamPathLockDeny(loaded);
}

beforeEach(async () => {
	cleanDb(sqlite);
	guard.resetExclusivePathProjectsForTests();
	sendReaches = true;
	repo = await mkdtemp(join(tmpdir(), "nf-path-lock-"));
	outside = await mkdtemp(join(tmpdir(), "nf-path-lock-wt-"));
	await mkdir(join(repo, "drizzle"), { recursive: true });
	await mkdir(join(repo, "docs"), { recursive: true });
	seed();
});
afterEach(async () => {
	cleanDb(sqlite);
	await rm(repo, { recursive: true, force: true });
	await rm(outside, { recursive: true, force: true });
});
afterAll(() => {
	mock.module("../../db", () => realDb);
	mock.restore();
	dispose();
});

describe("file tools", () => {
	test("the holder writes; a team-mate is refused with a ready Send line", async () => {
		await assign("lead", "drizzle/**", "w1");
		const write = { file_path: join(repo, "drizzle/0001.sql"), content: "--" };
		expect(await refusal("w1", "Write", write)).toBeNull();
		const text = await refusal("w2", "Edit", {
			file_path: join(repo, "drizzle/0001.sql"),
			old_string: "a",
			new_string: "b",
		});
		expect(text).toContain("drizzle/0001.sql is an exclusive path of this project (drizzle/**)");
		expect(text).toContain("(w1)");
		expect(text).toContain(
			'Send({ id: "w1", message: "<the change to drizzle/0001.sql and why>" })',
		);
		expect(text).not.toContain("coordinator");
		// Send cannot reach the holder from this session: no Send line.
		sendReaches = false;
		const unreachable = await refusal("w2", "Write", write);
		expect(unreachable).toContain("which Send from this session cannot reach");
		expect(unreachable).not.toContain("Send({");
		// The coordinator is the writer's team-mate too.
		sendReaches = true;
		expect(await refusal("lead", "Write", write)).toContain('Send({ id: "w1"');
		// Chinese.
		expect(await refusal("w2", "Write", write, "zh-CN")).toContain("锁由");
	});

	test("another team's holder, and a writer in no team", async () => {
		await assign("lead2", "drizzle/**", "x1");
		const write = { file_path: join(repo, "drizzle/0001.sql"), content: "--" };
		for (const writer of ["w1", "solo"]) {
			const text = await refusal(writer, "Write", write);
			expect(text).toContain("held by an agent of another team");
			expect(text).toContain("delivery notes or report");
			expect(text).not.toContain("Send({");
		}
	});

	test("no holder: every agent is refused and asked to get one assigned", async () => {
		for (const tool of ["Write", "NotebookEdit", "StructSed"]) {
			const text = await refusal("w1", tool, { file_path: join(repo, "server/db/schema.ts") });
			expect(text).toContain("nobody holds its lock");
			expect(text).toContain(
				'Team({ action: "lock.assign", path: "server/db/schema.ts", holder })',
			);
		}
		const screenshot = await refusal("w1", "Browser", {
			action: "screenshot",
			file_path: join(repo, "src/shot.png"),
		});
		expect(screenshot).toContain("src/**");
	});

	test("paths outside the exclusive paths, reads and other projects are not affected", async () => {
		expect(await refusal("w1", "Write", { file_path: join(repo, "docs/x.md") })).toBeNull();
		expect(await refusal("w1", "Read", { file_path: join(repo, "drizzle/0001.sql") })).toBeNull();
		expect(await refusal("w1", "Write", { file_path: join(outside, "drizzle/1.sql") })).toBeNull();
		// No project lists exclusive paths: nothing is read beyond the cached list.
		sqlite.run("UPDATE projects SET chapter_settings = NULL");
		guard.invalidateExclusivePathProjects();
		expect(await refusal("w1", "Write", { file_path: join(repo, "drizzle/1.sql") })).toBeNull();
	});

	test("a worktree's paths are relative to the worktree (the longest root)", async () => {
		const inside = join(repo, ".worktrees", "item");
		await mkdir(inside, { recursive: true });
		for (const [id, path] of [
			["wt-inside", inside],
			["wt-outside", outside],
		])
			sqlite.run(
				`INSERT INTO narrator_worktree_resources (id, device_id, repository_key, worktree_path, state, create_request_id, scope_kind, scope_project_id)
				VALUES (?, 'local', 'repo', ?, 'ready', ?, 'project', 'p')`,
				[id, path, id],
			);
		// `.worktrees/item/src/a.ts` is `src/a.ts` of the worktree: locked (src/**, no holder).
		expect(await refusal("w1", "Write", { file_path: join(inside, "src/a.ts") })).toContain(
			"Path src/a.ts",
		);
		expect(await refusal("w1", "Write", { file_path: join(outside, "drizzle/2.sql") })).toContain(
			"Path drizzle/2.sql",
		);
		expect(await refusal("w1", "Write", { file_path: join(outside, "docs/a.md") })).toBeNull();
	});

	test("only the project that owns its root (root_key) locks paths there", async () => {
		// A second project pointed at the same directory, which the project index did not give
		// it: its exclusive paths lock nothing.
		sqlite.run(
			`INSERT INTO projects (id, name, git_path, chapter_settings, created_at, updated_at)
			VALUES ('q', 'q', ?, ?, ?, ?)`,
			[repo, JSON.stringify({ teams: { exclusivePaths: ["docs/**"] } }), NOW, NOW],
		);
		guard.invalidateExclusivePathProjects();
		expect(await refusal("w1", "Write", { file_path: join(repo, "docs/a.md") })).toBeNull();
		expect(await refusal("w1", "Write", { file_path: join(repo, "drizzle/1.sql") })).toContain(
			"nobody holds its lock",
		);
		// The owner losing its root key stops locking too.
		sqlite.run("UPDATE projects SET root_key = NULL WHERE id = 'p'");
		guard.invalidateExclusivePathProjects();
		expect(await refusal("w1", "Write", { file_path: join(repo, "drizzle/1.sql") })).toBeNull();
	});

	test("a project without the root key still locks its own teams' worktrees", async () => {
		// Project q shares p's directory (p owns it); q's team has workers qw1 and qw2, qw2 on a
		// work item worktree.
		const worktree = join(outside, "q-item");
		await mkdir(join(worktree, "docs"), { recursive: true });
		sqlite.run(
			`INSERT INTO projects (id, name, git_path, chapter_settings, created_at, updated_at)
			VALUES ('q', 'q', ?, ?, ?, ?)`,
			[repo, JSON.stringify({ teams: { exclusivePaths: ["docs/**"] } }), NOW, NOW],
		);
		sqlite.run(
			`INSERT INTO narrators (id, type, title, traits, cwd, permission_mode, created_at, updated_at)
			VALUES ('qlead', 'primary', 'Team q', '["team"]', ?, 'bypassPermissions', ?, ?)`,
			[repo, NOW, NOW],
		);
		sqlite.run(
			`INSERT INTO project_teams (narrator_id, project_id, base_branch, created_at, updated_at)
			VALUES ('qlead', 'q', 'main', ?, ?)`,
			[NOW, NOW],
		);
		sqlite.run(
			`INSERT INTO narrator_worktree_resources (id, device_id, repository_key, worktree_path, state, create_request_id, scope_kind)
			VALUES ('wt-q', 'local', 'repo', ?, 'ready', 'wt-q', 'standalone')`,
			[worktree],
		);
		for (const [worker, resource] of [
			["qw1", null],
			["qw2", "wt-q"],
		]) {
			sqlite.run(
				`INSERT INTO narrators (id, type, title, cwd, permission_mode, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
				VALUES (?, 'subagent', ?, ?, 'bypassPermissions', 'qlead', 'qlead', ?, ?)`,
				[worker, `worker ${worker}`, repo, NOW, NOW],
			);
			sqlite.run(
				`INSERT INTO team_work_items (id, team_id, project_id, title, state, worker_narrator_id, worktree_resource_id, created_at, updated_at)
				VALUES (?, 'qlead', 'q', ?, 'in_progress', ?, ?, ?, ?)`,
				[`item-${worker}`, `Item of ${worker}`, worker, resource, NOW, NOW],
			);
		}
		guard.invalidateExclusivePathProjects();
		await assign("qlead", "docs/**", "qw1");
		const inWorktree = { file_path: join(worktree, "docs/001.md"), content: "x" };
		// In its own team's worktree: the holder writes, a team-mate is refused naming it.
		expect(await refusal("qw1", "Write", inWorktree)).toBeNull();
		const text = await refusal("qw2", "Write", inWorktree);
		expect(text).toContain("docs/001.md is an exclusive path of this project (docs/**)");
		expect(text).toContain('Send({ id: "qw1"');
		// A whole-directory write holding that worktree is refused too.
		expect(
			await refusal("qw2", "Bash", { command: `rm -rf ${join(worktree, "docs")}` }),
		).not.toBeNull();
		// The shared checkout p owns is not q's: q's locks do not reach it.
		expect(await refusal("qw2", "Write", { file_path: join(repo, "docs/001.md") })).toBeNull();
	});

	test("a whole-directory write that holds a worktree or the repository holds its locks", async () => {
		const worktree = join(outside, "wt");
		await mkdir(join(worktree, "drizzle"), { recursive: true });
		registerWorktree(worktree);
		expect(await refusal("w1", "RemoveWorktree", { path: worktree })).toContain(
			"nobody holds its lock",
		);
		expect(await refusal("w1", "RemoveWorktree", { path: worktree, preview: true })).toBeNull();
		const download = {
			direction: "download",
			device: "dev",
			remotePath: "/r",
			recursive: true,
		};
		// The worktree root itself, and a directory above it.
		for (const localPath of [worktree, outside])
			expect(await refusal("w1", "TransferFile", { ...download, localPath })).toContain(
				"nobody holds its lock",
			);
		expect(await refusal("w1", "Bash", { command: `rm -rf ${outside}` })).not.toBeNull();
		// A directory above the repository.
		expect(await refusal("w1", "Bash", { command: `rm -rf ${join(repo, "..")}` })).not.toBeNull();
		// A directory beside them holds none.
		const beside = await mkdtemp(join(tmpdir(), "nf-path-lock-beside-"));
		try {
			expect(await refusal("w1", "TransferFile", { ...download, localPath: beside })).toBeNull();
			expect(await refusal("w1", "Bash", { command: `rm -rf ${beside}/node_modules` })).toBeNull();
		} finally {
			await rm(beside, { recursive: true, force: true });
		}
	});

	test("a TransferFile download writes its local path (a directory as a whole)", async () => {
		const download = {
			direction: "download",
			device: "dev",
			remotePath: "/r",
			localPath: join(repo, "drizzle/x.sql"),
		};
		expect(await refusal("w1", "TransferFile", download)).toContain("drizzle/x.sql");
		expect(
			await refusal("w1", "TransferFile", { ...download, localPath: repo, recursive: true }),
		).not.toBeNull();
		expect(await refusal("w1", "TransferFile", { ...download, direction: "upload" })).toBeNull();
	});

	test("a remote device's paths are not the project's", () => {
		const remote = {
			backend: { kind: "remote" },
			target: { deviceId: "dev-1" },
			paths: { flavor: "posix" },
		} as unknown as Parameters<typeof pathLockWriteTargets>[4];
		expect(
			pathLockWriteTargets(
				"Write",
				{ file_path: join(repo, "drizzle/1.sql") },
				repo,
				undefined,
				remote,
			),
		).toEqual([]);
	});

	test("bypassPermissions still refuses; other modes the same", async () => {
		await assign("lead", "drizzle/**", "w1");
		const input = { file_path: join(repo, "drizzle/1.sql"), content: "--" };
		const teamPathLocks = await guard.loadTeamPathLockGuard({
			narratorId: "w2",
			targets: pathLockWriteTargets("Write", input, repo),
			locale: "en",
		});
		for (const permMode of ["bypassPermissions", "acceptEdits", "default"]) {
			const meta: { blacklistReason?: string } = {};
			expect(
				resolvePermissionDecision({
					toolName: "Write",
					input,
					permMode,
					cwd: repo,
					teamPathLocks,
					meta,
				}),
			).toBe("deny");
			expect(meta.blacklistReason).toContain('Send({ id: "w1"');
		}
		const own = await guard.loadTeamPathLockGuard({
			narratorId: "w1",
			targets: pathLockWriteTargets("Write", input, repo),
			locale: "en",
		});
		expect(
			resolvePermissionDecision({
				toolName: "Write",
				input,
				permMode: "bypassPermissions",
				cwd: repo,
				teamPathLocks: own,
			}),
		).toBe("allow");
	});

	test("people's file operations and restores never pass through the lock", () => {
		for (const file of [
			"server/services/file-write-queue.ts",
			"server/services/revert-transaction-service.ts",
		])
			expect(readFileSync(join(import.meta.dir, "../../..", file), "utf8")).not.toContain(
				"path-lock",
			);
	});
});

describe("a holder's helper subagents write as the holder; a worker only as itself", () => {
	/** `id` started by `parent` (a subagent of the team unless `type` says otherwise). */
	function child(id: string, parent: string, type = "subagent") {
		sqlite.run(
			`INSERT INTO narrators (id, type, title, cwd, permission_mode, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
			VALUES (?, ?, ?, ?, 'bypassPermissions', ?, 'lead', ?, ?)`,
			[id, type, id, repo, parent, NOW, NOW],
		);
	}
	let write: { file_path: string; content: string };
	beforeEach(() => {
		write = { file_path: join(repo, "drizzle/0001.sql"), content: "--" };
	});

	test("a worker holds: its helpers, and theirs, write; another worker's helper does not", async () => {
		await assign("lead", "drizzle/**", "w1");
		child("w1-explore", "w1");
		child("w1-deep", "w1-explore");
		child("w2-sub", "w2");
		expect(await refusal("w1-explore", "Write", write)).toBeNull();
		expect(await refusal("w1-deep", "Bash", { command: "echo x > drizzle/1.sql" })).toBeNull();
		expect(await refusal("w2-sub", "Write", write)).toContain('Send({ id: "w1"');
		// A holder's parent is no holder: the chain only goes up from the writer.
		await assign("lead", "drizzle/**", "w1-explore");
		expect(await refusal("w1", "Write", write)).toContain('Send({ id: "w1-explore"');
	});

	test("the coordinator holds: its workers are refused with a Send line, its helpers write", async () => {
		await assign("lead", "drizzle/**", "lead");
		child("lead-explore", "lead");
		child("lead-explore-deep", "lead-explore");
		child("w1-explore", "w1");
		for (const worker of ["w1", "w2"]) {
			const text = await refusal(worker, "Write", write);
			expect(text).toContain("(lead)");
			expect(text).toContain('Send({ id: "lead", message: "<the change to drizzle/0001.sql');
		}
		// A worker's helper stops at the worker: the coordinator's lock is not its either.
		expect(await refusal("w1-explore", "Write", write)).toContain('Send({ id: "lead"');
		// The coordinator's own helpers (no work item's worker) write as it.
		expect(await refusal("lead-explore", "Write", write)).toBeNull();
		expect(await refusal("lead-explore-deep", "Write", write)).toBeNull();
		expect(locks.narratorsWritingAs("w1-explore")).toEqual(["w1-explore", "w1"]);
		// Once it works on an item, the helper is a worker and is judged as itself.
		sqlite.run(
			`INSERT INTO team_work_items (id, team_id, project_id, title, state, worker_narrator_id, created_at, updated_at)
			VALUES ('item-late', 'lead', 'p', 'Late', 'in_progress', 'lead-explore', ?, ?)`,
			[NOW, NOW],
		);
		expect(await refusal("lead-explore", "Write", write)).toContain('Send({ id: "lead"');
	});

	test("two ancestors holding overlapping globs: their helper writes under both", async () => {
		child("lead-explore", "lead");
		child("lead-explore-sub", "lead-explore");
		await assign("lead", "src/**", "lead");
		await assign("lead", "src/generated/**", "lead-explore");
		const generated = { file_path: join(repo, "src/generated/api.ts") };
		expect(await refusal("lead-explore-sub", "Write", generated)).toBeNull();
		expect(await refusal("lead-explore", "Write", generated)).toBeNull();
		// The coordinator holds src/** but not src/generated/**.
		expect(await refusal("lead", "Write", generated)).toContain('Send({ id: "lead-explore"');
		expect(locks.narratorsWritingAs("lead-explore-sub")).toEqual([
			"lead-explore-sub",
			"lead-explore",
			"lead",
		]);
	});

	test("only subagent links count, and the chain is bounded", async () => {
		await assign("lead", "drizzle/**", "w1");
		// A primary session that names w1 as its parent (a fork) is not w1's subagent.
		child("fork", "w1", "primary");
		expect(await refusal("fork", "Write", write)).not.toBeNull();
		// Deeper than the bound: refused, and the walk stops there.
		let parent = "w1";
		for (let level = 1; level <= locks.HOLDER_CHAIN_DEPTH + 1; level++) {
			child(`d${level}`, parent);
			parent = `d${level}`;
		}
		expect(await refusal(`d${locks.HOLDER_CHAIN_DEPTH}`, "Write", write)).toBeNull();
		expect(await refusal(`d${locks.HOLDER_CHAIN_DEPTH + 1}`, "Write", write)).toContain(
			'Send({ id: "w1"',
		);
		expect(locks.narratorsWritingAs(`d${locks.HOLDER_CHAIN_DEPTH + 1}`)).toHaveLength(
			locks.HOLDER_CHAIN_DEPTH + 1,
		);
	});
});

describe("reading the lock state", () => {
	/** Run with one table renamed away (its reads fail), then put it back. */
	async function without<T>(table: string, run: () => Promise<T>): Promise<T> {
		sqlite.run(`ALTER TABLE ${table} RENAME TO ${table}_away`);
		try {
			return await run();
		} finally {
			sqlite.run(`ALTER TABLE ${table}_away RENAME TO ${table}`);
		}
	}

	test("a write no exclusive path can touch reads neither worktrees nor locks", async () => {
		const outsideWrite = { file_path: join(repo, "docs/a.md") };
		await without("narrator_worktree_resources", () =>
			without("team_path_locks", async () => {
				expect(await refusal("w1", "Write", outsideWrite)).toBeNull();
				expect(await refusal("w1", "Bash", { command: "echo x > docs/b.md" })).toBeNull();
				expect(await refusal("w1", "Write", { file_path: join(outside, "notes/a.md") })).toBeNull();
			}),
		);
	});

	test("locks unreadable: a write that may touch one is refused, the rest go through", async () => {
		await assign("lead", "drizzle/**", "w1");
		await refusal("w1", "Write", { file_path: join(repo, "docs/warm.md") });
		await without("team_path_locks", async () => {
			const text = await refusal("w1", "Write", { file_path: join(repo, "drizzle/1.sql") });
			expect(text).toContain("could not be read just now. Try again shortly");
			expect(text).toContain("(drizzle/**)");
			expect(
				await refusal("w1", "Write", { file_path: join(repo, "drizzle/1.sql") }, "zh-CN"),
			).toContain("请稍后重试");
			expect(await refusal("w1", "Write", { file_path: join(repo, "docs/a.md") })).toBeNull();
		});
		// Readable again: the holder writes.
		expect(await refusal("w1", "Write", { file_path: join(repo, "drizzle/1.sql") })).toBeNull();
	});

	test("settings unreadable: the last list read decides; never read, every write waits", async () => {
		const write = { file_path: join(repo, "src/a.ts") };
		// Read once: the list is known.
		expect(await refusal("w1", "Write", write)).toContain("nobody holds its lock");
		guard.invalidateExclusivePathProjects();
		await without("projects", async () => {
			expect(await refusal("w1", "Write", write)).toContain("nobody holds its lock");
			expect(await refusal("w1", "Write", { file_path: join(repo, "docs/a.md") })).toBeNull();
		});
		// Never read since the start: which paths are exclusive is unknown.
		guard.resetExclusivePathProjectsForTests();
		await without("projects", async () => {
			expect(await guard.exclusivePathsMayApply()).toBe(true);
			expect(await refusal("w1", "Write", { file_path: join(repo, "docs/a.md") })).toContain(
				"Try again shortly",
			);
		});
		expect(await refusal("w1", "Write", { file_path: join(repo, "docs/a.md") })).toBeNull();
	});

	test("no project lists exclusive paths: the targets are not even resolved", async () => {
		sqlite.run("UPDATE projects SET chapter_settings = NULL");
		guard.invalidateExclusivePathProjects();
		expect(await guard.exclusivePathsMayApply()).toBe(false);
	});

	test("a worktree recorded through a symbolic link is matched by its real path", async () => {
		const real = join(outside, "real-wt");
		await mkdir(join(real, "drizzle"), { recursive: true });
		const link = join(outside, "link-wt");
		await symlink(real, link);
		sqlite.run(
			`INSERT INTO narrator_worktree_resources (id, device_id, repository_key, worktree_path, state, create_request_id, scope_kind, scope_project_id)
			VALUES ('wt-link', 'local', 'repo', ?, 'ready', 'wt-link', 'project', 'p')`,
			[link],
		);
		// The write names the real path (targets are resolved too); the root was recorded via the link.
		expect(
			await refusal("w1", "Write", { file_path: join(await realpath(real), "drizzle/1.sql") }),
		).toContain("Path drizzle/1.sql");
		expect(await refusal("w1", "Write", { file_path: join(link, "drizzle/2.sql") })).toContain(
			"Path drizzle/2.sql",
		);
	});

	test("the fence: a lock that moved since the guard was read is no longer current", async () => {
		await assign("lead", "drizzle/**", "w1");
		const input = { file_path: join(repo, "drizzle/1.sql") };
		const read = await guard.loadTeamPathLockGuard({
			narratorId: "w1",
			targets: pathLockWriteTargets("Write", input, repo),
			locale: "en",
		});
		expect(guard.teamPathLockGuardCurrent(read)).toBe(true);
		await assign("lead", "drizzle/**", "w2");
		expect(guard.teamPathLockGuardCurrent(read)).toBe(false);
		// A guard that touched nothing reads nothing and stays current.
		expect(guard.teamPathLockGuardCurrent(null)).toBe(true);
	});
});

describe("shell commands (best-effort)", () => {
	test("redirections, sed -i, mv, cp, rm and touch into a locked path are refused", async () => {
		await assign("lead", "drizzle/**", "w1");
		for (const command of [
			"echo x > drizzle/1.sql",
			"cat a >> drizzle/1.sql",
			"sed -i 's/a/b/' drizzle/1.sql",
			"mv tmp.sql drizzle/",
			"cp tmp.sql drizzle",
			"rm -rf drizzle",
			"touch drizzle/2.sql",
			"printf x | tee drizzle/3.sql",
		]) {
			const text = await refusal("w2", "Bash", { command });
			expect({ command, text }).toEqual({ command, text: expect.stringContaining("(w1)") });
		}
		// The holder runs them; reading and unrelated writes are untouched.
		expect(await refusal("w1", "Bash", { command: "echo x > drizzle/1.sql" })).toBeNull();
		for (const command of ["cat drizzle/1.sql", "echo x > docs/a.md", "ls drizzle", "git status"])
			expect(await refusal("w2", "Bash", { command })).toBeNull();
	});

	test("redirections are read with the script's quoting", async () => {
		await assign("lead", "drizzle/**", "w1");
		// Redirections of a pipeline, a subshell, a group, quoted targets: refused.
		for (const command of [
			"git log | sort > drizzle/1.sql",
			"(cd docs && cat a) > drizzle/2.sql",
			"{ echo a; echo b; } >> drizzle/3.sql",
			'echo x > "drizzle/4 a.sql"',
			"echo x 2>&1 >drizzle/5.sql",
		]) {
			const text = await refusal("w2", "Bash", { command });
			expect({ command, text }).toEqual({ command, text: expect.stringContaining("(w1)") });
		}
		// A `>` inside a quoted argument or a here-document body, `>&2` and reads: not refused.
		for (const command of [
			'git commit -m "map a->drizzle/x.sql"',
			"grep -n 'a>drizzle/b' docs/a.md",
			"cat > docs/n.md <<'EOF'\nb > drizzle/c.sql\nEOF",
			"echo oops >&2",
			"grep -rn foo drizzle",
			"git diff -- drizzle",
			"sed -n 1p drizzle/1.sql",
			"cp drizzle/1.sql docs/",
		])
			expect({ command, text: await refusal("w2", "Bash", { command }) }).toEqual({
				command,
				text: null,
			});
	});
});

describe("copies and moves into a directory", () => {
	test("a file lands under its own name; a directory, or an unknown name, as a whole", async () => {
		await mkdir(join(repo, "lib"), { recursive: true });
		await mkdir(join(repo, "docs/sub"), { recursive: true });
		await writeFile(join(repo, "docs/README.md"), "r");
		await writeFile(join(repo, "docs/a.ts"), "a");
		// lib/**/*.ts: a README copied into lib is not under it; a .ts file is.
		expect(await refusal("w1", "Bash", { command: "cp docs/README.md lib/" })).toBeNull();
		expect(await refusal("w1", "Bash", { command: "mv docs/README.md lib/" })).toBeNull();
		expect(await refusal("w1", "Bash", { command: "cp docs/a.ts lib/" })).toContain("lib/a.ts");
		// A directory copied in counts as a whole; so do sources whose names a glob hides.
		expect(await refusal("w1", "Bash", { command: "cp -r docs/sub lib/" })).toContain(
			"lib/**/*.ts",
		);
		expect(await refusal("w1", "Bash", { command: "cp docs/*.md lib/" })).toContain("lib/**/*.ts");
		// A file moved out of a locked directory still writes there.
		await writeFile(join(repo, "lib/b.ts"), "b");
		expect(await refusal("w1", "Bash", { command: "mv lib/b.ts docs/" })).toContain("lib/b.ts");
	});
});

describe("through the permission pipeline", () => {
	async function persistedCall(
		narratorId: string,
		toolName: string,
		input: Record<string, unknown>,
	) {
		const toolUseId = `call-${generateId()}`;
		const message = await persistence.persistAssistantMessage(narratorId, {
			uuid: generateId(),
			session_id: "fixture",
			message: { content: [{ type: "tool_use", id: toolUseId, name: toolName, input }] },
		});
		const call = await db.query.narratorToolCalls.findFirst({
			where: eq(narratorToolCalls.messageId, message.id),
		});
		if (!call) throw new Error("Missing persisted tool call");
		return {
			toolUseId,
			callId: call.id,
			binding: await persistence.getToolCallBinding(narratorId, message.id, toolUseId, call.id),
		};
	}
	const target = (file: string) => ({
		executionBackend: localBackend,
		executionTarget: {
			deviceId: "local",
			backendKind: "local" as const,
			cwd: repo,
			pathFlavor: localBackend.paths.flavor,
			resolvedFilePath: file,
			runtimeGeneration: localBackend.runtimeGeneration ?? 0,
			selectionSource: "local_default" as const,
		},
	});

	test("a bypassPermissions worker's write is refused at the decision", async () => {
		await assign("lead", "drizzle/**", "w1");
		const input = { file_path: join(repo, "drizzle/1.sql"), content: "--" };
		const call = await persistedCall("w2", "Write", input);
		const result = await handlePermission(
			"w2",
			new AbortController().signal,
			"Write",
			input,
			call.toolUseId,
			repo,
			"en",
			undefined,
			{ toolCallBinding: call.binding, ...target(input.file_path) },
		);
		expect(result.behavior).toBe("deny");
		expect(JSON.stringify(result)).toContain("is an exclusive path of this project");
	});

	test.each(["Write", "RemoveWorktree"])("rechecks %s after approval", async (toolName) => {
		const removing = toolName === "RemoveWorktree";
		const writer = removing ? "lead" : "w2";
		if (removing) {
			sqlite.run(
				"INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u','u','fixture','admin',?)",
				[NOW],
			);
			registerWorktree(outside);
			// The deletion touches all exclusive paths, so keep just the lock we move.
			sqlite.run("UPDATE projects SET chapter_settings = ? WHERE id = 'p'", [
				JSON.stringify({ teams: { exclusivePaths: ["drizzle/**"] } }),
			]);
		}
		await assign("lead", "drizzle/**", writer);
		const file = removing ? outside : join(repo, "drizzle/1.sql");
		const input = removing ? { path: file } : { file_path: file, content: "--" };
		const messageId = generateId();
		const callId = generateId();
		const toolUseId = generateId();
		const executionTarget = {
			deviceId: "local",
			backendKind: "local" as const,
			cwd: repo,
			pathFlavor: localBackend.paths.flavor,
			runtimeGeneration: 0,
			selectionSource: "session_default" as const,
			lexicalPath: file,
			resolvedFilePath: file,
			canonicalPath: file,
		};
		await db.insert(narratorMessages).values({
			id: messageId,
			narratorId: writer,
			role: "assistant",
			contentJson: [{ type: "tool_use", id: toolUseId, name: toolName, input }],
			createdAt: NOW,
		});
		await appendMessageRef(writer, messageId);
		await db.insert(narratorToolCalls).values({
			id: callId,
			narratorId: writer,
			messageId,
			toolUseId,
			toolName,
			inputJson: input,
			status: "running",
			executionIdentityVersion: 1,
			executionAttempt: 1,
			permissionDecidedBy: "user",
			permissionDecidedAt: NOW,
			executionDeviceId: "local",
			executionCwd: repo,
			executionPathFlavor: executionTarget.pathFlavor,
			canonicalFilePath: file,
			resolvedFilePath: file,
			runtimeGeneration: 0,
			executionTargetsJson: [executionTarget],
			deviceSelectionSource: "session_default",
			createdAt: NOW,
		});
		const binding = { toolCallId: callId, attempt: 1 };
		const approval = async () => {
			if (!removing) return;
			const result = await handlePermission(
				writer,
				new AbortController().signal,
				toolName,
				input,
				toolUseId,
				repo,
				"en",
				undefined,
				{
					toolCallBinding: binding,
					worktreeActorId: "u",
					executionBackend: localBackend,
					executionTarget,
				},
			);
			if (result.behavior !== "allow") throw new Error(JSON.stringify(result));
			return result;
		};
		const check = (approvedPermission: Awaited<ReturnType<typeof approval>>) =>
			recheckFinalToolExecutionPermission({
				narratorId: writer,
				actingUserId: removing ? "u" : undefined,
				approvedPermission,
				toolName,
				input,
				toolUseId,
				binding,
				executionBackend: localBackend,
				executionTarget,
				cwd: repo,
			});
		// The coordinator moved the lock between approval and final admission.
		const approved = await approval();
		await assign("lead", "drizzle/**", "w1");
		const refused = await check(approved).then(
			() => "",
			(error: unknown) => String(error),
		);
		expect(refused).toContain("Final tool permission denied");
		expect(refused).toContain('Send({ id: "w1"');
		// Allowed at the recheck, then moved before the body starts: the fence stops it.
		await assign("lead", "drizzle/**", writer);
		const fence = await check(await approval());
		fence.assertStillCurrent();
		await assign("lead", "drizzle/**", "w1");
		expect(() => fence.assertStillCurrent()).toThrow("exclusive path lock changed");
	});
});
