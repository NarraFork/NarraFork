/**
 * Implementation-agnostic cases for local Git management (`git.workspace`, design §7.1).
 *
 * The same cases run against both ways a local tree can be managed, so the in-process
 * TypeScript service and the local executor cannot drift apart while both exist:
 *   - in-process gitService:  git-workspace-consistency.local.test.ts (main CI)
 *   - local executor:         git-workspace-consistency.executor.integration.ts (executor
 *                             workflow, real executor built from source, reached through
 *                             gitManagementService with `git.workspace` routed there)
 *
 * Each case builds its own repository with the git CLI and asserts what the Git panel
 * and the tools rely on. Known differences between the two, asserted only where shared:
 *   - Line statistics: the in-process summary omits them (the panel asks the line-stats
 *     API); the executor's summary may include them. Cases never read them from a summary.
 *   - The executor's watch fingerprint has no refs, so switching routes reports one
 *     change; that is a watch property, not a status one, and is not covered here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitBranches } from "@shared/git-branches";
import type { GitStatusSummary } from "../git-service";
import { clearStatusCache } from "../git-status-cache";

/** The operations both local implementations offer, with the in-process signatures. */
export interface GitWorkspaceService {
	getStatusSummary(cwd: string, options?: { ttlMs?: number }): Promise<GitStatusSummary>;
	getFileDiff(
		cwd: string,
		path: string,
		staged?: boolean,
	): Promise<{ diff: string; truncated: boolean }>;
	stageFiles(cwd: string, files: string[]): Promise<unknown>;
	unstageFiles(cwd: string, files: string[]): Promise<unknown>;
	commit(cwd: string, message: string): Promise<unknown>;
	discardFiles(cwd: string, files: string[]): Promise<unknown>;
	discardAll(cwd: string): Promise<unknown>;
	getLog(
		cwd: string,
		opts?: { limit?: number },
	): Promise<Array<{ sha: string; message: string; parents?: string[] }>>;
	getBranches(cwd: string): Promise<GitBranches>;
	checkoutBranch(cwd: string, input: { branch: string; create?: boolean }): Promise<void>;
	stash(cwd: string, message?: string): Promise<unknown>;
	stashList(cwd: string): Promise<Array<{ index: number; message: string }>>;
	stashPop(cwd: string): Promise<{ hasConflicts: boolean }>;
}

export interface GitWorkspaceConsistencyOptions {
	/** Per-test timeout; the executor path needs more for its first round trips. */
	timeoutMs?: number;
}

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
	if (result.exitCode !== 0)
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

/** Status reduced to what both implementations promise, in a stable order. */
function shape(summary: GitStatusSummary) {
	return {
		hasChanges: summary.hasChanges,
		staged: summary.staged,
		unstaged: summary.unstaged,
		untracked: summary.untracked,
		totalFiles: summary.totalFiles,
		files: summary.files
			.map((file) => ({ status: file.status, path: file.path, oldPath: file.oldPath }))
			.sort((a, b) => a.path.localeCompare(b.path)),
	};
}

export function describeGitWorkspaceConsistency(
	name: string,
	service: (root: string) => Promise<GitWorkspaceService>,
	options: GitWorkspaceConsistencyOptions = {},
): void {
	const timeout = options.timeoutMs ?? 15_000;
	describe(`${name} git.workspace consistency`, () => {
		let base = "";
		let root = "";
		let count = 0;
		let git$: GitWorkspaceService;
		const at = (...parts: string[]) => join(root, ...parts);
		const status = async () => {
			// The cases change the tree behind the service's back with the git CLI.
			clearStatusCache();
			return git$.getStatusSummary(root, { ttlMs: 0 });
		};

		beforeAll(async () => {
			// The canonical path, so the services' path checks compare like with like: macOS
			// links /var to /private/var, and a Windows temp directory can hold an 8.3 alias
			// (RUNNER~1) that the executor's own root does not. Bun's realpathSync keeps such
			// aliases on Windows; the async call resolves them.
			base = await realpath(mkdtempSync(join(tmpdir(), "nf-git-consistency-")));
		});
		afterAll(() => {
			rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
		});
		beforeEach(async () => {
			root = join(base, `repo-${++count}`);
			mkdirSync(root);
			git(root, "init", "-q", "-b", "main");
			git(root, "config", "user.name", "Consistency");
			git(root, "config", "user.email", "consistency@example.invalid");
			git(root, "config", "commit.gpgsign", "false");
			git(root, "config", "core.autocrlf", "false");
			writeFileSync(at("a.txt"), "one\ntwo\nthree\n");
			writeFileSync(at("b.txt"), "bee\n");
			git(root, "add", ".");
			git(root, "commit", "-q", "-m", "initial");
			git$ = await service(root);
		});
		afterEach(() => clearStatusCache());

		test(
			"a clean tree reports its branch and head",
			async () => {
				const summary = await status();
				expect(shape(summary)).toEqual({
					hasChanges: false,
					staged: 0,
					unstaged: 0,
					untracked: 0,
					totalFiles: 0,
					files: [],
				});
				expect(summary.branch).toBe("main");
				expect(summary.headSha).toBe(git(root, "rev-parse", "HEAD"));
			},
			timeout,
		);

		test(
			"edits, deletions and new files show with porcelain codes",
			async () => {
				writeFileSync(at("a.txt"), "one\nTWO\nthree\n");
				rmSync(at("b.txt"));
				writeFileSync(at("new.txt"), "new\n");
				expect(shape(await status())).toEqual({
					hasChanges: true,
					staged: 0,
					unstaged: 2,
					untracked: 1,
					totalFiles: 3,
					files: [
						{ status: " M", path: "a.txt", oldPath: undefined },
						{ status: " D", path: "b.txt", oldPath: undefined },
						{ status: "??", path: "new.txt", oldPath: undefined },
					],
				});
			},
			timeout,
		);

		test(
			"untracked files in new folders and unusual names are listed one by one",
			async () => {
				mkdirSync(at("dir", "inner"), { recursive: true });
				writeFileSync(at("dir", "名 字.txt"), "x\n");
				writeFileSync(at("dir", "inner", "deep.txt"), "y\n");
				const files = shape(await status()).files;
				expect(files.map((file) => [file.status, file.path])).toEqual([
					["??", "dir/inner/deep.txt"],
					["??", "dir/名 字.txt"],
				]);
			},
			timeout,
		);

		test(
			"a staged rename reports the old path",
			async () => {
				git(root, "mv", "b.txt", "c.txt");
				expect(shape(await status()).files).toEqual([
					{ status: "R ", path: "c.txt", oldPath: "b.txt" },
				]);
			},
			timeout,
		);

		test(
			"stage, unstage and commit",
			async () => {
				writeFileSync(at("a.txt"), "one\nTWO\nthree\n");
				await git$.stageFiles(root, ["a.txt"]);
				expect(shape(await status())).toMatchObject({
					staged: 1,
					unstaged: 0,
					files: [{ status: "M ", path: "a.txt" }],
				});
				await git$.unstageFiles(root, ["a.txt"]);
				expect(shape(await status()).files).toEqual([
					{ status: " M", path: "a.txt", oldPath: undefined },
				]);
				await git$.stageFiles(root, ["a.txt"]);
				await git$.commit(root, "change two");
				expect(shape(await status()).hasChanges).toBe(false);
				expect(git(root, "log", "-1", "--format=%s")).toBe("change two");
				const [latest] = await git$.getLog(root, { limit: 1 });
				expect(latest?.message).toBe("change two");
				expect(latest?.sha).toBe(git(root, "rev-parse", "HEAD"));
				expect(latest?.parents).toEqual([git(root, "rev-parse", "HEAD~1")]);
				expect((await status()).headSha).toBe(latest?.sha ?? "");
			},
			timeout,
		);

		test(
			"file diffs follow the index",
			async () => {
				writeFileSync(at("a.txt"), "one\nTWO\nthree\n");
				const unstaged = await git$.getFileDiff(root, "a.txt");
				expect(unstaged.diff).toContain("-two");
				expect(unstaged.diff).toContain("+TWO");
				expect(unstaged.truncated).toBe(false);
				expect((await git$.getFileDiff(root, "a.txt", true)).diff).toBe("");
				await git$.stageFiles(root, ["a.txt"]);
				expect((await git$.getFileDiff(root, "a.txt", true)).diff).toContain("+TWO");
				expect((await git$.getFileDiff(root, "a.txt")).diff).toBe("");
			},
			timeout,
		);

		test(
			"discard restores tracked files and removes untracked ones",
			async () => {
				writeFileSync(at("a.txt"), "changed\n");
				writeFileSync(at("new.txt"), "new\n");
				await git$.discardFiles(root, ["a.txt", "new.txt"]);
				expect(readFileSync(at("a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
				expect(existsSync(at("new.txt"))).toBe(false);
				expect(shape(await status()).hasChanges).toBe(false);
			},
			timeout,
		);

		test(
			"discard all restores edits and deletions and removes untracked files",
			async () => {
				writeFileSync(at("a.txt"), "changed\n");
				rmSync(at("b.txt"));
				mkdirSync(at("new-dir"));
				writeFileSync(at("new-dir", "u.txt"), "untracked\n");
				await git$.stageFiles(root, ["a.txt"]);
				await git$.discardAll(root);
				expect(readFileSync(at("a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
				expect(readFileSync(at("b.txt"), "utf8")).toBe("bee\n");
				expect(existsSync(at("new-dir"))).toBe(false);
				expect(shape(await status()).hasChanges).toBe(false);
			},
			timeout,
		);

		test(
			"discard all keeps a staged new file staged and on disk",
			async () => {
				// Deleting a file that exists only in the index and the working tree
				// cannot be undone, so both implementations leave it alone.
				writeFileSync(at("a.txt"), "changed\n");
				writeFileSync(at("added.txt"), "added\n");
				await git$.stageFiles(root, ["added.txt"]);
				await git$.discardAll(root);
				expect(readFileSync(at("a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
				expect(readFileSync(at("added.txt"), "utf8")).toBe("added\n");
				expect(git(root, "status", "--porcelain")).toBe("A  added.txt");
			},
			timeout,
		);

		test(
			"discarding a staged new file's further edits keeps the staged version",
			async () => {
				// Shown on the unstaged row of an `AM` file: HEAD has no copy, so the
				// worktree goes back to what was staged, and nothing is deleted.
				writeFileSync(at("notes.md"), "draft\n");
				await git$.stageFiles(root, ["notes.md"]);
				writeFileSync(at("notes.md"), "draft\nmore\n");
				writeFileSync(at("a.txt"), "changed\n");
				writeFileSync(at("scratch.txt"), "untracked\n");
				await git$.discardFiles(root, ["notes.md", "a.txt", "scratch.txt"]);
				expect(readFileSync(at("notes.md"), "utf8")).toBe("draft\n");
				expect(readFileSync(at("a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
				expect(existsSync(at("scratch.txt"))).toBe(false);
				expect(git(root, "status", "--porcelain")).toBe("A  notes.md");
			},
			timeout,
		);

		test.skipIf(process.platform === "win32")(
			"a colon in a file name is an ordinary character for diffs and staging",
			async () => {
				writeFileSync(at("notes:plan.md"), "plan\n");
				git(root, "add", "notes:plan.md");
				git(root, "commit", "-q", "-m", "plan");
				writeFileSync(at("notes:plan.md"), "plan\nmore\n");
				const { diff } = await git$.getFileDiff(root, "notes:plan.md");
				expect(diff).toContain("+more");
				await git$.stageFiles(root, ["notes:plan.md"]);
				expect(git(root, "status", "--porcelain")).toBe("M  notes:plan.md");
			},
			timeout,
		);

		test(
			"discard all after an empty first commit keeps staged files and removes untracked ones",
			async () => {
				// New projects start with an empty commit, whose tree matches no path.
				const empty = join(base, `empty-${count}`);
				mkdirSync(empty);
				git(empty, "init", "-q", "-b", "main");
				git(empty, "config", "user.name", "Consistency");
				git(empty, "config", "user.email", "consistency@example.invalid");
				git(empty, "config", "commit.gpgsign", "false");
				git(empty, "commit", "-q", "--allow-empty", "-m", "initial");
				writeFileSync(join(empty, "keep.txt"), "keep\n");
				writeFileSync(join(empty, "scratch.txt"), "scratch\n");
				const emptyService = await service(empty);
				await emptyService.stageFiles(empty, ["keep.txt"]);
				await emptyService.discardAll(empty);
				expect(readFileSync(join(empty, "keep.txt"), "utf8")).toBe("keep\n");
				expect(existsSync(join(empty, "scratch.txt"))).toBe(false);
				expect(git(empty, "status", "--porcelain")).toBe("A  keep.txt");
			},
			timeout,
		);

		test(
			"a new branch is checked out and listed",
			async () => {
				await git$.checkoutBranch(root, { branch: "feature", create: true });
				expect(git(root, "branch", "--show-current")).toBe("feature");
				expect((await status()).branch).toBe("feature");
				const branches = await git$.getBranches(root);
				expect(branches.branch).toBe("feature");
				expect(branches.detached).toBe(false);
				expect(branches.headSha).toBe(git(root, "rev-parse", "HEAD"));
				expect(branches.local.map((entry) => entry.name).sort()).toEqual(["feature", "main"]);
				expect(branches.remote).toEqual([]);
				expect(branches.truncated).toBe(false);
				await git$.checkoutBranch(root, { branch: "main" });
				expect(git(root, "branch", "--show-current")).toBe("main");
			},
			timeout,
		);

		test(
			"a stash takes untracked files and gives them back",
			async () => {
				writeFileSync(at("a.txt"), "stashed\n");
				writeFileSync(at("new.txt"), "new\n");
				await git$.stash(root, "wip");
				expect(shape(await status()).hasChanges).toBe(false);
				expect(existsSync(at("new.txt"))).toBe(false);
				const list = await git$.stashList(root);
				expect(list).toHaveLength(1);
				expect(list[0]?.index).toBe(0);
				expect(list[0]?.message).toContain("wip");
				expect(await git$.stashPop(root)).toEqual({ hasConflicts: false });
				expect(readFileSync(at("a.txt"), "utf8")).toBe("stashed\n");
				expect(readFileSync(at("new.txt"), "utf8")).toBe("new\n");
				expect(await git$.stashList(root)).toEqual([]);
			},
			timeout,
		);
	});
}
