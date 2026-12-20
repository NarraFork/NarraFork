/**
 * The work item lifecycle end to end at the service level (P3), against the migrated test
 * database and real git repositories.
 *
 * Creation is a fixture of the creation path (`git worktree add` + the resource row the worktree
 * registry writes); removal goes through the real PR #493 sequence (`NarratorWorktreeService`
 * `planRemoval` / `remove`, its loss measurement and confirmed-loss check), the production
 * protection index and retirement store. Only the live runtime dependencies are simulated.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import { existsSync } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorktreeDependent } from "@shared/narrator-worktrees";
import { TEAM_ISOLATED_WORK_KIND } from "@shared/project-teams";
import { eq, sql } from "drizzle-orm";
import { db, sqlite } from "../../../db";
import { narratorWorktreeResources, teamWorkEvents, teamWorkItems } from "../../../db/schema";
import { LocalBackend } from "../../../lib/agent/execution/local-backend";
import { AppError } from "../../../lib/errors";
import { eventBus } from "../../../lib/event-bus";
import {
	setGitHardeningProbeForTests,
	setNoLazyFetchSupportForTests,
} from "../../../lib/git-exec-hardening";
import { generateId } from "../../../lib/id";
import { safeSpawn } from "../../../lib/spawn";
import { createWorktreeRetirementPorts } from "../../narrator-worktree-retirement";
import {
	NarratorWorktreeService,
	WORKTREE_MAX_OUTPUT_BYTES,
	type WorktreeTarget,
} from "../../narrator-worktree-service";
import { teamWorktreePathsForNarrator } from "../team-membership";
import {
	assertTeamCleanupTarget,
	attachWorker,
	cancelWorkItem,
	cleanupWorkItem,
	createWorkItem,
	listWorkItems,
	markReady,
	recordReview,
	reportMerged,
	resolveTeamCleanupTarget,
	settleIsolatedWorkItem,
	setWorkItemPortsForTests,
	startTeamWorkLifecycle,
	updateBrief,
	type WorkActor,
	workItemBranchName,
	type WorkItemWorktreePorts,
	worktreePathOf,
} from "../work-items";

const LEAD = "p3-lead";
const PROJECT = "p3-project";
const USER = "p3-user";
const agent: WorkActor = { kind: "agent", id: LEAD };
const principal = { userId: USER, isAdmin: false };
const signal = () => new AbortController().signal;
const NOW = "2026-11-17T00:00:00.000Z";

let temporary: string;
let source: string;
let dependents: WorktreeDependent[];

async function git(args: string[], cwd = source) {
	const result = await safeSpawn({
		cmd: ["git", "-C", cwd, ...args],
		timeout: 10_000,
		maxOutputBytes: WORKTREE_MAX_OUTPUT_BYTES,
	});
	if (result.exitCode !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}
const commitAll = (cwd: string, message: string) =>
	git(["-c", "user.name=T", "-c", "user.email=t@e.test", "commit", "-qam", message], cwd);
async function commitFile(cwd: string, file: string, text: string, message: string) {
	await writeFile(join(cwd, file), text);
	await git(["add", "--", file], cwd);
	await commitAll(cwd, message);
}

type CleanupInput = Parameters<typeof cleanupWorkItem>[0];

async function authorize(path: string, mode: "user" | "auto" = "user") {
	const plan = await fixturePorts().planRemoval({
		coordinatorId: LEAD,
		principal,
		path,
		signal: signal(),
	});
	if (!plan.digest) throw new Error("The plan has no digest");
	return { mode, path, digest: plan.digest };
}

async function cleanupAsCoordinator(
	input: Omit<CleanupInput, "authorization" | "assertFinalExecutionPermission"> &
		Partial<Pick<CleanupInput, "authorization" | "assertFinalExecutionPermission">>,
) {
	const { path } = resolveTeamCleanupTarget(input.coordinatorId, input.itemId);
	return cleanupWorkItem({
		...input,
		authorization: input.authorization ?? (await authorize(path)),
		assertFinalExecutionPermission: input.assertFinalExecutionPermission ?? (() => {}),
	});
}

function removalService(): NarratorWorktreeService<string> {
	const target: WorktreeTarget = {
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
	const retirement = createWorktreeRetirementPorts();
	return new NarratorWorktreeService<string>({
		authorize: async () => target,
		withRevision: async (_id, _expected, action) => action(),
		withRepositoryLock: async (_key, action) => action(),
		journal: {
			read: async () => null,
			claim: async () => {
				throw new Error("removal never claims a creation receipt");
			},
			save: async () => undefined,
		},
		// No runGit seam: removal runs git exactly as production does (hardened spawn).
		retirement: {
			...retirement,
			async inspect(input) {
				const inspection = await retirement.inspect(input);
				if (!dependents.length) return inspection;
				return {
					...inspection,
					dependents: dependents.map((entry) => ({ ...entry, workspaceRevision: 0 })),
					dependentPaths: new Map(dependents.map(({ id }) => [id, [input.worktreePath]])),
				};
			},
			async relocate() {
				dependents = [];
				return { relocated: true };
			},
			stopRuntime: async () => ({ cancelledTasks: 0, closedBrowsers: 0 }),
			archiveSubagent: async () => {},
		},
	});
}

function fixturePorts(): WorkItemWorktreePorts {
	const service = removalService();
	return {
		async createWorktree({ requestId, branchName, baseRef }) {
			const path = join(source, ".worktrees", requestId);
			await git(["worktree", "add", "-q", "-b", branchName, "--", path, baseRef]);
			db.insert(narratorWorktreeResources)
				.values({
					id: generateId(),
					ownerNarratorId: LEAD,
					scopeKind: "project",
					scopeProjectId: PROJECT,
					deviceId: "local",
					repositoryKey: "repository",
					worktreePath: path,
					state: "ready",
					createRequestId: requestId,
				})
				.run();
			return { path };
		},
		planRemoval: ({ path, signal, settlingItemId }) =>
			service.planRemoval(
				"actor",
				LEAD,
				{ workspaceKey: "workspace", path },
				signal,
				settlingItemId,
			),
		removeWorktree: ({ path, expectedRevision, force, confirmedLoss, authority, signal }) =>
			service.remove(
				"actor",
				LEAD,
				{
					workspaceKey: "workspace",
					path,
					expectedRevision,
					planDigest: authority.digest,
					...(force ? { force, confirmedLoss } : {}),
				},
				signal,
				undefined,
				authority,
			),
		principalOf: async (userId) => ({ userId, isAdmin: false }),
	};
}

function seedTeam() {
	sqlite.run(
		`INSERT INTO users (id, username, password_hash, role, created_at)
		VALUES (?, ?, 'x', 'user', ?)`,
		[USER, USER, NOW],
	);
	sqlite.run(
		"INSERT INTO projects (id, name, git_path, created_at, updated_at) VALUES (?, 'p', ?, ?, ?)",
		[PROJECT, source, NOW, NOW],
	);
	sqlite.run(
		`INSERT INTO narrators (id, type, title, traits, cwd, created_at, updated_at)
		VALUES (?, 'primary', 'Lead', '["team"]', ?, ?, ?)`,
		[LEAD, source, NOW, NOW],
	);
	sqlite.run(
		`INSERT INTO project_teams (narrator_id, project_id, base_branch, created_at, updated_at)
		VALUES (?, ?, 'main', ?, ?)`,
		[LEAD, PROJECT, NOW, NOW],
	);
}

function seedWorker(id: string, parent = LEAD, status = "idle") {
	sqlite.run(
		`INSERT INTO narrators (id, type, title, status, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
		VALUES (?, 'subagent', ?, ?, ?, ?, ?, ?)`,
		[id, id, status, parent, LEAD, NOW, NOW],
	);
}

function events(itemId: string | null) {
	return (
		db
			.select({
				kind: teamWorkEvents.kind,
				actorKind: teamWorkEvents.actorKind,
				actorId: teamWorkEvents.actorId,
				detail: teamWorkEvents.detailJson,
			})
			.from(teamWorkEvents)
			.where(itemId ? eq(teamWorkEvents.workItemId, itemId) : eq(teamWorkEvents.teamId, LEAD))
			// Insertion order: events written in the same millisecond share a timestamp.
			.orderBy(sql`rowid`)
			.all()
	);
}

const create = (title: string, kind?: string) =>
	createWorkItem({ coordinatorId: LEAD, title, kind, actor: agent, principal, signal: signal() });

beforeAll(() => {
	setWorkItemPortsForTests(null);
});
afterAll(() => {
	setWorkItemPortsForTests(null);
});

beforeEach(async () => {
	temporary = await mkdtemp(join(tmpdir(), "nf-team-work-"));
	source = join(temporary, "repo");
	await mkdir(source);
	await git(["init", "-q", "-b", "main"]);
	await writeFile(join(source, ".gitignore"), ".worktrees/\n");
	await writeFile(join(source, "tracked.txt"), "base\n");
	await git(["add", "."]);
	await commitAll(source, "initial");
	await mkdir(join(source, ".worktrees"));
	dependents = [];
	seedTeam();
	setWorkItemPortsForTests(fixturePorts());
});

afterEach(async () => {
	for (const table of [
		"team_work_events",
		"team_work_items",
		"project_teams",
		"narrator_worktree_retirements",
		"narrator_worktree_resources",
	])
		sqlite.run(`DELETE FROM ${table}`);
	sqlite.run("DELETE FROM narrators WHERE id LIKE 'p3-%'");
	sqlite.run("DELETE FROM projects WHERE id = ?", [PROJECT]);
	sqlite.run("DELETE FROM users WHERE id = ?", [USER]);
	await rm(temporary, { recursive: true, force: true });
});

describe("work item lifecycle", () => {
	test("standalone retirement cannot drop a live team's registration even after a clean preflight", async () => {
		const retirement = createWorktreeRetirementPorts();
		const item = await create("Reserved before worker assignment");
		const path = worktreePathOf(item);
		if (!path || !item.worktreeResourceId) throw new Error("Expected a reserved worktree");
		const inspect = () =>
			retirement.inspect({
				worktreePath: path,
				requestorId: LEAD,
				signal: signal(),
				target: {
					workspace: {
						deviceId: "local",
						cwd: source,
						rootPath: source,
						workspaceKey: "workspace",
						repositoryKey: "repository",
						state: "ready",
						capabilities: { read: true, write: true },
					},
				},
			});
		const { registration } = await inspect();
		expect(registration?.unfinishedTeamItem).toBe(true);
		await expect(
			retirement.releaseRegistration({
				operationId: generateId(),
				repositoryKey: "repository",
				evidence: "test-preflight",
				recoveryDigest: registration?.recoveryDigest,
				registrationId: item.worktreeResourceId,
				worktreePath: path,
			}),
		).rejects.toThrow("ownership changed");
		expect(worktreePathOf(item)).toBe(path);
		await cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect((await inspect()).registration?.unfinishedTeamItem).toBe(false);
	});
	test("communication dirty observes committed worker/role state and never a rolled-back binding", async () => {
		const item = await create("Communication projection binding");
		seedWorker("p3-projection-worker");
		const observed: Array<{ inTransaction: boolean; worker: string | null; state: string }> = [];
		const handler = (event: { teamId: string }) => {
			if (event.teamId !== LEAD) return;
			const row = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get();
			if (!row) throw new Error("Missing committed work item");
			observed.push({
				inTransaction: sqlite.inTransaction,
				worker: row.workerNarratorId,
				state: row.state,
			});
		};
		eventBus.on("team:communication_changed", handler);
		try {
			sqlite.run(
				"CREATE TEMP TRIGGER reject_communication_work_event BEFORE INSERT ON team_work_events BEGIN SELECT RAISE(ABORT, 'test rollback'); END",
			);
			try {
				expect(() => attachWorker(LEAD, item.id, "p3-projection-worker", agent)).toThrow(
					"test rollback",
				);
			} finally {
				sqlite.run("DROP TRIGGER reject_communication_work_event");
			}
			expect(observed).toEqual([]);
			expect(
				db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get()
					?.workerNarratorId,
			).toBeNull();
			attachWorker(LEAD, item.id, "p3-projection-worker", agent);
			expect(observed).toEqual([
				{ inTransaction: false, worker: "p3-projection-worker", state: "in_progress" },
			]);
			cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
			expect(observed.at(-1)).toEqual({
				inTransaction: false,
				worker: "p3-projection-worker",
				state: "cancelled",
			});
		} finally {
			eventBus.off("team:communication_changed", handler);
		}
	});
	test("create → the worker commits → ready without a review; reviews are advisory records", async () => {
		const item = await create("Add the export button");
		expect(item.state).toBe("queued");
		expect(item.branchName).toMatch(/^team\/add-the-export-button-[a-f0-9]{8}$/);
		const path = worktreePathOf(item);
		expect(path && existsSync(path)).toBe(true);
		expect(await git(["rev-parse", "--abbrev-ref", "HEAD"], path ?? "")).toBe(
			item.branchName ?? "",
		);

		seedWorker("p3-worker");
		attachWorker(LEAD, item.id, "p3-worker", agent);
		// The worktree is the team's for the coordinator, its worker and the worker's helpers.
		seedWorker("p3-helper", "p3-worker");
		for (const id of [LEAD, "p3-worker", "p3-helper"])
			expect(teamWorktreePathsForNarrator(id)).toEqual([path ?? ""]);
		expect(teamWorktreePathsForNarrator("p3-nobody")).toEqual([]);
		// Another worker's item is not this worker's: only the coordinator sees both.
		const other = await create("Someone else's");
		seedWorker("p3-other-worker");
		attachWorker(LEAD, other.id, "p3-other-worker", agent);
		const otherPath = worktreePathOf(other) ?? "";
		expect(teamWorktreePathsForNarrator(LEAD).sort()).toEqual([path ?? "", otherPath].sort());
		expect(teamWorktreePathsForNarrator("p3-worker")).toEqual([path ?? ""]);
		expect(teamWorktreePathsForNarrator("p3-helper")).toEqual([path ?? ""]);
		expect(teamWorktreePathsForNarrator("p3-other-worker")).toEqual([otherPath]);
		cancelWorkItem({ coordinatorId: LEAD, itemId: other.id, actor: agent });
		await commitFile(path ?? "", "export.ts", "export const x = 1;\n", "export button");

		// P2: a review is advisory. A blocker round is recorded, and the item stays where it is.
		const first = await recordReview({
			coordinatorId: LEAD,
			itemId: item.id,
			verdict: "blocker",
			findings: 2,
			reviewer: "p3-reviewer-1",
			actor: agent,
		});
		expect(first.round).toBe(1);
		expect(first.item.state).toBe("in_progress");
		expect(first.item.lastReview).toBe("blocker");
		expect(first.item.workerNarratorId).toBe("p3-worker");
		// Ready does not wait for a clear review (no TEAM_WORK_ITEM_NOT_REVIEWED any more).
		await commitFile(path ?? "", "export.ts", "export const x = 2;\n", "fix review");
		const ready = await markReady({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(ready.item.state).toBe("ready");
		expect(ready.warnings).toBeNull();
		expect(ready.commitsSinceReview).toBe(1);
		const head = await git(["rev-parse", "HEAD"], path ?? "");
		expect(ready.item.headSha).toBe(head);
		// A round recorded on a ready item changes neither its state nor the head recorded at ready.
		const second = await recordReview({
			coordinatorId: LEAD,
			itemId: item.id,
			verdict: "clear",
			findings: 0,
			reviewer: "p3-reviewer-2",
			actor: agent,
		});
		expect(second.round).toBe(2);
		expect(second.item.state).toBe("ready");
		expect(second.item.headSha).toBe(head);
		expect(second.item.lastReview).toBe("clear");

		const log = events(item.id);
		expect(log.map((event) => event.kind)).toEqual([
			"work.created",
			"work.started",
			"work.review",
			"work.ready",
			"work.review",
		]);
		for (const event of log) expect([event.actorKind, event.actorId]).toEqual(["agent", LEAD]);
		expect(log[2]?.detail).toMatchObject({
			round: 1,
			verdict: "blocker",
			findings: 2,
			state: "in_progress",
		});
		expect(log[4]?.detail).toMatchObject({
			round: 2,
			verdict: "clear",
			reviewer: "p3-reviewer-2",
			state: "ready",
		});
	});

	test("an item a review sent to in_review before P2 can still be marked ready", async () => {
		const item = await create("Old review state");
		seedWorker("p3-old-review");
		attachWorker(LEAD, item.id, "p3-old-review", agent);
		await commitFile(worktreePathOf(item) ?? "", "old.ts", "old\n", "old work");
		sqlite.run(
			"UPDATE team_work_items SET state = 'in_review', review_rounds = 1, last_review = 'blocker' WHERE id = ?",
			[item.id],
		);
		const ready = await markReady({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(ready.item.state).toBe("ready");
	});

	test("lifecycle stop owns a settling item and blocks database work after its suspended lookup", async () => {
		const item = await create("Stop during settle", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-stopping");
		attachWorker(LEAD, item.id, "p3-stopping", agent);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		setWorkItemPortsForTests({
			...fixturePorts(),
			principalOf: async () => {
				entered.resolve();
				await release.promise;
				return principal;
			},
		});
		const stop = startTeamWorkLifecycle();
		try {
			await new Promise((resolve) => setTimeout(resolve, 0));
			eventBus.emit({
				type: "narrator:subagent_completed",
				narratorId: "p3-stopping",
				parentNarratorId: LEAD,
				toolUseId: "stopping-tool",
			});
			await entered.promise;
			let drained = false;
			const stopping = stop().then(() => {
				drained = true;
			});
			const select = spyOn(db, "select").mockImplementation(() => {
				throw new Error("No settle SELECT after stop");
			});
			const transaction = spyOn(db, "transaction").mockImplementation(() => {
				throw new Error("No settle write after stop");
			});
			try {
				await Promise.resolve();
				expect(drained).toBe(false);
				release.resolve();
				await stopping;
				expect(select).not.toHaveBeenCalled();
				expect(transaction).not.toHaveBeenCalled();
			} finally {
				release.resolve();
				await stopping;
				select.mockRestore();
				transaction.mockRestore();
			}
			expect(
				db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get()?.state,
			).toBe("in_progress");
		} finally {
			release.resolve();
			await stop();
		}
	});

	test("a removal already committed during cancellation still settles the item transaction", async () => {
		const item = await create("Finish dispatched removal", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-dispatched");
		attachWorker(LEAD, item.id, "p3-dispatched", agent);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const ports = fixturePorts();
		setWorkItemPortsForTests({
			...ports,
			removeWorktree: async (input) => {
				const result = await ports.removeWorktree(input);
				entered.resolve();
				await release.promise;
				return result;
			},
		});
		const controller = new AbortController();
		const settling = settleIsolatedWorkItem("p3-dispatched", {
			retry: false,
			signal: controller.signal,
		});
		try {
			await entered.promise;
			// The outer settleItem call is still suspended. A crash now must not leave the
			// item live or require a second write when the outer promise resolves.
			const committed = events(item.id);
			expect(committed.slice(-2).map(({ kind }) => kind)).toEqual([
				"work.cleanup",
				"work.cancelled",
			]);
			expect(
				db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get()?.state,
			).toBe("cancelled");
			controller.abort();
			release.resolve();
			expect(await settling).toBe("cleaned");
			expect(events(item.id)).toEqual(committed);
			const after = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get();
			expect(after?.state).toBe("cancelled");
			expect(after?.worktreeResourceId).toBeNull();
			expect(events(item.id).map((event) => event.kind)).toEqual(
				expect.arrayContaining(["work.cleanup", "work.cancelled"]),
			);
		} finally {
			release.resolve();
			await settling;
		}
	});

	test("an isolated item whose run made nothing is cleaned and cancelled; its branch stays", async () => {
		const item = await create("Try an idea", TEAM_ISOLATED_WORK_KIND);
		expect(item.state).toBe("in_progress");
		seedWorker("p3-iso");
		attachWorker(LEAD, item.id, "p3-iso", agent);
		const path = worktreePathOf(item) ?? "";
		// The worker lived in the worktree: the removal channel retires it like any dependent.
		dependents = [{ id: "p3-iso", title: "iso", status: "idle", kind: "subagent", running: false }];
		expect(await settleIsolatedWorkItem("p3-iso", { retry: false })).toBe("cleaned");
		expect(existsSync(path)).toBe(false);
		expect(await git(["branch", "--list", item.branchName ?? ""])).toContain(item.branchName ?? "");
		const after = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get();
		expect(after?.state).toBe("cancelled");
		expect(after?.worktreeResourceId).toBeNull();
		const log = events(item.id);
		// One transaction, one timestamp: compare the pair without its order.
		expect(
			log
				.slice(-2)
				.map((event) => event.kind)
				.sort(),
		).toEqual(["work.cancelled", "work.cleanup"]);
		expect(log.find((event) => event.kind === "work.cancelled")?.detail).toMatchObject({
			reason: "no_changes",
			auto: true,
		});
		expect(log.find((event) => event.kind === "work.cleanup")?.detail).toMatchObject({
			outcome: "removed",
			branchKept: true,
		});
	});

	test("a failed settlement event leaves git_removed; recovery cancels exactly once and releases locks atomically", async () => {
		const item = await create("Resume settlement", TEAM_ISOLATED_WORK_KIND);
		const path = worktreePathOf(item) ?? "";
		const workerId = "p3-interrupted";
		seedWorker(workerId);
		attachWorker(LEAD, item.id, workerId, agent);
		sqlite.run(
			"INSERT INTO team_path_locks(project_id,pattern,holder_narrator_id,team_id,assigned_at) VALUES (?, 'resume/**', ?, ?, ?)",
			[PROJECT, workerId, LEAD, NOW],
		);
		const read = () => db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get();
		const lock = () =>
			sqlite.query("SELECT pattern FROM team_path_locks WHERE holder_narrator_id=?").get(workerId);
		const before = read();
		if (!before?.headSha) throw new Error("Missing isolated item HEAD");
		const savedEvents = events(item.id);
		// Crash after state, lock release and the first event have all been written. The
		// transaction must roll them back together without losing the pending journal.
		sqlite.run(
			"CREATE TEMP TRIGGER fail_last_settle_event BEFORE INSERT ON team_work_events WHEN NEW.kind='work.cancelled' BEGIN SELECT RAISE(ABORT, 'interrupted team settlement'); END",
		);
		try {
			expect(await settleIsolatedWorkItem(workerId, { retry: false })).toBe("pending");
		} finally {
			sqlite.run("DROP TRIGGER fail_last_settle_event");
		}
		expect(existsSync(path)).toBe(false);
		expect(read()).toEqual({ ...before, worktreeResourceId: null });
		expect(events(item.id)).toEqual(savedEvents);
		expect(lock()).not.toBeNull();
		const retirement = createWorktreeRetirementPorts();
		const pending = await retirement.pendingRetirement(path);
		expect(pending?.phase).toBe("git_removed");
		const reconcile = () =>
			removalService().reconcileRemoval(
				"actor",
				LEAD,
				{ workspaceKey: "workspace", expectedRevision: 0, path },
				signal(),
			);
		// Same timestamp and state but different version evidence: never cancel this new work.
		sqlite.run("UPDATE team_work_items SET base_ref = 'other' WHERE id = ?", [item.id]);
		const conflict = await reconcile().catch((error: unknown) => error);
		expect(conflict).toMatchObject({ code: "WORKTREE_REMOVAL_RECOVERY_CONFLICT" });
		expect(await retirement.pendingRetirement(path)).toEqual(pending);
		expect(read()?.state).toBe("in_progress");
		expect(lock()).not.toBeNull();
		expect(events(item.id)).toEqual(savedEvents);
		sqlite.run("UPDATE team_work_items SET base_ref = ? WHERE id = ?", [before.baseRef, item.id]);
		const notifications: Array<{ inTransaction: boolean; state?: string }> = [];
		const onChange = ({ teamId }: { teamId: string }) => {
			if (teamId === LEAD)
				notifications.push({ inTransaction: sqlite.inTransaction, state: read()?.state });
		};
		eventBus.on("team:communication_changed", onChange);
		try {
			expect(await reconcile()).toEqual({ outcome: "finalized" });
		} finally {
			eventBus.off("team:communication_changed", onChange);
		}
		expect(notifications).toEqual([{ inTransaction: false, state: "cancelled" }]);
		expect(await retirement.pendingRetirement(path)).toBeNull();
		expect(read()).toMatchObject({ state: "cancelled", worktreeResourceId: null });
		expect(lock()).toBeNull();
		expect(
			events(item.id)
				.slice(savedEvents.length)
				.map((event) => event.kind),
		).toEqual(["work.cleanup", "work.cancelled"]);
		expect(await settleIsolatedWorkItem(workerId, { retry: false })).toBe("none");
		expect(events(item.id)).toHaveLength(savedEvents.length + 2);
		expect(await git(["rev-parse", `refs/heads/${item.branchName}`])).toBe(before.headSha);
	});

	test("settle never treats a missing base or a landed change as an untouched branch", async () => {
		const item = await create("Changed and merged", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-landed");
		attachWorker(LEAD, item.id, "p3-landed", agent);
		const path = worktreePathOf(item) ?? "";
		await commitFile(path, "landed.txt", "not empty\n", "landed");
		await git(["merge", "--ff-only", item.branchName ?? ""]);
		expect(await settleIsolatedWorkItem("p3-landed", { retry: false })).toBe("kept");
		const orphan = await create("Missing base", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-no-base");
		attachWorker(LEAD, orphan.id, "p3-no-base", agent);
		sqlite.run("UPDATE team_work_items SET base_ref = NULL WHERE id = ?", [orphan.id]);
		expect(await settleIsolatedWorkItem("p3-no-base", { retry: false })).toBe("kept");
		expect(existsSync(path)).toBe(true);
		expect(existsSync(worktreePathOf(orphan) ?? "")).toBe(true);
	});

	test("settle keeps ignored files and refuses to interrupt another worker or exempt a second item", async () => {
		const item = await create("Not alone", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-one");
		attachWorker(LEAD, item.id, "p3-one", agent);
		const path = worktreePathOf(item) ?? "";
		const settle = () => settleIsolatedWorkItem("p3-one", { retry: false });
		dependents = [
			{ id: "p3-other", title: "Private", kind: "subagent", status: "idle", running: false },
		];
		expect(await settle()).toBe("skipped");
		dependents = [];
		await mkdir(join(path, ".worktrees"));
		const ignored = join(path, ".worktrees", "local.env");
		await writeFile(ignored, "keep\n");
		expect(await settle()).toBe("skipped");
		expect(await Bun.file(ignored).text()).toBe("keep\n");
		await rm(ignored);
		const sibling = await create("Another owner");
		sqlite.run("UPDATE team_work_items SET worktree_resource_id = ? WHERE id = ?", [
			item.worktreeResourceId,
			sibling.id,
		]);
		expect(await settle()).toBe("skipped");
		expect(events(item.id).at(-1)?.detail).toMatchObject({ code: "TEAM_WORK_ITEM_NOT_FINISHED" });
		expect(existsSync(path)).toBe(true);
	});

	test("settle keeps the checkout when the item is reassigned after planning", async () => {
		const item = await create("Concurrent worker", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-first");
		seedWorker("p3-next");
		attachWorker(LEAD, item.id, "p3-first", agent);
		const ports = fixturePorts();
		setWorkItemPortsForTests({
			...ports,
			async planRemoval(input) {
				const plan = await ports.planRemoval(input);
				sqlite.run("UPDATE team_work_items SET worker_narrator_id = ? WHERE id = ?", [
					"p3-next",
					item.id,
				]);
				return plan;
			},
		});
		expect(await settleIsolatedWorkItem("p3-first", { retry: false })).toBe("kept");
		expect(existsSync(worktreePathOf(item) ?? "")).toBe(true);
		expect(
			db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get(),
		).toMatchObject({
			state: "in_progress",
			workerNarratorId: "p3-next",
			worktreeResourceId: item.worktreeResourceId,
		});
	});

	test("an isolated item with a commit or an uncommitted change stays in progress", async () => {
		const committed = await create("Commit something", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-iso-a");
		attachWorker(LEAD, committed.id, "p3-iso-a", agent);
		await commitFile(worktreePathOf(committed) ?? "", "a.txt", "a\n", "work");
		expect(await settleIsolatedWorkItem("p3-iso-a", { retry: false })).toBe("kept");

		const dirty = await create("Leave a change", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-iso-b");
		attachWorker(LEAD, dirty.id, "p3-iso-b", agent);
		await writeFile(join(worktreePathOf(dirty) ?? "", "draft.txt"), "draft\n");
		expect(await settleIsolatedWorkItem("p3-iso-b", { retry: false })).toBe("kept");

		for (const id of [committed.id, dirty.id]) {
			const row = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, id)).get();
			expect(row?.state).toBe("in_progress");
			expect(existsSync(worktreePathOf(row ?? { worktreeResourceId: null }) ?? "")).toBe(true);
		}
		// A default-kind item is never cleaned on its own.
		const plain = await create("Plain item");
		seedWorker("p3-plain");
		attachWorker(LEAD, plain.id, "p3-plain", agent);
		expect(await settleIsolatedWorkItem("p3-plain", { retry: false })).toBe("none");
	});
});

describe("creation records the worktree whatever spelling the creation reports", () => {
	const worktreeCount = async () =>
		(await git(["worktree", "list", "--porcelain"]))
			.split("\n")
			.filter((line) => line.startsWith("worktree ")).length;
	/** A worktree an older release made for `title` but never attached to an item. */
	async function unrecordedWorktree(title: string, readyAt = "2026-11-01T00:00:00.000Z") {
		const itemId = generateId();
		const branchName = workItemBranchName(itemId, title);
		const { path } = await fixturePorts().createWorktree({
			coordinatorId: LEAD,
			principal,
			requestId: `team-${itemId}`,
			branchName,
			baseRef: await git(["rev-parse", "main"]),
			signal: signal(),
		});
		sqlite.run(
			"UPDATE narrator_worktree_resources SET updated_at = ? WHERE create_request_id = ?",
			[readyAt, `team-${itemId}`],
		);
		return { itemId, branchName, path };
	}

	test("a creation that reports the path in another spelling (Windows D:/ against D:\\) is recorded", async () => {
		const ports = fixturePorts();
		const registered: string[] = [];
		setWorkItemPortsForTests({
			...ports,
			async createWorktree(input) {
				const { path } = await ports.createWorktree(input);
				registered.push(path);
				// Git for Windows prints `D:/a/b` where the registry stored `D:\a\b`.
				return { path: path.replaceAll("/", "\\") };
			},
		});
		const item = await create("Example task");
		expect(item.state).toBe("queued");
		expect(worktreePathOf(item)).toBe(registered[0] ?? "");
		const created = events(item.id).find((event) => event.kind === "work.created");
		expect(created?.detail).toMatchObject({ worktree: registered[0] });
		expect(created?.detail).not.toHaveProperty("adopted");
		expect(listWorkItems(LEAD).items.map((view) => view.id)).toEqual([item.id]);
	});

	test("the same title again takes over a worktree an earlier creation could not record", async () => {
		const orphan = await unrecordedWorktree("Example task");
		const before = await worktreeCount();
		const item = await create("Example task");
		expect(item.id).toBe(orphan.itemId);
		expect(item.branchName).toBe(orphan.branchName);
		expect(worktreePathOf(item)).toBe(orphan.path);
		expect(await worktreeCount()).toBe(before);
		const main = await git(["rev-parse", "main"]);
		expect(item.start.commit).toBe(main);
		const created = events(item.id).find((event) => event.kind === "work.created");
		expect(created?.detail).toMatchObject({
			adopted: true,
			worktree: orphan.path,
			startCommit: main,
			head: main,
		});
		// Taken once: another item with the same title gets a worktree of its own.
		const next = await create("Example task");
		expect(next.id).not.toBe(orphan.itemId);
		expect(await worktreeCount()).toBe(before + 1);
	});

	test("an earlier worktree on another checked-out branch, detached or changed is left alone", async () => {
		const switched = await unrecordedWorktree("Example task");
		await git(["switch", "-q", "-c", "investigation"], switched.path);
		const detached = await unrecordedWorktree("Example task");
		await git(["switch", "-q", "--detach"], detached.path);
		const dirty = await unrecordedWorktree("Example task");
		await writeFile(join(dirty.path, "tracked.txt"), "changed\n");
		const before = await worktreeCount();
		const item = await create("Example task");
		expect([switched, detached, dirty].map((orphan) => orphan.itemId)).not.toContain(item.id);
		expect(await worktreeCount()).toBe(before + 1);
	});

	test("an earlier worktree the base has moved past is left alone", async () => {
		const behind = await unrecordedWorktree("Example task");
		await commitFile(source, "tracked.txt", "moved\n", "base moves");
		const item = await create("Example task");
		expect(item.id).not.toBe(behind.itemId);
		expect(worktreePathOf(item)).not.toBe(behind.path);
	});

	test("another title, a branch with its own commits, or a creation just finished is left alone", async () => {
		const other = await unrecordedWorktree("Another task");
		const worked = await unrecordedWorktree("Example task");
		await commitFile(worked.path, "tracked.txt", "work\n", "work");
		const fresh = await unrecordedWorktree("Example task", new Date().toISOString());
		const before = await worktreeCount();
		const item = await create("Example task");
		expect([other.itemId, worked.itemId, fresh.itemId]).not.toContain(item.id);
		expect(await worktreeCount()).toBe(before + 1);
	});
});

describe("work.merged: the agent merged it, the server checks and records", () => {
	const mergeOptions = ["-c", "user.name=T", "-c", "user.email=t@e.test"];
	async function itemWithCommit(title: string) {
		const item = await create(title);
		seedWorker(`p3-w-${item.id}`);
		attachWorker(LEAD, item.id, `p3-w-${item.id}`, agent);
		const path = worktreePathOf(item) ?? "";
		await commitFile(path, "feature.ts", `export const title = "${title}";\n`, title);
		return { item, path, tip: await git(["rev-parse", "HEAD"], path) };
	}
	const stateOf = (id: string) =>
		db.select().from(teamWorkItems).where(eq(teamWorkItems.id, id)).get();

	test("a local --no-ff merge into the base: merged, the lock released, detail from the agent", async () => {
		const { item, tip } = await itemWithCommit("Local merge");
		await git([...mergeOptions, "merge", "-q", "--no-ff", "-m", "merge", item.branchName ?? ""]);
		// Any live state may become merged: this one was never reviewed nor marked ready.
		expect(stateOf(item.id)?.state).toBe("in_progress");
		const outcome = await reportMerged({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(outcome.commit).toBe(tip);
		expect(outcome.baseRef).toBe("refs/heads/main");
		expect(outcome.item.state).toBe("merged");
		expect(outcome.item.headSha).toBe(tip);
		const merged = events(item.id).find((event) => event.kind === "work.merged");
		expect(merged?.actorKind).toBe("agent");
		// R: where the branch's change starts, for the finished item's drawer (it was never ready).
		expect(merged?.detail).toMatchObject({
			detectedBy: "agent",
			commit: tip,
			baseRef: "refs/heads/main",
			mergeBase: await git(["rev-parse", `${tip}~1`]),
		});
		// Already merged: a second report is refused, nothing changes.
		await expect(
			reportMerged({ coordinatorId: LEAD, itemId: item.id, actor: agent }),
		).rejects.toMatchObject({ statusCode: 409 });
		const path = worktreePathOf(item) ?? "";
		expect(existsSync(path)).toBe(true); // A merge alone is not a cleanup request.
		const removed = await cleanupAsCoordinator({
			coordinatorId: LEAD,
			itemId: item.id,
			principal,
			actor: agent,
			signal: signal(),
			authorization: await authorize(path, "auto"),
		});
		expect(removed).toMatchObject({ outcome: "removed", authorization: "auto", path });
		expect(stateOf(item.id)).toMatchObject({ state: "merged", worktreeResourceId: null });
		expect(existsSync(path)).toBe(false);
		expect(await git(["rev-parse", `refs/heads/${item.branchName}`])).toBe(tip);
	});

	test("not in the base (nor origin/base): 409 that says to fetch; nothing recorded", async () => {
		const { item } = await itemWithCommit("Not merged");
		const before = stateOf(item.id);
		const refused = reportMerged({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		await expect(refused).rejects.toMatchObject({
			statusCode: 409,
			code: "TEAM_WORK_ITEM_NOT_IN_BASE",
		});
		await expect(refused).rejects.toThrow(/git fetch/);
		// A commit the repository does not have at all is the same refusal.
		await expect(
			reportMerged({
				coordinatorId: LEAD,
				itemId: item.id,
				commit: "0123456789abcdef0123456789abcdef01234567",
				actor: agent,
			}),
		).rejects.toMatchObject({ code: "TEAM_WORK_ITEM_NOT_IN_BASE" });
		await expect(
			reportMerged({ coordinatorId: LEAD, itemId: item.id, commit: "main~1; rm", actor: agent }),
		).rejects.toMatchObject({ statusCode: 400 });
		expect(stateOf(item.id)).toEqual(before);
		expect(events(item.id).some((event) => event.kind === "work.merged")).toBe(false);
	});

	test("a squash merged on the remote: the squash commit in origin/base, with the PR recorded", async () => {
		const { item, tip } = await itemWithCommit("Squashed");
		await git(["merge", "-q", "--squash", item.branchName ?? ""]);
		await git([...mergeOptions, "commit", "-qm", "Squashed (#17)"]);
		const squash = await git(["rev-parse", "HEAD"]);
		// The squash landed on the remote; the local base has not moved.
		await git(["update-ref", "refs/remotes/origin/main", squash]);
		await git(["reset", "-q", "--hard", "HEAD~1"]);
		// The branch tip itself is in neither.
		await expect(
			reportMerged({ coordinatorId: LEAD, itemId: item.id, actor: agent }),
		).rejects.toMatchObject({ code: "TEAM_WORK_ITEM_NOT_IN_BASE" });
		const outcome = await reportMerged({
			coordinatorId: LEAD,
			itemId: item.id,
			commit: squash.slice(0, 12),
			pr: "https://github.com/acme/app/pull/17",
			actor: agent,
		});
		expect(outcome).toMatchObject({ commit: squash, baseRef: "refs/remotes/origin/main" });
		expect(outcome.item.state).toBe("merged");
		expect(outcome.item.headSha).toBe(tip);
		expect(events(item.id).find((event) => event.kind === "work.merged")?.detail).toMatchObject({
			detectedBy: "agent",
			commit: squash,
			mergeBase: await git(["rev-parse", `${tip}~1`]),
			pr: 17,
			url: "https://github.com/acme/app/pull/17",
		});
	});

	test("a ready item merged by the agent, and a malformed PR reference refused", async () => {
		const { item, tip } = await itemWithCommit("Ready then merged");
		expect(
			(await markReady({ coordinatorId: LEAD, itemId: item.id, actor: agent })).item.state,
		).toBe("ready");
		await git([...mergeOptions, "merge", "-q", "--no-ff", "-m", "merge", item.branchName ?? ""]);
		await expect(
			reportMerged({
				coordinatorId: LEAD,
				itemId: item.id,
				pr: "javascript:alert(1)",
				actor: agent,
			}),
		).rejects.toMatchObject({ statusCode: 400 });
		const outcome = await reportMerged({
			coordinatorId: LEAD,
			itemId: item.id,
			pr: 9,
			actor: agent,
		});
		expect(outcome.item.state).toBe("merged");
		const detail = events(item.id).find((event) => event.kind === "work.merged")?.detail;
		expect(detail).toMatchObject({ detectedBy: "agent", pr: 9 });
		expect(detail).not.toHaveProperty("url");
		// Read from how it landed (the base just before the merge), even with a ready snapshot.
		expect(detail?.mergeBase).toBe(await git(["rev-parse", `${tip}~1`]));
	});

	test("a branch with no commit of its own, or a commit it started from, is never recorded", async () => {
		const item = await create("Nothing committed");
		seedWorker(`p3-w-${item.id}`);
		attachWorker(LEAD, item.id, `p3-w-${item.id}`, agent);
		const start = await git(["rev-parse", "HEAD"], worktreePathOf(item) ?? "");
		// Its tip is the base commit it was created at: trivially "in the base", but not its work.
		const refused = reportMerged({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		await expect(refused).rejects.toMatchObject({ code: "TEAM_WORK_ITEM_NOT_IN_BASE" });
		await expect(refused).rejects.toThrow(/already in the base when work item/);
		// Naming that commit (or an older one) is the same refusal.
		await expect(
			reportMerged({ coordinatorId: LEAD, itemId: item.id, commit: start, actor: agent }),
		).rejects.toMatchObject({ code: "TEAM_WORK_ITEM_NOT_IN_BASE" });
		// Pull request number 0 is no pull request.
		await expect(
			reportMerged({ coordinatorId: LEAD, itemId: item.id, pr: "#0", actor: agent }),
		).rejects.toMatchObject({ statusCode: 400 });
		expect(stateOf(item.id)?.state).toBe("in_progress");
		expect(events(item.id).some((event) => event.kind === "work.merged")).toBe(false);
	});

	test("only the team's coordinator: another session is refused", async () => {
		const { item } = await itemWithCommit("Someone else reports");
		await git([...mergeOptions, "merge", "-q", "--no-ff", "-m", "merge", item.branchName ?? ""]);
		await expect(
			reportMerged({
				coordinatorId: "p3-not-a-coordinator",
				itemId: item.id,
				actor: { kind: "agent", id: "p3-not-a-coordinator" },
			}),
		).rejects.toMatchObject({ statusCode: 403, code: "TEAM_COORDINATOR_REQUIRED" });
		expect(stateOf(item.id)?.state).toBe("in_progress");
	});
});

describe("bringing the base in (the worker's git)", () => {
	test("commits a worker's base merge brings in do not count as commits since the review", async () => {
		const item = await create("Reviewed then synced");
		seedWorker("p3-synced");
		attachWorker(LEAD, item.id, "p3-synced", agent);
		const path = worktreePathOf(item) ?? "";
		await commitFile(path, "mine.txt", "mine\n", "item work");
		await recordReview({
			coordinatorId: LEAD,
			itemId: item.id,
			verdict: "clear",
			findings: 0,
			reviewer: null,
			actor: agent,
		});
		await commitFile(source, "theirs.txt", "theirs\n", "base moved");
		await commitFile(source, "theirs2.txt", "theirs\n", "base moved again");
		await git(
			[
				"-c",
				"user.name=W",
				"-c",
				"user.email=w@e.test",
				"merge",
				"-q",
				"--no-ff",
				"--no-edit",
				"main",
			],
			path,
		);
		expect(
			(await markReady({ coordinatorId: LEAD, itemId: item.id, actor: agent })).commitsSinceReview,
		).toBe(1); // the merge commit itself; the two base commits are not counted
	});
});

describe("cleanup", () => {
	test("the frozen item rejects transfer, a new resource generation or a different team", async () => {
		const item = await create("One item only");
		const sibling = await create("Do not detach");
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		const target = resolveTeamCleanupTarget(LEAD, item.id);
		expect(Object.isFrozen(target)).toBe(true);
		expect(target).toMatchObject({
			resourceId: item.worktreeResourceId,
			path: worktreePathOf(item),
			createRequestId: `team-${item.id}`,
			coordinatorId: LEAD,
		});
		expect(() => resolveTeamCleanupTarget("p3-other", item.id)).toThrow("team coordinator");
		expect(() => resolveTeamCleanupTarget(LEAD, sibling.id)).toThrow("only a merged");
		sqlite.run(
			"UPDATE narrator_worktree_resources SET ownership_revision = ownership_revision + 1 WHERE id = ?",
			[target.resourceId],
		);
		expect(() => assertTeamCleanupTarget(target)).toThrow("changed");
		sqlite.run("UPDATE team_work_items SET worktree_resource_id = ? WHERE id = ?", [
			sibling.worktreeResourceId,
			item.id,
		]);
		expect(() => resolveTeamCleanupTarget(LEAD, item.id)).toThrow("no longer proves");
		expect(() => assertTeamCleanupTarget(target, true)).toThrow("changed");
		expect(existsSync(target.path)).toBe(true);
		expect(existsSync(worktreePathOf(sibling) ?? "")).toBe(true);
	});

	test("cleanup refuses a different branch, detached HEAD or a missing recorded branch even at the same commit", async () => {
		const item = await create("Pinned branch");
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		const path = worktreePathOf(item) ?? "";
		const ports = fixturePorts();
		const remove = spyOn(ports, "removeWorktree");
		setWorkItemPortsForTests(ports);
		const check = async () => {
			const result = await cleanupAsCoordinator({
				coordinatorId: LEAD,
				itemId: item.id,
				principal,
				actor: agent,
				signal: signal(),
			});
			expect(result).toMatchObject({ outcome: "refused", code: "TEAM_WORKTREE_NOT_RECORDED" });
			expect(remove).not.toHaveBeenCalled();
			expect(worktreePathOf(item)).toBe(path);
			expect(existsSync(path)).toBe(true);
		};
		await git(["switch", "-q", "-c", "same-tip"], path);
		await check();
		await git(["switch", "-q", "--detach"], path);
		await check();
		await git(["switch", "-q", item.branchName ?? ""], path);
		sqlite.run("UPDATE team_work_items SET branch_name = NULL WHERE id = ?", [item.id]);
		await check();
	});

	test("the execution ticket catches a version change before a fresh plan can replace it", async () => {
		const item = await create("Change during principal lookup");
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		const before = resolveTeamCleanupTarget(LEAD, item.id);
		const authorization = await authorize(before.path, "auto");
		sqlite.run("UPDATE team_work_items SET updated_at = ? WHERE id = ?", [NOW, item.id]);
		const ports = fixturePorts();
		const plans = spyOn(ports, "planRemoval");
		setWorkItemPortsForTests(ports);
		const failure = await cleanupWorkItem({
			coordinatorId: LEAD,
			itemId: item.id,
			actor: agent,
			principal,
			signal: signal(),
			authorization: { ...authorization, assertTeamTarget: () => assertTeamCleanupTarget(before) },
			assertFinalExecutionPermission() {},
		}).catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "TEAM_WORK_ITEM_CHANGED" });
		expect(plans).not.toHaveBeenCalled();
		expect(existsSync(before.path)).toBe(true);
	});

	test("a version change during planning refuses the same path before retirement", async () => {
		const item = await create("Change during planning");
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		const { path, resourceId } = resolveTeamCleanupTarget(LEAD, item.id);
		const ports = fixturePorts();
		let removals = 0;
		setWorkItemPortsForTests({
			...ports,
			async planRemoval(input) {
				const plan = await ports.planRemoval(input);
				sqlite.run("UPDATE team_work_items SET updated_at = ? WHERE id = ?", [NOW, item.id]);
				return plan;
			},
			async removeWorktree(input) {
				removals++;
				return ports.removeWorktree(input);
			},
		});
		const result = await cleanupAsCoordinator({
			coordinatorId: LEAD,
			itemId: item.id,
			principal,
			actor: agent,
			signal: signal(),
		});
		expect(result).toMatchObject({ outcome: "refused", code: "TEAM_WORK_ITEM_CHANGED" });
		expect(removals).toBe(0);
		expect(resolveTeamCleanupTarget(LEAD, item.id).resourceId).toBe(resourceId);
		expect(existsSync(path)).toBe(true);
	});

	test("permission revoked after FK detachment restores the original ready registration and item", async () => {
		const item = await create("Recheck in reservation");
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		const before = resolveTeamCleanupTarget(LEAD, item.id);
		let revoked = false;
		const result = await cleanupAsCoordinator({
			coordinatorId: LEAD,
			itemId: item.id,
			principal,
			actor: agent,
			signal: signal(),
			authorization: await authorize(before.path, "auto"),
			assertFinalExecutionPermission() {
				const current = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get();
				if (current?.worktreeResourceId === null) {
					revoked = true;
					throw new AppError("Revoked in the reservation", 403, "PERMISSION_REVOKED");
				}
			},
		});
		expect(revoked).toBe(true);
		expect(result).toMatchObject({ outcome: "refused", code: "PERMISSION_REVOKED" });
		expect(resolveTeamCleanupTarget(LEAD, item.id)).toEqual(before);
		expect(existsSync(before.path)).toBe(true);
		expect(await git(["worktree", "list", "--porcelain"])).toContain(before.path);
		const retry = await cleanupAsCoordinator({
			coordinatorId: LEAD,
			itemId: item.id,
			principal,
			actor: agent,
			signal: signal(),
			authorization: await authorize(before.path, "auto"),
		});
		expect(retry).toMatchObject({ outcome: "removed", authorization: "auto" });
		expect(existsSync(before.path)).toBe(false);
	});

	test("a delayed completion does not clear an association created after retirement", async () => {
		const item = await create("Late association");
		const other = await create("Replacement");
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		const ports = fixturePorts();
		setWorkItemPortsForTests({
			...ports,
			async removeWorktree(input) {
				const result = await ports.removeWorktree(input);
				sqlite.run("UPDATE team_work_items SET worktree_resource_id = ? WHERE id = ?", [
					other.worktreeResourceId,
					item.id,
				]);
				return result;
			},
		});
		const result = await cleanupAsCoordinator({
			coordinatorId: LEAD,
			itemId: item.id,
			principal,
			actor: agent,
			signal: signal(),
		});
		expect(result.outcome).toBe("removed");
		const current = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get();
		expect(current?.worktreeResourceId).toBe(other.worktreeResourceId);
		expect(existsSync(worktreePathOf(other) ?? "")).toBe(true);
	});

	test("only finished items; a loss needs force with the exact confirmed loss; branch kept", async () => {
		const item = await create("Abandoned");
		const path = worktreePathOf(item) ?? "";
		await writeFile(join(path, "tracked.txt"), "uncommitted\n");
		const cleanup = (extra: Partial<Parameters<typeof cleanupWorkItem>[0]> = {}) =>
			cleanupAsCoordinator({
				coordinatorId: LEAD,
				itemId: item.id,
				principal,
				actor: agent,
				signal: signal(),
				...extra,
			});
		await expect(cleanup()).rejects.toThrow("only a merged or cancelled item");
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, reason: "superseded", actor: agent });

		const refused = await cleanup();
		expect(refused).toMatchObject({ outcome: "refused", code: "WORKTREE_REMOVAL_FORCE_REQUIRED" });
		if (refused.outcome !== "refused" || !refused.loss) throw new Error("expected a loss report");
		expect(refused.loss.dirtyFileCount).toBe(1);
		expect(existsSync(path)).toBe(true);

		expect(refused.loss.digest).toMatch(/^[a-f0-9]{64}$/);
		// A nested rejects() loop cannot drive the production retirement reader worker.
		const missing = await cleanup({ force: true }).catch((error: unknown) => error);
		expect(missing).toMatchObject({ message: expect.stringContaining("confirmed loss") });
		const wrong = await cleanup({
			force: true,
			confirmedLoss: { ...refused.loss, dirtyFileCount: 0 },
		});
		expect(wrong).toMatchObject({ outcome: "refused", code: "WORKTREE_REMOVAL_CHANGED" });
		expect(existsSync(path)).toBe(true);
		const stale = await cleanup({
			force: true,
			confirmedLoss: { ...refused.loss, digest: "0".repeat(64) },
		});
		expect(stale).toMatchObject({ outcome: "refused", code: "WORKTREE_REMOVAL_CHANGED" });
		expect(existsSync(path)).toBe(true);

		const removed = await cleanup({ force: true, confirmedLoss: refused.loss });
		expect(removed).toMatchObject({ outcome: "removed", branch: item.branchName });
		expect(teamWorktreePathsForNarrator(LEAD)).toEqual([]);
		expect(existsSync(path)).toBe(false);
		expect(await git(["branch", "--list", item.branchName ?? ""])).toContain(item.branchName ?? "");
		const log = events(item.id);
		expect(
			log.filter((event) => event.kind === "work.cleanup").map((e) => e.detail?.outcome),
		).toEqual(["refused", "refused", "refused", "removed"]);
		expect(log.at(-1)?.detail).toMatchObject({
			forced: true,
			branchKept: true,
			authorization: "user",
		});
		expect(log.find((event) => event.kind === "work.cancelled")).toMatchObject({
			actorKind: "agent",
			detail: { reason: "superseded", from: "queued" },
		});
	});
});

describe("cleanup on a partial clone", () => {
	test("without lazy-fetch protection the refusal is recorded as a work.cleanup event", async () => {
		const item = await create("Partial");
		const path = worktreePathOf(item) ?? "";
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		await git(["config", "remote.evil.url", join(temporary, "nowhere.git")]);
		await git(["config", "remote.evil.promisor", "true"]);
		setNoLazyFetchSupportForTests(false);
		try {
			const refused = await cleanupAsCoordinator({
				coordinatorId: LEAD,
				itemId: item.id,
				principal,
				actor: agent,
				signal: signal(),
			});
			expect(refused).toMatchObject({
				outcome: "refused",
				code: "GIT_TOO_OLD_FOR_PARTIAL_CLONE",
			});
			expect(existsSync(path)).toBe(true);
			expect(events(item.id).find((event) => event.kind === "work.cleanup")?.detail).toMatchObject({
				outcome: "refused",
				code: "GIT_TOO_OLD_FOR_PARTIAL_CLONE",
			});
		} finally {
			setNoLazyFetchSupportForTests(null);
		}
	});
});

describe("cleanup when the partial-clone check cannot read the configuration", () => {
	test("the unmeasurable plan is recorded as a work.cleanup refusal", async () => {
		const item = await create("Unreadable");
		const path = worktreePathOf(item) ?? "";
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		// Over the 64 KB cap of the gate's configuration read.
		const filters = Array.from(
			{ length: 3000 },
			(_, i) => `[filter "f${i}"]\n\tclean = cat\n`,
		).join("");
		await appendFile(join(source, ".git", "config"), filters);
		setNoLazyFetchSupportForTests(false);
		try {
			const refused = await cleanupAsCoordinator({
				coordinatorId: LEAD,
				itemId: item.id,
				principal,
				actor: agent,
				signal: signal(),
			});
			expect(refused).toMatchObject({
				outcome: "refused",
				code: "WORKTREE_REMOVAL_STATUS_UNAVAILABLE",
			});
			expect(existsSync(path)).toBe(true);
			expect(events(item.id).find((event) => event.kind === "work.cleanup")?.detail).toMatchObject({
				outcome: "refused",
				code: "WORKTREE_REMOVAL_STATUS_UNAVAILABLE",
			});
		} finally {
			setNoLazyFetchSupportForTests(null);
		}
	});
});

describe("team records", () => {
	test("the brief is an event with its actor", () => {
		expect(
			updateBrief({ coordinatorId: LEAD, text: "Run bun test --isolate.", actor: agent }),
		).toEqual({ bytes: 23, changed: true });
		expect(
			updateBrief({ coordinatorId: LEAD, text: "Run bun test --isolate.", actor: agent }),
		).toEqual({ bytes: 23, changed: false });
		expect(() =>
			updateBrief({ coordinatorId: LEAD, text: "é".repeat(2049), actor: agent }),
		).toThrow("at most 4096 bytes");
		expect(events(null).map((event) => [event.kind, event.actorKind])).toEqual([
			["team.brief", "agent"],
		]);
		// Another session is no coordinator.
		expect(() => updateBrief({ coordinatorId: "p3-nobody", text: "x", actor: agent })).toThrow(
			"Only a team coordinator",
		);
	});
});

describe("no repository code runs on the server", () => {
	/** Every event a read-only command could fire, and the config-defined hook for each. */
	const HOOK_EVENTS = [
		"post-index-change",
		"reference-transaction",
		"post-checkout",
		"post-merge",
		"pre-commit",
		"prepare-commit-msg",
		"post-commit",
		"pre-auto-gc",
		"post-rewrite",
	];

	/** Hooks of both kinds, an fsmonitor and a filter, each leaving a mark when git runs it. */
	async function plant(path: string, marker: string) {
		// Husky ≥ 5: a relative hooksPath whose directory ignores itself.
		await git(["config", "core.hooksPath", ".husky/_"]);
		const hooks = join(path, ".husky", "_");
		await mkdir(hooks, { recursive: true });
		await writeFile(join(hooks, ".gitignore"), "*\n");
		for (const hook of HOOK_EVENTS) {
			await writeFile(join(hooks, hook), `#!/bin/sh\necho dir-${hook} >> ${marker}\n`);
			await chmod(join(hooks, hook), 0o755);
		}
		// Configuration-defined hooks ignore core.hooksPath.
		await git(["config", "hook.probe.command", `echo config-hook >> ${marker}`]);
		for (const event of HOOK_EVENTS) await git(["config", "--add", "hook.probe.event", event]);
		const fsmonitor = join(temporary, "fsmonitor.sh");
		await writeFile(fsmonitor, `#!/bin/sh\necho fsmonitor >> ${marker}\nexit 1\n`);
		await chmod(fsmonitor, 0o755);
		await git(["config", "core.fsmonitor", fsmonitor]);
		await git(["config", "filter.probe.clean", `sh -c 'echo clean >> ${marker}; cat'`]);
		await git(["config", "filter.probe.smudge", `sh -c 'echo smudge >> ${marker}; cat'`]);
		await writeFile(join(path, ".gitattributes"), "*.t filter=probe\n");
		await writeFile(join(path, "a.t"), "a\n");
		await git(["add", "."], path);
		await commitAll(path, "attributes");
	}

	test("status, loss measurement, settle and cleanup run no hook, fsmonitor or filter", async () => {
		const item = await create("Hooked", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-hooked");
		attachWorker(LEAD, item.id, "p3-hooked", agent);
		const path = worktreePathOf(item) ?? "";
		const marker = join(temporary, "marker");
		await plant(path, marker);
		await commitFile(source, "theirs.txt", "theirs\n", "base moved");
		await rm(marker, { force: true });
		// Racily clean, stat-dirty files: a status would refresh (write) the index and run the
		// clean filter to compare them.
		await writeFile(join(path, "a.t"), "a\n");
		await writeFile(join(path, "tracked.txt"), "base\n");
		await recordReview({
			coordinatorId: LEAD,
			itemId: item.id,
			verdict: "clear",
			findings: 0,
			reviewer: null,
			actor: agent,
		});
		expect(
			(await markReady({ coordinatorId: LEAD, itemId: item.id, actor: agent })).item.state,
		).toBe("ready");
		expect(await settleIsolatedWorkItem("p3-hooked", { retry: false })).toBe("none");
		cancelWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		dependents = [
			{ id: "p3-hooked", title: "w", status: "idle", kind: "subagent", running: false },
		];
		const cleaned = await cleanupAsCoordinator({
			coordinatorId: LEAD,
			itemId: item.id,
			principal,
			actor: agent,
			signal: signal(),
		});
		// The ignored hook scripts are not disposable merely because they ignore themselves.
		expect(cleaned).toMatchObject({
			outcome: "refused",
			code: "WORKTREE_REMOVAL_IGNORED_CONFIRMATION_REQUIRED",
		});
		expect(JSON.stringify(cleaned)).not.toContain(".husky");
		expect(existsSync(join(path, ".husky", "_", "post-checkout"))).toBe(true);
		// Once those files are saved outside the checkout, exercise actual Git dispatch too.
		await rename(join(path, ".husky"), join(temporary, "saved-hooks"));
		const retried = await cleanupAsCoordinator({
			coordinatorId: LEAD,
			itemId: item.id,
			principal,
			actor: agent,
			signal: signal(),
		});
		expect(retried.outcome).toBe("removed");
		expect(existsSync(marker) ? await Bun.file(marker).text() : "").toBe("");
	});

	test("an isolated item's settle and cleanup with config-defined hooks run none of them", async () => {
		const item = await create("Untouched", TEAM_ISOLATED_WORK_KIND);
		seedWorker("p3-untouched");
		attachWorker(LEAD, item.id, "p3-untouched", agent);
		const path = worktreePathOf(item) ?? "";
		const marker = join(temporary, "marker");
		await git(["config", "hook.probe.command", `echo config-hook >> ${marker}`]);
		for (const event of HOOK_EVENTS) await git(["config", "--add", "hook.probe.event", event]);
		await writeFile(join(path, "tracked.txt"), "base\n"); // stat-dirty, same content
		dependents = [
			{ id: "p3-untouched", title: "w", status: "idle", kind: "subagent", running: false },
		];
		expect(await settleIsolatedWorkItem("p3-untouched", { retry: false })).toBe("cleaned");
		expect(existsSync(marker) ? await Bun.file(marker).text() : "").toBe("");
	});

	test("a git that ignores environment overrides is refused before any git runs", async () => {
		const live = await create("Old git, live");
		seedWorker("p3-old-git");
		attachWorker(LEAD, live.id, "p3-old-git", agent);
		const done = await create("Old git, cancelled");
		cancelWorkItem({ coordinatorId: LEAD, itemId: done.id, actor: agent });
		setGitHardeningProbeForTests(async () => false);
		const refusal = "git 2.31 or newer is required for team worktrees";
		try {
			sqlite.run("UPDATE team_work_items SET last_review = 'clear' WHERE id = ?", [live.id]);
			await expect(
				markReady({ coordinatorId: LEAD, itemId: live.id, actor: agent }),
			).rejects.toThrow(refusal);
			await expect(
				cleanupAsCoordinator({
					coordinatorId: LEAD,
					itemId: done.id,
					principal,
					actor: agent,
					signal: signal(),
				}),
			).rejects.toThrow(refusal);
			expect(existsSync(worktreePathOf(done) ?? "")).toBe(true);
		} finally {
			setGitHardeningProbeForTests(null);
		}
	});
});
