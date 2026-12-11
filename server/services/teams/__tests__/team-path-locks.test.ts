/**
 * Q4: the holders of a project's exclusive paths (write-time locks).
 *
 *  - a coordinator assigns a path to a running member of its own team (itself included), moves it
 *    to another member, releases it, and lists every path; another team's lock is refused (409)
 *    and never taken over; a non-member or archived holder is refused;
 *  - locks go by themselves when the holder is archived or deleted, when its work item is merged
 *    or cancelled (unless it still works on another item), and when the team is archived or
 *    disbanded;
 *  - people read the holders and a project manager force-releases one (the holder is told);
 *  - a branch that changed a locked path anyway is told once to its worker and the holder only.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-team-path-locks-"));
process.env.NARRAFORK_HOME = testHome;
process.env.NARRAFORK_ALLOW_MULTIPLE = "1";

const { db, sqlite } = await import("../../../db");
const { eq, sql } = await import("drizzle-orm");
const { teamPathLocks, teamWorkEvents, teamWorkItems } = await import("../../../db/schema");
const { AppError } = await import("../../../lib/errors");
const { generateId } = await import("../../../lib/id");
const locks = await import("../team-path-locks");
const items = await import("../work-items");
const { projectTeamRoutes } = await import("../../../routes/project-teams");

const PROJECT = "l-project";
const MANAGER = "l-manager";
const READER = "l-reader";
const LEAD_A = "l-lead-a";
const LEAD_B = "l-lead-b";
const W1 = "l-w1";
const W2 = "l-w2";
const WB = "l-wb";
const NOW = "2026-12-01T00:00:00.000Z";
const agent = (id: string) => ({ kind: "agent" as const, id });

const notices: Array<{ narratorId: string; text: string }> = [];

afterAll(() => {
	locks.setPathLockNoticeForTests(null);
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

function seed() {
	for (const id of [MANAGER, READER])
		sqlite.run(
			`INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, 'x', 'user', ?)`,
			[id, id, NOW],
		);
	sqlite.run(
		`INSERT INTO projects (id, name, git_path, owner_user_id, visibility, chapter_settings, created_at, updated_at)
		VALUES (?, 'l', '/tmp/l-repo', ?, 'private', ?, ?, ?)`,
		[
			PROJECT,
			MANAGER,
			JSON.stringify({ teams: { exclusivePaths: ["drizzle/**", "server/db/schema.ts"] } }),
			NOW,
			NOW,
		],
	);
	sqlite.run(
		`INSERT INTO acl_grants (id, scope_type, scope_id, principal_type, principal_id, capability, created_at)
		VALUES (?, 'project', ?, 'user', ?, 'read', ?)`,
		[generateId(), PROJECT, READER, NOW],
	);
	for (const [id, title] of [
		[LEAD_A, "Lead A"],
		[LEAD_B, "Lead B"],
	] as const) {
		sqlite.run(
			`INSERT INTO narrators (id, type, title, traits, cwd, owner_user_id, visibility, write_audience,
				context_project_id, created_at, updated_at)
			VALUES (?, 'primary', ?, '["team"]', '/tmp/l-repo', ?, 'project', 'owner', ?, ?, ?)`,
			[id, title, MANAGER, PROJECT, NOW, NOW],
		);
		sqlite.run(
			`INSERT INTO project_teams (narrator_id, project_id, base_branch, created_by, created_at, updated_at)
			VALUES (?, ?, 'main', ?, ?, ?)`,
			[id, PROJECT, MANAGER, NOW, NOW],
		);
	}
	for (const [id, lead] of [
		[W1, LEAD_A],
		[W2, LEAD_A],
		[WB, LEAD_B],
	] as const)
		sqlite.run(
			`INSERT INTO narrators (id, type, title, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
			VALUES (?, 'subagent', ?, ?, ?, ?, ?)`,
			[id, `worker ${id}`, lead, lead, NOW, NOW],
		);
}

function item(team: string, worker: string | null, extra: Record<string, unknown> = {}) {
	const id = generateId();
	db.insert(teamWorkItems)
		.values({
			id,
			teamId: team,
			projectId: PROJECT,
			title: `Item ${id.slice(0, 4)}`,
			state: "in_progress",
			workerNarratorId: worker,
			createdAt: NOW,
			updatedAt: NOW,
			...extra,
		})
		.run();
	return id;
}

const rows = () =>
	db
		.select({ pattern: teamPathLocks.pattern, holder: teamPathLocks.holderNarratorId })
		.from(teamPathLocks)
		.orderBy(teamPathLocks.pattern)
		.all();

function lockEvents(teamId: string) {
	return db
		.select({ kind: teamWorkEvents.kind, detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(eq(teamWorkEvents.teamId, teamId))
		.orderBy(sql`rowid`)
		.all()
		.filter((event) => event.kind.startsWith("lock."));
}

const assign = (coordinatorId: string, path: string, holderId: string) =>
	locks.assignPathLock({ coordinatorId, path, holderId, actor: agent(coordinatorId) });

function appAs(userId: string) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError((error) => {
		const status = error instanceof AppError ? error.statusCode : 500;
		return new Response(JSON.stringify({ error: error.message }), { status });
	});
	app.route("/projects", projectTeamRoutes);
	return app;
}

async function call(userId: string, path: string, body?: unknown) {
	const response = await appAs(userId).request(`http://localhost${path}`, {
		method: body === undefined ? "GET" : "POST",
		...(body === undefined
			? {}
			: { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
	});
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(() => {
	seed();
	notices.length = 0;
	locks.setPathLockNoticeForTests(async ({ narratorId, text }) => {
		notices.push({ narratorId, text });
	});
});

afterEach(() => {
	for (const table of [
		"team_path_locks",
		"team_work_events",
		"team_work_items",
		"project_teams",
		"acl_grants",
	])
		sqlite.run(`DELETE FROM ${table}`);
	sqlite.run("DELETE FROM narrators WHERE id LIKE 'l-%'");
	sqlite.run("DELETE FROM projects WHERE id = ?", [PROJECT]);
	sqlite.run("DELETE FROM users WHERE id LIKE 'l-%'");
});

describe("the coordinator's lock actions", () => {
	test("assign, transfer, release, status", async () => {
		// A path under a glob names the glob.
		const first = await assign(LEAD_A, "drizzle/0001.sql", W1);
		expect(first).toEqual({ pattern: "drizzle/**", holder: W1, previous: null, changed: true });
		expect(rows()).toEqual([{ pattern: "drizzle/**", holder: W1 }]);
		// Assigning it again to the same holder changes nothing.
		expect((await assign(LEAD_A, "drizzle/**", W1)).changed).toBe(false);
		// Transfer: the same path to another member of the team.
		const moved = await assign(LEAD_A, "drizzle/**", W2);
		expect(moved).toMatchObject({ holder: W2, previous: W1, changed: true });
		// The coordinator itself may hold one too.
		await assign(LEAD_A, "server/db/schema.ts", LEAD_A);
		const status = await locks.pathLockStatusFor(LEAD_A);
		expect(status).toEqual([
			{
				pattern: "drizzle/**",
				holder: { team: "mine", self: false, id: W2, label: expect.any(String) },
			},
			{
				pattern: "server/db/schema.ts",
				holder: { team: "mine", self: true, id: LEAD_A, label: "Lead A" },
			},
		]);
		const released = await locks.releasePathLock({
			coordinatorId: LEAD_A,
			path: "drizzle/**",
			actor: agent(LEAD_A),
		});
		expect(released).toMatchObject({ previous: W2, changed: true });
		expect(rows()).toEqual([{ pattern: "server/db/schema.ts", holder: LEAD_A }]);
		expect((await locks.pathLockStatusFor(LEAD_A))[0]).toEqual({
			pattern: "drizzle/**",
			holder: null,
		});
		expect(lockEvents(LEAD_A).map((event) => [event.kind, event.detail?.reason ?? null])).toEqual([
			["lock.assigned", null],
			["lock.assigned", null],
			["lock.assigned", null],
			["lock.released", "released"],
		]);
	});

	test("agents never create a lock: an unlisted path is refused", async () => {
		await expect(assign(LEAD_A, "src/index.ts", W1)).rejects.toMatchObject({
			code: "TEAM_PATH_LOCK_UNKNOWN_PATH",
		});
		sqlite.run("UPDATE projects SET chapter_settings = NULL WHERE id = ?", [PROJECT]);
		await expect(assign(LEAD_A, "drizzle/**", W1)).rejects.toMatchObject({
			code: "TEAM_NO_EXCLUSIVE_PATHS",
		});
		expect(rows()).toEqual([]);
	});

	test("another team's lock is refused with 409 and never taken over", async () => {
		await assign(LEAD_A, "drizzle/**", W1);
		for (const attempt of [
			() => assign(LEAD_B, "drizzle/**", WB),
			() =>
				locks.releasePathLock({ coordinatorId: LEAD_B, path: "drizzle/**", actor: agent(LEAD_B) }),
		])
			await expect(attempt()).rejects.toMatchObject({
				code: "TEAM_PATH_LOCK_HELD",
				statusCode: 409,
			});
		expect(rows()).toEqual([{ pattern: "drizzle/**", holder: W1 }]);
		// Lead B reads that Lead A holds it (Lead A is visible to the project).
		expect((await locks.pathLockStatusFor(LEAD_B))[0]).toEqual({
			pattern: "drizzle/**",
			holder: { team: "other", name: "Lead A" },
		});
	});

	test("a holder must be a running member of the coordinator's team", async () => {
		await expect(assign(LEAD_A, "drizzle/**", WB)).rejects.toMatchObject({
			code: "TEAM_PATH_LOCK_NOT_MEMBER",
		});
		await expect(assign(LEAD_A, "drizzle/**", "l-nobody")).rejects.toMatchObject({
			code: "TEAM_PATH_LOCK_NOT_MEMBER",
		});
		sqlite.run("UPDATE narrators SET status = 'archived' WHERE id = ?", [W1]);
		await expect(assign(LEAD_A, "drizzle/**", W1)).rejects.toMatchObject({
			code: "TEAM_PATH_LOCK_NOT_MEMBER",
		});
		// Only a coordinator assigns.
		await expect(assign(W2, "drizzle/**", W2)).rejects.toMatchObject({
			code: "TEAM_COORDINATOR_REQUIRED",
		});
		expect(rows()).toEqual([]);
	});
});

describe("automatic release", () => {
	test("the holder archived or deleted", async () => {
		await assign(LEAD_A, "drizzle/**", W1);
		await assign(LEAD_A, "server/db/schema.ts", W2);
		sqlite.run("UPDATE narrators SET status = 'archived' WHERE id = ?", [W1]);
		expect(locks.releasePathLocksOfArchivedNarrator(W1)).toBe(1);
		expect(rows()).toEqual([{ pattern: "server/db/schema.ts", holder: W2 }]);
		expect(lockEvents(LEAD_A).at(-1)).toMatchObject({
			kind: "lock.released",
			detail: { pattern: "drizzle/**", holder: W1, reason: "holder_archived" },
		});
		sqlite.run("DELETE FROM narrators WHERE id = ?", [W2]);
		expect(rows()).toEqual([]);
	});

	test("the holder's work item cancelled or merged, unless it still works on another", async () => {
		const cancelled = item(LEAD_A, W1);
		const other = item(LEAD_A, W1);
		await assign(LEAD_A, "drizzle/**", W1);
		items.cancelWorkItem({ coordinatorId: LEAD_A, itemId: cancelled, actor: agent(LEAD_A) });
		// W1 still works on `other`: it keeps the lock.
		expect(rows()).toEqual([{ pattern: "drizzle/**", holder: W1 }]);
		sqlite.run("UPDATE team_work_items SET state = 'ready', head_sha = ? WHERE id = ?", [
			"a".repeat(40),
			other,
		]);
		const row = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, other)).get();
		expect(
			items.markMergedByAncestry({
				itemId: other,
				head: "a".repeat(40),
				base: "b".repeat(40),
				expectedHeadSha: "a".repeat(40),
				expectedUpdatedAt: row?.updatedAt ?? "",
			}),
		).toBe(true);
		expect(rows()).toEqual([]);
		expect(lockEvents(LEAD_A).at(-1)).toMatchObject({
			kind: "lock.released",
			detail: { holder: W1, reason: "work_finished" },
		});
	});

	test("the team archived (listener and backstop) or disbanded", async () => {
		await assign(LEAD_A, "drizzle/**", W1);
		await assign(LEAD_B, "server/db/schema.ts", WB);
		// The coordinator archived: every lock of its team goes.
		sqlite.run("UPDATE narrators SET status = 'archived' WHERE id = ?", [LEAD_A]);
		expect(locks.releasePathLocksOfArchivedNarrator(LEAD_A)).toBe(1);
		expect(rows()).toEqual([{ pattern: "server/db/schema.ts", holder: WB }]);
		// A team row archived with no event seen: the sweep's backstop.
		await assign(LEAD_B, "drizzle/**", WB);
		sqlite.run("UPDATE project_teams SET status = 'archived' WHERE narrator_id = ?", [LEAD_B]);
		expect(locks.releaseStalePathLocks()).toBe(2);
		expect(rows()).toEqual([]);
		expect(lockEvents(LEAD_B).at(-1)).toMatchObject({ detail: { reason: "team_archived" } });
		// Disbanded: the team's row goes, and its locks with it.
		sqlite.run("UPDATE project_teams SET status = 'active' WHERE narrator_id = ?", [LEAD_B]);
		await assign(LEAD_B, "drizzle/**", WB);
		sqlite.run("DELETE FROM project_teams WHERE narrator_id = ?", [LEAD_B]);
		expect(rows()).toEqual([]);
	});

	test("an archived team cannot assign", async () => {
		sqlite.run("UPDATE project_teams SET status = 'archived' WHERE narrator_id = ?", [LEAD_A]);
		await expect(assign(LEAD_A, "drizzle/**", W1)).rejects.toMatchObject({
			code: "TEAM_ARCHIVED",
		});
	});
});

describe("people: reading and force-releasing", () => {
	test("project readers see holders; only a project manager releases, and the holder is told", async () => {
		await assign(LEAD_A, "drizzle/**", W1);
		const read = await call(READER, `/projects/${PROJECT}/path-locks`);
		expect(read.status).toBe(200);
		expect(read.body).toEqual({
			paths: [
				{
					pattern: "drizzle/**",
					holder: {
						access: expect.any(String),
						teamId: LEAD_A,
						teamName: "Lead A",
						id: W1,
						label: expect.any(String),
						assignedAt: expect.any(String),
					},
				},
				{ pattern: "server/db/schema.ts", holder: null },
			],
			canRelease: false,
		});
		const denied = await call(READER, `/projects/${PROJECT}/path-locks/release`, {
			pattern: "drizzle/**",
		});
		// A reader without manage access: refused like the other manage-only routes.
		expect([403, 404]).toContain(denied.status);
		expect(rows()).toHaveLength(1);
		// The validator refuses a body without a pattern.
		expect((await call(MANAGER, `/projects/${PROJECT}/path-locks/release`, {})).status).toBe(400);
		expect((await call(MANAGER, `/projects/${PROJECT}/path-locks`)).body.canRelease).toBe(true);
		const released = await call(MANAGER, `/projects/${PROJECT}/path-locks/release`, {
			pattern: "drizzle/**",
			reason: "B goes first",
		});
		expect(released).toEqual({ status: 200, body: { released: true, pattern: "drizzle/**" } });
		expect(rows()).toEqual([]);
		expect(lockEvents(LEAD_A).at(-1)).toMatchObject({
			kind: "lock.released",
			detail: { pattern: "drizzle/**", holder: W1, reason: "forced", note: "B goes first" },
		});
		expect(notices).toEqual([
			{ narratorId: W1, text: expect.stringContaining("A person released your lock") },
		]);
		// An unlisted pattern is 404; a listed one nobody holds is a no-op.
		expect(
			(await call(MANAGER, `/projects/${PROJECT}/path-locks/release`, { pattern: "x/**" })).status,
		).toBe(404);
		expect(
			(
				await call(MANAGER, `/projects/${PROJECT}/path-locks/release`, {
					pattern: "server/db/schema.ts",
				})
			).body,
		).toEqual({ released: false, pattern: "server/db/schema.ts" });
	});
});

describe("after the fact: a branch changed a locked path", () => {
	test("the worker and the holder are told once; nobody else", async () => {
		await assign(LEAD_A, "drizzle/**", W1);
		const violator = item(LEAD_A, W2, {
			changedPathsJson: ["drizzle/0002.sql", "server/db/schema.ts", "README.md"],
		});
		// Held by W1 (drizzle/**) and by nobody (schema.ts): two violations.
		expect(await locks.checkPathLockViolations(violator)).toBe(2);
		expect(notices.map((notice) => notice.narratorId).sort()).toEqual([W1, W2, W2].sort());
		expect(notices.some((notice) => notice.narratorId === LEAD_A)).toBe(false);
		const toHolder = notices.find((notice) => notice.narratorId === W1)?.text ?? "";
		expect(toHolder).toContain("drizzle/0002.sql");
		expect(toHolder).toContain(`(${W2})`);
		expect(
			notices.find((n) => n.narratorId === W2 && n.text.includes("nobody holds"))?.text,
		).toContain("server/db/schema.ts");
		const events = db
			.select({ kind: teamWorkEvents.kind })
			.from(teamWorkEvents)
			.where(eq(teamWorkEvents.workItemId, violator))
			.all();
		expect(events.filter((event) => event.kind === "lock.violation")).toHaveLength(2);
		// Told once: the same paths again say nothing.
		notices.length = 0;
		expect(await locks.checkPathLockViolations(violator)).toBe(0);
		expect(notices).toEqual([]);
		// The holder's own branch is no violation.
		const own = item(LEAD_A, W1, { changedPathsJson: ["drizzle/0003.sql"] });
		expect(await locks.checkPathLockViolations(own)).toBe(0);
	});

	test("a worker is judged as itself; only paths new since the last set count", async () => {
		// The coordinator holds it: its worker's branch is still a violation (told to both).
		await assign(LEAD_A, "drizzle/**", LEAD_A);
		const mine = item(LEAD_A, W1, { changedPathsJson: ["drizzle/1.sql"] });
		expect(await locks.checkPathLockViolations(mine)).toBe(1);
		expect(notices.map((notice) => notice.narratorId).sort()).toEqual([LEAD_A, W1].sort());
		// The worker holds it: its own branch is none.
		notices.length = 0;
		await assign(LEAD_A, "drizzle/**", W1);
		const own = item(LEAD_A, W1, { changedPathsJson: ["drizzle/2.sql"] });
		expect(await locks.checkPathLockViolations(own)).toBe(0);
		// The lock moves to W2: W1's change made while it held the lock is not new.
		await assign(LEAD_A, "drizzle/**", W2);
		db.update(teamWorkItems)
			.set({ changedPathsJson: ["drizzle/2.sql", "README.md"] })
			.where(eq(teamWorkItems.id, own))
			.run();
		expect(await locks.checkPathLockViolations(own, ["drizzle/2.sql"])).toBe(0);
		expect(notices).toEqual([]);
		// A path new in this set is.
		db.update(teamWorkItems)
			.set({ changedPathsJson: ["drizzle/2.sql", "drizzle/3.sql", "README.md"] })
			.where(eq(teamWorkItems.id, own))
			.run();
		expect(await locks.checkPathLockViolations(own, ["drizzle/2.sql", "README.md"])).toBe(1);
		expect(notices.map((notice) => notice.narratorId).sort()).toEqual([W1, W2].sort());
		expect(notices.every((notice) => !notice.text.includes("drizzle/2.sql"))).toBe(true);
	});

	test("a holder of another team is told without the item's title", async () => {
		await assign(LEAD_B, "drizzle/**", WB);
		const violator = item(LEAD_A, W1, { changedPathsJson: ["drizzle/9.sql"] });
		expect(await locks.checkPathLockViolations(violator)).toBe(1);
		const toHolder = notices.find((notice) => notice.narratorId === WB)?.text ?? "";
		expect(toHolder).toContain(`an agent of team "Lead A"`);
		expect(toHolder).not.toContain("work item");
		// The item's team records that another team holds it, never that team's holder.
		const recorded = db
			.select({ detail: teamWorkEvents.detailJson })
			.from(teamWorkEvents)
			.where(eq(teamWorkEvents.workItemId, violator))
			.all()
			.map((row) => row.detail as Record<string, unknown>);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({ holder: null, heldBy: "another_team" });
		expect(JSON.stringify(recorded)).not.toContain(WB);
		expect(notices.map((notice) => notice.narratorId).sort()).toEqual([W1, WB].sort());
	});
});
