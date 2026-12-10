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
 *  - shell commands: the obvious write targets are refused the same way (best-effort).
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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

/** Team `lead` (workers w1, w2), team `lead2` (worker x1), and `solo` in no team. */
function seed() {
	sqlite.run(
		`INSERT INTO projects (id, name, git_path, chapter_settings, created_at, updated_at)
		VALUES ('p', 'p', ?, ?, ?, ?)`,
		[
			repo,
			JSON.stringify({
				teams: { exclusivePaths: ["drizzle/**", "server/db/schema.ts", "src/**"] },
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
	sqlite.run(
		`INSERT INTO narrators (id, type, title, cwd, permission_mode, created_at, updated_at)
		VALUES ('solo', 'primary', 'solo', ?, 'bypassPermissions', ?, ?)`,
		[repo, NOW, NOW],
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
	guard.invalidateExclusivePathProjects();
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

	test("the pre-execution recheck refuses a write approved before the lock moved", async () => {
		await assign("lead", "drizzle/**", "w2");
		const file = join(repo, "drizzle/1.sql");
		const input = { file_path: file, content: "--" };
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
			narratorId: "w2",
			role: "assistant",
			contentJson: [{ type: "tool_use", id: toolUseId, name: "Write", input }],
			createdAt: NOW,
		});
		await appendMessageRef("w2", messageId);
		await db.insert(narratorToolCalls).values({
			id: callId,
			narratorId: "w2",
			messageId,
			toolUseId,
			toolName: "Write",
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
		const check = () =>
			recheckFinalToolExecutionPermission({
				narratorId: "w2",
				toolName: "Write",
				input,
				toolUseId,
				binding: { toolCallId: callId, attempt: 1 },
				executionBackend: localBackend,
				executionTarget,
				cwd: repo,
			});
		// Still the holder: the body may run.
		expect(await check()).toBeDefined();
		// The coordinator moved the lock meanwhile.
		await assign("lead", "drizzle/**", "w1");
		const refused = await check().then(
			() => "",
			(error: unknown) => String(error),
		);
		expect(refused).toContain("Final tool permission denied");
		expect(refused).toContain('Send({ id: "w1"');
	});
});
