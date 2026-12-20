/**
 * Permissions of the team surface (P3).
 *
 * - Both removal tools require an exact plan and a new proof for each attempt. Even a clean,
 *   owned checkout needs bypassPermissions, a precise full grant, or a human decision.
 *   Hard limits, including OAuth, precede planning; reflection is never a removal grant.
 * - Other `Team` actions are the team's own bookkeeping: allowed outside read-only and review.
 * - Delegating into a team work item's own worktree, and file writes inside one, need no person;
 *   any other directory still does, exactly as before.
 *
 * The decision table is checked directly; plan mode, OAuth, the bypass reflection skip and the
 * final gate through the real `handlePermission` pipeline.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { cleanDb, getFileTestDb } from "../../../tests/setup";
import { narrators, narratorToolCalls } from "../../db/schema";
import { generateId } from "../../lib/id";
import type { RuntimePermissionConstraint } from "../narrator-permission";

const { db, sqlite, dispose } = getFileTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const realNarratorService = { ...(await import("../narrator-service")) };
mock.module("../narrator-service", () => ({
	...realNarratorService,
	narratorService: { ...realNarratorService.narratorService, updateStatus: async () => {} },
}));
const { localBackend } = await import("../../lib/agent/execution/local-backend");
const {
	handlePermission,
	recheckFinalToolExecutionPermission,
	resolvePermissionDecision,
	resolvePermission,
	reprocessAllPendingPermissions,
} = await import("../narrator-permission");
const { buildFinalToolStartAuthorization } = await import("../tool-final-start-authorization");
const { executionPolicyEngine } = await import("../execution-policy/engine");
const { bindPermissionRecovery } = await import("../../lib/agent/recovery-gate");
const digest = "a".repeat(64);
let eligible = true;
const plan = () => ({
	path: worktree,
	digest,
	autoEligible: eligible,
	managedRoot: join(cwd, ".worktrees"),
	reason: `Remove ${worktree} and keep the branch.`,
});
const prepare = mock(async () => plan());
mock.module("../worktree-removal-decision", () => ({ prepareWorktreeRemovalDecision: prepare }));
const { narratorPersistence: persistence } = await import("../narrator-persistence");
const { pendingPermissions } = await import("../narrator-session-state");

const NOW = "2026-11-17T00:00:00.000Z";
let cwd: string;
let worktree: string;
let elsewhere: string;
const now = () => new Date().toISOString();

const OAUTH: RuntimePermissionConstraint = {
	permissionMode: "bypassPermissions",
	allowKnowledgeWrite: false,
	deviceAccess: { host: "readWrite", global: "readWrite", selfRegistered: "readWrite" },
	oauthClientId: "fixture-client",
	grantId: "fixture-grant",
};

/** A coordinator `n` whose team has one live work item with its worktree under `cwd`. */
async function team(
	permissionMode: "default" | "bypassPermissions" | "dontAsk",
	traits: string[] = [],
) {
	sqlite.run(
		"INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u','u','fixture','admin',?)",
		[NOW],
	);
	await db.insert(narrators).values({
		id: "n",
		ownerUserId: "u",
		cwd,
		permissionMode,
		traits: ["team", ...traits],
		dangerReflectionOverride: "standard",
		createdAt: now(),
		updatedAt: now(),
	});
	sqlite.run(
		"INSERT INTO projects (id, name, git_path, created_at, updated_at) VALUES ('p', 'p', ?, ?, ?)",
		[cwd, NOW, NOW],
	);
	sqlite.run(
		`INSERT INTO project_teams (narrator_id, project_id, base_branch, created_at, updated_at)
		VALUES ('n', 'p', 'main', ?, ?)`,
		[NOW, NOW],
	);
	sqlite.run(
		`INSERT INTO narrator_worktree_resources (id, device_id, repository_key, worktree_path, state, create_request_id, owner_narrator_id)
		VALUES ('wt', 'local', 'repo', ?, 'ready', 'team-item', 'n')`,
		[worktree],
	);
	sqlite.run(
		`INSERT INTO team_work_items (id, team_id, project_id, title, state, branch_name, worktree_resource_id, created_at, updated_at)
		VALUES ('item', 'n', 'p', 'Item', 'cancelled', 'team/item', 'wt', ?, ?)`,
		[NOW, NOW],
	);
}
const liveItem = () => sqlite.run("UPDATE team_work_items SET state = 'in_progress'");

async function persistedCall(toolName: string, input: Record<string, unknown>) {
	const toolUseId = `call-${generateId()}`;
	const message = await persistence.persistAssistantMessage("n", {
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
		binding: await persistence.getToolCallBinding("n", message.id, toolUseId, call.id),
	};
}
function removalTarget() {
	return {
		deviceId: "local",
		backendKind: "local" as const,
		cwd,
		pathFlavor: localBackend.paths.flavor,
		runtimeGeneration: localBackend.runtimeGeneration ?? 0,
		selectionSource: "session_default" as const,
		lexicalPath: worktree,
		resolvedFilePath: worktree,
		canonicalPath: worktree,
	};
}
async function decide(
	toolName: string,
	input: Record<string, unknown>,
	constraint?: RuntimePermissionConstraint,
	reviewReadOnlyBash = false,
) {
	const call = await persistedCall(toolName, input);
	return handlePermission(
		"n",
		new AbortController().signal,
		toolName,
		input,
		call.toolUseId,
		cwd,
		"en",
		undefined,
		{
			...(toolName === "RemoveWorktree"
				? { executionBackend: localBackend, executionTarget: removalTarget() }
				: {}),
			toolCallBinding: call.binding,
			worktreeActorId: "u",
			...(typeof input.file_path === "string"
				? {
						executionBackend: localBackend,
						executionTarget: {
							deviceId: "local",
							backendKind: "local" as const,
							cwd,
							pathFlavor: localBackend.paths.flavor,
							resolvedFilePath: input.file_path,
							runtimeGeneration: localBackend.runtimeGeneration ?? 0,
							selectionSource: "local_default" as const,
						},
					}
				: {}),
		},
		undefined,
		constraint,
		reviewReadOnlyBash,
	);
}
/** A decision that would wait for a person shows as "pending" instead of hanging the test. */
async function settle(promise: Promise<{ behavior: string }>) {
	// "pending" as soon as the call registers a request for a person; the timer is only the
	// upper bound for a decision that neither resolves nor registers one.
	const baseline = pendingPermissions.size;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let poller: ReturnType<typeof setInterval> | undefined;
	const pending = new Promise<"pending">((done) => {
		timer = setTimeout(() => done("pending"), 1500);
		poller = setInterval(() => {
			if (pendingPermissions.size > baseline) done("pending");
		}, 5);
	});
	try {
		const result = await Promise.race([promise, pending]);
		return result === "pending" ? result : result.behavior;
	} finally {
		clearTimeout(timer);
		clearInterval(poller);
	}
}

beforeEach(async () => {
	cleanDb(sqlite);
	eligible = true;
	prepare.mockClear();
	executionPolicyEngine.invalidate("n");
	cwd = await mkdtemp(join(tmpdir(), "nf-team-permission-"));
	worktree = join(cwd, ".worktrees", "item");
	elsewhere = join(cwd, ".worktrees", "other");
	await mkdir(worktree, { recursive: true });
	await mkdir(elsewhere, { recursive: true });
});
afterEach(async () => {
	for (const pending of pendingPermissions.values()) pending.cleanup();
	cleanDb(sqlite);
	await rm(cwd, { recursive: true, force: true });
});
afterAll(() => {
	mock.module("../../db", () => realDb);
	mock.restore();
	dispose();
});

const cleanup = { action: "cleanup", item: "item" };

async function git(args: string[], at: string) {
	const { safeSpawn } = await import("../../lib/spawn");
	const result = await safeSpawn({ cmd: ["git", "-C", at, ...args], timeout: 10_000 });
	if (result.exitCode !== 0) throw new Error(result.stderr);
}

describe("decision table", () => {
	const decision = (
		toolName: string,
		input: Record<string, unknown>,
		permMode: string,
		extra: Partial<Parameters<typeof resolvePermissionDecision>[0]> = {},
	) =>
		resolvePermissionDecision({
			toolName,
			input,
			permMode,
			cwd,
			teamWorktrees: [worktree],
			...extra,
		});

	test.each(["Team", "RemoveWorktree"])(
		"%s needs both a concrete safe plan and exact authority",
		(name) => {
			const input = name === "Team" ? cleanup : { path: worktree };
			const options = { worktreeRemovalPlan: plan() };
			const full = (path: string) => ({
				...options,
				whitelistDirs: [{ path, enabled: true, accessLevel: "full" as const }],
			});
			expect(decision(name, input, "bypassPermissions", options)).toBe("allow");
			expect(decision(name, { ...input, force: true }, "bypassPermissions", options)).toBe("ask");
			expect(
				decision(name, input, "bypassPermissions", {
					worktreeRemovalPlan: { ...plan(), autoEligible: false },
				}),
			).toBe("ask");
			expect(
				decision(
					name,
					{ ...input, worktreeRemovalPlan: plan(), autoEligible: true },
					"bypassPermissions",
				),
			).toBe("ask");
			expect(
				decision(name, input, "bypassPermissions", {
					worktreeRemovalPlan: { ...plan(), digest: "" },
				}),
			).toBe("deny");
			for (const mode of ["default", "acceptEdits", "dontAsk"]) {
				const unmatched = mode === "dontAsk" ? "deny" : "ask";
				expect(decision(name, input, mode, options)).toBe(unmatched);
				expect(decision(name, input, mode, full(worktree))).toBe("allow");
				expect(decision(name, input, mode, full(join(cwd, ".worktrees")))).toBe("allow");
				expect(decision(name, input, mode, full(cwd))).toBe(unmatched);
				expect(decision(name, input, mode, full(elsewhere))).toBe(unmatched);
				expect(
					decision(name, input, mode, {
						...options,
						whitelistDirs: [{ path: worktree, enabled: true, accessLevel: "readWrite" }],
					}),
				).toBe(unmatched);
			}
			for (const mode of ["bypassPermissions", "default", "readOnly", "dontAsk"]) {
				expect(
					decision(name, input, mode, {
						...full(worktree),
						blacklistDirs: [
							{ path: join(worktree, "blocked"), enabled: true, denyLevel: "denyWrite" },
						],
					}),
				).toBe("deny");
				expect(
					decision(name, input, mode, { ...full(worktree), planMode: true, relaxedPlan: true }),
				).toBe("deny");
				expect(decision(name, input, mode, { ...full(worktree), reviewReadOnlyBash: true })).toBe(
					"deny",
				);
			}
			expect(decision(name, input, "readOnly", full(worktree))).toBe("deny");
			expect(decision(name, input, "bogus", full(worktree))).toBe("deny");
		},
	);
	test("cleanup without a plan never receives an automatic grant", () => {
		for (const mode of ["default", "acceptEdits", "bypassPermissions"])
			expect(decision("Team", cleanup, mode)).toBe("ask");
		for (const mode of ["readOnly", "dontAsk"]) {
			const meta: { blacklistReason?: string } = {};
			expect(decision("Team", cleanup, mode, { meta })).toBe("deny");
			expect(meta.blacklistReason).toContain("person's approval");
		}
		for (const relaxedPlan of [false, true]) {
			const meta: { blacklistReason?: string } = {};
			expect(
				decision("Team", cleanup, "bypassPermissions", { planMode: true, relaxedPlan, meta }),
			).toBe("deny");
			expect(meta.blacklistReason).toContain("Plan mode");
		}
		expect(decision("Team", cleanup, "bypassPermissions", { reviewReadOnlyBash: true })).toBe(
			"deny",
		);
	});

	test("RemoveWorktree distinguishes a read-only preview from an approved deletion", () => {
		const input = { path: worktree };
		for (const mode of ["default", "acceptEdits", "bypassPermissions"]) {
			expect(decision("RemoveWorktree", input, mode)).toBe("ask");
		}
		for (const mode of ["readOnly", "dontAsk"])
			expect(decision("RemoveWorktree", input, mode)).toBe("deny");
		const preview = { ...input, preview: true };
		for (const mode of ["default", "readOnly", "acceptEdits"]) {
			expect(decision("RemoveWorktree", preview, mode)).toBe("allow");
		}
		expect(
			decision("RemoveWorktree", preview, "acceptEdits", {
				blacklistDirs: [{ path: worktree, denyLevel: "denyAll", enabled: true }],
			}),
		).toBe("deny");
		const external = { path: join(cwd, "..", "other"), preview: true };
		expect(decision("RemoveWorktree", external, "acceptEdits")).toBe("ask");
		expect(decision("RemoveWorktree", external, "readOnly")).toBe("deny");
		expect(
			decision("RemoveWorktree", input, "bypassPermissions", { planMode: true, relaxedPlan: true }),
		).toBe("deny");
		expect(
			decision("RemoveWorktree", input, "bypassPermissions", { reviewReadOnlyBash: true }),
		).toBe("deny");
		expect(
			decision("RemoveWorktree", input, "bypassPermissions", {
				blacklistDirs: [{ path: worktree, denyLevel: "denyWrite", enabled: true }],
			}),
		).toBe("deny");
	});
	test("other Team actions: bookkeeping allowed, writes denied in read-only and review", () => {
		for (const input of [
			{ action: "work.create", title: "x" },
			{ action: "work.review", item: "item", verdict: "clear" },
			// P1a: recording a merge the agent made is bookkeeping, never a read.
			{ action: "work.merged", item: "item", commit: "abcdef1", pr: 12 },
			{ action: "checkin", minutes: 50 },
			{ action: "lock.assign", path: "db/", holder: "self" },
			{ action: "brief", text: "rules" },
		]) {
			for (const mode of ["default", "acceptEdits", "dontAsk", "bypassPermissions"])
				expect(decision("Team", input, mode)).toBe("allow");
			expect(decision("Team", input, "readOnly")).toBe("deny");
			expect(decision("Team", input, "default", { reviewReadOnlyBash: true })).toBe("deny");
		}
		for (const input of [{ action: "work.list" }, { action: "brief" }]) {
			expect(decision("Team", input, "readOnly")).toBe("allow");
			expect(decision("Team", input, "default", { reviewReadOnlyBash: true })).toBe("allow");
		}
	});

	test("delegating into the team's worktree needs no approval; other directories still do", () => {
		const into = { subagent_type: "worker", prompt: "p", workdir: worktree };
		const below = { ...into, workdir: join(worktree, "src") };
		const other = { ...into, workdir: elsewhere };
		for (const mode of ["default", "acceptEdits", "dontAsk"]) {
			expect(decision("Agent", into, mode)).toBe("allow");
			expect(decision("Agent", below, mode)).toBe("allow");
		}
		expect(decision("Agent", other, "default")).toBe("ask");
		expect(decision("Agent", other, "acceptEdits")).toBe("ask");
		expect(decision("Agent", other, "dontAsk")).toBe("deny");
		// Without a recorded team worktree the same directory is "other".
		expect(decision("Agent", into, "default", { teamWorktrees: [] })).toBe("ask");
		// Read-only sessions do not gain a writer through it.
		expect(decision("Agent", into, "readOnly")).toBe("deny");
		// The default directory (the parent's) is allowed as before.
		expect(decision("Agent", { subagent_type: "worker", prompt: "p" }, "default")).toBe("allow");
	});

	test("file writes inside the team's worktree need no approval; outside they still ask", () => {
		const inside = { file_path: join(worktree, "a.ts"), content: "x" };
		const outside = { file_path: join(elsewhere, "a.ts"), content: "x" };
		expect(decision("Write", inside, "default")).toBe("allow");
		expect(decision("Edit", { ...inside, old_string: "a", new_string: "b" }, "default")).toBe(
			"allow",
		);
		expect(decision("Write", outside, "default")).toBe("ask");
		expect(decision("Write", inside, "readOnly")).toBe("deny");
		expect(decision("Write", inside, "default", { planMode: true })).toBe("deny");
	});

	test("git control files in the team's worktree are never auto-allowed", () => {
		for (const relative of [
			".husky/_/post-merge",
			".husky/pre-commit",
			".githooks/pre-commit",
			".gitattributes",
			".gitmodules",
			".gitignore",
			"sub/.gitattributes",
			".GitAttributes",
			".GIT/x",
			".Husky/_/h",
			".husky./x",
			".husky /x",
			".GitHooks./pre-commit",
			".lfsconfig",
			"sub/.gitattributes.",
		])
			expect(
				decision("Write", { file_path: join(worktree, relative), content: "x" }, "default"),
			).toBe("ask");
		// `.git` internals are denied outright by the protected-path rule.
		expect(
			decision("Write", { file_path: join(worktree, ".git", "config"), content: "x" }, "default"),
		).toBe("deny");
		// The configured hooks directory, compared case-insensitively and without trailing dots.
		for (const variant of [
			["Tools", "Hooks"],
			["tools.", "hooks "],
			["TOOLS", "hooks."],
		])
			expect(
				decision(
					"Write",
					{ file_path: join(worktree, ...variant, "post-merge"), content: "x" },
					"default",
					{ teamWorktreeGuards: [join(worktree, "tools", "hooks")] },
				),
			).toBe("ask");
		// A configured hooks directory anywhere in the worktree is guarded too.
		const hooks = join(worktree, "tools", "hooks");
		expect(
			decision("Write", { file_path: join(hooks, "pre-commit"), content: "x" }, "default", {
				teamWorktreeGuards: [hooks],
			}),
		).toBe("ask");
		expect(
			decision(
				"Write",
				{ file_path: join(worktree, "tools", "build.ts"), content: "x" },
				"default",
				{
					teamWorktreeGuards: [hooks],
				},
			),
		).toBe("allow");
	});

	test("a worker's allowance does not reach another worker's worktree", () => {
		// What `teamWorktreePathsForNarrator` gives worker A: its own item only.
		const workerA = { teamWorktrees: [worktree] };
		expect(
			decision("Write", { file_path: join(elsewhere, "a.ts"), content: "x" }, "default", workerA),
		).toBe("ask");
		expect(
			decision(
				"Agent",
				{ subagent_type: "worker", prompt: "p", workdir: elsewhere },
				"default",
				workerA,
			),
		).toBe("ask");
	});

	test("Agent isolation creates a worktree: denied in read-only and review", () => {
		const input = { isolation: "worktree", title: "t", prompt: "p" };
		expect(decision("Agent", input, "default")).toBe("allow");
		expect(decision("Agent", { ...input, subagent_type: "explore" }, "readOnly")).toBe("deny");
		expect(decision("Agent", input, "default", { reviewReadOnlyBash: true })).toBe("deny");
	});
});

describe("through handlePermission", () => {
	for (const mode of ["bypassPermissions", "default"] as const) {
		test(`strict plan mode (${mode}) denies cleanup outright, never a prompt or a reflection`, async () => {
			await team(mode, ["plan"]);
			for (let attempt = 0; attempt < 2; attempt++) {
				const result = await decide("Team", cleanup);
				expect(result.behavior).toBe("deny");
				expect(JSON.stringify(result)).toContain("Plan mode: Team cleanup");
			}
		});
	}

	test("review mode and dontAsk deny cleanup outright", async () => {
		await team("dontAsk");
		expect((await decide("Team", cleanup)).behavior).toBe("deny");
		sqlite.run("UPDATE narrators SET permission_mode = 'default' WHERE id = 'n'");
		expect((await decide("Team", cleanup, undefined, true)).behavior).toBe("deny");
	});

	test("an external OAuth session in bypassPermissions cannot approve cleanup itself", async () => {
		await team("bypassPermissions");
		const result = await decide("Team", cleanup, OAUTH);
		expect(result.behavior).toBe("deny");
		expect(JSON.stringify(result)).toContain("person's approval");
	});

	test("bypass auto-authorizes safe plans but never a forced or unverified cleanup", async () => {
		await team("bypassPermissions");
		expect((await decide("Team", cleanup)).behavior).toBe("allow");
		expect((await decide("RemoveWorktree", { path: worktree })).behavior).toBe("allow");
		expect((await decide("RemoveWorktree", { path: worktree }, OAUTH)).behavior).toBe("deny");
		expect(prepare).toHaveBeenCalledTimes(2);
		expect(
			await settle(decide("Team", { ...cleanup, force: true, confirmedLoss: { digest } })),
		).toBe("pending");
		eligible = false;
		expect(await settle(decide("RemoveWorktree", { path: worktree }))).toBe("pending");
	});

	test("hard failures block before planning, including a local-only blacklist under a team item's actual path", async () => {
		await team("bypassPermissions");
		const alias = join(cwd, "alias");
		await symlink(worktree, alias, "dir");
		sqlite.run(
			`INSERT INTO narrator_blacklist_dirs (id,narrator_id,path,deny_level,target_kind,created_at) VALUES ('bl','n',?,'denyWrite','host',?)`,
			[join(alias, "private"), NOW],
		);
		for (const result of [
			await decide("Team", { ...cleanup, path: elsewhere }),
			await decide("RemoveWorktree", { path: worktree }),
		]) {
			expect(result.behavior).toBe("deny");
			expect(JSON.stringify(result)).toContain("Blacklisted");
		}
		liveItem();
		expect((await decide("Team", cleanup)).behavior).toBe("deny");
		expect(prepare).not.toHaveBeenCalled();
	});

	test("a finished item still holds its project's exclusive paths during removal", async () => {
		await team("bypassPermissions");
		sqlite.run("UPDATE projects SET chapter_settings=? WHERE id='p'", [
			JSON.stringify({ teams: { exclusivePaths: ["private/**"] } }),
		]);
		for (const result of [
			await decide("Team", cleanup),
			await decide("RemoveWorktree", { path: worktree }),
		]) {
			expect(result.behavior).toBe("deny");
			expect(JSON.stringify(result)).toContain("nobody holds its lock");
		}
		expect(prepare).not.toHaveBeenCalled();
	});
	test("planning errors and restart recovery cannot become prompts, grants or reflections", async () => {
		await team("bypassPermissions");
		prepare.mockRejectedValueOnce(new Error("Git inventory incomplete"));
		const blocked = await decide("Team", cleanup);
		expect(blocked).toMatchObject({ behavior: "deny" });
		expect(JSON.stringify(blocked)).toContain("Git inventory incomplete");
		const call = await persistedCall("Team", cleanup);
		const opts = { toolCallBinding: call.binding, worktreeActorId: "u" };
		bindPermissionRecovery(opts, { id: call.callId, status: "pending" });
		const restored = await handlePermission(
			"n",
			new AbortController().signal,
			"Team",
			cleanup,
			call.toolUseId,
			cwd,
			"en",
			undefined,
			opts,
		);
		expect(restored.behavior).toBe("deny");
		expect(prepare).toHaveBeenCalledTimes(1);
	});
	test("bypassPermissions: delegating into the team's worktree starts no danger reflection", async () => {
		await team("bypassPermissions");
		liveItem();
		const into = await decide("Agent", { subagent_type: "worker", prompt: "p", workdir: worktree });
		expect(into.behavior).toBe("allow");
		// An external session gets no team allowance.
		const oauth = await decide(
			"Agent",
			{ subagent_type: "worker", prompt: "p", workdir: worktree },
			{ ...OAUTH, permissionMode: "dontAsk" },
		);
		expect(oauth.behavior).toBe("deny");
	});

	test("default mode: a finished item's worktree is not the team's any more", async () => {
		await team("default");
		expect(
			await settle(decide("Agent", { subagent_type: "worker", prompt: "p", workdir: worktree })),
		).toBe("pending");
		liveItem();
		expect(
			(await decide("Agent", { subagent_type: "worker", prompt: "p", workdir: worktree })).behavior,
		).toBe("allow");
	});

	test("the repository's configured hooks directory is read and guarded", async () => {
		await git(["init", "-q", "-b", "main"], cwd);
		await git(["config", "core.hooksPath", "tools/hooks"], cwd);
		await team("default");
		liveItem();
		// Relative hooksPath resolves inside the worktree git runs in.
		expect(
			await settle(
				decide("Write", {
					file_path: join(worktree, "tools", "hooks", "post-merge"),
					content: "x",
				}),
			),
		).toBe("pending");
		expect(
			await settle(
				decide("Write", { file_path: join(worktree, ".husky", "_", "h"), content: "x" }),
			),
		).toBe("pending");
		expect(
			(await decide("Write", { file_path: join(worktree, "src", "a.ts"), content: "x" })).behavior,
		).toBe("allow");
	});

	test("a symlink or `..` out of the team's worktree is not inside it", async () => {
		await team("default");
		liveItem();
		const outside = await mkdtemp(join(tmpdir(), "nf-team-outside-"));
		try {
			await symlink(outside, join(worktree, "link"));
			expect(
				await settle(decide("Write", { file_path: join(worktree, "link", "x.txt"), content: "x" })),
			).toBe("pending");
			expect(
				await settle(
					decide("Write", { file_path: join(worktree, "..", "other", "x.txt"), content: "x" }),
				),
			).toBe("pending");
			expect(
				(await decide("Write", { file_path: join(worktree, "ok.txt"), content: "x" })).behavior,
			).toBe("allow");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	test("a worker's helper gets its worker's worktree, not the other items'", async () => {
		await team("default");
		liveItem();
		sqlite.run(
			`INSERT INTO narrator_worktree_resources (id, device_id, repository_key, worktree_path, state, create_request_id)
			VALUES ('wt2', 'local', 'repo', ?, 'ready', 'req2')`,
			[elsewhere],
		);
		for (const [id, parent] of [
			["worker-a", "n"],
			["worker-b", "n"],
			["helper-a", "worker-a"],
		])
			sqlite.run(
				`INSERT INTO narrators (id, type, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
				VALUES (?, 'subagent', ?, 'n', ?, ?)`,
				[id, parent, NOW, NOW],
			);
		sqlite.run("UPDATE team_work_items SET worker_narrator_id = 'worker-a'");
		sqlite.run(
			`INSERT INTO team_work_items (id, team_id, project_id, title, state, worker_narrator_id, worktree_resource_id, created_at, updated_at)
			VALUES ('item2', 'n', 'p', 'B', 'in_progress', 'worker-b', 'wt2', ?, ?)`,
			[NOW, NOW],
		);
		const { teamWorktreePathsForNarrator } = await import("../teams/team-membership");
		expect(teamWorktreePathsForNarrator("worker-a")).toEqual([worktree]);
		expect(teamWorktreePathsForNarrator("helper-a")).toEqual([worktree]);
		expect(teamWorktreePathsForNarrator("worker-b")).toEqual([elsewhere]);
		expect(teamWorktreePathsForNarrator("n").sort()).toEqual([worktree, elsewhere].sort());
	});

	test.each(["Team", "RemoveWorktree"])(
		"executeTool passes only a fresh final ticket and a live fence to %s",
		async (name) => {
			await team("bypassPermissions");
			const { executeTool } = await import("../../lib/agent/tool-executor");
			const { toolRegistry } = await import("../../lib/agent/tool-registry");
			const tool = toolRegistry.get(name);
			if (!tool) throw new Error(`Missing tool: ${name}`);
			const input = name === "Team" ? cleanup : { path: worktree };
			const call = await persistedCall(name, input);
			const signal = new AbortController().signal;
			let invoked = false;
			toolRegistry.register({
				...tool,
				execute: async (_input, ctx) => {
					invoked = true;
					expect(ctx.worktreeRemovalAuthorization).toMatchObject({
						mode: "auto",
						path: worktree,
						digest,
					});
					if (!ctx.assertFinalExecutionPermission) throw new Error("Missing permission fence");
					ctx.assertFinalExecutionPermission();
					sqlite.run("UPDATE narrators SET permission_mode='readOnly' WHERE id='n'");
					expect(() => ctx.assertFinalExecutionPermission?.()).toThrow("authorization changed");
					return { output: "verified" };
				},
			});
			try {
				const result = await executeTool(
					{ name, input, toolUseId: call.toolUseId },
					{
						narratorId: "n",
						userId: "u",
						cwd,
						signal,
						conversationId: generateId(),
						model: "test:model",
						provider: "test",
						workspaceContext: {
							revision: 0,
							deviceId: "local",
							cwd,
							contextKey: "context",
							pathFlavor: process.platform === "win32" ? "windows" : "posix",
							git: { workspaceKey: "ws", repositoryKey: "repo", rootPath: cwd },
							capabilities: { switchDirectory: true },
						},
						requireToolCallBinding: true,
						isToolLoaded: () => true,
						permissionHandler: (toolName, args, id, opts) =>
							handlePermission("n", signal, toolName, args, id, cwd, "en", undefined, opts),
						onExecutionTargetResolved: (id, target, binding) =>
							persistence.updateToolCallExecutionTarget("n", id, target, binding),
						onExecutionPlanResolved: (id, plan, binding) =>
							persistence.updateToolCallExecutionPlan("n", id, plan, binding),
						onToolExecutionStarting: (id, binding, start) =>
							persistence.claimToolCallExecution("n", id, binding, start),
					},
					{ toolCallBinding: call.binding },
				);
				expect(result.output).toBe("verified");
				expect(invoked).toBe(true);
			} finally {
				toolRegistry.register(tool);
			}
		},
	);

	async function requestCleanup() {
		const call = await persistedCall("Team", cleanup);
		const signal = new AbortController().signal;
		const approval = handlePermission(
			"n",
			signal,
			"Team",
			cleanup,
			call.toolUseId,
			cwd,
			"en",
			undefined,
			{
				toolCallBinding: call.binding,
				worktreeActorId: "u",
			},
		);
		const check = async (copy = false) => {
			const approvedPermission = await approval;
			if (approvedPermission.behavior !== "allow")
				throw new Error(JSON.stringify(approvedPermission));
			const authorize = buildFinalToolStartAuthorization({
				narratorId: "n",
				cwd,
				userId: "u",
				signal,
			});
			return authorize({
				toolUse: { toolUseId: call.toolUseId, name: "Team", input: cleanup },
				effectiveInput: cleanup,
				binding: call.binding,
				approvedPermission: copy ? { ...approvedPermission } : approvedPermission,
			});
		};
		return { ...call, approval, check };
	}

	test("manual authorization remains manual after a policy change; it cannot be forged, cloned or reused", async () => {
		await team("default");
		const call = await requestCleanup();
		expect(await settle(call.approval)).toBe("pending");
		expect(pendingPermissions.has(call.callId)).toBe(true);
		expect(await resolvePermission(call.callId, "allow", { decidedBy: "reflection" })).toBe(false);
		expect(await resolvePermission(call.callId, "allow", { userId: "another" })).toBe(false);
		sqlite.run("UPDATE narrators SET permission_mode='bypassPermissions' WHERE id='n'");
		expect(reprocessAllPendingPermissions("n")).toBe(0);
		expect(await resolvePermission(call.callId, "allow", { userId: "u" })).toBe(true);
		expect(String(await call.check(true).catch((error) => error))).toContain("fresh authorization");
		const ticket = await call.check();
		expect(ticket.worktreeRemovalAuthorization).toMatchObject({
			mode: "user",
			path: worktree,
			digest,
		});
		expect(String(await call.check().catch((error) => error))).toContain("fresh authorization");
		ticket.assertStillCurrent();
		const assertTeamTarget = ticket.worktreeRemovalAuthorization?.assertTeamTarget;
		if (!assertTeamTarget) throw new Error("Missing team target fence");
		assertTeamTarget();
		sqlite.run("UPDATE team_work_items SET updated_at='changed' WHERE id='item'");
		expect(assertTeamTarget).toThrow("worktree changed");
		sqlite.run("UPDATE narrators SET permission_mode='readOnly' WHERE id='n'");
		expect(() => ticket.assertStillCurrent()).toThrow("authorization changed");
	});
	test("adding an exclusive path after start invalidates even a previously empty lock guard", async () => {
		await team("bypassPermissions");
		const ticket = await (await requestCleanup()).check();
		ticket.assertStillCurrent();
		sqlite.run("UPDATE projects SET chapter_settings=? WHERE id='p'", [
			JSON.stringify({ teams: { exclusivePaths: ["private/**"] } }),
		]);
		const { invalidateExclusivePathProjects } = await import("../teams/team-path-lock-guard");
		invalidateExclusivePathProjects();
		expect(() => ticket.assertStillCurrent()).toThrow("exclusive path");
	});
	test("a host-only full grant enables dontAsk but removing that grant stops the call", async () => {
		await team("dontAsk");
		sqlite.run(
			`INSERT INTO narrator_whitelist_dirs (id,narrator_id,path,access_level,target_kind,created_at) VALUES ('wl','n',?,'full','host',?)`,
			[worktree, NOW],
		);
		const call = await requestCleanup();
		expect((await call.approval).behavior).toBe("allow");
		sqlite.run("DELETE FROM narrator_whitelist_dirs WHERE id='wl'");
		expect(String(await call.check().catch((error) => error))).toContain("no longer authorizes");
	});
	test("the automatic cleanup fence rejects a replacement work item even at the same path", async () => {
		await team("bypassPermissions");
		const call = await requestCleanup();
		expect((await call.approval).behavior).toBe("allow");
		sqlite.run(
			"UPDATE narrator_worktree_resources SET ownership_revision = ownership_revision + 1 WHERE id='wt'",
		);
		expect(String(await call.check().catch((error) => error))).toContain("registration changed");
	});
	test("RemoveWorktree cannot use a cached or reflected permission at the final fence", async () => {
		await team("bypassPermissions");
		const input = { path: worktree };
		for (const decidedBy of ["auto", "reflection", "user"] as const) {
			const call = await persistedCall("RemoveWorktree", input);
			await db
				.update(narratorToolCalls)
				.set({
					status: "running",
					permissionDecidedBy: decidedBy,
					permissionDecidedAt: now(),
					executionDeviceId: "local",
					executionCwd: cwd,
					executionPathFlavor: localBackend.paths.flavor,
					canonicalFilePath: worktree,
					resolvedFilePath: worktree,
					runtimeGeneration: localBackend.runtimeGeneration ?? 0,
					executionTargetsJson: [removalTarget()],
					deviceSelectionSource: "session_default",
				})
				.where(eq(narratorToolCalls.id, call.callId));
			const check = recheckFinalToolExecutionPermission({
				narratorId: "n",
				toolName: "RemoveWorktree",
				input,
				toolUseId: call.toolUseId,
				binding: call.binding,
				executionBackend: localBackend,
				executionTarget: removalTarget(),
				cwd,
			});
			expect(String(await check.catch((error) => error))).toContain(
				"RemoveWorktree requires fresh authorization",
			);
		}
	});
	test("a stored cleanup approval alone is not a fresh plan-bound grant", async () => {
		await team("bypassPermissions");
		for (const decidedBy of ["reflection", "auto", "user"] as const) {
			const call = await persistedCall("Team", cleanup);
			await db
				.update(narratorToolCalls)
				.set({ status: "running", permissionDecidedBy: decidedBy, permissionDecidedAt: now() })
				.where(eq(narratorToolCalls.id, call.callId));
			const check = recheckFinalToolExecutionPermission({
				narratorId: "n",
				toolName: "Team",
				input: cleanup,
				toolUseId: call.toolUseId,
				binding: call.binding,
				cwd,
			});
			expect(String(await check.catch((error) => error))).toContain(
				"Team cleanup requires fresh authorization",
			);
		}
		// Other actions keep their automatic approval.
		const call = await persistedCall("Team", { action: "checkin", minutes: 50 });
		await db
			.update(narratorToolCalls)
			.set({ status: "running", permissionDecidedBy: "auto", permissionDecidedAt: now() })
			.where(eq(narratorToolCalls.id, call.callId));
		expect(
			await recheckFinalToolExecutionPermission({
				narratorId: "n",
				toolName: "Team",
				input: { action: "checkin", minutes: 50 },
				toolUseId: call.toolUseId,
				binding: call.binding,
				cwd,
			}),
		).toBeDefined();
	});
});
