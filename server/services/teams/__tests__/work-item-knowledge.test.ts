/**
 * The knowledge check of `work.ready` (`team-knowledge.ts`), against the migrated test database
 * and real git repositories. Since P2 it is advisory: a branch that changes code a node anchors
 * without updating the node, or adds a source file no node anchors, is still marked ready, with
 * `warnings.knowledge` listing them; a repository without `knowledge/index.md` is not checked; a
 * check that cannot run gives neither a warning nor a refusal; and readiness is checked and
 * recorded at one pinned head commit.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { and, eq } from "drizzle-orm";
import { db, sqlite } from "../../../db";
import { narratorWorktreeResources, teamWorkEvents, teamWorkItems } from "../../../db/schema";
import { teamTool } from "../../../lib/agent/tools/team";
import type { ToolContext } from "../../../lib/agent/types";
import { AppError } from "../../../lib/errors";
import { generateId } from "../../../lib/id";
import { safeSpawn } from "../../../lib/spawn";
import { teamGit } from "../team-git";
import { checkKnowledge, setKnowledgeCheckLimitsForTests } from "../team-knowledge";
import { setChangedPathsSourceForTests } from "../team-overlap";
import {
	attachWorker,
	createWorkItem,
	markReady,
	setWorkItemPortsForTests,
	type WorkActor,
	type WorkItemWorktreePorts,
	worktreePathOf,
} from "../work-items";

const LEAD = "pk-lead";
const PROJECT = "pk-project";
const USER = "pk-user";
const agent: WorkActor = { kind: "agent", id: LEAD };
const principal = { userId: USER, isAdmin: false };
const NOW = "2026-11-24T00:00:00.000Z";

let temporary: string;
let source: string;

async function git(args: string[], cwd = source, maxOutputBytes = 1024 * 1024) {
	const result = await safeSpawn({
		cmd: ["git", "-C", cwd, "-c", "user.name=T", "-c", "user.email=t@e.test", ...args],
		timeout: 30_000,
		maxOutputBytes,
	});
	if (result.exitCode !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

async function write(cwd: string, file: string, text: string) {
	await mkdir(dirname(join(cwd, file)), { recursive: true });
	await writeFile(join(cwd, file), text);
}

async function commit(cwd: string, files: Record<string, string>, message: string) {
	for (const [file, text] of Object.entries(files)) await write(cwd, file, text);
	await git(["add", "-A"], cwd);
	await git(["commit", "-qm", message], cwd);
}

function node(id: string, anchors: string[], verifiedAt = "base"): string {
	const list = anchors.length > 0 ? `\n${anchors.map((a) => `  - ${a}`).join("\n")}` : " []";
	return `---\nid: ${id}\ntitle: ${id}\nsummary: ${id}\nanchors:${list}\nstatus: draft\nverified_at: ${verifiedAt}\n---\n# ${id}\n`;
}

const TREE = {
	"knowledge/README.md": "# guide, not a node\n",
	"knowledge/index.md": node("root", []),
	"knowledge/api.md": node("api", ["server/api.ts", "shared/types/"]),
	"knowledge/ui.md": node("ui", ["frontend/**/*.tsx"]),
};

const ports: WorkItemWorktreePorts = {
	async createWorktree({ requestId, branchName, baseRef }) {
		const path = join(source, ".worktrees", requestId);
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
};

async function item(title = "Change") {
	const created = await createWorkItem({
		coordinatorId: LEAD,
		title,
		actor: agent,
		principal,
		signal: new AbortController().signal,
	});
	// Started, as an Agent call into its worktree does: only a started item is marked ready.
	const worker = `pk-worker-${created.id}`;
	sqlite.run(
		`INSERT INTO narrators (id, type, title, parent_narrator_id, acl_root_narrator_id, created_at, updated_at)
		VALUES (?, 'subagent', ?, ?, ?, ?, ?)`,
		[worker, worker, LEAD, LEAD, NOW, NOW],
	);
	attachWorker(LEAD, created.id, worker, agent);
	return { id: created.id, path: worktreePathOf(created) ?? "" };
}

// No review first: since P2 a review is not a gate.
const ready = (itemId: string) => markReady({ coordinatorId: LEAD, itemId, actor: agent });

/** Marked ready with a knowledge warning; its details. */
async function warned(itemId: string) {
	const result = await ready(itemId);
	expect(result.item.state).toBe("ready");
	expect(result.warnings?.knowledge).toBeDefined();
	return result.warnings?.knowledge as NonNullable<typeof result.warnings>["knowledge"];
}

/** Marked ready without a warning, and why the check could not run. */
async function unchecked(work: { id: string; path: string }) {
	const result = await ready(work.id);
	expect(result.item.state).toBe("ready");
	expect(result.warnings).toBeNull();
	const head = await git(["rev-parse", "HEAD"], work.path);
	const baseRef = result.item.baseRef ?? "main";
	const check = await checkKnowledge({ worktree: work.path, head, baseRef });
	expect(check.checked).toBe(false);
	return check.checked ? "" : (check.unavailable ?? "");
}

async function refusal(itemId: string): Promise<AppError> {
	const error = await ready(itemId).then(
		() => null,
		(cause: unknown) => cause,
	);
	expect(error).toBeInstanceOf(AppError);
	return error as AppError;
}

const stateOf = (id: string) =>
	db.select().from(teamWorkItems).where(eq(teamWorkItems.id, id)).get()?.state;

const readyEvents = (id: string) =>
	db
		.select()
		.from(teamWorkEvents)
		.where(and(eq(teamWorkEvents.workItemId, id), eq(teamWorkEvents.kind, "work.ready")))
		.all();

/**
 * The worker commits once more in `worktree` after the knowledge check, while `work.ready` reads
 * the changed paths (the real hardened git otherwise).
 */
function commitDuringReady(worktree: string, files: Record<string, string>) {
	let done = false;
	setChangedPathsSourceForTests((at) => {
		const real = teamGit(at);
		return {
			head: () => real.resolveCommit("HEAD"),
			resolve: (ref) => real.resolveCommit(ref),
			isAncestor: (ancestor, descendant) => real.isAncestor(ancestor, descendant),
			changed: async (baseRef, commitSha) => {
				if (at === worktree && !done) {
					done = true;
					await commit(at, files, "after the check");
				}
				return real.changedPaths(baseRef, commitSha);
			},
		};
	});
}

beforeAll(() => setWorkItemPortsForTests(ports));
afterAll(() => {
	setWorkItemPortsForTests(null);
	setKnowledgeCheckLimitsForTests(null);
});

beforeEach(async () => {
	temporary = await mkdtemp(join(tmpdir(), "nf-team-knowledge-"));
	source = join(temporary, "repo");
	await mkdir(source);
	await git(["init", "-q", "-b", "main"]);
	await commit(
		source,
		{
			".gitignore": ".worktrees/\n",
			"server/api.ts": "export const api = 1;\n",
			"shared/types/a.ts": "export type A = 1;\n",
			"frontend/page.tsx": "export const Page = 1;\n",
		},
		"initial",
	);
	await mkdir(join(source, ".worktrees"));
	sqlite.run(
		"INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, 'x', 'user', ?)",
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
});

afterEach(async () => {
	setKnowledgeCheckLimitsForTests(null);
	setChangedPathsSourceForTests(null);
	for (const table of [
		"team_work_events",
		"team_work_items",
		"project_teams",
		"narrator_worktree_resources",
	])
		sqlite.run(`DELETE FROM ${table}`);
	sqlite.run("DELETE FROM narrators WHERE id LIKE 'pk-%'");
	sqlite.run("DELETE FROM projects WHERE id = ?", [PROJECT]);
	sqlite.run("DELETE FROM users WHERE id = ?", [USER]);
	await rm(temporary, { recursive: true, force: true });
});

describe("work.ready knowledge check", () => {
	test("a repository without knowledge/index.md is not checked", async () => {
		// A knowledge/ directory without the root node is not a tree.
		await commit(source, { "knowledge/api.md": node("api", ["server/api.ts"]) }, "no root");
		const work = await item();
		await commit(
			work.path,
			{ "server/api.ts": "export const api = 2;\n", "server/new.ts": "export {};\n" },
			"change",
		);
		const result = await ready(work.id);
		expect(result.item.state).toBe("ready");
	});

	test("anchored code changed without its node: ready, with a warning listing the node", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		await commit(
			work.path,
			{
				"server/api.ts": "export const api = 2;\n",
				"shared/types/a.ts": "export type A = 2;\n",
				"frontend/page.tsx": "export const Page = 2;\n",
			},
			"change",
		);
		const warning = await warned(work.id);
		expect(warning).toEqual({
			head: await git(["rev-parse", "HEAD"], work.path),
			mergeBase: await git(["rev-parse", "main"]),
			nodes: [
				{ file: "knowledge/api.md", files: ["server/api.ts", "shared/types/a.ts"], moreFiles: 0 },
				{ file: "knowledge/ui.md", files: ["frontend/page.tsx"], moreFiles: 0 },
			],
			moreNodes: 0,
			uncovered: [],
			moreUncovered: 0,
		});
		expect(stateOf(work.id)).toBe("ready");

		// The Team tool hands the coordinator the same list, as a warning: the item is ready.
		const output = JSON.parse(
			(
				await teamTool.execute({ action: "work.ready", item: work.id }, {
					narratorId: LEAD,
				} as ToolContext)
			).output,
		);
		expect(output.error).toBeUndefined();
		expect(output.item.state).toBe("ready");
		expect(output.warnings.knowledge.nodes.map((n: { file: string }) => n.file)).toEqual([
			"knowledge/api.md",
			"knowledge/ui.md",
		]);
		expect(output.note).toContain("warnings.knowledge");
	});

	test("updating the node in the branch clears the warning, even when only verified_at moved", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		await commit(work.path, { "server/api.ts": "export const api = 2;\n" }, "change");
		expect((await warned(work.id)).nodes.map((n) => n.file)).toEqual(["knowledge/api.md"]);
		await commit(
			work.path,
			{ "knowledge/api.md": node("api", ["server/api.ts", "shared/types/"], "abc123") },
			"verify the node",
		);
		const result = await ready(work.id);
		expect(result.item.state).toBe("ready");
		expect(result.warnings).toBeNull();
	});

	test("an added source file no node anchors is warned about; tests and non-source are not", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		await commit(
			work.path,
			{
				"server/orphan.ts": "export {};\n",
				"server/__tests__/orphan.test.ts": "export {};\n",
				"scripts/tool.ts": "export {};\n",
				"frontend/new.tsx": "export {};\n", // anchored by the ui node's glob…
				"knowledge/ui.md": node("ui", ["frontend/**/*.tsx"], "abc123"), // …which is updated
			},
			"add files",
		);
		expect(await warned(work.id)).toMatchObject({ nodes: [], uncovered: ["server/orphan.ts"] });

		await commit(
			work.path,
			{ "knowledge/api.md": node("api", ["server/api.ts", "server/orphan.ts", "shared/types/"]) },
			"anchor it",
		);
		expect((await ready(work.id)).warnings).toBeNull();
	});

	test("a rename hits the node of the old path and needs the new path anchored", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		await git(["mv", "server/api.ts", "server/routes.ts"], work.path);
		await git(["commit", "-qm", "rename"], work.path);
		expect(await warned(work.id)).toMatchObject({
			nodes: [{ file: "knowledge/api.md", files: ["server/api.ts"] }],
			uncovered: ["server/routes.ts"],
		});
		await commit(
			work.path,
			{ "knowledge/api.md": node("api", ["server/routes.ts", "shared/types/"]) },
			"follow the rename",
		);
		expect((await ready(work.id)).warnings).toBeNull();
	});

	test("long lists are capped with a count of the rest", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		const files: Record<string, string> = {};
		for (let index = 0; index < 25; index++)
			files[`server/added-${String(index).padStart(2, "0")}.ts`] = "export {};\n";
		for (let index = 0; index < 12; index++)
			files[`shared/types/t-${String(index).padStart(2, "0")}.ts`] = "export {};\n";
		await commit(work.path, files, "many");
		const details = await warned(work.id);
		expect(details.uncovered).toHaveLength(20);
		expect(details.moreUncovered).toBe(5);
		expect(details.nodes[0]?.files).toHaveLength(10);
		expect(details.nodes[0]?.moreFiles).toBe(2);
	});

	test("a base that does not resolve: no warning and no refusal", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		await commit(
			work.path,
			{ "server/api.ts": "export const api = 2;\n", "server/new.ts": "export {};\n" },
			"stale, had it been checked",
		);
		sqlite.run("UPDATE team_work_items SET base_ref = 'no-such-branch' WHERE id = ?", [work.id]);
		expect(await unchecked(work)).toContain("no-such-branch");
	});

	test("a tree over the read caps: no warning and no refusal, never a false clear", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		await commit(work.path, { "server/api.ts": "export const api = 2;\n" }, "stale");
		setKnowledgeCheckLimitsForTests({ maxNodeBytes: 64 });
		expect(await unchecked(work)).toContain("bytes of node files");
		setKnowledgeCheckLimitsForTests({ maxNodeFiles: 2 });
		expect(await unchecked(work)).toContain("node files");
		setKnowledgeCheckLimitsForTests({ maxMatchTests: 0 });
		expect(await unchecked(work)).not.toBe("");
		// Within the caps the same branch is checked and warned about.
		setKnowledgeCheckLimitsForTests(null);
		expect((await warned(work.id)).nodes.map((n) => n.file)).toEqual(["knowledge/api.md"]);
	});

	test("a large knowledge/ without index.md is skipped without listing it", async () => {
		// Long names: the recursive listing of knowledge/ is past the 512 KiB listing cap.
		const files: Record<string, string> = {};
		for (let index = 0; index < 2200; index++)
			files[`knowledge/big/${"n".repeat(200)}-${String(index).padStart(4, "0")}.md`] = "x\n";
		await commit(source, files, "a big knowledge directory without a root node");
		const listing = await git(["ls-tree", "-r", "-z", "HEAD", "--", "knowledge/"], source, 4e6);
		expect(Buffer.byteLength(listing)).toBeGreaterThan(512 * 1024);
		const work = await item();
		await commit(work.path, { "server/new.ts": "export {};\n" }, "change");
		expect((await ready(work.id)).item.state).toBe("ready");
	});

	test("a node stored as a Git LFS pointer is not checked instead of losing its anchors", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		await commit(
			work.path,
			{
				"knowledge/api.md":
					"version https://git-lfs.github.com/spec/v1\noid sha256:0000000000000000000000000000000000000000000000000000000000000000\nsize 120\n",
				"server/api.ts": "export const api = 2;\n",
			},
			"node moved to LFS",
		);
		expect(await unchecked(work)).toContain("knowledge/api.md is stored in Git LFS");
	});

	test("an oversized node blob stops the check before any blob is read", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		const big = `${node("api", ["server/api.ts", "shared/types/"], "abc123")}\n${randomBytes(150_000).toString("base64")}\n`;
		await commit(
			work.path,
			{ "server/api.ts": "export const api = 2;\n", "knowledge/api.md": big },
			"grow the node",
		);
		// Make the blob unreadable while its size stays listed: had the check read it before
		// enforcing the byte cap, it would fail on the read instead.
		const oid = await git(["rev-parse", "HEAD:knowledge/api.md"], work.path);
		const common = await git(["rev-parse", "--git-common-dir"], work.path);
		const objects = join(isAbsolute(common) ? common : join(work.path, common), "objects");
		const loose = join(objects, oid.slice(0, 2), oid.slice(2));
		const bytes = await readFile(loose);
		await chmod(loose, 0o644);
		await writeFile(loose, bytes.subarray(0, 100));
		await expect(git(["cat-file", "blob", oid], work.path)).rejects.toThrow();

		setKnowledgeCheckLimitsForTests({ maxNodeBytes: 100_000 });
		expect(await unchecked(work)).toContain("bytes of node files (knowledge/api.md is");
		// Under the cap the blob is read, and a read that fails stops the check too.
		setKnowledgeCheckLimitsForTests(null);
		expect(await unchecked(work)).toContain("cat-file");
	});

	test("uncommitted changes are refused as DIRTY before the knowledge check", async () => {
		await commit(source, TREE, "tree");
		const work = await item();
		await commit(work.path, { "server/api.ts": "export const api = 2;\n" }, "change");
		await write(work.path, "server/api.ts", "export const api = 3;\n");
		expect((await refusal(work.id)).code).toBe("TEAM_WORK_ITEM_DIRTY");
		expect(stateOf(work.id)).toBe("in_progress");
	});
});

describe("work.ready pins one head commit", () => {
	for (const withTree of [false, true])
		test(`a commit made after the check is refused, not recorded (${withTree ? "with" : "without"} a knowledge tree)`, async () => {
			if (withTree) await commit(source, TREE, "tree");
			const work = await item();
			await commit(
				work.path,
				withTree
					? {
							"server/api.ts": "export const api = 2;\n",
							"knowledge/api.md": node("api", ["server/api.ts", "shared/types/"], "abc123"),
						}
					: { "server/api.ts": "export const api = 2;\n" },
				"checked",
			);
			const checked = await git(["rev-parse", "HEAD"], work.path);
			// The later commit adds a source file no node anchors: stale, had it been checked.
			commitDuringReady(work.path, { "server/later.ts": "export {};\n" });
			const error = await refusal(work.id);
			const moved = await git(["rev-parse", "HEAD"], work.path);
			expect(moved).not.toBe(checked);
			expect(error.statusCode).toBe(409);
			expect(error.code).toBe("TEAM_WORK_ITEM_HEAD_MOVED");
			expect(error.message).toContain(checked.slice(0, 12));
			expect(error.message).toContain(moved.slice(0, 12));
			const row = db.select().from(teamWorkItems).where(eq(teamWorkItems.id, work.id)).get();
			expect(row?.state).toBe("in_progress");
			expect(row?.headSha).not.toBe(moved);
			expect(row?.changedPathsAtSha ?? null).not.toBe(moved);
			expect(readyEvents(work.id)).toHaveLength(0);

			// Asked again, the new head is the one checked.
			setChangedPathsSourceForTests(null);
			const result = await ready(work.id);
			expect(result.item.state).toBe("ready");
			// With a tree, the later commit's unanchored file is what the warning lists.
			expect(result.warnings?.knowledge.uncovered ?? null).toEqual(
				withTree ? ["server/later.ts"] : null,
			);
			expect(result.item.headSha).toBe(moved);
			expect(result.item.changedPathsAtSha).toBe(moved);
			expect(readyEvents(work.id).map((event) => event.detailJson?.head)).toEqual([moved]);
		});
});
