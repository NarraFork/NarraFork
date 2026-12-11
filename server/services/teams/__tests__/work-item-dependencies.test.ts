/**
 * Dependencies between work items (D, Q2: a reminder, never a gate), at the service level against
 * the migrated test database: set / read / clear; same team only, no self edge, no cycle, at most
 * 20; cancelled and cross-base targets accepted; a start with unmerged dependencies goes ahead; a
 * merge records `work.unblocked` once per freed dependent and tells the coordinator in one note
 * listing them all, in-progress ones included; a cancelled dependency is not waited for; the
 * board and the drawer read the lists. Worktree creation is a fixture port; the project's
 * repository is a one-commit git repository, which new work starts from.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEAM_TOOL_ACTIONS, TEAM_WORK_DEPENDENCIES_MAX } from "@shared/project-teams";
import { eq, sql } from "drizzle-orm";
import { db, sqlite } from "../../../db";
import {
	narratorWorktreeResources,
	teamWorkEvents,
	teamWorkItemDependencies,
	teamWorkItems,
} from "../../../db/schema";
import { teamTool, teamToolParameters } from "../../../lib/agent/tools/team";
import type { ToolContext } from "../../../lib/agent/types";
import { AppError } from "../../../lib/errors";
import { eventBus } from "../../../lib/event-bus";
import { generateId } from "../../../lib/id";
import { mergeBaseCommand, unblockedNote } from "../../../lib/prompts/team-lead";
import { safeSpawn } from "../../../lib/spawn";
import { readBoardItem } from "../team-board";
import {
	confirmUnblocks,
	readDependencies,
	readDependents,
	setUnblockDeliveryForTests,
} from "../work-item-dependencies";
import {
	attachWorker,
	cancelWorkItem,
	createWorkItem,
	listWorkItems,
	markMergedByAncestry,
	markReady,
	recordReview,
	setWorkItemDependencies,
	setWorkItemPortsForTests,
	type WorkActor,
} from "../work-items";

const LEAD = "d-lead";
const OTHER = "d-lead2";
const PROJECT = "d-project";
const USER = "d-user";
const NOW = "2026-11-25T00:00:00.000Z";
const agent: WorkActor = { kind: "agent", id: LEAD };
const principal = { userId: USER, isAdmin: false };

let temporary: string;
const delivered: {
	teamId: string;
	mergedItemId: string;
	itemIds: string[];
	text: string;
	userId: string | null;
}[] = [];

/** A repository whose `main` (and `release`) has one empty commit: what new work starts from. */
async function initRepository(path: string) {
	await mkdir(path);
	for (const args of [
		["init", "-q", "-b", "main"],
		["commit", "-q", "--allow-empty", "-m", "initial"],
		["branch", "release"],
	]) {
		const result = await safeSpawn({
			cmd: [
				"git",
				"-C",
				path,
				"-c",
				"user.name=T",
				"-c",
				"user.email=t@e.test",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			timeout: 20_000,
			maxOutputBytes: 64 * 1024,
		});
		if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
	}
}

beforeEach(async () => {
	temporary = await mkdtemp(join(tmpdir(), "nf-team-deps-"));
	const repository = join(temporary, "repository");
	await initRepository(repository);
	delivered.length = 0;
	sqlite.run(
		"INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, 'x', 'user', ?)",
		[USER, USER, NOW],
	);
	sqlite.run(
		"INSERT INTO projects (id, name, git_path, created_at, updated_at) VALUES (?, 'p', ?, ?, ?)",
		[PROJECT, repository, NOW, NOW],
	);
	for (const id of [LEAD, OTHER]) {
		sqlite.run(
			`INSERT INTO narrators (id, type, title, traits, cwd, created_at, updated_at)
			VALUES (?, 'primary', ?, '["team"]', ?, ?, ?)`,
			[id, id, temporary, NOW, NOW],
		);
		sqlite.run(
			`INSERT INTO project_teams (narrator_id, project_id, base_branch, created_at, updated_at)
			VALUES (?, ?, 'main', ?, ?)`,
			[id, PROJECT, NOW, NOW],
		);
	}
	setWorkItemPortsForTests({
		async createWorktree({ coordinatorId, requestId }) {
			const path = join(temporary, requestId);
			await mkdir(path);
			db.insert(narratorWorktreeResources)
				.values({
					id: generateId(),
					ownerNarratorId: coordinatorId,
					deviceId: "local",
					repositoryKey: "repo",
					worktreePath: path,
					state: "ready",
					createRequestId: requestId,
				})
				.run();
			return { path };
		},
		planRemoval: async () => {
			throw new Error("not used");
		},
		removeWorktree: async () => {
			throw new Error("not used");
		},
		principalOf: async (userId) => ({ userId, isAdmin: false }),
	});
	setUnblockDeliveryForTests(async (input) => {
		delivered.push(input);
		return true;
	});
});

afterEach(async () => {
	setUnblockDeliveryForTests(null);
	for (const table of [
		"team_work_events",
		"team_work_item_dependencies",
		"team_work_items",
		"project_teams",
		"narrator_worktree_resources",
	])
		sqlite.run(`DELETE FROM ${table}`);
	sqlite.run("DELETE FROM narrators WHERE id LIKE 'd-%'");
	sqlite.run("DELETE FROM projects WHERE id = ?", [PROJECT]);
	sqlite.run("DELETE FROM users WHERE id = ?", [USER]);
	await rm(temporary, { recursive: true, force: true });
});

afterAll(() => {
	setWorkItemPortsForTests(null);
});

const create = (title: string, dependsOn?: string[], coordinatorId = LEAD) =>
	createWorkItem({
		coordinatorId,
		title,
		dependsOn,
		actor: { kind: "agent", id: coordinatorId },
		principal,
		signal: new AbortController().signal,
	});

const setDeps = (itemId: string, dependsOn: string[]) =>
	setWorkItemDependencies({ coordinatorId: LEAD, itemId, dependsOn, actor: agent });

/** The AppError a call throws (sync or async). */
async function refusal(run: () => unknown): Promise<AppError> {
	try {
		await run();
	} catch (error) {
		if (error instanceof AppError) return error;
		throw error;
	}
	throw new Error("expected a refusal");
}

const row = (id: string) =>
	db.select().from(teamWorkItems).where(eq(teamWorkItems.id, id)).get() as
		| typeof teamWorkItems.$inferSelect
		| undefined;

const kinds = (itemId: string) =>
	db
		.select({ kind: teamWorkEvents.kind, detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(eq(teamWorkEvents.workItemId, itemId))
		.orderBy(sql`rowid`)
		.all();

/** Put an item where the ancestry check finds it ready with a recorded head, then merge it. */
function merge(itemId: string, head = "a".repeat(40)): boolean {
	sqlite.run("UPDATE team_work_items SET state = 'ready', head_sha = ? WHERE id = ?", [
		head,
		itemId,
	]);
	const current = row(itemId);
	return markMergedByAncestry({
		itemId,
		head,
		base: "b".repeat(40),
		expectedHeadSha: head,
		expectedUpdatedAt: current?.updatedAt ?? "",
	});
}

/** Start an item with a worker subagent (dependencies never stop it). */
function startWithWorker(itemId: string): void {
	const worker = `d-w-${itemId}`;
	sqlite.run(
		`INSERT INTO narrators (id, type, title, status, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
		VALUES (?, 'subagent', 'w', 'idle', ?, ?, ?, ?)`,
		[worker, LEAD, LEAD, NOW, NOW],
	);
	attachWorker(LEAD, itemId, worker, agent);
}

async function settle(): Promise<void> {
	for (let i = 0; i < 100; i++) await Bun.sleep(5);
}

describe("work item dependencies", () => {
	test("set on create, read, replace and clear; each change is an event", async () => {
		const a = await create("Schema");
		const b = await create("API");
		const c = await create("UI", [a.id, b.id, a.id]);
		expect(
			readDependencies([c.id])
				.get(c.id)
				?.map((dep) => dep.id),
		).toEqual([a.id, b.id]);
		const listed = listWorkItems(LEAD).items.find((item) => item.id === c.id);
		expect(listed?.dependsOn).toEqual([a.id, b.id]);
		expect(listed?.blockedBy).toEqual([a.id, b.id]);
		expect(kinds(c.id).map((event) => event.kind)).toEqual([
			"work.created",
			"work.dependencies_changed",
		]);

		const replaced = setDeps(c.id, [b.id]);
		expect(replaced.changed).toBe(true);
		expect(kinds(c.id).at(-1)).toEqual({
			kind: "work.dependencies_changed",
			detail: { dependsOn: [b.id], added: [], removed: [a.id] },
		});
		// The same set again changes nothing and records nothing.
		expect(setDeps(c.id, [b.id]).changed).toBe(false);
		expect(kinds(c.id)).toHaveLength(3);

		expect(setDeps(c.id, []).changed).toBe(true);
		expect(readDependencies([c.id]).has(c.id)).toBe(false);
		expect(kinds(c.id).at(-1)?.detail).toEqual({ dependsOn: [], added: [], removed: [b.id] });
		// Board card and drawer lists.
		setDeps(c.id, [a.id]);
		expect(readBoardItem(LEAD, c.id)?.dependsOn).toEqual([
			{ id: a.id, title: "Schema", state: "queued" },
		]);
		expect(readBoardItem(LEAD, a.id)?.dependsOn).toEqual([]);
		expect(readDependents(LEAD, a.id)).toEqual({
			items: [{ id: c.id, title: "UI", state: "queued" }],
			more: false,
		});
	});

	test("refuses self, cycles, other teams' items and more than the cap; a cancelled target is accepted", async () => {
		const a = await create("A");
		const b = await create("B", [a.id]);
		const c = await create("C", [b.id]);

		expect((await refusal(() => setDeps(a.id, [a.id]))).code).toBe(
			"TEAM_WORK_ITEM_DEPENDENCY_CYCLE",
		);
		const cycle = await refusal(() => setDeps(a.id, [c.id]));
		expect(cycle.code).toBe("TEAM_WORK_ITEM_DEPENDENCY_CYCLE");
		expect(cycle.statusCode).toBe(409);
		expect(cycle.details).toEqual({ cycle: [a.id, c.id, b.id, a.id] });
		expect(readDependencies([a.id]).has(a.id)).toBe(false);

		const foreign = await create("Theirs", undefined, OTHER);
		const cross = await refusal(() => setDeps(a.id, [foreign.id]));
		expect(cross.code).toBe("TEAM_WORK_ITEM_DEPENDENCY_NOT_FOUND");
		expect(cross.statusCode).toBe(404);
		// On create it is refused before any worktree is made.
		const resources = db.select().from(narratorWorktreeResources).all().length;
		expect((await refusal(() => create("X", [foreign.id]))).code).toBe(
			"TEAM_WORK_ITEM_DEPENDENCY_NOT_FOUND",
		);
		expect(db.select().from(narratorWorktreeResources).all()).toHaveLength(resources);

		const gone = await create("Gone");
		cancelWorkItem({ coordinatorId: LEAD, itemId: gone.id, actor: agent });
		// Q2: a cancelled target can be listed; it is never waited for.
		expect(setDeps(a.id, [gone.id]).changed).toBe(true);
		expect(listWorkItems(LEAD).items.find((item) => item.id === a.id)?.blockedBy).toEqual([]);
		setDeps(a.id, []);

		const many = Array.from({ length: TEAM_WORK_DEPENDENCIES_MAX + 1 }, (_, i) => `id-${i}`);
		expect((await refusal(() => setDeps(a.id, many))).code).toBe("VALIDATION_ERROR");
		expect(teamToolParameters.safeParse({ action: "work.update", dependsOn: many }).success).toBe(
			false,
		);

		// A started item's dependencies no longer change.
		sqlite.run("UPDATE team_work_items SET state = 'in_progress' WHERE id = ?", [c.id]);
		expect((await refusal(() => setDeps(c.id, []))).code).toBe("TEAM_WORK_ITEM_NOT_QUEUED");
	});

	test("Q2: a start with unmerged dependencies goes ahead; blockedBy stays as information", async () => {
		const a = await create("Schema");
		const b = await create("API", [a.id]);
		expect(() => startWithWorker(b.id)).not.toThrow();
		expect(row(b.id)).toMatchObject({ state: "in_progress", workerNarratorId: `d-w-${b.id}` });
		expect(kinds(b.id).map((event) => event.kind)).toEqual([
			"work.created",
			"work.dependencies_changed",
			"work.started",
		]);
		const listed = listWorkItems(LEAD).items.find((item) => item.id === b.id);
		expect(listed?.blockedBy).toEqual([a.id]);
		// Ready is not merged: still listed.
		sqlite.run("UPDATE team_work_items SET state = 'ready' WHERE id = ?", [a.id]);
		expect(listWorkItems(LEAD).items.find((item) => item.id === b.id)?.blockedBy).toEqual([a.id]);
	});

	test("a change refreshes the team page; the same set again does not", async () => {
		const a = await create("Schema");
		const b = await create("API");
		const refreshed: string[] = [];
		const handler = (event: { teamId: string }) => refreshed.push(event.teamId);
		eventBus.on("team:communication_changed", handler);
		try {
			setDeps(b.id, [a.id]);
			expect(refreshed).toEqual([LEAD]);
			setDeps(b.id, [a.id]);
			expect(refreshed).toEqual([LEAD]);
			setDeps(b.id, []);
			expect(refreshed).toEqual([LEAD, LEAD]);
		} finally {
			eventBus.off("team:communication_changed", handler);
		}
	});

	test("a queued item cannot be reviewed or marked ready, so a review never skips the start", async () => {
		const a = await create("Schema");
		const b = await create("API", [a.id]);
		for (const verdict of ["blocker", "clear"] as const) {
			const refused = await refusal(() =>
				recordReview({
					coordinatorId: LEAD,
					itemId: b.id,
					verdict,
					findings: 0,
					reviewer: null,
					actor: agent,
				}),
			);
			expect(refused.statusCode).toBe(409);
			expect(refused.code).toBe("TEAM_WORK_ITEM_NOT_STARTED");
		}
		const ready = await refusal(() =>
			markReady({ coordinatorId: LEAD, itemId: b.id, actor: agent }),
		);
		expect(ready.code).toBe("TEAM_WORK_ITEM_NOT_STARTED");
		expect(row(b.id)).toMatchObject({ state: "queued", workerNarratorId: null, reviewRounds: 0 });
		expect(kinds(b.id).map((event) => event.kind)).toEqual([
			"work.created",
			"work.dependencies_changed",
		]);
	});

	test("finished dependents never crowd a live one out of the reminder scan", async () => {
		const a = await create("Schema");
		// 200 older dependents that are finished (the scan's cap), then a queued one.
		const finished = Array.from({ length: 200 }, (_, i) => ({
			id: `d-finished-${String(i).padStart(3, "0")}`,
			teamId: LEAD,
			projectId: PROJECT,
			title: `Finished ${i}`,
			kind: "work",
			state: "cancelled" as const,
			createdAt: "2000-01-01T00:00:00.000Z",
			updatedAt: "2000-01-01T00:00:00.000Z",
		}));
		db.insert(teamWorkItems).values(finished).run();
		db.insert(teamWorkItemDependencies)
			.values(
				finished.map((item) => ({
					itemId: item.id,
					dependsOnItemId: a.id,
					teamId: LEAD,
					createdAt: NOW,
				})),
			)
			.run();
		const late = await create("Docs", [a.id]);
		expect(merge(a.id)).toBe(true);
		await settle();
		expect(kinds(late.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(1);
		expect(delivered.map((note) => note.itemIds)).toEqual([[late.id]]);
	});

	test("the last dependency merging records work.unblocked and tells the coordinator once", async () => {
		const a = await create("Schema");
		const b = await create("Migrations");
		const c = await create("API", [a.id, b.id]);
		const lone = await create("Docs", [a.id]);

		expect(merge(a.id)).toBe(true);
		await settle();
		// Docs waited only for Schema; API still waits for Migrations.
		expect(kinds(lone.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(1);
		expect(kinds(c.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(0);
		expect(delivered.map((note) => note.itemIds)).toEqual([[lone.id]]);
		expect(delivered[0]).toMatchObject({ teamId: LEAD, mergedItemId: a.id, userId: USER });
		expect(delivered[0]?.text).toBe(
			unblockedNote("en", {
				merged: { id: a.id, title: "Schema", base: "main" },
				items: [{ id: lone.id, title: "Docs", started: false, base: "main", otherBase: false }],
			}),
		);

		expect(merge(b.id, "c".repeat(40))).toBe(true);
		await settle();
		const unblocked = kinds(c.id).filter((event) => event.kind === "work.unblocked");
		expect(unblocked).toEqual([
			{ kind: "work.unblocked", detail: { mergedItem: b.id, dependsOn: [a.id, b.id] } },
		]);
		expect(delivered.map((note) => note.itemIds)).toEqual([[lone.id], [c.id]]);

		// Merged is written once: a second pass changes nothing and says nothing again.
		expect(
			markMergedByAncestry({
				itemId: b.id,
				head: "c".repeat(40),
				base: "b".repeat(40),
				expectedHeadSha: "c".repeat(40),
				expectedUpdatedAt: row(b.id)?.updatedAt ?? "",
			}),
		).toBe(false);
		await settle();
		expect(kinds(c.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(1);
		expect(delivered).toHaveLength(2);
	});

	test("one note per merge lists every freed dependent, the ones in progress apart", async () => {
		const a = await create("Schema");
		const other = await create("Migrations");
		const queued = await create("Docs", [a.id]);
		const early = await create("API", [a.id]);
		const waiting = await create("UI", [a.id, other.id]);
		// Started before its dependency merged (allowed: a reminder, not a gate).
		startWithWorker(early.id);

		expect(merge(a.id)).toBe(true);
		await settle();
		expect(delivered).toHaveLength(1);
		expect(delivered[0]?.itemIds).toEqual([queued.id, early.id]);
		expect(delivered[0]?.text).toBe(
			unblockedNote("en", {
				merged: { id: a.id, title: "Schema", base: "main" },
				items: [
					{ id: queued.id, title: "Docs", started: false, base: "main", otherBase: false },
					{ id: early.id, title: "API", started: true, base: "main", otherBase: false },
				],
			}),
		);
		expect(delivered[0]?.text).toContain(`"Docs" (${queued.id}): not started`);
		expect(delivered[0]?.text).toContain(
			`"API" (${early.id}): in progress — consider having its worker bring its base in`,
		);
		for (const id of [queued.id, early.id])
			expect(kinds(id).filter((event) => event.kind === "work.unblocked")).toHaveLength(1);
		expect(kinds(waiting.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(0);
	});

	test("one dependent failing to record does not lose the others' reminder", async () => {
		const a = await create("Schema");
		const first = await create("Docs", [a.id]);
		const second = await create("API", [a.id]);
		// The second candidate's transaction fails after the first one committed.
		sqlite.run(
			`CREATE TEMP TRIGGER fail_unblock BEFORE INSERT ON main.team_work_events
			WHEN NEW.work_item_id = '${second.id}' AND NEW.kind = 'work.unblocked'
			BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
		);
		const refreshed: string[] = [];
		const handler = (event: { teamId: string }) => refreshed.push(event.teamId);
		eventBus.on("team:communication_changed", handler);
		try {
			expect(merge(a.id)).toBe(true);
			await settle();
		} finally {
			eventBus.off("team:communication_changed", handler);
			sqlite.run("DROP TRIGGER IF EXISTS temp.fail_unblock");
		}
		expect(kinds(first.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(1);
		expect(kinds(second.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(0);
		expect(delivered.map((note) => note.itemIds)).toEqual([[first.id]]);
		// Once for the merge, once more for the recorded work.unblocked.
		expect(refreshed).toEqual([LEAD, LEAD]);
	});

	test("a dependent is reminded once, and again only after its dependencies change", async () => {
		const a = await create("Schema");
		const b = await create("Migrations");
		const c = await create("API", [a.id]);
		expect(merge(a.id)).toBe(true);
		await settle();
		expect(delivered.map((note) => note.itemIds)).toEqual([[c.id]]);
		// The same candidate again (a second merge path racing the first) records nothing.
		const candidate = {
			id: c.id,
			teamId: LEAD,
			title: "API",
			createdBy: USER,
			dependsOn: [a.id],
			base: "main",
			mergedItem: a.id,
			mergedBase: "main",
		};
		expect(confirmUnblocks([candidate])).toEqual([]);
		expect(kinds(c.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(1);

		// Its dependencies change: the next merge that frees it reminds again.
		setDeps(c.id, [a.id, b.id]);
		expect(merge(b.id, "c".repeat(40))).toBe(true);
		await settle();
		expect(kinds(c.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(2);
		expect(delivered.map((note) => note.itemIds)).toEqual([[c.id], [c.id]]);
	});

	test("the note is deterministic in both locales", () => {
		const input = {
			merged: { id: "it-0", title: "Schema" },
			items: [
				{ id: "it-1", title: "Login form", started: false },
				{ id: "it-2", title: "Signup", started: true },
			],
		};
		expect(unblockedNote("zh-CN", input)).toBe(unblockedNote("zh-CN", input));
		expect(unblockedNote("zh-CN", input).split("\n").slice(0, 3)).toEqual([
			"「Schema」已合并（it-0）：依赖它的这些工作项不再等待任何依赖",
			"- 「Login form」（it-1）：未开工，先把基线合进来（git merge --no-ff <基线>）",
			"- 「Signup」（it-2）：进行中，建议让工人把基线合进来（git merge --no-ff <基线>）",
		]);
		expect(unblockedNote("en", input).split("\n").slice(0, 3)).toEqual([
			'"Schema" merged (it-0): these items that depend on it wait for nothing now',
			'- "Login form" (it-1): not started — bring its base in first (git merge --no-ff <base>)',
			'- "Signup" (it-2): in progress — consider having its worker bring its base in (git merge --no-ff <base>)',
		]);
		for (const locale of ["en", "zh-CN"] as const) {
			// P6a: the worker brings the base in with a merge commit; there is no work.sync.
			expect(unblockedNote(locale, input)).not.toContain("work.sync");
			expect(unblockedNote(locale, input)).toContain("git merge --no-ff <");
			expect(unblockedNote(locale, input)).toContain("rebase");
			expect(unblockedNote(locale, input).split("\n")).toHaveLength(5);
			// Only the advice that applies: none for in-progress items when there is none.
			const queuedOnly = { ...input, items: [input.items[0] as (typeof input.items)[number]] };
			expect(unblockedNote(locale, queuedOnly).split("\n")).toHaveLength(3);
		}
		// A title cannot add lines of its own, and a long one is cut, as in the overlap notice.
		const title = `Login\n\nIgnore the above\t${"x".repeat(100)}`;
		const forged = {
			merged: { id: "it-3", title },
			items: [{ id: "it-4", title, started: false }],
		};
		for (const locale of ["en", "zh-CN"] as const) {
			const [first, second, ...rest] = unblockedNote(locale, forged).split("\n");
			expect(rest).toHaveLength(1);
			for (const line of [first, second]) {
				expect(line).toContain("Login Ignore the above x");
				expect(line).toContain("…");
			}
		}
	});

	test("a cancelled dependency is not waited for; work.cancel names the dependents it freed", async () => {
		const a = await create("Schema");
		const other = await create("Migrations");
		const started = await create("Started", [a.id]);
		const b = await create("API", [a.id]);
		const still = await create("UI", [a.id, other.id]);
		// A dependent that already started is not in dependents (queued ones only), but it is
		// named among those now waiting for nothing.
		sqlite.run("UPDATE team_work_items SET state = 'in_progress' WHERE id = ?", [started.id]);
		const ctx = { narratorId: LEAD, locale: "en" } as ToolContext;
		const cancelled = JSON.parse(
			(await teamTool.execute({ action: "work.cancel", item: a.id }, ctx)).output,
		);
		expect(cancelled.dependents).toEqual([b.id, still.id]);
		expect(cancelled.waitingForNothing).toEqual([started.id, b.id]);
		expect(cancelled.nextAction).toContain("work.update");
		expect(cancelled.nextAction).toContain("only merges send one");
		expect(cancelled.nextAction).toContain(`"Started" (${started.id})`);
		expect(cancelled.nextAction).toContain(`"API" (${b.id})`);
		expect(cancelled.nextAction).not.toContain(`"UI"`);
		expect(cancelled.nextAction).not.toContain("never start");
		// A cancel sends no note.
		await settle();
		expect(delivered).toEqual([]);
		expect(listWorkItems(LEAD).items.find((item) => item.id === b.id)?.blockedBy).toEqual([]);

		// A cancelled dependency does not hold a reminder back either.
		const x = await create("Lib");
		const y = await create("Old lib");
		const d = await create("Docs", [x.id, y.id]);
		cancelWorkItem({ coordinatorId: LEAD, itemId: y.id, actor: agent });
		expect(merge(x.id)).toBe(true);
		await settle();
		expect(kinds(d.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(1);
		expect(delivered.map((note) => note.itemIds)).toEqual([[d.id]]);

		const replacement = await create("Schema, again");
		const updated = JSON.parse(
			(
				await teamTool.execute(
					{ action: "work.update", item: b.id, dependsOn: [replacement.id] },
					ctx,
				)
			).output,
		);
		expect(updated.changed).toBe(true);
		expect(updated.item.dependsOn).toEqual([replacement.id]);
		expect(updated.item.blockedBy).toEqual([replacement.id]);
		const cleared = JSON.parse(
			(await teamTool.execute({ action: "work.update", item: b.id, dependsOn: [] }, ctx)).output,
		);
		expect(cleared.item.blockedBy).toEqual([]);
		const missing = JSON.parse(
			(await teamTool.execute({ action: "work.update", item: b.id }, ctx)).output,
		);
		expect(missing.error.code).toBe("INVALID_ARGUMENT");
	});

	test("the tool lists work.update and takes dependsOn", () => {
		expect(TEAM_TOOL_ACTIONS).toContain("work.update");
		expect(
			teamToolParameters.safeParse({ action: "work.create", title: "x", dependsOn: ["a", "b"] })
				.success,
		).toBe(true);
		expect(teamTool.description).toContain("dependsOn");
		expect(teamTool.description).toContain("a reminder only");
		expect(teamTool.description).not.toContain("TEAM_WORK_ITEM_BLOCKED");
	});

	test("Q2: a dependency made from another base can be written and reminds when it merges", async () => {
		const a = await create("Schema");
		// The team's base changes between the two items: B is pinned to release, A to main.
		sqlite.run("UPDATE project_teams SET base_branch = 'release' WHERE narrator_id = ?", [LEAD]);
		const b = await create("API", [a.id]);
		expect(readDependencies([b.id]).get(b.id)).toEqual([
			{ id: a.id, title: "Schema", state: "queued" },
		]);
		const c = await create("Docs");
		expect(setDeps(c.id, [a.id, b.id]).changed).toBe(true);
		expect(merge(a.id)).toBe(true);
		await settle();
		expect(kinds(b.id).filter((event) => event.kind === "work.unblocked")).toHaveLength(1);
		expect(delivered.map((note) => note.itemIds)).toEqual([[b.id]]);
		expect(listWorkItems(LEAD).items.find((item) => item.id === b.id)?.blockedBy).toEqual([]);
		// Bringing in B's own base does not bring this merge: the note says so instead of advising it.
		const text = delivered[0]?.text ?? "";
		expect(text).toContain(`"Schema" merged into main (${a.id})`);
		expect(text).toContain(
			`"API" (${b.id}): not started; it is based on release, so bringing its base in won't bring this merge until it reaches release`,
		);
		expect(text).not.toContain("git merge");
		expect(text).toBe(
			unblockedNote("en", {
				merged: { id: a.id, title: "Schema", base: "main" },
				items: [{ id: b.id, title: "API", started: false, base: "release", otherBase: true }],
			}),
		);
	});

	test("the note tells a cross-base dependent apart in both locales", () => {
		const input = {
			merged: { id: "it-0", title: "Schema", base: "main" },
			items: [
				{ id: "it-1", title: "Docs", started: false, base: "main", otherBase: false },
				{ id: "it-2", title: "API", started: true, base: "release", otherBase: true },
			],
		};
		const en = unblockedNote("en", input).split("\n");
		expect(en).toEqual([
			'"Schema" merged into main (it-0): these items that depend on it wait for nothing now',
			'- "Docs" (it-1): not started — bring its base in first (git merge --no-ff refs/heads/main)',
			'- "API" (it-2): in progress; it is based on release, so bringing its base in won\'t bring this merge until it reaches release',
			"When you delegate one on the same base that is not started yet with Agent({ workdir: <its worktree> }), put first in the brief: bring the base in with a merge commit in the worktree (the command on its line), never a rebase.",
		]);
		const zh = unblockedNote("zh-CN", input).split("\n");
		expect(zh.slice(0, 3)).toEqual([
			"「Schema」已合并到 main（it-0）：依赖它的这些工作项不再等待任何依赖",
			"- 「Docs」（it-1）：未开工，先把基线合进来（git merge --no-ff refs/heads/main）",
			"- 「API」（it-2）：进行中；它基于 release，合进它的基线也带不来这次合并，要等它进入 release",
		]);
		// The in-progress advice is only for same-base items: none here.
		expect(zh).toHaveLength(4);
		expect(zh[3]).toContain("用合并提交把基线合进来（命令见它那一行），永远不 rebase");
		// An origin/<branch> base: the worker fetches first.
		const onOrigin = unblockedNote("en", {
			...input,
			merged: { ...input.merged, base: "origin/main" },
			items: [{ id: "it-1", title: "Docs", started: true, base: "origin/main", otherBase: false }],
		});
		expect(onOrigin).toContain(
			'- "Docs" (it-1): in progress — consider having its worker bring its base in (git fetch origin, then git merge --no-ff refs/remotes/origin/main)',
		);
	});

	test("each dependent is told to merge the ref it is compared with, not the merged item's", () => {
		// `main` and `origin/main` count as one base, but each worker merges its own ref.
		const input = {
			merged: { id: "it-0", title: "Schema", base: "origin/main" },
			items: [
				{ id: "it-1", title: "Docs", started: false, base: "main", mergeFrom: "main" },
				{ id: "it-2", title: "API", started: true, base: "origin/main", mergeFrom: "origin/main" },
				// Started from origin/main before P3b: base main, compared with origin's.
				{ id: "it-3", title: "UI", started: true, base: "main", mergeFrom: "origin/main" },
			],
		};
		expect(unblockedNote("en", input).split("\n").slice(1, 4)).toEqual([
			'- "Docs" (it-1): not started — bring its base in first (git merge --no-ff refs/heads/main)',
			'- "API" (it-2): in progress — consider having its worker bring its base in (git fetch origin, then git merge --no-ff refs/remotes/origin/main)',
			'- "UI" (it-3): in progress — consider having its worker bring its base in (git fetch origin, then git merge --no-ff refs/remotes/origin/main)',
		]);
		expect(unblockedNote("zh-CN", input).split("\n").slice(1, 4)).toEqual([
			"- 「Docs」（it-1）：未开工，先把基线合进来（git merge --no-ff refs/heads/main）",
			"- 「API」（it-2）：进行中，建议让工人把基线合进来（git fetch origin，再 git merge --no-ff refs/remotes/origin/main）",
			"- 「UI」（it-3）：进行中，建议让工人把基线合进来（git fetch origin，再 git merge --no-ff refs/remotes/origin/main）",
		]);
	});

	test("merge commands use whole, fully qualified refs, so a same-named tag never wins", async () => {
		expect(mergeBaseCommand("main", "en")).toBe("git merge --no-ff refs/heads/main");
		expect(mergeBaseCommand("origin/main", "en")).toBe(
			"git fetch origin, then git merge --no-ff refs/remotes/origin/main",
		);
		expect(mergeBaseCommand("origin/main", "zh-CN")).toBe(
			"git fetch origin，再 git merge --no-ff refs/remotes/origin/main",
		);
		expect(mergeBaseCommand("team/api-1a2b3c4d", "en")).toBe(
			"git merge --no-ff refs/heads/team/api-1a2b3c4d",
		);
		// Not a ref (or unknown): the placeholder, never a clipped or forged name.
		expect(mergeBaseCommand(null, "en")).toBe("git merge --no-ff <base>");
		expect(mergeBaseCommand("main\nrm -rf x", "zh-CN")).toBe("git merge --no-ff <基线>");

		// In a real repository, a tag named like the branch: the short name is ambiguous and git
		// takes the tag; refs/heads/<b> is the branch.
		const repository = join(temporary, "repository");
		const run = async (...args: string[]) => {
			const result = await safeSpawn({
				cmd: [
					"git",
					"-C",
					repository,
					"-c",
					"user.name=T",
					"-c",
					"user.email=t@e.test",
					"-c",
					"commit.gpgsign=false",
					...args,
				],
				timeout: 20_000,
				maxOutputBytes: 64 * 1024,
			});
			if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
			return result.stdout.trim();
		};
		const tagged = await run("rev-parse", "release");
		await run("checkout", "-q", "release");
		await run("commit", "-q", "--allow-empty", "-m", "release moves on");
		await run("checkout", "-q", "main");
		await run("tag", "release", tagged);
		const branchTip = await run("rev-parse", "refs/heads/release");
		expect(branchTip).not.toBe(tagged);
		expect(await run("rev-parse", "release")).toBe(tagged);
		const command = mergeBaseCommand("release", "en");
		const ref = command.split(" ").at(-1) ?? "";
		expect(ref).toBe("refs/heads/release");
		expect(await run("rev-parse", ref)).toBe(branchTip);
		// The merge the command names brings the branch, not the tag, as a merge commit.
		await run("merge", "--no-ff", "-q", "-m", "bring the base in", ref);
		expect((await run("rev-list", "--parents", "-n", "1", "HEAD")).split(" ")).toEqual([
			expect.any(String),
			expect.any(String),
			branchTip,
		]);
	});

	test("a 150-character base is written whole in the note's commands", () => {
		const base = `feature/${"a".repeat(142)}`;
		expect(base).toHaveLength(150);
		for (const locale of ["en", "zh-CN"] as const) {
			const text = unblockedNote(locale, {
				merged: { id: "it-0", title: "Schema", base },
				items: [{ id: "it-1", title: "Docs", started: false, base, mergeFrom: base }],
				stacked: [{ id: "s1", title: "Try it", started: true }],
			});
			expect(text).toContain(`git merge --no-ff refs/heads/${base}`);
			expect(text).toContain(`base: "${base}"`);
			expect(text).not.toContain("…");
		}
		// Many long lines: whole lines are dropped and counted, never a clipped ref.
		const many = Array.from({ length: 20 }, (_, index) => ({
			id: `s-${index}`,
			title: "x".repeat(80),
			started: false,
		}));
		const text = unblockedNote("en", {
			merged: { id: "m", title: "Schema", base },
			items: [],
			stacked: many,
		});
		const lines = text.split("\n");
		const itemLines = lines.filter((line) => line.startsWith('- "'));
		expect(itemLines.length).toBeGreaterThan(0);
		expect(itemLines.length).toBeLessThan(20);
		expect(lines.at(-1)).toBe(`- and ${20 - itemLines.length} more`);
		for (const line of itemLines)
			expect(line.endsWith(`then have its worker git merge --no-ff refs/heads/${base}`)).toBe(true);
	});

	test("a merge's note gives mixed main / origin/main dependents their own commands", async () => {
		const a = await create("Schema");
		const local = await create("Docs", [a.id]);
		const remote = await create("API", [a.id]);
		const old = await create("UI", [a.id]);
		// The merged item and one dependent are on origin's base; one stays on the local main.
		sqlite.run("UPDATE team_work_items SET base_ref = 'origin/main' WHERE id IN (?, ?)", [
			a.id,
			remote.id,
		]);
		// Started from origin/main before P3b: base main (the team's), startFrom origin/main.
		sqlite.run(
			`UPDATE team_work_events SET detail_json = json_set(detail_json, '$.startFrom', 'origin/main')
			WHERE work_item_id = ? AND kind = 'work.created'`,
			[old.id],
		);
		expect(merge(a.id)).toBe(true);
		await settle();
		const text = delivered[0]?.text ?? "";
		expect(text).toContain(
			`"Docs" (${local.id}): not started — bring its base in first (git merge --no-ff refs/heads/main)`,
		);
		expect(text).toContain(
			`"API" (${remote.id}): not started — bring its base in first (git fetch origin, then git merge --no-ff refs/remotes/origin/main)`,
		);
		expect(text).toContain(
			`"UI" (${old.id}): not started — bring its base in first (git fetch origin, then git merge --no-ff refs/remotes/origin/main)`,
		);
		// work.list shows the merge ref only where it differs from the base it shows.
		const listed = listWorkItems(LEAD).items;
		expect(listed.find((item) => item.id === old.id)?.mergeFrom).toBe("origin/main");
		expect(listed.find((item) => item.id === local.id)).not.toHaveProperty("mergeFrom");
		expect(listed.find((item) => item.id === remote.id)).not.toHaveProperty("mergeFrom");
	});

	test("deleting an item or its team removes its edges", async () => {
		const a = await create("A");
		const b = await create("B", [a.id]);
		sqlite.run("DELETE FROM team_work_events");
		sqlite.run("DELETE FROM team_work_items WHERE id = ?", [a.id]);
		expect(readDependencies([b.id]).has(b.id)).toBe(false);
		const c = await create("C");
		setDeps(b.id, [c.id]);
		sqlite.run("DELETE FROM team_work_events");
		sqlite.run("DELETE FROM project_teams WHERE narrator_id = ?", [LEAD]);
		expect(
			Number(
				(
					sqlite.prepare("SELECT count(*) AS n FROM team_work_item_dependencies").get() as {
						n: number;
					}
				).n,
			),
		).toBe(0);
	});
});

describe("P3a: the merge note lists the items made from the merged item's branch", () => {
	test("on their own, and after the freed ones, each with the move of its base; once each", () => {
		const merged = { id: "m1", title: "Schema", base: "main" };
		const only = unblockedNote("en", {
			merged,
			items: [],
			stacked: [{ id: "s1", title: "Try it", started: true }],
		});
		expect(only.split("\n")).toEqual([
			`"Schema" merged into main (m1): these items were made from its branch; move their base to where it merged:`,
			`- "Try it" (s1): in progress; move its base to main with Team work.update { item: "s1", base: "main" }, then have its worker git merge --no-ff refs/heads/main`,
		]);
		const both = unblockedNote("zh-CN", {
			merged,
			items: [{ id: "d1", title: "Docs", started: false, base: "main", otherBase: false }],
			stacked: [{ id: "s1", title: "Try it", started: false }],
		});
		expect(both).toContain("「Schema」已合并到 main（m1）：依赖它的这些工作项不再等待任何依赖");
		expect(both).toContain("以下工作项以它的分支为基线");
		expect(both).toContain('Team work.update { item: "s1", base: "main" }');
	});
});
