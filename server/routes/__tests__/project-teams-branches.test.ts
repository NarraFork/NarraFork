/**
 * P3a: `GET /projects/:projectId/teams/branches`, the project repository's branches for a team's
 * base picker. Project write (who can create or upgrade a team): a read-only member is refused, a
 * stranger gets 404. Local branches and origin's only, names and commit times only, one listing
 * per project at a time; git failing or too slow answers 200 `available: false` so the dialog
 * falls back to a text field.
 * The PostgreSQL 503 is in `project-teams-postgres.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { AppError } from "../../lib/errors";
import { initTeamRepo } from "../../services/teams/__tests__/team-repo.fixture";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-team-branches-"));
process.env.NARRAFORK_HOME = testHome;
process.env.NARRAFORK_ALLOW_MULTIPLE = "1";

const { projectTeamRoutes } = await import("../project-teams");
const { db } = await import("../../db");
const { aclGrants, projects, users } = await import("../../db/schema");
const { generateId } = await import("../../lib/id");
const { setTeamBaseBranchesSeamsForTests } = await import(
	"../../services/teams/team-base-branches"
);

const OWNER = "branches-owner";
const READER = "branches-reader";
const WRITER = "branches-writer";
const OUTSIDER = "branches-outsider";

const repo = join(testHome, "repo");
const plain = join(testHome, "plain");
let projectId: string;
let plainProjectId: string;

afterAll(() => {
	setTeamBaseBranchesSeamsForTests({ list: null, timeoutMs: null });
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

function git(...args: string[]) {
	const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 30_000 });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

async function list(userId: string, project = projectId) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError((error) =>
		error instanceof AppError
			? Response.json({ code: error.code }, { status: error.statusCode })
			: Response.json({ error: String(error) }, { status: 500 }),
	);
	app.route("/projects", projectTeamRoutes);
	const response = await app.request(`http://localhost/projects/${project}/teams/branches`);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeAll(async () => {
	initTeamRepo(repo, "trunk");
	git("branch", "feature/picker");
	git("update-ref", "refs/remotes/origin/trunk", "HEAD");
	git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
	git("update-ref", "refs/remotes/upstream/elsewhere", "HEAD");
	git("tag", "v1");
	mkdirSync(plain, { recursive: true });
	const now = new Date().toISOString();
	for (const id of [OWNER, READER, WRITER, OUTSIDER])
		await db.insert(users).values({
			id,
			username: `${id}-${Date.now()}`,
			passwordHash: "x",
			role: "user",
			createdAt: now,
		});
	projectId = generateId();
	plainProjectId = generateId();
	for (const [id, gitPath, defaultBranch] of [
		[projectId, repo, "trunk"],
		[plainProjectId, plain, null],
	] as const) {
		await db.insert(projects).values({
			id,
			name: `project ${id}`,
			gitPath,
			defaultBranch,
			ownerUserId: OWNER,
			visibility: "private",
			createdAt: now,
			updatedAt: now,
		});
		for (const [principalId, capability] of [
			[READER, "read"],
			[WRITER, "write"],
		] as const)
			await db.insert(aclGrants).values({
				id: generateId(),
				scopeType: "project",
				scopeId: id,
				principalType: "user",
				principalId,
				capability,
				createdAt: now,
			});
	}
});

describe("the base picker's branch listing", () => {
	test("a project writer gets the local and origin branch names; a reader is refused", async () => {
		const read = await list(WRITER);
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({
			available: true,
			defaultBranch: "trunk",
			branch: "trunk",
			truncated: false,
		});
		const local = read.body.local as { name: string; committedAt: string | null }[];
		const remote = read.body.remote as { name: string }[];
		expect(local.map((entry) => entry.name).sort()).toEqual(["feature/picker", "trunk"]);
		// origin's branches only: not origin/HEAD, not other remotes; no tags.
		expect(remote.map((entry) => entry.name)).toEqual(["origin/trunk"]);
		expect(local[0]?.committedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
		// Names and times only: no worktree paths, upstreams or commit subjects.
		expect(Object.keys(local[0] ?? {}).sort()).toEqual(["committedAt", "name"]);

		expect((await list(OUTSIDER)).status).toBe(404);
		// A read-only member: not found, as for a team route it cannot write.
		expect((await list(READER)).status).toBe(404);
		expect((await list(OWNER)).status).toBe(200);
	});

	test("git failing or too slow answers available: false, never an error", async () => {
		const notGit = await list(WRITER, plainProjectId);
		expect(notGit).toEqual({
			status: 200,
			body: { defaultBranch: null, available: false, reason: "failed" },
		});
		try {
			setTeamBaseBranchesSeamsForTests({
				list: async () => {
					throw new Error("git exploded");
				},
			});
			expect((await list(WRITER)).body).toEqual({
				defaultBranch: "trunk",
				available: false,
				reason: "failed",
			});
			let release: () => void = () => {};
			setTeamBaseBranchesSeamsForTests({
				list: () =>
					new Promise((_resolve, reject) => {
						release = () => reject(new Error("git timed out"));
					}),
				timeoutMs: 20,
			});
			expect((await list(WRITER)).body).toEqual({
				defaultBranch: "trunk",
				available: false,
				reason: "timeout",
			});
			// A request while the slow listing still runs joins it rather than starting another.
			expect((await list(WRITER)).body).toMatchObject({ reason: "timeout" });
			// git ends at its own timeout; then the listing is over.
			release();
			await new Promise((resolve) => setTimeout(resolve, 10));
		} finally {
			setTeamBaseBranchesSeamsForTests({ list: null, timeoutMs: null });
		}
	});

	test("requests while a listing runs join it: one git listing per project at a time", async () => {
		let calls = 0;
		let waiting = 0;
		const settle = async (count: number) => {
			for (let i = 0; i < 200 && waiting < count; i++)
				await new Promise((resolve) => setTimeout(resolve, 10));
		};
		let finish: () => void = () => {};
		try {
			setTeamBaseBranchesSeamsForTests({
				list: () => {
					calls++;
					waiting++;
					return new Promise((resolve) => {
						finish = () => resolve({ branch: "trunk", local: [], remote: [], truncated: false });
					});
				},
			});
			const first = list(WRITER);
			await settle(1);
			const second = list(OWNER);
			// Both requests wait on the same listing (the second one's access check runs first).
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(calls).toBe(1);
			finish();
			expect((await first).body).toMatchObject({ available: true, branch: "trunk" });
			expect((await second).body).toMatchObject({ available: true, branch: "trunk" });
			// Done: the next request lists again.
			const third = list(WRITER);
			await settle(2);
			expect(calls).toBe(2);
			finish();
			await third;
		} finally {
			setTeamBaseBranchesSeamsForTests({ list: null, timeoutMs: null });
		}
	});
});
