/**
 * Where a team's new work items start (P3b): from the commit their base names now — the team's
 * base or the item's own, a local branch or `origin/<b>` — never fetched; what `work.sync` brings
 * in; and how items started from origin (by the old `remote` work start, or on an `origin/<b>`
 * base) are compared and landed. Old `workStart` settings are accepted and dropped.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db, sqlite } from "../../../db";
import { narratorWorktreeResources, teamWorkEvents, teamWorkItems } from "../../../db/schema";
import { generateId } from "../../../lib/id";
import { safeSpawn } from "../../../lib/spawn";
import { teamSettingsPatchSchema, teamSettingsSchema } from "../../../lib/validators/project-teams";
import { teamProjectSettingsSchema, updateProjectSchema } from "../../../lib/validators/projects";
import { resetOverlapStateForTests, runChangedPathsPass } from "../team-overlap";
import { getTeam, updateTeam } from "../team-service";
import { compareRefFor, itemStartedFrom } from "../team-work-start";
import { readWorkItemDetail, readWorkStats, resetWorkStatCacheForTests } from "../team-work-view";
import { setUnblockDeliveryForTests } from "../work-item-dependencies";
import {
	attachWorker,
	createWorkItem,
	markMergedByAncestry,
	markReady,
	reportMerged,
	setWorkItemPortsForTests,
	syncWorkItem,
	worktreePathOf,
} from "../work-items";

describe("removed work start settings", () => {
	test("an old client's workStart (and mergeNeedsPerson) is accepted and dropped", () => {
		for (const schema of [teamSettingsSchema, teamSettingsPatchSchema]) {
			expect(schema.parse({ workStart: "remote", mergeNeedsPerson: true })).toEqual({});
			expect(schema.parse({ workStart: "anything" })).toEqual({});
			// Unknown keys are still refused.
			expect(schema.safeParse({ workstart: "local" }).success).toBe(false);
		}
		expect(teamSettingsPatchSchema.parse({ workStart: null })).toEqual({});
		// The project's old default is accepted too (the route drops it).
		expect(teamProjectSettingsSchema.safeParse({ workStart: "local" }).success).toBe(true);
		// The project's default branch follows the rules of a team's base branch.
		for (const [name, ok] of [
			["main", true],
			["release/2026", true],
			["-upload-pack=evil", false],
			["topic.lock", false],
			["trailing/", false],
		] as const)
			expect({ name, ok: updateProjectSchema.safeParse({ defaultBranch: name }).success }).toEqual({
				name,
				ok,
			});
	});
});

// ── Work items start from their base ────────────────────────────────────────

const LEAD = "ws-lead";
const PROJECT = "ws-project";
const USER = "ws-user";
const NOW = "2026-11-25T00:00:00.000Z";
const principal = { userId: USER, isAdmin: false };
const agent = { kind: "agent" as const, id: LEAD };

let temporary: string;
let repo: string;
let origin: string;
let upstream: string;
const savedGlobal = process.env.GIT_CONFIG_GLOBAL;

async function git(args: string[], cwd = repo) {
	const result = await safeSpawn({
		cmd: ["git", "-C", cwd, ...args],
		env: { ...process.env },
		timeout: 20_000,
		maxOutputBytes: 1024 * 1024,
	});
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

async function commitFile(cwd: string, file: string, text: string, message: string) {
	await writeFile(join(cwd, file), text);
	await git(["add", "--", file], cwd);
	await git(["commit", "-qm", message], cwd);
	return git(["rev-parse", "HEAD"], cwd);
}

function setTeamSettings(settings: Record<string, unknown>) {
	sqlite.run("UPDATE project_teams SET settings_json = ? WHERE narrator_id = ?", [
		JSON.stringify(settings),
		LEAD,
	]);
}

const create = (title: string, dependsOn?: string[], base?: string) =>
	createWorkItem({
		coordinatorId: LEAD,
		title,
		...(dependsOn ? { dependsOn } : {}),
		...(base ? { base } : {}),
		actor: agent,
		principal,
		signal: new AbortController().signal,
	});

/**
 * An item as the old `remote` work start made it on the team's base `main`: its branch from
 * origin's main (fetched), its base `main`, and `startFrom: origin/main` recorded. Made by
 * fetching and starting from the team's base `origin/main`, then putting the team and the item
 * back on `main`.
 */
async function createStartedFromOrigin(title: string) {
	await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
	sqlite.run("UPDATE project_teams SET base_branch = 'origin/main' WHERE narrator_id = ?", [LEAD]);
	try {
		const item = await create(title);
		sqlite.run("UPDATE team_work_items SET base_ref = 'main' WHERE id = ?", [item.id]);
		return { ...item, baseRef: "main" };
	} finally {
		sqlite.run("UPDATE project_teams SET base_branch = 'main' WHERE narrator_id = ?", [LEAD]);
	}
}

function createdDetail(itemId: string) {
	return db
		.select({ detail: teamWorkEvents.detailJson })
		.from(teamWorkEvents)
		.where(eq(teamWorkEvents.workItemId, itemId))
		.all()
		.map((row) => row.detail)
		.find((detail) => detail && "startFrom" in detail);
}

describe("where work starts", () => {
	beforeAll(async () => {
		temporary = await realpath(await mkdtemp(join(tmpdir(), "nf-team-start-")));
		const config = join(temporary, "gitconfig");
		await writeFile(
			config,
			"[user]\n\tname = T\n\temail = t@e.test\n[commit]\n\tgpgsign = false\n",
		);
		process.env.GIT_CONFIG_GLOBAL = config;
	});

	afterAll(async () => {
		setWorkItemPortsForTests(null);
		if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
		await rm(temporary, { recursive: true, force: true });
	});

	// The repository, its origin and the upstream commit are the same for every case: build them
	// once and copy them, instead of running a dozen external commands per case.
	let template: string;
	beforeAll(async () => {
		template = join(temporary, "template");
		const tRepo = join(template, "repo");
		const tOrigin = join(template, "origin.git");
		await mkdir(tRepo, { recursive: true });
		await git(["init", "-q", "-b", "main"], tRepo);
		await writeFile(join(tRepo, ".gitignore"), ".worktrees/\n");
		await git(["add", ".gitignore"], tRepo);
		await commitFile(tRepo, "a.txt", "a\n", "initial");
		await mkdir(join(tRepo, ".worktrees"));
		await git(["init", "-q", "--bare", "-b", "main", tOrigin], template);
		await git(["remote", "add", "origin", tOrigin], tRepo);
		await git(["push", "-q", "origin", "main"], tRepo);
		// Someone else pushed to origin: origin/main is ahead of the local main.
		const other = join(template, "other");
		await git(["clone", "-q", tOrigin, other], template);
		upstream = await commitFile(other, "b.txt", "b\n", "upstream work");
		await git(["push", "-q", "origin", "main"], other);
		await rm(other, { recursive: true, force: true });
	});

	beforeEach(async () => {
		const root = await mkdtemp(join(temporary, "case-"));
		repo = join(root, "repo");
		origin = join(root, "origin.git");
		for (const name of ["repo", "origin.git"]) {
			const copied = await safeSpawn({
				cmd: ["cp", "-a", join(template, name), join(root, name)],
				timeout: 20_000,
				maxOutputBytes: 64 * 1024,
			});
			if (copied.exitCode !== 0) throw new Error(`cp ${name}: ${copied.stderr}`);
		}
		await git(["remote", "set-url", "origin", origin]);
		sqlite.run(
			"INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, 'u', 'x', 'user', ?)",
			[USER, NOW],
		);
		sqlite.run(
			"INSERT INTO projects (id, name, git_path, created_at, updated_at) VALUES (?, 'p', ?, ?, ?)",
			[PROJECT, repo, NOW, NOW],
		);
		sqlite.run(
			`INSERT INTO narrators (id, type, title, traits, cwd, created_at, updated_at)
			VALUES (?, 'primary', 'Lead', '["team"]', ?, ?, ?)`,
			[LEAD, repo, NOW, NOW],
		);
		sqlite.run(
			`INSERT INTO project_teams (narrator_id, project_id, base_branch, created_at, updated_at)
			VALUES (?, ?, 'main', ?, ?)`,
			[LEAD, PROJECT, NOW, NOW],
		);
		setWorkItemPortsForTests({
			async createWorktree({ requestId, branchName, baseRef }) {
				const path = join(repo, ".worktrees", requestId);
				await git(["worktree", "add", "-q", "-b", branchName, "--", path, baseRef]);
				db.insert(narratorWorktreeResources)
					.values({
						id: generateId(),
						ownerNarratorId: LEAD,
						deviceId: "local",
						repositoryKey: "repository",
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
	});

	afterEach(() => {
		for (const table of [
			"team_work_events",
			"team_work_items",
			"project_teams",
			"narrator_worktree_resources",
		])
			sqlite.run(`DELETE FROM ${table}`);
		sqlite.run("DELETE FROM narrators WHERE id LIKE 'ws-%'");
		sqlite.run("DELETE FROM projects WHERE id = ?", [PROJECT]);
		sqlite.run("DELETE FROM users WHERE id = ?", [USER]);
	});

	test("new work starts from the local base as it is, never fetching, and echoes its start", async () => {
		const local = await git(["rev-parse", "main"]);
		const tracking = await git(["rev-parse", "refs/remotes/origin/main"]);
		const item = await create("From local");
		const path = worktreePathOf(item) ?? "";
		expect(await git(["rev-parse", "HEAD"], path)).toBe(local);
		expect(item.baseRef).toBe("main");
		expect(item.start).toMatchObject({ from: "main", commit: local });
		const time = Number(await git(["show", "-s", "--format=%ct", local]));
		expect(item.start.committedAt).toBe(new Date(time * 1000).toISOString());
		expect(createdDetail(item.id)).toMatchObject({
			startFrom: "main",
			startCommit: local,
			baseRef: "main",
		});
		// Nothing fetched: origin is ahead, but neither main nor origin's tracking ref moved.
		expect(await git(["rev-parse", "main"])).toBe(local);
		expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(tracking);
		expect(tracking).not.toBe(upstream);
		expect(await git(["status", "--porcelain"])).toBe("");
		// No upstream tracking set on the item's branch.
		await expect(git(["config", `branch.${item.branchName}.merge`])).rejects.toThrow();
		// A stored work start from before P3b changes nothing.
		setTeamSettings({ workStart: "remote" });
		const old = await create("Old setting");
		expect(await git(["rev-parse", "HEAD"], worktreePathOf(old) ?? "")).toBe(local);
		expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(tracking);
	});

	test("an origin/<b> base starts from the local refs/remotes/origin/<b> commit, never fetching", async () => {
		const tracking = await git(["rev-parse", "refs/remotes/origin/main"]);
		// The item's own base.
		const own = await create("Own origin base", undefined, "origin/main");
		expect(await git(["rev-parse", "HEAD"], worktreePathOf(own) ?? "")).toBe(tracking);
		expect(own).toMatchObject({ baseRef: "origin/main", start: { from: "origin/main" } });
		expect(own.start.commit).toBe(tracking);
		// The team's base.
		sqlite.run("UPDATE project_teams SET base_branch = 'origin/main' WHERE narrator_id = ?", [
			LEAD,
		]);
		const onTeam = await create("Team origin base");
		expect(await git(["rev-parse", "HEAD"], worktreePathOf(onTeam) ?? "")).toBe(tracking);
		expect(createdDetail(onTeam.id)).toMatchObject({ startFrom: "origin/main" });
		// Neither fetched origin's newer main.
		expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(tracking);
		expect(tracking).not.toBe(upstream);
		// Once fetched (the coordinator's job), new work starts from it.
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		const fetched = await create("After a fetch");
		expect(await git(["rev-parse", "HEAD"], worktreePathOf(fetched) ?? "")).toBe(upstream);
		// Without the tracking ref nothing starts: fetch first.
		await git(["update-ref", "-d", "refs/remotes/origin/main"]);
		await expect(create("Nothing to start from")).rejects.toMatchObject({
			code: "TEAM_BASE_BRANCH_UNRESOLVED",
		});
	});

	test("a start from a local base behind origin's branch says so; equal, diverged or origin's: no hint", async () => {
		// The local main and origin's tracking ref name the same commit: nothing to say.
		expect(await git(["rev-parse", "main"])).toBe(
			await git(["rev-parse", "refs/remotes/origin/main"]),
		);
		const equal = await create("Equal");
		expect(equal.start.originAhead).toBeUndefined();
		// After a fetch origin's main is ahead; the local main (the base) did not move.
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		const local = await git(["rev-parse", "main"]);
		const behind = await create("Behind");
		expect(behind.start).toMatchObject({ from: "main", commit: local });
		const time = Number(await git(["show", "-s", "--format=%ct", upstream]));
		expect(behind.start.originAhead).toEqual({
			ref: "origin/main",
			commit: upstream,
			committedAt: new Date(time * 1000).toISOString(),
		});
		// The team's base given again gets the same hint; an origin/<b> base never does.
		expect((await create("Own local", undefined, "main")).start.originAhead).toMatchObject({
			ref: "origin/main",
			commit: upstream,
		});
		const own = await create("Own origin", undefined, "origin/main");
		expect(own.start.originAhead).toBeUndefined();
		// Diverged (a local-only commit): the local base is not behind, so no hint.
		await commitFile(repo, "local.txt", "l\n", "local only");
		expect((await create("Diverged")).start.originAhead).toBeUndefined();
		// Without origin's branch there is nothing to compare with, and the start still works.
		await git(["update-ref", "-d", "refs/remotes/origin/main"]);
		expect((await create("No origin")).start.originAhead).toBeUndefined();
	});

	test("new work never starts from a base whose files a replacement ref rewrites (Devin 4)", async () => {
		const local = await git(["rev-parse", "main"]);
		const blob = await git(["rev-parse", "main:a.txt"]);
		const fake = join(repo, ".git", "fake-blob");
		await writeFile(fake, "fake\n");
		await git(["replace", blob, await git(["hash-object", "-w", "--", fake])]);
		const before = await git(["worktree", "list", "--porcelain"]);
		await expect(create("On replaced files")).rejects.toMatchObject({
			code: "TEAM_GIT_REPLACED_HISTORY",
		});
		// Nothing was made: no worktree, no item.
		expect(await git(["worktree", "list", "--porcelain"])).toBe(before);
		expect(db.select().from(teamWorkItems).all()).toHaveLength(0);
		// Without the replacement it starts as usual.
		await git(["replace", "-d", blob]);
		const item = await create("On real files");
		expect(await git(["rev-parse", "HEAD"], worktreePathOf(item) ?? "")).toBe(local);
	});

	test("an item started from origin counts only its own commits, and lands when origin has it (review 5)", async () => {
		const local = await git(["rev-parse", "main"]);
		const item = await createStartedFromOrigin("Own commits only");
		const path = worktreePathOf(item) ?? "";
		expect(itemStartedFrom(item.id)).toBe("origin/main");
		const own = await commitFile(path, "own.txt", "own\n", "the item's own work");
		const resolve = (ref: string) =>
			git(["rev-parse", "--verify", "--quiet", ref]).catch(() => null);
		expect(await compareRefFor(item.id, "main", resolve)).toBe("refs/remotes/origin/main");
		// The local main is still behind origin: it must not count b.txt as the item's.
		expect(await git(["rev-parse", "main"])).toBe(local);
		resetWorkStatCacheForTests();
		const stats = await readWorkStats(LEAD, { userId: USER, isAdmin: true }, PROJECT, [item.id]);
		expect(stats.stats[item.id]).toMatchObject({ files: 1, added: 1, removed: 0 });
		resetOverlapStateForTests();
		await runChangedPathsPass({ sweep: true });
		const stored = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get();
		expect(stored?.changedPathsJson).toEqual(["own.txt"]);
		// Ready, then merged on origin (and fetched): ancestry finds it there, local main behind.
		sqlite.run("UPDATE team_work_items SET state = 'ready', head_sha = ? WHERE id = ?", [
			own,
			item.id,
		]);
		db.insert(teamWorkEvents)
			.values({
				id: generateId(),
				teamId: LEAD,
				workItemId: item.id,
				kind: "work.ready",
				actorKind: "agent",
				actorId: LEAD,
				detailJson: { head: own, changedPathCount: 1 },
				createdAt: new Date().toISOString(),
			})
			.run();
		await git(["push", "-q", "origin", `${own}:refs/heads/main`]);
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		resetOverlapStateForTests();
		await runChangedPathsPass({ sweep: true });
		const merged = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, item.id)).get();
		expect(merged?.state).toBe("merged");
		expect(await git(["rev-parse", "main"])).toBe(local);
		// An item started from the local base is compared with it.
		const localItem = await create("Local start");
		expect(await compareRefFor(localItem.id, "main", resolve)).toBe("main");
	});

	test("old work start settings stored before P3b are left out of reads and dropped on the next settings write", async () => {
		const admin = { userId: USER, isAdmin: true };
		setTeamSettings({
			coordinatorLimits: { editLines: 5 },
			mergeNeedsPerson: true,
			workStart: "remote",
		});
		expect((await getTeam(LEAD, admin)).settings).toEqual({});
		// A brief-only change leaves stored settings as they are (nothing written there).
		await updateTeam(LEAD, admin, { brief: "Rules." });
		const storedSettings = () =>
			JSON.parse(
				sqlite
					.query<{ settings: string }, [string]>(
						"SELECT settings_json AS settings FROM project_teams WHERE narrator_id = ?",
					)
					.get(LEAD)?.settings ?? "{}",
			);
		expect(storedSettings()).toMatchObject({ workStart: "remote" });
		const settingsEvents = () =>
			db
				.select({ kind: teamWorkEvents.kind, detail: teamWorkEvents.detailJson })
				.from(teamWorkEvents)
				.where(eq(teamWorkEvents.teamId, LEAD))
				.all()
				.filter((event) => event.kind === "team.settings");
		// Any settings write cleans them out, even one naming a removed key; dropping only them
		// changes no setting anyone reads, so no settings event is recorded.
		const after = await updateTeam(LEAD, admin, { settings: { workStart: "local" } });
		expect(after.settings).toEqual({});
		expect(storedSettings()).toEqual({});
		expect(settingsEvents()).toEqual([]);
		// A base change with them is recorded, as a base change only.
		setTeamSettings({ workStart: "remote" });
		await updateTeam(LEAD, admin, { baseBranch: "origin/main", settings: { workStart: "local" } });
		expect(storedSettings()).toEqual({});
		expect(settingsEvents().map((event) => event.detail)).toEqual([{ baseBranch: "origin/main" }]);
	});

	/** Mark an item merged by ancestry at `head` (its head recorded at ready). */
	async function mergedAt(itemId: string, head: string) {
		sqlite.run("UPDATE team_work_items SET state = 'ready', head_sha = ? WHERE id = ?", [
			head,
			itemId,
		]);
		const row = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, itemId)).get();
		expect(
			markMergedByAncestry({
				itemId,
				head,
				base: head,
				expectedHeadSha: head,
				expectedUpdatedAt: row?.updatedAt ?? "",
			}),
		).toBe(true);
		// The reminder is recorded right after the merge transaction, then delivered.
		await Bun.sleep(300);
	}
	const unblocks = (itemId: string) =>
		db
			.select({ kind: teamWorkEvents.kind })
			.from(teamWorkEvents)
			.where(eq(teamWorkEvents.workItemId, itemId))
			.all()
			.filter((event) => event.kind === "work.unblocked").length;

	beforeEach(() => setUnblockDeliveryForTests(async () => true));
	afterEach(() => setUnblockDeliveryForTests(null));

	test("Q2: a merge reminds its dependents wherever it landed, with no git re-check", async () => {
		// The dependency landed in the local main only.
		const schema = await create("Schema");
		const api = await create("API", [schema.id]);
		const head = await commitFile(worktreePathOf(schema) ?? "", "schema.txt", "s\n", "schema");
		await git(["merge", "-q", "--ff-only", head]);
		await mergedAt(schema.id, head);
		expect(unblocks(api.id)).toBe(1);
	});

	test("a dependency squash-merged by an agent (work.merged with the squash commit) reminds once", async () => {
		const schema = await create("Schema");
		const api = await create("API", [schema.id]);
		await commitFile(worktreePathOf(schema) ?? "", "schema.txt", "s\n", "schema");
		// Squashed into the local main: the branch tip itself is never inside it.
		await git(["merge", "-q", "--squash", schema.branchName ?? ""]);
		await git(["commit", "-qm", "Schema (squashed)"]);
		const squash = await git(["rev-parse", "HEAD"]);
		const merged = await reportMerged({
			coordinatorId: LEAD,
			itemId: schema.id,
			commit: squash.slice(0, 12),
			actor: agent,
		});
		expect(merged).toMatchObject({ commit: squash, baseRef: "refs/heads/main" });
		expect(merged.item.headSha).not.toBe(squash);
		await Bun.sleep(300);
		expect(unblocks(api.id)).toBe(1);
	});

	/** The files the drawer lists for an item, read afresh. */
	async function drawerFiles(itemId: string) {
		resetWorkStatCacheForTests();
		const detail = await readWorkItemDetail(LEAD, { userId: USER, isAdmin: true }, PROJECT, itemId);
		return detail.files.map((file) => file.path);
	}
	function withWorker(itemId: string) {
		const worker = `ws-w-${itemId}`;
		sqlite.run(
			`INSERT INTO narrators (id, type, title, status, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
			VALUES (?, 'subagent', 'w', 'idle', ?, ?, ?, ?)`,
			[worker, LEAD, LEAD, NOW, NOW],
		);
		attachWorker(LEAD, itemId, worker, agent);
	}

	test("a squash on origin of an item started locally: compared with where it landed, not the stale local base its ready used (Devin)", async () => {
		const item = await create("Feature");
		withWorker(item.id);
		const path = worktreePathOf(item) ?? "";
		await commitFile(path, "feature.txt", "f\n", "feature");
		// The worker takes origin/main (b.txt) in; the local main stays behind.
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		await git(["merge", "-q", "--no-ff", "-m", "take origin in", "origin/main"], path);
		await markReady({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		const local = await git(["rev-parse", "main"]);
		// Its ready snapshot compared with the local main: origin's b.txt counted as its own.
		expect(await drawerFiles(item.id)).toEqual(["b.txt", "feature.txt"]);
		// GitHub squashes it on origin/main.
		await git(["checkout", "-q", "--detach", "refs/remotes/origin/main"]);
		await git(["merge", "-q", "--squash", item.branchName ?? ""]);
		await git(["commit", "-qm", "Feature (#5)"]);
		const squash = await git(["rev-parse", "HEAD"]);
		await git(["push", "-q", "origin", `${squash}:refs/heads/main`]);
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		await git(["checkout", "-q", "main"]);
		expect(await git(["rev-parse", "main"])).toBe(local);
		await reportMerged({
			coordinatorId: LEAD,
			itemId: item.id,
			commit: squash,
			pr: 5,
			actor: agent,
		});
		expect(await drawerFiles(item.id)).toEqual(["feature.txt"]);
	});

	test("an item started from origin merged into a stale local base: never compared before its start (Devin)", async () => {
		const item = await createStartedFromOrigin("From origin");
		withWorker(item.id);
		const path = worktreePathOf(item) ?? "";
		expect(await git(["rev-parse", "HEAD"], path)).toBe(upstream);
		await commitFile(path, "own.txt", "o\n", "own");
		// Merged (no ready) into the local main, still at the commit before origin's b.txt.
		expect(await git(["merge-base", "--is-ancestor", upstream, "main"]).catch(() => "no")).toBe(
			"no",
		);
		await git(["merge", "-q", "--no-ff", "-m", "land", item.branchName ?? ""]);
		await reportMerged({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		const merged = db
			.select({ kind: teamWorkEvents.kind, detail: teamWorkEvents.detailJson })
			.from(teamWorkEvents)
			.where(eq(teamWorkEvents.workItemId, item.id))
			.all()
			.find((row) => row.kind === "work.merged");
		expect(merged?.detail?.mergeBase).toBe(upstream);
		expect(await drawerFiles(item.id)).toEqual(["own.txt"]);
	});

	/** Someone pushes a commit changing `file` onto origin's main; the local main stays. */
	async function upstreamMoves(file: string) {
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		await git(["checkout", "-q", "--detach", "refs/remotes/origin/main"]);
		const moved = await commitFile(repo, file, "upstream\n", `upstream ${file}`);
		await git(["push", "-q", "origin", `${moved}:refs/heads/main`]);
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		await git(["checkout", "-q", "main"]);
		return moved;
	}
	const mergeBaseOf = (itemId: string) =>
		db
			.select({ kind: teamWorkEvents.kind, detail: teamWorkEvents.detailJson })
			.from(teamWorkEvents)
			.where(eq(teamWorkEvents.workItemId, itemId))
			.all()
			.find((row) => row.kind === "work.merged")?.detail?.mergeBase;

	test("started from origin, synced to a newer origin before ready, landed unchanged in the stale local base: the synced base wins (Devin)", async () => {
		const item = await createStartedFromOrigin("Synced");
		withWorker(item.id);
		const path = worktreePathOf(item) ?? "";
		await commitFile(path, "own.txt", "o\n", "own");
		// The worker fetched and merged origin's newer main itself.
		const newer = await upstreamMoves("c.txt");
		await git(["merge", "-q", "--no-ff", "-m", "sync", newer], path);
		await markReady({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(await drawerFiles(item.id)).toEqual(["own.txt"]);
		// The same tip merged into the local main, still before origin's commits.
		await git(["merge", "-q", "--no-ff", "-m", "land", item.branchName ?? ""]);
		await reportMerged({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(mergeBaseOf(item.id)).toBe(newer);
		expect(await drawerFiles(item.id)).toEqual(["own.txt"]);
	});

	test("fast-forwarded onto a newer base before its first commit: the ready snapshot or a merge on origin covers it", async () => {
		const ready = await createStartedFromOrigin("Ready after ff");
		const merged = await createStartedFromOrigin("Merged on origin");
		const newer = await upstreamMoves("c.txt");
		for (const [item, file] of [
			[ready, "ready.txt"],
			[merged, "merged.txt"],
		] as const) {
			withWorker(item.id);
			const path = worktreePathOf(item) ?? "";
			await git(["merge", "-q", "--ff-only", newer], path);
			await commitFile(path, file, "x\n", file);
		}
		// Ready (compared with origin/main, which has the newer base), then fast-forwarded locally.
		await markReady({ coordinatorId: LEAD, itemId: ready.id, actor: agent });
		await git(["merge", "-q", "--ff-only", ready.branchName ?? ""]);
		await reportMerged({ coordinatorId: LEAD, itemId: ready.id, actor: agent });
		expect(mergeBaseOf(ready.id)).toBe(newer);
		expect(await drawerFiles(ready.id)).toEqual(["ready.txt"]);
		// Never ready, merged on origin: the base just before the merge holds the newer base.
		await git(["checkout", "-q", "--detach", "refs/remotes/origin/main"]);
		await git(["merge", "-q", "--no-ff", "-m", "land on origin", merged.branchName ?? ""]);
		await git(["push", "-q", "origin", "HEAD:refs/heads/main"]);
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		await git(["checkout", "-q", "main"]);
		await reportMerged({ coordinatorId: LEAD, itemId: merged.id, actor: agent });
		expect(mergeBaseOf(merged.id)).toBe(newer);
		expect(await drawerFiles(merged.id)).toEqual(["merged.txt"]);
	});

	test("local and origin bases diverged, origin taken in, ready, landed on origin: the landing wins over the ready snapshot (Devin)", async () => {
		// The local main has a commit origin does not; origin has b.txt the local main lacks.
		await commitFile(repo, "local.txt", "l\n", "local only");
		const item = await create("Diverged");
		withWorker(item.id);
		const path = worktreePathOf(item) ?? "";
		await commitFile(path, "own.txt", "o\n", "own");
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		await git(["merge", "-q", "--no-ff", "-m", "take origin in", "refs/remotes/origin/main"], path);
		await markReady({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		// Ready compared with the local main: origin's b.txt counted as the item's.
		expect(await drawerFiles(item.id)).toEqual(["b.txt", "own.txt"]);
		await git(["checkout", "-q", "--detach", "refs/remotes/origin/main"]);
		await git(["merge", "-q", "--no-ff", "-m", "land on origin", item.branchName ?? ""]);
		await git(["push", "-q", "origin", "HEAD:refs/heads/main"]);
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		await git(["checkout", "-q", "main"]);
		await reportMerged({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(mergeBaseOf(item.id)).toBe(upstream);
		// Compared with origin just before the merge: never b.txt. local.txt stays, since this merge
		// is what brought the local main's commit to origin.
		expect(await drawerFiles(item.id)).toEqual(["local.txt", "own.txt"]);
	});

	test("an item started from origin syncs with origin's branch, as it is compared, never with a stale local base", async () => {
		const local = await git(["rev-parse", "main"]);
		const item = await createStartedFromOrigin("Sync from origin");
		const path = worktreePathOf(item) ?? "";
		expect(await git(["rev-parse", "HEAD"], path)).toBe(upstream);
		// Up to date with origin's main as last fetched.
		const first = await syncWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(first).toMatchObject({ outcome: "up_to_date", baseSha: upstream });
		// The local main gets a commit of its own; origin moves on and is fetched.
		await commitFile(repo, "local.txt", "l\n", "local only");
		const newer = await upstreamMoves("c.txt");
		expect(await git(["merge-base", "--is-ancestor", local, "main"])).toBe("");
		const sync = await syncWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(sync).toMatchObject({ outcome: "handed_off", baseSha: newer });
		if (sync.outcome === "handed_off") {
			expect(sync.instruction).toContain(`the base origin/main (commit ${newer})`);
			expect(sync.instruction).toContain(`git merge --no-ff ${newer}`);
		}
		const recorded = db
			.select({ kind: teamWorkEvents.kind, detail: teamWorkEvents.detailJson })
			.from(teamWorkEvents)
			.where(eq(teamWorkEvents.workItemId, item.id))
			.all()
			.filter((row) => row.kind === "work.sync")
			.map((row) => row.detail);
		expect(recorded.at(-1)).toMatchObject({ baseRef: "origin/main", baseSha: newer });
		// Without origin's branch it falls back to the base, as comparisons do.
		await git(["update-ref", "-d", "refs/remotes/origin/main"]);
		const fallback = await syncWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(fallback.baseSha).toBe(await git(["rev-parse", "main"]));
	});

	test("work.sync with a base that no longer names a commit is refused with TEAM_BASE_BRANCH_UNRESOLVED", async () => {
		const onLocal = await create("On local main");
		sqlite.run("UPDATE project_teams SET base_branch = 'origin/main' WHERE narrator_id = ?", [
			LEAD,
		]);
		const onOrigin = await create("On origin main");
		await git(["update-ref", "-d", "refs/remotes/origin/main"]);
		await expect(
			syncWorkItem({ coordinatorId: LEAD, itemId: onOrigin.id, actor: agent }),
		).rejects.toMatchObject({
			code: "TEAM_BASE_BRANCH_UNRESOLVED",
			message: expect.stringContaining('The base "origin/main" does not name a commit'),
		});
		await expect(
			syncWorkItem({ coordinatorId: LEAD, itemId: onOrigin.id, actor: agent }),
		).rejects.toThrow("git fetch origin");
		// The local base renamed away: nothing to sync with either.
		await git(["branch", "-m", "main", "renamed"]);
		await expect(
			syncWorkItem({ coordinatorId: LEAD, itemId: onLocal.id, actor: agent }),
		).rejects.toMatchObject({ code: "TEAM_BASE_BRANCH_UNRESOLVED" });
	});

	test("a team whose base is origin/main: never origin/origin/main, and work.sync brings in its commit now (Devin 9)", async () => {
		sqlite.run("UPDATE project_teams SET base_branch = 'origin/main' WHERE narrator_id = ?", [
			LEAD,
		]);
		const before = await git(["rev-parse", "refs/remotes/origin/main"]);
		const item = await create("From tracking");
		expect(await git(["rev-parse", "HEAD"], worktreePathOf(item) ?? "")).toBe(before);
		expect(createdDetail(item.id)).toMatchObject({ startFrom: "origin/main" });
		await expect(
			git(["rev-parse", "--verify", "refs/remotes/origin/origin/main"]),
		).rejects.toThrow();
		sqlite.run(
			`INSERT INTO narrators (id, type, title, status, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
			VALUES ('ws-tracking-worker', 'subagent', 'w', 'idle', ?, ?, ?, ?)`,
			[LEAD, LEAD, NOW, NOW],
		);
		attachWorker(LEAD, item.id, "ws-tracking-worker", agent);
		// Not fetched: nothing new to bring in.
		const unchanged = await syncWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(unchanged).toMatchObject({ outcome: "up_to_date", baseSha: before });
		// After the coordinator's fetch, the sync names origin/main and its new commit.
		await git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
		const sync = await syncWorkItem({ coordinatorId: LEAD, itemId: item.id, actor: agent });
		expect(sync).toMatchObject({ outcome: "handed_off", baseSha: upstream });
		if (sync.outcome === "handed_off") {
			expect(sync.instruction).toContain(`the base origin/main (commit ${upstream})`);
			expect(sync.instruction).toContain(`git merge --no-ff ${upstream}`);
			expect(sync.instruction).not.toContain("origin/origin");
		}
	});
});
