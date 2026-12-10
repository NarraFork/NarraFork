/**
 * P3a: `GET /projects/:projectId/teams/branches`, the project repository's branches for a new
 * team's base picker. Project read is enough (a stranger gets 404); names and commit times only;
 * git failing or too slow answers 200 `available: false` so the dialog falls back to a text field.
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
	mkdirSync(plain, { recursive: true });
	const now = new Date().toISOString();
	for (const id of [OWNER, READER, OUTSIDER])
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
		await db.insert(aclGrants).values({
			id: generateId(),
			scopeType: "project",
			scopeId: id,
			principalType: "user",
			principalId: READER,
			capability: "read",
			createdAt: now,
		});
	}
});

describe("the base picker's branch listing", () => {
	test("a project reader gets the local and remote branch names; a stranger gets 404", async () => {
		const read = await list(READER);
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
		expect(remote.map((entry) => entry.name)).toEqual(["origin/trunk"]);
		// Names and times only: no worktree paths, upstreams or commit subjects.
		expect(Object.keys(local[0] ?? {}).sort()).toEqual(["committedAt", "name"]);

		expect((await list(OUTSIDER)).status).toBe(404);
		expect((await list(OWNER)).status).toBe(200);
	});

	test("git failing or too slow answers available: false, never an error", async () => {
		const notGit = await list(READER, plainProjectId);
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
			expect((await list(READER)).body).toEqual({
				defaultBranch: "trunk",
				available: false,
				reason: "failed",
			});
			setTeamBaseBranchesSeamsForTests({ list: () => new Promise(() => {}), timeoutMs: 20 });
			expect((await list(READER)).body).toEqual({
				defaultBranch: "trunk",
				available: false,
				reason: "timeout",
			});
		} finally {
			setTeamBaseBranchesSeamsForTests({ list: null, timeoutMs: null });
		}
	});
});
