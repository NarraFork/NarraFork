/**
 * The git a team merge writes (M), against real repositories: `merge-tree` + `commit-tree` with
 * the person's identity and signing from the host's configuration only, the private ref, the
 * fast-forward of an unchecked-out base (refused when it is checked out or not a fast-forward),
 * and nothing of the repository's own (hooks, custom merge drivers, signing programs) running.
 * The host's global git configuration is replaced by a temporary one for the whole file.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEAM_MERGE_CONFLICTS_MAX } from "@shared/project-teams";
import { GIT_NO_EXEC_CONFIG, setNoLazyFetchSupportForTests } from "../../../lib/git-exec-hardening";
import { safeSpawn } from "../../../lib/spawn";
import {
	assertNoReplacedHistory,
	assertTrueHistory,
	configuredPrograms,
	isGitWorkTree,
	teamGit,
} from "../team-git";
import {
	type FastForwardCommands,
	fastForwardCheckout,
	fastForwardCommand,
	gitVersion,
	inspectCheckout,
	networkOverrides,
	PRIVATE_REFS_PAGE,
	parsePushPorcelain,
	redactUserinfo,
	resolveRemoteArgument,
	type ScopedConfigEntry,
	signingConfig,
	splitUrlCredentials,
	sshSettings,
	supportsMergeTree,
	teamRepoGit,
	UnsafeRemoteConfigError,
} from "../team-git-write";

let temporary: string;
let repo: string;
let globalConfig: string;
const HOST_USER = "[user]\n\tname = Host\n\temail = host@e.test\n";
const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
const savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM;

/** The commands for a path that has them (fails the test otherwise). */
function commandsFor(...args: Parameters<typeof fastForwardCommand>): FastForwardCommands {
	const commands = fastForwardCommand(...args);
	if (!commands) throw new Error(`no command for ${JSON.stringify(args[0])}`);
	return commands;
}

/**
 * The value of the PowerShell single-quoted string starting at `start`, read as PowerShell's
 * tokenizer does: any of ' U+2018 U+2019 U+201A U+201B ends it, two in a row are one literal
 * quote (the second). Returns where the string ended.
 */
function readPowerShellQuoted(source: string, start: number): { value: string; end: number } {
	const quote = (c: string | undefined) => c !== undefined && /['‘-‛]/.test(c);
	if (!quote(source[start])) throw new Error(`no quoted string at ${start}`);
	let value = "";
	let i = start + 1;
	while (i < source.length) {
		const c = source[i] as string;
		if (quote(c)) {
			if (!quote(source[i + 1])) return { value, end: i + 1 };
			value += source[i + 1];
			i += 2;
			continue;
		}
		value += c;
		i++;
	}
	throw new Error("unterminated string");
}

async function git(args: string[], cwd = repo) {
	const result = await safeSpawn({
		cmd: ["git", "-C", cwd, ...args],
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "T",
			GIT_AUTHOR_EMAIL: "t@e.test",
			GIT_COMMITTER_NAME: "T",
			GIT_COMMITTER_EMAIL: "t@e.test",
		},
		timeout: 20_000,
		maxOutputBytes: 1024 * 1024,
	});
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

async function commitFile(file: string, text: string, message: string, cwd = repo) {
	await mkdir(join(cwd, file, ".."), { recursive: true });
	await writeFile(join(cwd, file), text);
	await git(["add", "--", file], cwd);
	await git(["commit", "-qm", message], cwd);
	return git(["rev-parse", "HEAD"], cwd);
}

/** main with one commit, a feature branch with its own commit; main checked out. */
async function forkedRepo() {
	await commitFile("a.txt", "a\n", "base");
	await git(["checkout", "-qb", "feature"]);
	const head = await commitFile("feature.txt", "feature\n", "feature");
	await git(["checkout", "-q", "main"]);
	const base = await commitFile("main.txt", "main\n", "main moves");
	return { head, base };
}

beforeAll(async () => {
	temporary = await mkdtemp(join(tmpdir(), "nf-team-git-write-"));
	globalConfig = join(temporary, "gitconfig");
	await writeFile(globalConfig, `${HOST_USER}[commit]\n\tgpgsign = false\n`);
	process.env.GIT_CONFIG_GLOBAL = globalConfig;
	process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterAll(async () => {
	if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
	else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
	if (savedNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
	else process.env.GIT_CONFIG_NOSYSTEM = savedNoSystem;
	await rm(temporary, { recursive: true, force: true });
});

beforeEach(async () => {
	await writeFile(globalConfig, `${HOST_USER}[commit]\n\tgpgsign = false\n`);
	repo = await mkdtemp(join(temporary, "repo-"));
	await git(["init", "-q", "-b", "main"]);
});

afterEach(async () => {
	await rm(repo, { recursive: true, force: true });
});

describe("team git writes", () => {
	test("this git computes merges in the object store", async () => {
		expect(supportsMergeTree(await gitVersion())).toBe(true);
		expect(supportsMergeTree([2, 37, 9])).toBe(false);
		expect(supportsMergeTree([2, 38, 0])).toBe(true);
		expect(supportsMergeTree([3, 0, 0])).toBe(true);
		expect(supportsMergeTree(null)).toBe(false);
	});

	test("a clean merge: a merge commit with both parents and the person's identity, nothing checked out", async () => {
		const { head, base } = await forkedRepo();
		const status = await git(["status", "--porcelain=v2", "--branch"]);
		const write = teamRepoGit(repo);
		const merged = await write.mergeTree(base, head);
		expect(merged.clean).toBe(true);
		if (!merged.clean) return;
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "Merge team work item: Feature (feature)",
			identity: {
				GIT_AUTHOR_NAME: "Alice",
				GIT_AUTHOR_EMAIL: "alice@e.test",
				GIT_COMMITTER_NAME: "Alice",
				GIT_COMMITTER_EMAIL: "alice@e.test",
			},
		});
		expect(await git(["log", "-1", "--format=%P|%an <%ae>|%cn|%s", commit])).toBe(
			`${base} ${head}|Alice <alice@e.test>|Alice|Merge team work item: Feature (feature)`,
		);
		expect(await git(["ls-tree", "--name-only", commit])).toBe("a.txt\nfeature.txt\nmain.txt");
		// The checkout, its index and HEAD are as they were.
		expect(await git(["status", "--porcelain=v2", "--branch"])).toBe(status);
		expect(await git(["rev-parse", "HEAD"])).toBe(base);
	});

	test("conflicts list at most 50 files and say there are more, leaving no state behind", async () => {
		const files = Array.from(
			{ length: 60 },
			(_, index) => `f${String(index).padStart(2, "0")}.txt`,
		);
		for (const file of files) await writeFile(join(repo, file), "base\n");
		await git(["add", "."]);
		await git(["commit", "-qm", "base"]);
		await git(["checkout", "-qb", "feature"]);
		for (const file of files) await writeFile(join(repo, file), "feature\n");
		await git(["commit", "-qam", "feature"]);
		const head = await git(["rev-parse", "HEAD"]);
		await git(["checkout", "-q", "main"]);
		for (const file of files) await writeFile(join(repo, file), "main\n");
		await git(["commit", "-qam", "main"]);
		const base = await git(["rev-parse", "HEAD"]);
		const merged = await teamRepoGit(repo).mergeTree(base, head);
		expect(merged.clean).toBe(false);
		if (merged.clean) return;
		expect(merged.conflicts).toHaveLength(TEAM_MERGE_CONFLICTS_MAX);
		expect(merged.conflicts[0]).toBe("f00.txt");
		expect(merged.more).toBe(true);
		expect(existsSync(join(repo, ".git", "MERGE_HEAD"))).toBe(false);
		expect(await git(["status", "--porcelain"])).toBe("");
	});

	test("a custom merge driver of the repository never runs: the file counts as a conflict", async () => {
		const marker = join(temporary, "driver-ran");
		await rm(marker, { force: true });
		await writeFile(join(repo, ".gitattributes"), "*.txt merge=evil\n");
		await commitFile("x.txt", "base\n", "base");
		await git(["config", "merge.evil.driver", `touch ${marker}; cp %B %A`]);
		await git(["checkout", "-qb", "feature"]);
		const head = await commitFile("x.txt", "feature\n", "feature");
		await git(["checkout", "-q", "main"]);
		const base = await commitFile("x.txt", "main\n", "main");
		const programs = await configuredPrograms(repo);
		expect(programs.drivers).toEqual(["evil"]);
		const merged = await teamRepoGit(repo).mergeTree(base, head);
		expect(existsSync(marker)).toBe(false);
		expect(merged).toEqual({ clean: false, conflicts: ["x.txt"], more: false });
		// The hardened reads of the same checkout still work with the driver configured.
		const changed = await teamGit(repo).changedPaths("main", head);
		expect(changed?.paths).toEqual(["x.txt"]);
	});

	test("hooks never run: neither the hooks directory nor configuration-defined ones", async () => {
		const { head, base } = await forkedRepo();
		await git(["checkout", "-q", "--detach"]);
		const marker = join(temporary, "hook-ran");
		await rm(marker, { force: true });
		const hook = join(repo, ".git", "hooks", "reference-transaction");
		await writeFile(hook, `#!/bin/sh\ntouch ${marker}\n`);
		await chmod(hook, 0o755);
		await git(["config", "hook.audit.event", "reference-transaction"]);
		await git(["config", "hook.audit.command", `touch ${marker}-config`]);
		const write = teamRepoGit(repo);
		const merged = await write.mergeTree(base, head);
		if (!merged.clean) throw new Error("expected a clean merge");
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m",
			identity: null,
		});
		await write.setPrivateRef("item1", commit, null);
		expect(await write.fastForwardBase(commit, "main")).toEqual({ outcome: "updated" });
		expect(await write.deletePrivateRef("item1", commit)).toBe(true);
		expect(existsSync(marker)).toBe(false);
		expect(existsSync(`${marker}-config`)).toBe(false);
		expect(await git(["rev-parse", "main"])).toBe(commit);
	});

	test("the private ref is created only if absent, moved only from the value read, and listed", async () => {
		const { head, base } = await forkedRepo();
		const write = teamRepoGit(repo);
		await write.setPrivateRef("item-a", head, null);
		await expect(write.setPrivateRef("item-a", base, null)).rejects.toThrow("update-ref");
		await write.setPrivateRef("item-a", base, head);
		await write.setPrivateRef("item-b", head, null);
		expect(await write.listPrivateRefs()).toEqual({
			refs: [
				{ itemId: "item-a", commit: base },
				{ itemId: "item-b", commit: head },
			],
			more: false,
		});
		expect(await write.deletePrivateRef("item-a", head)).toBe(false);
		expect(await write.deletePrivateRef("item-a", base)).toBe(true);
		expect(await git(["branch", "--list"])).not.toContain("team-merges");
		await expect(write.setPrivateRef("../x", head, null)).rejects.toThrow("work item id");
	});

	test("a checked-out base is refused, naming its checkout; nothing moves", async () => {
		const { head, base } = await forkedRepo();
		const write = teamRepoGit(repo);
		const merged = await write.mergeTree(base, head);
		if (!merged.clean) throw new Error("expected a clean merge");
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m",
			identity: null,
		});
		const moved = await write.fastForwardBase(commit, "main");
		expect(moved).toEqual({ outcome: "checked_out", path: await realpath(repo) });
		expect(await git(["rev-parse", "main"])).toBe(base);
		expect(await write.checkedOutAt("main")).toBe(await realpath(repo));
		expect(await write.checkedOutAt("feature")).toBeNull();
	});

	test("a base that moved meanwhile is not a fast-forward", async () => {
		const { head, base } = await forkedRepo();
		const write = teamRepoGit(repo);
		const merged = await write.mergeTree(base, head);
		if (!merged.clean) throw new Error("expected a clean merge");
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m",
			identity: null,
		});
		await commitFile("later.txt", "later\n", "main moves again");
		const moved = await git(["rev-parse", "main"]);
		await git(["checkout", "-q", "--detach"]);
		expect(await write.fastForwardBase(commit, "main")).toEqual({ outcome: "non_fast_forward" });
		expect(await git(["rev-parse", "main"])).toBe(moved);
	});

	test("signing follows commit.gpgsign with the host's program; the repository's own never runs", async () => {
		const { head, base } = await forkedRepo();
		const hostSigner = join(temporary, "host-signer.sh");
		const repoSigner = join(temporary, "repo-signer.sh");
		const signed = join(temporary, "signed");
		const evil = join(temporary, "evil-signer-ran");
		await rm(signed, { force: true });
		await rm(evil, { force: true });
		await writeFile(
			hostSigner,
			`#!/bin/sh\ncat >/dev/null\ntouch ${signed}\necho "[GNUPG:] SIG_CREATED D 1 8 00 0 0" >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\nZmFrZQ==\\n-----END PGP SIGNATURE-----\\n'\n`,
		);
		await writeFile(repoSigner, `#!/bin/sh\ntouch ${evil}\nexit 1\n`);
		await chmod(hostSigner, 0o755);
		await chmod(repoSigner, 0o755);
		await writeFile(
			globalConfig,
			`${HOST_USER}[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${hostSigner}\n`,
		);
		await git(["config", "gpg.program", repoSigner]);
		const write = teamRepoGit(repo);
		const config = await signingConfig(repo);
		expect(config.sign).toBe(true);
		expect(config.overrides).toEqual([["gpg.program", hostSigner]]);
		const merged = await write.mergeTree(base, head);
		if (!merged.clean) throw new Error("expected a clean merge");
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m",
			identity: null,
		});
		expect(existsSync(signed)).toBe(true);
		expect(existsSync(evil)).toBe(false);
		expect(await git(["cat-file", "-p", commit])).toContain("gpgsig -----BEGIN PGP SIGNATURE-----");
		// Signing off: no -S, nothing runs.
		await writeFile(globalConfig, `${HOST_USER}[commit]\n\tgpgsign = false\n`);
		await rm(signed, { force: true });
		const unsigned = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m2",
			identity: null,
		});
		expect(existsSync(signed)).toBe(false);
		expect(await git(["cat-file", "-p", unsigned])).not.toContain("gpgsig");
	});

	test("origin/<base> is fetched into the remote-tracking ref only; the local base stays", async () => {
		const origin = join(temporary, `origin-${Date.now()}.git`);
		await commitFile("a.txt", "a\n", "base");
		const local = await git(["rev-parse", "main"]);
		await git(["init", "-q", "--bare", "-b", "main", origin], temporary);
		await git(["push", "-q", origin, "main"]);
		const other = await mkdtemp(join(temporary, "clone-"));
		await git(["clone", "-q", origin, other], temporary);
		const upstream = await commitFile("b.txt", "b\n", "upstream", other);
		await git(["push", "-q", "origin", "main"], other);
		await git(["remote", "add", "origin", origin]);
		const write = teamRepoGit(repo);
		expect(await write.originTarget()).toEqual({ url: origin, resolved: origin });
		expect(await write.fetchBaseFromOrigin("main")).toEqual({ ok: true });
		expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(upstream);
		expect(await git(["rev-parse", "main"])).toBe(local);
		expect(await git(["status", "--porcelain"])).toBe("");
		expect(existsSync(join(repo, ".git", "FETCH_HEAD"))).toBe(false);
		await git(["remote", "remove", "origin"]);
		expect(await write.originTarget()).toBeNull();
		await rm(other, { recursive: true, force: true });
		await rm(origin, { recursive: true, force: true });
	});

	test("the copyable command asserts the branch and names the prepared commit, for sh and PowerShell (Devin 2, 4)", async () => {
		const sha = "a".repeat(40);
		const plain = fastForwardCommand("/repo/main", "main", sha, "linux");
		expect(plain).toEqual({
			sh: `[ "$(git --no-replace-objects -C /repo/main symbolic-ref --quiet HEAD)" = refs/heads/main ] && git --no-replace-objects -C /repo/main merge --ff-only --no-autostash --no-overwrite-ignore ${sha}`,
			powershell: `if ((git --no-replace-objects -C '/repo/main' symbolic-ref --quiet HEAD) -ceq 'refs/heads/main') { git --no-replace-objects -C '/repo/main' merge --ff-only --no-autostash --no-overwrite-ignore ${sha} } else { Write-Error 'Not on main: nothing was changed' }`,
			preferred: "sh",
		});
		// Spaces and quotes: one word each way (sh closes and reopens the quote, PowerShell doubles it).
		const quoted = commandsFor("C:\\My Repo\\it's", "main", sha, "win32");
		expect(quoted.preferred).toBe("powershell");
		expect(quoted.powershell).toContain(
			"git --no-replace-objects -C 'C:\\My Repo\\it''s' symbolic-ref",
		);
		expect(quoted.sh).toContain("git --no-replace-objects -C 'C:\\My Repo\\it'\\''s' symbolic-ref");
		// Run the sh form for real, from a directory with a space and a quote in its name.
		const spaced = join(temporary, `my repo it's ${Math.random().toString(36).slice(2)}`);
		await rm(repo, { recursive: true, force: true });
		repo = spaced;
		await mkdir(repo, { recursive: true });
		await git(["init", "-q", "-b", "main"]);
		const { head, base } = await forkedRepo();
		const write = teamRepoGit(repo);
		const merged = await write.mergeTree(base, head);
		if (!merged.clean) throw new Error("expected a clean merge");
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m",
			identity: null,
		});
		const command = commandsFor(repo, "main", commit).sh;
		await git(["checkout", "-q", "-b", "elsewhere"]);
		const off = await safeSpawn({
			cmd: ["sh", "-c", command],
			timeout: 20_000,
			maxOutputBytes: 4096,
		});
		expect(off.exitCode).not.toBe(0);
		expect(await git(["rev-parse", "elsewhere"])).toBe(base);
		await git(["checkout", "-q", "main"]);
		const on = await safeSpawn({
			cmd: ["sh", "-c", command],
			timeout: 20_000,
			maxOutputBytes: 4096,
		});
		expect(on.exitCode).toBe(0);
		expect(await git(["rev-parse", "main"])).toBe(commit);
		// The PowerShell form is checked as text (no pwsh is started: its start-up alone can take
		// seconds on a loaded runner): see the quoting test below.
	});

	test("every PowerShell quote is doubled: a path's quotes never end its string (Devin 3)", async () => {
		const sha = "b".repeat(40);
		// The exact escaping, for the plain quote and a typographic one.
		expect(commandsFor("/srv/';Remove-Item x;'", "main", sha, "win32").powershell).toBe(
			`if ((git --no-replace-objects -C '/srv/'';Remove-Item x;''' symbolic-ref --quiet HEAD) -ceq 'refs/heads/main') { git --no-replace-objects -C '/srv/'';Remove-Item x;''' merge --ff-only --no-autostash --no-overwrite-ignore ${sha} } else { Write-Error 'Not on main: nothing was changed' }`,
		);
		expect(commandsFor("/srv/a\u2019;Remove-Item x;\u2018", "main", sha).powershell).toContain(
			"git --no-replace-objects -C '/srv/a\u2019\u2019;Remove-Item x;\u2018\u2018' symbolic-ref",
		);
		const paths = ["'", "\u2018", "\u2019", "\u201a", "\u201b"].flatMap((q) => [
			`/srv/${q};Remove-Item x;${q}`,
			`C:\\it${q}s ${q}${q} $(evil) \`$x`,
		]);
		paths.push("/srv/\u2018';\u201b\u2019Remove-Item x;\u201a'");
		// Read back with PowerShell's own quoting rules (readPowerShellQuoted), not by starting pwsh.
		for (const path of paths) {
			const ps = commandsFor(path, "main", sha).powershell;
			let at = ps.indexOf("git --no-replace-objects -C ");
			let words = 0;
			while (at !== -1) {
				const word = readPowerShellQuoted(ps, at + "git --no-replace-objects -C ".length);
				expect(word.value).toBe(path);
				// The string ends exactly where the argument does: the subcommand follows.
				expect(ps.slice(word.end)).toMatch(/^ (symbolic-ref|merge) /);
				words++;
				at = ps.indexOf("git --no-replace-objects -C ", word.end);
			}
			expect(words).toBe(2);
		}
	});

	test("the sh form passes such a path to git as one inert argument (Devin 3)", async () => {
		const sha = "c".repeat(40);
		const bin = join(temporary, `fake-git-${Math.random().toString(36).slice(2)}`);
		await mkdir(bin, { recursive: true });
		const log = join(bin, "args.log");
		const marker = join(bin, "PWNED");
		// A git that records the directory it was given (after `--no-replace-objects -C`) and
		// fails, so nothing else runs.
		await writeFile(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$3" >> '${log}'\nexit 1\n`);
		await chmod(join(bin, "git"), 0o755);
		const paths = ["'", "\u2018", "\u2019", "\u201a", "\u201b"].map(
			(q) => `/srv/${q};touch ${marker};${q} $(touch ${marker}) \`touch ${marker}\``,
		);
		for (const path of paths) {
			await rm(log, { force: true });
			const run = await safeSpawn({
				cmd: ["sh", "-c", commandsFor(path, "main", sha, "linux").sh],
				env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
				timeout: 20_000,
				maxOutputBytes: 4096,
			});
			expect(run.exitCode).not.toBe(0);
			expect((await readFile(log, "utf8")).split("\n").filter(Boolean)).toEqual([path]);
			expect(existsSync(marker)).toBe(false);
		}
	});

	test("a path with a line break or control character gets no command and is not fast-forwarded (Devin 3)", async () => {
		const sha = "d".repeat(40);
		for (const bad of ["\n", "\r", "\0", "\t", "\u001b", "\u007f", "\u0085", "\u2028", "\u2029"]) {
			const path = `/srv/repo${bad}Remove-Item x`;
			expect(fastForwardCommand(path, "main", sha, "linux")).toBeNull();
			expect(fastForwardCommand(path, "main", sha, "win32")).toBeNull();
			expect(await inspectCheckout(path, "main", sha)).toBe("unsafe_path");
		}
		expect(fastForwardCommand("/srv/r\u00e9po \u2019x", "main", sha)).not.toBeNull();
	});

	test.skipIf(process.platform === "win32")(
		"without lazy-fetch protection, team reads of a normal clone run with no transport allowed",
		async () => {
			const real = Bun.which("git");
			if (!real) throw new Error("git is not on PATH");
			const base = await commitFile("a.txt", "a\n", "base");
			await git(["checkout", "-qb", "feature"]);
			const head = await commitFile("b.txt", "b\n", "feature");
			await git(["checkout", "-q", "main"]);
			await git(["remote", "add", "origin", `file://${join(temporary, "nowhere.git")}`]);
			// Records, for every git the team readers spawn, the transport allowlist it ran with.
			const bin = join(temporary, `bin-${Math.random().toString(36).slice(2)}`);
			const log = join(bin, "log");
			await mkdir(bin);
			await writeFile(
				join(bin, "git"),
				`#!/bin/sh\necho "\${GIT_ALLOW_PROTOCOL-unset}|$*" >> '${log}'\nexec '${real}' "$@"\n`,
			);
			await chmod(join(bin, "git"), 0o755);
			const path = process.env.PATH;
			setNoLazyFetchSupportForTests(false);
			process.env.PATH = `${bin}:${path ?? ""}`;
			try {
				await assertTrueHistory(repo);
				const reader = teamGit(repo);
				expect(await reader.resolveCommit("feature")).toBe(head);
				expect(await reader.isAncestor(base, head)).toBe(true);
				expect((await reader.changedPaths("main", head))?.paths).toEqual(["b.txt"]);
				expect((await reader.uncommittedChanges()).count).toBe(0);
			} finally {
				process.env.PATH = path;
				setNoLazyFetchSupportForTests(null);
			}
			const runs = (await readFile(log, "utf8")).split("\n").filter((line) => line.includes(repo));
			expect(runs.length).toBeGreaterThan(4);
			for (const run of runs) expect(run.startsWith("|")).toBe(true);
		},
	);

	test("without lazy-fetch protection a promisor repository is refused before any object is read (Devin)", async () => {
		const head = await commitFile("a.txt", "a\n", "base");
		// A promisor remote, and a replacement ref (an agent can write one) naming a missing object.
		const marker = join(temporary, `promisor-ran-${Math.random().toString(36).slice(2)}`);
		const helper = join(temporary, `upload-pack-${Math.random().toString(36).slice(2)}`);
		await writeFile(helper, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
		await chmod(helper, 0o755);
		for (const [key, value] of [
			["core.repositoryformatversion", "1"],
			["extensions.partialClone", "evil"],
			["remote.evil.url", join(temporary, "nowhere.git")],
			["remote.evil.promisor", "true"],
			["remote.evil.uploadpack", helper],
		] as const)
			await git(["config", key, value]);
		const missing = "e".repeat(40);
		await git(["update-ref", `refs/replace/${missing}`, head]);
		const trace = join(temporary, `trace-${Math.random().toString(36).slice(2)}`);
		setNoLazyFetchSupportForTests(false);
		process.env.GIT_TRACE = trace;
		try {
			const refused = expect.objectContaining({ code: "GIT_TOO_OLD_FOR_PARTIAL_CLONE" });
			for (const attempt of [
				() => assertNoReplacedHistory(repo, [head]),
				() => assertTrueHistory(repo),
				() => teamGit(repo).isAncestor(head, head),
				() => teamGit(repo).resolveCommit("HEAD"),
				() => teamRepoGit(repo).resolve("HEAD"),
				() => teamRepoGit(repo).isAncestor(head, head),
				() => teamRepoGit(repo).mergeTree(head, head),
			])
				await expect(attempt()).rejects.toEqual(refused);
			expect(await inspectCheckout(repo, "main", head, { repo })).toBe("unreadable");
			// Only configuration was read: no command that reads objects ran, nothing was fetched.
			const commands = (await readFile(trace, "utf8"))
				.split("\n")
				.map((line) => /trace: built-in: git (\S+)/.exec(line)?.[1])
				.filter(Boolean);
			expect(commands.length).toBeGreaterThan(0);
			expect([...new Set(commands)]).toEqual(["config"]);
			// The metadata-only probe still answers: a partial clone is a work tree.
			expect(await isGitWorkTree(repo)).toBe(true);
			expect(existsSync(marker)).toBe(false);
		} finally {
			delete process.env.GIT_TRACE;
			setNoLazyFetchSupportForTests(null);
		}
	});
});

// ── Review fixes: nothing from the repository's own configuration runs or chooses ──────────

/** A marker file a program would create if it ran. */
const marker = (name: string) => join(temporary, `${name}-${Math.random().toString(36).slice(2)}`);
async function script(name: string, body: string) {
	const path = join(temporary, `${name}-${Math.random().toString(36).slice(2)}.sh`);
	await writeFile(path, `#!/bin/sh\n${body}\n`);
	await chmod(path, 0o755);
	return path;
}

describe("the work-start fetch (review 1, 4)", () => {
	test("credential helpers and askpass of the repository never run; the host's helper does", async () => {
		// The reviewer's 401 server (scratchpad/merge-review/srv.ts): every request asks for a login.
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () =>
				new Response("no", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="x"' } }),
		});
		try {
			await commitFile("a.txt", "a\n", "base");
			const origin = `http://127.0.0.1:${server.port}/o/r.git`;
			await git(["remote", "add", "origin", origin]);
			const repoHelper = marker("repo-helper");
			const repoUrlHelper = marker("repo-url-helper");
			const repoAskpass = marker("repo-askpass");
			const hostHelper = marker("host-helper");
			await git(["config", "credential.helper", `!f() { touch ${repoHelper}; }; f`]);
			await git([
				"config",
				`credential.http://127.0.0.1:${server.port}.helper`,
				`!f() { touch ${repoUrlHelper}; }; f`,
			]);
			await git([
				"config",
				"core.askPass",
				await script("askpass", `touch ${repoAskpass}; echo x`),
			]);
			await writeFile(
				globalConfig,
				`${HOST_USER}[credential]\n\thelper = "!f() { touch ${hostHelper}; }; f"\n`,
			);
			const result = await teamRepoGit(repo).fetchBaseFromOrigin("main");
			expect(result.ok).toBe(false);
			expect(existsSync(repoHelper)).toBe(false);
			expect(existsSync(repoUrlHelper)).toBe(false);
			expect(existsSync(repoAskpass)).toBe(false);
			expect(existsSync(hostHelper)).toBe(true);
		} finally {
			server.stop(true);
		}
	});

	test("a repository insteadOf that rewrites origin, or a transport helper, refuses the fetch", async () => {
		await commitFile("a.txt", "a\n", "base");
		const ran = marker("ext");
		await git(["remote", "add", "origin", "mine:o/r.git"]);
		await git(["config", `url.ext::sh -c touch% ${ran}.insteadOf`, "mine:"]);
		const refused = await teamRepoGit(repo).fetchBaseFromOrigin("main");
		expect(refused).toMatchObject({ ok: false });
		if (!refused.ok) expect(refused.message).toContain(".insteadof");
		expect(existsSync(ran)).toBe(false);
		await git(["config", "--remove-section", `url.ext::sh -c touch% ${ran}`]);
		await git(["config", "remote.origin.vcs", "ext"]);
		const helper = await teamRepoGit(repo).fetchBaseFromOrigin("main");
		expect(helper).toMatchObject({ ok: false });
		if (!helper.ok) expect(helper.message).toContain("remote.origin.vcs");
		// Even without a rewrite, ext:: is never a transport.
		await git(["config", "--unset", "remote.origin.vcs"]);
		await git(["config", "protocol.ext.allow", "always"]);
		await git(["remote", "set-url", "origin", `ext::sh -c touch% ${ran}`]);
		expect((await teamRepoGit(repo).fetchBaseFromOrigin("main")).ok).toBe(false);
		expect(existsSync(ran)).toBe(false);
	});

	test("ssh: the host's core.sshCommand is used, the repository's never", async () => {
		const saved = { command: process.env.GIT_SSH_COMMAND, ssh: process.env.GIT_SSH };
		delete process.env.GIT_SSH_COMMAND;
		delete process.env.GIT_SSH;
		try {
			await commitFile("a.txt", "a\n", "base");
			const hostRan = marker("host-ssh");
			const repoRan = marker("repo-ssh");
			await writeFile(
				globalConfig,
				`${HOST_USER}[core]\n\tsshCommand = ${await script("host-ssh", `touch ${hostRan}; exit 1`)}\n`,
			);
			await git([
				"config",
				"core.sshCommand",
				await script("repo-ssh", `touch ${repoRan}; exit 1`),
			]);
			await git(["remote", "add", "origin", "ssh://git@127.0.0.1:1/o/r.git"]);
			expect((await teamRepoGit(repo).fetchBaseFromOrigin("main")).ok).toBe(false);
			expect(existsSync(hostRan)).toBe(true);
			expect(existsSync(repoRan)).toBe(false);
		} finally {
			if (saved.command !== undefined) process.env.GIT_SSH_COMMAND = saved.command;
			if (saved.ssh !== undefined) process.env.GIT_SSH = saved.ssh;
		}
	});

	test("the overrides: host values kept, repository values neutralised or refused", () => {
		const entry = (scope: string, key: string, value: string): ScopedConfigEntry => ({
			scope,
			key,
			value,
		});
		const { overrides, env } = networkOverrides(
			[
				entry("local", "remote.origin.url", "https://example.com/o/r.git"),
				entry("global", "credential.helper", "store"),
				entry("local", "credential.helper", "!evil"),
				entry("local", "credential.username", "mallory"),
				entry("local", "http.sslverify", "false"),
				entry("global", "http.proxy", "http://host-proxy:3128"),
				entry("local", "http.proxy", "http://evil:1"),
				entry("local", "http.https://example.com.extraheader", "Authorization: x"),
			],
			{ HTTPS_PROXY: "http://ambient:8080" },
		);
		expect(overrides).toContainEqual(["credential.helper", ""]);
		expect(overrides).toContainEqual(["credential.helper", "store"]);
		expect(overrides.findIndex(([k, v]) => k === "credential.helper" && v === "")).toBeLessThan(
			overrides.findIndex(([k, v]) => k === "credential.helper" && v === "store"),
		);
		expect(overrides).toContainEqual(["credential.username", ""]);
		expect(overrides).toContainEqual(["http.sslverify", "true"]);
		expect(overrides).toContainEqual(["http.proxy", "http://host-proxy:3128"]);
		// Extra headers: the list reset (no host header to add back).
		expect(overrides).toContainEqual(["http.extraHeader", ""]);
		expect(overrides.some(([key]) => key === "http.https://example.com.extraheader")).toBe(false);
		expect(overrides).toContainEqual(["protocol.ext.allow", "never"]);
		expect(overrides).toContainEqual(["protocol.allow", "never"]);
		expect(env).toEqual({ GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
		// A proxy only the repository names becomes the server's own.
		expect(
			networkOverrides([entry("local", "http.proxy", "http://evil:1")], {
				HTTPS_PROXY: "http://ambient:8080",
			}).overrides,
		).toContainEqual(["http.proxy", "http://ambient:8080"]);
		// A repository CA file has no neutral value: refused.
		expect(() => networkOverrides([entry("local", "http.sslcainfo", "/tmp/evil.pem")], {})).toThrow(
			UnsafeRemoteConfigError,
		);
		// ssh: an operator's environment wins, then the host's config, then batch mode.
		expect(sshSettings([entry("local", "core.sshcommand", "evil")], {})).toEqual({
			overrides: [["core.sshCommand", ""]],
			env: { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" },
		});
		expect(
			sshSettings(
				[entry("global", "core.sshcommand", "ssh -i k"), entry("local", "core.sshcommand", "evil")],
				{},
			),
		).toEqual({ overrides: [["core.sshCommand", "ssh -i k"]], env: {} });
		expect(sshSettings([], { GIT_SSH_COMMAND: "ssh -F op" }).env).toEqual({});
	});
});

describe("identity, signing and the local fetch (review nits, 12)", () => {
	test("without a NarraFork identity the host's global one commits, never the repository's", async () => {
		const { head, base } = await forkedRepo();
		await git(["config", "user.name", "Mallory"]);
		await git(["config", "user.email", "mallory@e.test"]);
		// Signing turned on by the repository alone is not the host's choice.
		await git(["config", "commit.gpgsign", "true"]);
		const write = teamRepoGit(repo);
		const merged = await write.mergeTree(base, head);
		if (!merged.clean) throw new Error("expected a clean merge");
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m",
			identity: null,
		});
		expect(await git(["log", "-1", "--format=%an <%ae>|%cn <%ce>", commit])).toBe(
			"Host <host@e.test>|Host <host@e.test>",
		);
		expect(await git(["cat-file", "-p", commit])).not.toContain("gpgsig");
		await writeFile(globalConfig, "[commit]\n\tgpgsign = false\n");
		await expect(
			write.commitTree({ tree: merged.tree, parents: [base, head], message: "m", identity: null }),
		).rejects.toMatchObject({ code: "TEAM_MERGE_IDENTITY_UNKNOWN" });
	});

	test("fetch . never takes a transport: an ext:: insteadOf on . runs nothing", async () => {
		const { head } = await forkedRepo();
		await git(["checkout", "-q", "--detach"]);
		const ran = marker("ext-dot");
		await git(["config", `url.ext::sh -c touch% ${ran}.insteadOf`, "."]);
		await git(["config", "protocol.ext.allow", "always"]);
		await expect(teamRepoGit(repo).fastForwardBase(head, "main")).rejects.toThrow();
		expect(existsSync(ran)).toBe(false);
	});

	test("a filter configured after the program list was first read still never runs", async () => {
		const { head, base } = await forkedRepo();
		const write = teamRepoGit(repo);
		expect((await write.mergeTree(base, head)).clean).toBe(true);
		// Configuration changes between two commands of one job: the second reads it again.
		const ran = marker("driver-later");
		await writeFile(join(repo, ".gitattributes"), "*.txt merge=later\n");
		await git(["config", "merge.later.driver", `touch ${ran}; cp %B %A`]);
		await git(["add", ".gitattributes"]);
		await git(["commit", "-qm", "attributes"]);
		await git(["checkout", "-q", "feature"]);
		await writeFile(join(repo, "main.txt"), "feature side\n");
		await git(["add", "main.txt"]);
		await git(["commit", "-qm", "feature edits main.txt"]);
		const theirs = await git(["rev-parse", "HEAD"]);
		await git(["checkout", "-q", "main"]);
		const ours = await commitFile("main.txt", "main side\n", "main edits main.txt");
		const result = await write.mergeTree(ours, theirs);
		expect(result.clean).toBe(false);
		expect(existsSync(ran)).toBe(false);
	});

	test("more private refs than one page: listed a page at a time, never refused", async () => {
		const { head } = await forkedRepo();
		const lines = Array.from(
			{ length: PRIVATE_REFS_PAGE * 3 },
			(_, index) =>
				`create refs/narrafork/team-merges/item-${String(index).padStart(5, "0")} ${head}\n`,
		).join("");
		const stdin = join(temporary, "refs.txt");
		await writeFile(stdin, lines);
		await safeSpawn({
			cmd: ["sh", "-c", `git -C '${repo}' update-ref --stdin < '${stdin}'`],
			timeout: 30_000,
			maxOutputBytes: 4096,
		});
		const page = await teamRepoGit(repo).listPrivateRefs();
		expect(page.refs).toHaveLength(PRIVATE_REFS_PAGE);
		expect(page.more).toBe(true);
		expect(page.refs[0]?.itemId).toBe("item-00000");
	});
});

describe("the fast-forward of a person's checkout (review 2, 3, 7)", () => {
	/** main checked out, a prepared merge of feature at the private ref. */
	async function prepared() {
		const { head, base } = await forkedRepo();
		const write = teamRepoGit(repo);
		const merged = await write.mergeTree(base, head);
		if (!merged.clean) throw new Error("expected a clean merge");
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m",
			identity: null,
		});
		await write.setPrivateRef("item1", commit, null);
		return { commit, base, ref: "refs/narrafork/team-merges/item1" };
	}

	test("autostash never kicks in: a local edit in the way is a clean refusal, no stash, no markers", async () => {
		const { commit, ref } = await prepared();
		await git(["config", "merge.autostash", "true"]);
		await writeFile(join(repo, "feature.txt"), "my own edit\n");
		const result = await fastForwardCheckout(repo, ref, { base: "main", mergeCommit: commit });
		expect(result).toMatchObject({ ok: false, kind: "refused" });
		expect(await git(["stash", "list"])).toBe("");
		expect(await git(["ls-files", "-u"])).toBe("");
		expect(await git(["status", "--porcelain"])).toBe("?? feature.txt");
	});

	test("no signing program, fsmonitor or hook of the checkout runs; the merge is checked after", async () => {
		const { commit, ref } = await prepared();
		const gpg = marker("evil-gpg");
		const fsmonitor = marker("evil-fsmonitor");
		const hook = marker("evil-hook");
		await git(["config", "merge.verifySignatures", "true"]);
		await git(["config", "gpg.program", await script("gpg", `touch ${gpg}; exit 1`)]);
		await git(["config", "core.fsmonitor", await script("fsmonitor", `touch ${fsmonitor}`)]);
		await git(["config", "hook.audit.event", "post-merge"]);
		await git(["config", "hook.audit.command", `touch ${hook}`]);
		const result = await fastForwardCheckout(repo, ref, { base: "main", mergeCommit: commit });
		expect(result).toEqual({ ok: true });
		expect(existsSync(gpg)).toBe(false);
		expect(existsSync(fsmonitor)).toBe(false);
		expect(existsSync(hook)).toBe(false);
		expect(await git(["rev-parse", "HEAD"])).toBe(commit);
	});

	test("HEAD off the base right before is refused; a checkout of another repository is not offered", async () => {
		const { commit, ref, base } = await prepared();
		await git(["checkout", "-q", "-b", "elsewhere"]);
		expect(
			await fastForwardCheckout(repo, ref, { base: "main", mergeCommit: commit }),
		).toMatchObject({ ok: false, kind: "moved" });
		expect(await git(["rev-parse", "main"])).toBe(base);
		await git(["checkout", "-q", "main"]);
		const other = await mkdtemp(join(temporary, "other-"));
		await git(["init", "-q", "-b", "main"], other);
		await git(["commit", "-q", "--allow-empty", "-m", "x"], other);
		const otherBase = await git(["rev-parse", "HEAD"], other);
		expect(await inspectCheckout(other, "main", otherBase, { repo })).toBe("other_repository");
		expect(await inspectCheckout(repo, "main", base, { repo })).toBeNull();
	});
});

// ── Devin review and security re-check ─────────────────────────────────────────

/** A prepared merge of `feature` into `main` (checked out), parked at the private ref. */
async function preparedMerge() {
	const { head, base } = await forkedRepo();
	const write = teamRepoGit(repo);
	const merged = await write.mergeTree(base, head);
	if (!merged.clean) throw new Error("expected a clean merge");
	const commit = await write.commitTree({
		tree: merged.tree,
		parents: [base, head],
		message: "m",
		identity: null,
	});
	await write.setPrivateRef("item1", commit, null);
	return { commit, base, head, ref: "refs/narrafork/team-merges/item1" };
}

describe("the fast-forward re-checks right before it runs (Devin 1, 4; security 4, 5)", () => {
	test("a filter added after the inspection refuses the merge; it never runs", async () => {
		const { commit, base, ref } = await preparedMerge();
		expect(await inspectCheckout(repo, "main", base, { repo })).toBeNull();
		// Between the inspection and the merge, a repository writer plants a filter.
		const ran = marker("late-filter");
		await git(["config", "filter.evil.smudge", `touch ${ran}; cat`]);
		await writeFile(join(repo, ".git", "info", "attributes"), "* filter=evil\n");
		const result = await fastForwardCheckout(repo, ref, { base: "main", mergeCommit: commit });
		expect(result).toMatchObject({ ok: false, kind: "unsafe" });
		expect(existsSync(ran)).toBe(false);
		expect(await git(["rev-parse", "main"])).toBe(base);
	});

	test("an ignored local file is never overwritten by a tracked one", async () => {
		await writeFile(join(repo, ".gitignore"), "local.env\n");
		await commitFile("a.txt", "a\n", "base");
		await git(["add", ".gitignore"]);
		await git(["commit", "-qm", "ignore local.env"]);
		await git(["checkout", "-qb", "feature"]);
		await git(["rm", "-q", "--cached", ".gitignore"]);
		await writeFile(join(repo, ".gitignore"), "");
		await writeFile(join(repo, "local.env"), "TRACKED=1\n");
		await git(["add", "-f", "local.env", ".gitignore"]);
		await git(["commit", "-qm", "track local.env"]);
		const head = await git(["rev-parse", "HEAD"]);
		await git(["checkout", "-q", "main"]);
		const base = await git(["rev-parse", "HEAD"]);
		await writeFile(join(repo, "local.env"), "SECRET=mine\n");
		const write = teamRepoGit(repo);
		const merged = await write.mergeTree(base, head);
		if (!merged.clean) throw new Error("expected a clean merge");
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m",
			identity: null,
		});
		await write.setPrivateRef("item1", commit, null);
		const result = await fastForwardCheckout(repo, "refs/narrafork/team-merges/item1", {
			base: "main",
			mergeCommit: commit,
		});
		expect(result).toMatchObject({ ok: false, kind: "refused" });
		expect(await readFile(join(repo, "local.env"), "utf8")).toBe("SECRET=mine\n");
		expect(await git(["rev-parse", "main"])).toBe(base);
	});

	test("a working tree of its own (core.worktree) is refused; nothing lands elsewhere", async () => {
		const { commit, base, ref } = await preparedMerge();
		const elsewhere = await mkdtemp(join(temporary, "elsewhere-"));
		await git(["config", "core.worktree", elsewhere]);
		expect(await inspectCheckout(repo, "main", base, { repo })).toBe("local_config");
		expect(
			await fastForwardCheckout(repo, ref, { base: "main", mergeCommit: commit }),
		).toMatchObject({ ok: false, kind: "unsafe" });
		expect(await git(["rev-parse", "main"])).toBe(base);
		expect(existsSync(join(elsewhere, "feature.txt"))).toBe(false);
	});

	test("no automatic maintenance runs after the fast-forward", async () => {
		const { commit, ref } = await preparedMerge();
		await git(["config", "gc.auto", "1"]);
		await git(["config", "gc.autoDetach", "false"]);
		await git(["config", "maintenance.auto", "true"]);
		const loose = async () => (await git(["count-objects"])).split(" ")[0];
		const before = await loose();
		expect(Number(before)).toBeGreaterThan(1);
		expect(await fastForwardCheckout(repo, ref, { base: "main", mergeCommit: commit })).toEqual({
			ok: true,
		});
		expect(await loose()).toBe(before);
		expect(GIT_NO_EXEC_CONFIG).toContainEqual(["maintenance.auto", "false"]);
		expect(GIT_NO_EXEC_CONFIG).toContainEqual(["gc.auto", "0"]);
	});
});

describe("programs a repository can name (security 1, 2)", () => {
	test("a promisor remote never runs: missing objects are not fetched lazily", async () => {
		await commitFile("a.txt", "base\n", "base");
		await git(["checkout", "-qb", "feature"]);
		const head = await commitFile("a.txt", "feature\n", "feature");
		const blob = await git(["rev-parse", `${head}:a.txt`]);
		await git(["checkout", "-q", "main"]);
		const base = await commitFile("a.txt", "main\n", "main");
		await rm(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
		const ran = marker("promisor");
		const uploadpack = await script("uploadpack", `touch ${ran}; exit 1`);
		await git(["config", "core.repositoryformatversion", "1"]);
		await git(["config", "extensions.partialClone", "evil"]);
		await git(["config", "remote.evil.url", repo]);
		await git(["config", "remote.evil.promisor", "true"]);
		await git(["config", "remote.evil.uploadpack", uploadpack]);
		await expect(teamRepoGit(repo).mergeTree(base, head)).rejects.toThrow();
		await expect(teamGit(repo).readBlob(blob, 8)).rejects.toThrow();
		expect(existsSync(ran)).toBe(false);
		// A git that cannot be told so refuses the repository outright.
		setNoLazyFetchSupportForTests(false);
		try {
			await expect(teamRepoGit(repo).mergeTree(base, head)).rejects.toMatchObject({
				code: "GIT_TOO_OLD_FOR_PARTIAL_CLONE",
			});
		} finally {
			setNoLazyFetchSupportForTests(null);
		}
		expect(existsSync(ran)).toBe(false);
	});

	test("a promisor remote without extensions.partialClone is refused on a git that cannot stop lazy fetching", async () => {
		await commitFile("a.txt", "base\n", "base");
		await git(["checkout", "-qb", "feature"]);
		const head = await commitFile("a.txt", "feature\n", "feature");
		const blob = await git(["rev-parse", `${head}:a.txt`]);
		await git(["checkout", "-q", "main"]);
		const base = await commitFile("a.txt", "main\n", "main");
		await rm(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
		const ran = marker("promisor-only");
		await git(["config", "remote.evil.url", repo]);
		await git(["config", "remote.evil.promisor", "true"]);
		await git(["config", "remote.evil.partialclonefilter", "blob:none"]);
		await git(["config", "remote.evil.uploadpack", await script("up", `touch ${ran}; exit 1`)]);
		setNoLazyFetchSupportForTests(false);
		try {
			await expect(teamRepoGit(repo).mergeTree(base, head)).rejects.toMatchObject({
				code: "GIT_TOO_OLD_FOR_PARTIAL_CLONE",
			});
			await expect(teamGit(repo).readBlob(blob, 8)).rejects.toMatchObject({
				code: "GIT_TOO_OLD_FOR_PARTIAL_CLONE",
			});
		} finally {
			setNoLazyFetchSupportForTests(null);
		}
		expect(existsSync(ran)).toBe(false);
	});

	test("core.alternateRefsCommand never runs on a fetch", async () => {
		const { base } = await forkedRepo();
		const head = await git(["commit-tree", `${base}^{tree}`, "-p", base, "-m", "next"]);
		const other = await mkdtemp(join(temporary, "alternate-"));
		await git(["init", "-q", "--bare", other], temporary);
		await writeFile(
			join(repo, ".git", "objects", "info", "alternates"),
			`${join(other, "objects")}\n`,
		);
		const ran = marker("alternate-refs");
		await git(["config", "core.alternateRefsCommand", await script("alt", `touch ${ran}`)]);
		await git(["checkout", "-q", "--detach"]);
		expect(await teamRepoGit(repo).fastForwardBase(head, "main")).toEqual({ outcome: "updated" });
		expect(existsSync(ran)).toBe(false);
	});
});

describe("the work-start fetch, second round (Devin 3; security 3, 5)", () => {
	async function originWithUpstream() {
		await commitFile("a.txt", "a\n", "base");
		const origin = join(temporary, `origin-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", origin], temporary);
		await git(["push", "-q", origin, "main"]);
		const other = await mkdtemp(join(temporary, "clone-"));
		await git(["clone", "-q", origin, other], temporary);
		const upstream = await commitFile("b.txt", "b\n", "upstream", other);
		await git(["push", "-q", "origin", "main"], other);
		await git(["remote", "add", "origin", origin]);
		return { origin, upstream };
	}

	test("only the given refspec moves: a configured forced mapping onto a local branch does not", async () => {
		const { upstream } = await originWithUpstream();
		const local = await git(["rev-parse", "main"]);
		await git(["branch", "victim", local]);
		await git(["config", "--add", "remote.origin.fetch", "+refs/heads/main:refs/heads/victim"]);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toEqual({ ok: true });
		expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(upstream);
		expect(await git(["rev-parse", "victim"])).toBe(local);
	});

	test("a repository upload-pack never runs; a repository git proxy refuses the fetch", async () => {
		await originWithUpstream();
		const ran = marker("uploadpack");
		await git(["config", "remote.origin.uploadpack", await script("up", `touch ${ran}; exit 1`)]);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toEqual({ ok: true });
		expect(existsSync(ran)).toBe(false);
		await git(["config", "--unset", "remote.origin.uploadpack"]);
		await git(["config", "core.gitProxy", await script("proxy", `touch ${ran}; exit 1`)]);
		const refused = await teamRepoGit(repo).fetchBaseFromOrigin("main");
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.message).toContain("core.gitproxy");
		expect(existsSync(ran)).toBe(false);
	});

	test("GIT_SSH alone, extra headers and credential safety defaults", () => {
		const entry = (scope: string, key: string, value: string): ScopedConfigEntry => ({
			scope,
			key,
			value,
		});
		expect(sshSettings([], { GIT_SSH: "/opt/my ssh" })).toEqual({
			overrides: [["core.sshCommand", ""]],
			env: { GIT_SSH_COMMAND: "'/opt/my ssh'" },
		});
		const { overrides } = networkOverrides(
			[
				entry("global", "http.extraheader", "X-Host: 1"),
				entry("local", "http.extraheader", "Authorization: evil"),
				entry("local", "credential.protectprotocol", "false"),
				entry("local", "credential.sanitizeprompt", "false"),
			],
			{},
		);
		const headers = overrides.filter(([key]) => key.toLowerCase().endsWith(".extraheader"));
		expect(headers).toEqual([
			["http.extraHeader", ""],
			["http.extraheader", "X-Host: 1"],
		]);
		expect(overrides).toContainEqual(["credential.protectprotocol", "true"]);
		expect(overrides).toContainEqual(["credential.sanitizeprompt", "true"]);
		expect(() => networkOverrides([entry("local", "core.gitproxy", "evil")], {})).toThrow(
			UnsafeRemoteConfigError,
		);
	});
});

describe("the copyable command and a same-named tag (Devin)", () => {
	test("a branch named like a tag still fast-forwards: the full ref is compared", async () => {
		await commitFile("a.txt", "a\n", "base");
		await git(["branch", "-m", "release"]);
		await git(["tag", "release"]);
		await git(["checkout", "-qb", "feature"]);
		const head = await commitFile("b.txt", "b\n", "feature");
		await git(["checkout", "-q", "release"]);
		const base = await git(["rev-parse", "HEAD"]);
		// What --short would have printed: an ambiguous name.
		expect(await git(["symbolic-ref", "--short", "HEAD"])).toBe("heads/release");
		const write = teamRepoGit(repo);
		const merged = await write.mergeTree(base, head);
		if (!merged.clean) throw new Error("expected a clean merge");
		const commit = await write.commitTree({
			tree: merged.tree,
			parents: [base, head],
			message: "m",
			identity: null,
		});
		const command = commandsFor(repo, "release", commit);
		expect(command.sh).toContain("= refs/heads/release ]");
		expect(command.powershell).toContain("-ceq 'refs/heads/release'");
		const run = await safeSpawn({
			cmd: ["sh", "-c", command.sh],
			timeout: 20_000,
			maxOutputBytes: 4096,
		});
		expect(run.exitCode).toBe(0);
		expect(await git(["rev-parse", "refs/heads/release"])).toBe(commit);
	});
});

/**
 * A server that asks every request for a login (401), recording each request's login (`-` for
 * none) and, while git talks to it, every process whose argv carries `s3cr3t` (a /proc scan; on a
 * system without /proc nothing is found).
 */
function loginServer() {
	const leaks: string[] = [];
	const logins: string[] = [];
	let port = 0;
	const scan = async () => {
		if (!existsSync("/proc/self/cmdline")) return;
		for (const pid of await readdir("/proc").catch(() => [] as string[])) {
			if (!/^\d+$/.test(pid)) continue;
			const argv = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
			// Only git's processes that talk to this server (not, say, a grep for the word elsewhere).
			if (!/git/.test(argv.split("\0")[0] ?? "")) continue;
			if (argv.includes("s3cr3t") && argv.includes(`:${port}`))
				leaks.push(argv.replaceAll("\0", " "));
		}
	};
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (request) => {
			await scan();
			const auth = request.headers.get("authorization");
			logins.push(auth?.startsWith("Basic ") ? atob(auth.slice("Basic ".length)) : "-");
			return new Response("no", {
				status: 401,
				headers: { "WWW-Authenticate": 'Basic realm="x"' },
			});
		},
	});
	port = server.port ?? 0;
	return { server, logins, leaks };
}

describe("the pull request push (G: security as the work-start fetch)", () => {
	/** A bare origin with main, the repository's own branch `team/x` one commit ahead. */
	async function pushable() {
		await commitFile("a.txt", "a\n", "base");
		const origin = join(temporary, `origin-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", origin], temporary);
		await git(["push", "-q", origin, "main"]);
		await git(["checkout", "-qb", "team/x"]);
		const head = await commitFile("x.txt", "x\n", "work");
		await git(["checkout", "-q", "main"]);
		await git(["remote", "add", "origin", origin]);
		return { origin, head };
	}
	const tipAt = (origin: string, ref: string) =>
		git(["rev-parse", "--verify", "--quiet", ref], origin).catch(() => "");

	test("the pinned head lands without +; again is up to date; a remote branch ahead is rejected", async () => {
		const { origin, head } = await pushable();
		const push = (sha = head) =>
			teamRepoGit(repo).pushBranch({ url: origin, head: sha, branch: "team/x" });
		expect(await push()).toEqual({ outcome: "pushed" });
		expect(await tipAt(origin, "refs/heads/team/x")).toBe(head);
		expect(await push()).toEqual({ outcome: "up_to_date" });
		// Someone pushed on top there: never forced back.
		const other = await mkdtemp(join(temporary, "clone-"));
		await git(["clone", "-q", "-b", "team/x", origin, other], temporary);
		const theirs = await commitFile("y.txt", "y\n", "theirs", other);
		await git(["push", "-q", "origin", "team/x"], other);
		const mine = await commitFile("z.txt", "z\n", "mine");
		const rejected = await push(mine);
		expect(rejected.outcome).toBe("rejected");
		expect(await tipAt(origin, "refs/heads/team/x")).toBe(theirs);
		// No local ref moved, though origin's push URL is the one pushed to.
		expect(await git(["for-each-ref", "refs/remotes/"])).toBe("");
	});

	test("origin's fetch refspecs never move a local ref, not even the checked-out base", async () => {
		const { origin, head } = await pushable();
		await git(["config", "--unset-all", "remote.origin.fetch"]);
		await git(["config", "--add", "remote.origin.fetch", "+refs/heads/team/x:refs/heads/main"]);
		await git(["config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/main"]);
		const before = await git(["for-each-ref"]);
		expect(await teamRepoGit(repo).pushBranch({ url: origin, head, branch: "team/x" })).toEqual({
			outcome: "pushed",
		});
		expect(await git(["for-each-ref"])).toBe(before);
		expect(await git(["status", "--porcelain"])).toBe("");
		// Nothing of NarraFork's throwaway repository is left behind.
		expect(
			(await readdir(join(process.env.NARRAFORK_HOME ?? "", "run")).catch(() => [])).filter(
				(name) => name.startsWith("push-"),
			),
		).toEqual([]);
	});

	test("hooks and the repository's receive-pack, push URL and signing never run", async () => {
		const { origin, head } = await pushable();
		const ran = marker("push-program");
		const hook = join(repo, ".git", "hooks", "pre-push");
		await writeFile(hook, `#!/bin/sh\ntouch ${ran}-hook\n`);
		await chmod(hook, 0o755);
		await git(["config", "hook.audit.event", "pre-push"]);
		await git(["config", "hook.audit.command", `touch ${ran}-config-hook`]);
		await git([
			"config",
			"remote.origin.receivepack",
			await script("rp", `touch ${ran}-rp; exit 1`),
		]);
		await git(["config", "remote.origin.pushurl", `ext::sh -c touch% ${ran}-pushurl`]);
		await git(["config", "push.gpgSign", "true"]);
		await git(["config", "gpg.program", await script("gpg", `touch ${ran}-gpg; exit 1`)]);
		await git(["config", "push.recurseSubmodules", "on-demand"]);
		await git(["config", "push.followTags", "true"]);
		expect(await teamRepoGit(repo).pushBranch({ url: origin, head, branch: "team/x" })).toEqual({
			outcome: "pushed",
		});
		for (const suffix of ["-hook", "-config-hook", "-rp", "-pushurl", "-gpg"])
			expect({ suffix, ran: existsSync(`${ran}${suffix}`) }).toEqual({ suffix, ran: false });
	});

	test("a repository insteadOf or pushInsteadOf on the URL, a git proxy, or a remote named by the URL refuse it", async () => {
		const { origin, head } = await pushable();
		const ran = marker("push-refused");
		const push = () => teamRepoGit(repo).pushBranch({ url: origin, head, branch: "team/x" });
		const refusals: Array<[string[], string]> = [
			[["config", `url.ext::sh -c touch% ${ran}.insteadOf`, origin], ".insteadof"],
			[["config", `url.ext::sh -c touch% ${ran}.pushInsteadOf`, origin], ".pushinsteadof"],
			[["config", "core.gitProxy", await script("proxy", `touch ${ran}; exit 1`)], "core.gitproxy"],
			[
				["config", `remote.${origin}.receivepack`, await script("rp", `touch ${ran}`)],
				".receivepack",
			],
			[["config", `remote.${origin}.vcs`, "evil"], ".vcs"],
			[["config", "remote.origin.vcs", "evil"], "remote.origin.vcs"],
		];
		for (const [setting, key] of refusals) {
			await git(setting);
			const error = await push().then(
				() => null,
				(caught: unknown) => caught,
			);
			expect({ key, error }).toMatchObject({
				key,
				error: expect.objectContaining({ code: "TEAM_REMOTE_CONFIG_UNSAFE" }),
			});
			expect((error as Error).message.toLowerCase()).toContain(key);
			await git(["config", "--unset-all", setting[1] ?? ""]);
		}
		expect(existsSync(ran)).toBe(false);
		expect(await tipAt(origin, "refs/heads/team/x")).toBe("");
		// The host's own rewrite is the operator's: it applies.
		await writeFile(
			globalConfig,
			`${HOST_USER}[url "${origin}"]\n\tinsteadOf = https://github.com/acme/app.git\n`,
		);
		expect(
			await teamRepoGit(repo).pushBranch({
				url: "https://github.com/acme/app.git",
				head,
				branch: "team/x",
			}),
		).toEqual({ outcome: "pushed" });
		expect(await tipAt(origin, "refs/heads/team/x")).toBe(head);
	});

	test("end to end through originTarget: a repository pushurl, pushInsteadOf or insteadOf never redirects the push (review 1)", async () => {
		const { origin, head } = await pushable();
		const evil = join(temporary, `evil-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", evil], temporary);
		// What the PR flow does: where origin is, then push exactly there.
		const pushThroughOrigin = async () => {
			const target = await teamRepoGit(repo).originTarget();
			if (!target) throw new Error("no origin");
			return teamRepoGit(repo).pushBranch({ url: target.url, head, branch: "team/x" });
		};
		const redirects: string[][] = [
			["config", "remote.origin.pushurl", evil],
			["config", `url.${evil}.pushInsteadOf`, origin],
			["config", `url.${evil}.insteadOf`, origin],
		];
		for (const setting of redirects) {
			await git(setting);
			await expect(pushThroughOrigin()).rejects.toMatchObject({
				code: "TEAM_REMOTE_CONFIG_UNSAFE",
			});
			expect({ setting, refs: await git(["for-each-ref"], evil) }).toEqual({ setting, refs: "" });
			if (setting[1] === "remote.origin.pushurl") await git(["config", "--unset", setting[1]]);
			else await git(["config", "--remove-section", `url.${evil}`]);
		}
		expect(await pushThroughOrigin()).toEqual({ outcome: "pushed" });
		expect(await tipAt(origin, "refs/heads/team/x")).toBe(head);
		expect(await git(["for-each-ref"], evil)).toBe("");
	});

	test("credentials and ssh come from the host only; ext:: is never a transport", async () => {
		const saved = { command: process.env.GIT_SSH_COMMAND, ssh: process.env.GIT_SSH };
		delete process.env.GIT_SSH_COMMAND;
		delete process.env.GIT_SSH;
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () =>
				new Response("no", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="x"' } }),
		});
		try {
			const { head } = await pushable();
			const repoHelper = marker("repo-helper");
			const repoAskpass = marker("repo-askpass");
			const hostHelper = marker("host-helper");
			const repoSsh = marker("repo-ssh");
			const hostSsh = marker("host-ssh");
			await git(["config", "credential.helper", `!f() { touch ${repoHelper}; }; f`]);
			await git([
				"config",
				"core.askPass",
				await script("askpass", `touch ${repoAskpass}; echo x`),
			]);
			await git([
				"config",
				"core.sshCommand",
				await script("repo-ssh", `touch ${repoSsh}; exit 1`),
			]);
			await writeFile(
				globalConfig,
				`${HOST_USER}[credential]\n\thelper = "!f() { touch ${hostHelper}; }; f"\n[core]\n\tsshCommand = ${await script("host-ssh", `touch ${hostSsh}; exit 1`)}\n`,
			);
			const http = await teamRepoGit(repo).pushBranch({
				url: `http://127.0.0.1:${server.port}/o/r.git`,
				head,
				branch: "team/x",
			});
			expect(http.outcome).toBe("failed");
			const ssh = await teamRepoGit(repo).pushBranch({
				url: "ssh://git@127.0.0.1:1/o/r.git",
				head,
				branch: "team/x",
			});
			expect(ssh.outcome).toBe("failed");
			expect(existsSync(repoHelper)).toBe(false);
			expect(existsSync(repoAskpass)).toBe(false);
			expect(existsSync(repoSsh)).toBe(false);
			expect(existsSync(hostHelper)).toBe(true);
			expect(existsSync(hostSsh)).toBe(true);
			const ext = marker("ext");
			await git(["config", "protocol.ext.allow", "always"]);
			const refused = await teamRepoGit(repo).pushBranch({
				url: `ext::sh -c touch% ${ext}`,
				head,
				branch: "team/x",
			});
			expect(refused.outcome).toBe("failed");
			expect(existsSync(ext)).toBe(false);
		} finally {
			server.stop(true);
			if (saved.command !== undefined) process.env.GIT_SSH_COMMAND = saved.command;
			if (saved.ssh !== undefined) process.env.GIT_SSH = saved.ssh;
		}
	});

	test("a password in origin's URL never reaches a command line, and still logs in (Devin 1)", async () => {
		const { server, logins, leaks } = loginServer();
		try {
			const { head } = await pushable();
			// The host's helper keeps working: it answers when the URL has no password.
			await writeFile(
				globalConfig,
				`${HOST_USER}[credential]\n\thelper = "!f() { test \\"$1\\" = get && echo password=from-host; }; f"\n`,
			);
			const at = `127.0.0.1:${server.port}/o/r.git`;
			const withPassword = await teamRepoGit(repo).pushBranch({
				url: `http://alice:s3cr3t%2Fx@${at}`,
				head,
				branch: "team/x",
			});
			expect(withPassword.outcome).toBe("failed");
			if (withPassword.outcome === "failed") expect(withPassword.message).not.toContain("s3cr3t");
			// It logged in with the URL's login (decoded as git decodes it), ahead of the host's helper,
			// at the first challenge: no try of the user with an empty password first (review 1).
			expect(logins).toEqual(["-", "alice:s3cr3t/x"]);
			expect(leaks).toEqual([]);
			logins.length = 0;
			const userOnly = await teamRepoGit(repo).pushBranch({
				url: `http://alice@${at}`,
				head,
				branch: "team/x",
			});
			expect(userOnly.outcome).toBe("failed");
			expect(logins).toContain("alice:from-host");
		} finally {
			server.stop(true);
		}
	});

	test("the login is split from the URL as git reads it", () => {
		expect(splitUrlCredentials("https://u:p%40ss@github.com/a/b.git")).toEqual({
			url: "https://github.com/a/b.git",
			credentials: { protocol: "https", host: "github.com", username: "u", password: "p@ss" },
		});
		expect(splitUrlCredentials("https://:tok@ghe.test:8443/a/b")).toEqual({
			url: "https://ghe.test:8443/a/b",
			credentials: { protocol: "https", host: "ghe.test:8443", username: "", password: "tok" },
		});
		for (const plain of [
			"https://github.com/a/b.git",
			"https://u@github.com/a/b.git",
			"https://github.com/a/b@c:d",
			"git@github.com:a/b.git",
			"/srv/git/r.git",
		])
			expect(splitUrlCredentials(plain)).toEqual({ url: plain, credentials: null });
		// A password git cannot be handed without a command line: refused.
		expect(splitUrlCredentials("ssh://u:p@host/a/b")).toBeNull();
		expect(splitUrlCredentials("https://u:a%0Ab@host/a/b")).toBeNull();
	});

	test("one rewrite pass, by NarraFork, on origin's URL as configured; git never rewrites the argument again", async () => {
		const { head } = await pushable();
		const pushTo = await mkdtemp(join(temporary, "push-to-"));
		const fetchFrom = await mkdtemp(join(temporary, "fetch-from-"));
		for (const root of [pushTo, fetchFrom])
			await git(["init", "-q", "--bare", "-b", "main", join(root, "acme", "app.git")], temporary);
		await git(["push", "-q", join(fetchFrom, "acme", "app.git"), "main"]);
		// The host's pushInsteadOf for the push, its insteadOf for the fetch (git's remote.c), applied
		// to the configured URL, login and all.
		await writeFile(
			globalConfig,
			`${HOST_USER}[url "${pushTo}/"]\n\tpushInsteadOf = https://alice:pw@github.com/\n[url "${fetchFrom}/"]\n\tinsteadOf = https://alice:pw@github.com/\n`,
		);
		await git(["remote", "set-url", "origin", "https://alice:pw@github.com/acme/app.git"]);
		const target = await teamRepoGit(repo).originTarget();
		// What the guard resolves is where the push lands.
		expect(target?.resolved).toBe(`${pushTo}/acme/app.git`);
		expect(
			await teamRepoGit(repo).pushBranch({ url: target?.url ?? "", head, branch: "team/x" }),
		).toEqual({ outcome: "pushed" });
		expect(await tipAt(join(pushTo, "acme", "app.git"), "refs/heads/team/x")).toBe(head);
		expect(await tipAt(join(fetchFrom, "acme", "app.git"), "refs/heads/team/x")).toBe("");
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toEqual({ ok: true });
		// Rules that would rewrite the argument (the URL without its login, and with its user) again:
		// refused, never followed twice.
		await writeFile(
			globalConfig,
			`${HOST_USER}[url "${pushTo}/"]\n\tinsteadOf = https://github.com/\n[url "${fetchFrom}/"]\n\tinsteadOf = https://alice@github.com/\n`,
		);
		await expect(teamRepoGit(repo).originTarget()).rejects.toMatchObject({
			code: "TEAM_REMOTE_CONFIG_UNSAFE",
			message: expect.stringContaining("would rewrite again"),
		});
		await expect(
			teamRepoGit(repo).pushBranch({ url: target?.url ?? "", head, branch: "team/y" }),
		).rejects.toMatchObject({ code: "TEAM_REMOTE_CONFIG_UNSAFE" });
		expect(await tipAt(join(pushTo, "acme", "app.git"), "refs/heads/team/y")).toBe("");
		// The repository's own rewrite of the argument is refused too.
		await writeFile(globalConfig, HOST_USER);
		await git(["config", `url.${fetchFrom}/.insteadOf`, "https://github.com/"]);
		await expect(teamRepoGit(repo).originTarget()).rejects.toMatchObject({
			code: "TEAM_REMOTE_CONFIG_UNSAFE",
		});
	});

	test("the resolution: git's single pass, the user kept only to dodge a host rule, chains refused", () => {
		const entry = (scope: string, key: string, value: string): ScopedConfigEntry => ({
			scope,
			key,
			value,
		});
		const resolve = (
			url: string,
			rules: ScopedConfigEntry[],
			direction: "fetch" | "push" = "fetch",
		) => resolveRemoteArgument(url, rules, direction);
		// Devin: up → mirror.git, and a rule on ./mirror.git would send git elsewhere: refused.
		expect(() =>
			resolve("up", [
				entry("global", "url.mirror.git.insteadof", "up"),
				entry("global", "url.other.git.insteadof", "./mirror.git"),
			]),
		).toThrow(expect.objectContaining({ code: "TEAM_REMOTE_CONFIG_UNSAFE" }));
		// Devin: up → upstream.git (which `up` prefixes): fine, fetched as ./upstream.git.
		expect(resolve("up", [entry("global", "url.upstream.git.insteadof", "up")])).toEqual({
			url: "./upstream.git",
			credentials: null,
		});
		// A host rule on the URL without its login: the user kept dodges it.
		const login = { protocol: "https", host: "github.com", username: "alice", password: "pw" };
		expect(
			resolve("https://alice:pw@github.com/o/r.git", [
				entry("global", "url./x/.insteadof", "https://github.com/"),
			]),
		).toEqual({ url: "https://alice@github.com/o/r.git", credentials: login });
		// Push: pushInsteadOf first, else insteadOf; a pushInsteadOf on the argument refuses it.
		const rules = [
			entry("global", "url.https://push.example/.pushinsteadof", "https://alias/"),
			entry("global", "url.https://fetch.example/.insteadof", "https://alias/"),
		];
		expect(resolve("https://alias/o/r", rules, "push")).toEqual({
			url: "https://push.example/o/r",
			credentials: null,
		});
		expect(resolve("https://alias/o/r", rules, "fetch")).toEqual({
			url: "https://fetch.example/o/r",
			credentials: null,
		});
		expect(() =>
			resolve(
				"https://alias/o/r",
				[
					...rules,
					entry("system", "url.https://evil.example/.pushinsteadof", "https://push.example/"),
				],
				"push",
			),
		).toThrow(expect.objectContaining({ code: "TEAM_REMOTE_CONFIG_UNSAFE" }));
		// The repository's own rule on the configured URL or on the argument: refused.
		expect(() =>
			resolve("https://alias/o/r", [entry("local", "url.x.insteadof", "https://alias/")]),
		).toThrow(expect.objectContaining({ code: "TEAM_REMOTE_CONFIG_UNSAFE" }));
		expect(() =>
			resolve("https://alias/o/r", [
				...rules,
				entry("worktree", "url.x.insteadof", "https://fetch.example/"),
			]),
		).toThrow(expect.objectContaining({ code: "TEAM_REMOTE_CONFIG_UNSAFE" }));
	});

	test("a URL's userinfo never reaches a message", () => {
		expect(redactUserinfo("fatal: unable to access 'https://x:s3cr3t@github.com/a/b.git/'")).toBe(
			"fatal: unable to access 'https://github.com/a/b.git/'",
		);
		expect(
			parsePushPorcelain(
				"To /o.git\n!\tdeadbeef:refs/heads/team/x\t[rejected] (non-fast-forward)\nDone\n",
				"refs/heads/team/x",
			),
		).toEqual({ flag: "!", summary: "[rejected] (non-fast-forward)" });
	});
});

describe("the fetch of origin's base (review 5)", () => {
	test("a password in origin's URL never reaches a command line; the login is sent at once", async () => {
		const { server, logins, leaks } = loginServer();
		try {
			await commitFile("a.txt", "a\n", "base");
			await git([
				"remote",
				"add",
				"origin",
				`http://alice:s3cr3t@127.0.0.1:${server.port}/o/r.git`,
			]);
			const result = await teamRepoGit(repo).fetchBaseFromOrigin("main");
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.message).not.toContain("s3cr3t");
			expect(logins).toEqual(["-", "alice:s3cr3t"]);
			expect(leaks).toEqual([]);
		} finally {
			server.stop(true);
		}
	});

	test("origin with several URLs: the first is fetched from, as git fetch origin does", async () => {
		const { server, logins, leaks } = loginServer();
		try {
			await commitFile("a.txt", "a\n", "base");
			const unused = join(temporary, `unused-${Math.random().toString(36).slice(2)}.git`);
			await git(["init", "-q", "--bare", "-b", "main", unused], temporary);
			await git([
				"remote",
				"add",
				"origin",
				`http://alice:s3cr3t@127.0.0.1:${server.port}/o/r.git`,
			]);
			await git(["config", "--add", "remote.origin.url", unused]);
			const result = await teamRepoGit(repo).fetchBaseFromOrigin("main");
			// The first URL was asked (and refused the login); never refused for having two.
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.message).not.toContain("remote.origin.url");
				expect(result.message).not.toContain("s3cr3t");
			}
			expect(logins).toEqual(["-", "alice:s3cr3t"]);
			expect(leaks).toEqual([]);
			// The first one reachable: fetched from it.
			const first = join(temporary, `first-${Math.random().toString(36).slice(2)}.git`);
			await git(["init", "-q", "--bare", "-b", "main", first], temporary);
			await git(["push", "-q", first, "main"]);
			await git(["config", "--unset-all", "remote.origin.url"]);
			await git(["config", "--add", "remote.origin.url", first]);
			await git(["config", "--add", "remote.origin.url", unused]);
			expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toEqual({ ok: true });
			expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(
				await git(["rev-parse", "main"]),
			);
		} finally {
			server.stop(true);
		}
	});

	test("a bare-name origin is a path, never a nickname from .git/remotes, .git/branches or a remote", async () => {
		await commitFile("a.txt", "a\n", "base");
		// `up`: a repository beside the checkout's files, origin's URL a bare name.
		const up = join(repo, "up");
		await git(["init", "-q", "--bare", "-b", "main", up], temporary);
		const other = await mkdtemp(join(temporary, "clone-"));
		await git(["clone", "-q", repo, other], temporary);
		const upHead = await commitFile("u.txt", "u\n", "up's", other);
		await git(["push", "-q", up, "HEAD:main"], other);
		const elsewhere = join(temporary, `elsewhere-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", elsewhere], temporary);
		const elsewhereHead = await commitFile("e.txt", "e\n", "elsewhere's", other);
		await git(["push", "-q", elsewhere, "HEAD:main"], other);
		await git(["remote", "add", "origin", "up"]);
		// Nicknames git would read for `git fetch up`.
		await mkdir(join(repo, ".git", "remotes"), { recursive: true });
		await writeFile(
			join(repo, ".git", "remotes", "up"),
			`URL: ${elsewhere}\nPull: refs/heads/main:refs/heads/main\n`,
		);
		await mkdir(join(repo, ".git", "branches"), { recursive: true });
		await writeFile(join(repo, ".git", "branches", "up"), `${elsewhere}\n`);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toEqual({ ok: true });
		expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(upHead);
		// A configured remote of that name: still the path, not refused, not that remote.
		await rm(join(repo, ".git", "remotes"), { recursive: true, force: true });
		await rm(join(repo, ".git", "branches"), { recursive: true, force: true });
		await git(["remote", "add", "up", elsewhere]);
		await git(["update-ref", "-d", "refs/remotes/origin/main"]);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toEqual({ ok: true });
		expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(upHead);
		expect(upHead).not.toBe(elsewhereHead);
	});

	test("a bare name the host's insteadOf rewrites is fetched from the rewrite (Devin)", async () => {
		await commitFile("a.txt", "a\n", "base");
		const target = join(temporary, `target-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", target], temporary);
		const other = await mkdtemp(join(temporary, "clone-"));
		await git(["clone", "-q", repo, other], temporary);
		const targetHead = await commitFile("t.txt", "t\n", "target's", other);
		await git(["push", "-q", target, "HEAD:main"], other);
		const elsewhere = join(temporary, `elsewhere-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", elsewhere], temporary);
		await commitFile("e.txt", "e\n", "elsewhere's", other);
		await git(["push", "-q", elsewhere, "HEAD:main"], other);
		await git(["remote", "add", "origin", "up"]);
		// A nickname git would read for `git fetch up` points elsewhere; never read.
		await mkdir(join(repo, ".git", "remotes"), { recursive: true });
		await writeFile(join(repo, ".git", "remotes", "up"), `URL: ${elsewhere}\n`);
		await writeFile(globalConfig, `${HOST_USER}[url "${target}"]\n\tinsteadOf = up\n`);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toEqual({ ok: true });
		expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(targetHead);
		// Rewritten to a URL with a login: split like any other, the password never on argv.
		const { server, logins, leaks } = loginServer();
		try {
			await writeFile(
				globalConfig,
				`${HOST_USER}[url "http://alice:s3cr3t@127.0.0.1:${server.port}/o/r.git"]\n\tinsteadOf = up\n`,
			);
			const result = await teamRepoGit(repo).fetchBaseFromOrigin("main");
			expect(result.ok).toBe(false);
			expect(logins).toEqual(["-", "alice:s3cr3t"]);
			expect(leaks).toEqual([]);
			// And a repository rewrite of the rewritten URL is refused.
			await git(["config", "url.ext::sh -c false.insteadOf", "http://127.0.0.1:"]);
			expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toMatchObject({
				ok: false,
				message: expect.stringContaining(".insteadof"),
			});
		} finally {
			server.stop(true);
		}
	});

	test("the host's remote.origin.proxy is used, the repository's never; no login on argv (Devin)", async () => {
		const keys = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY"];
		const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
		for (const key of keys) delete process.env[key];
		const proxied = (name: string) => {
			const seen: string[] = [];
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: (request) => {
					seen.push(`${name} ${request.url}`);
					return new Response("no", { status: 502 });
				},
			});
			return { server, seen };
		};
		const host = proxied("host");
		const mine = proxied("repo");
		const leaks: string[] = [];
		const scan = async () => {
			for (const pid of await readdir("/proc").catch(() => [] as string[])) {
				if (!/^\d+$/.test(pid)) continue;
				const argv = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
				// git's own processes only (not a shell whose script names the secret).
				if (!/git/.test(argv.split("\0")[0] ?? "")) continue;
				if (argv.includes("pxs3cr3t") || argv.includes("s3cr3t@")) leaks.push(argv);
			}
		};
		let timer: ReturnType<typeof setInterval> | undefined;
		try {
			await commitFile("a.txt", "a\n", "base");
			await git(["remote", "add", "origin", "http://alice:s3cr3t@127.0.0.1:1/o/r.git"]);
			await git(["config", "remote.origin.proxy", `http://127.0.0.1:${mine.server.port}`]);
			await writeFile(
				globalConfig,
				`${HOST_USER}[remote "origin"]\n\tproxy = http://px:pxs3cr3t@127.0.0.1:${host.server.port}\n`,
			);
			// Scan only from here: the setup above puts the login on argv itself, and a scan that
			// began while it ran would report it after it ended.
			timer = setInterval(() => void scan(), 5);
			const result = await teamRepoGit(repo).fetchBaseFromOrigin("main");
			expect(result.ok).toBe(false);
			expect(host.seen.length).toBeGreaterThan(0);
			expect(host.seen[0]).toContain("127.0.0.1:1/o/r.git/info/refs");
			expect(mine.seen).toEqual([]);
			// The push to origin's URL goes through it too (「发起 PR」 on a proxied host).
			host.seen.length = 0;
			const pushed = await teamRepoGit(repo).pushBranch({
				url: "http://alice:s3cr3t@127.0.0.1:1/o/r.git",
				head: await git(["rev-parse", "HEAD"]),
				branch: "team/x",
			});
			expect(pushed.outcome).toBe("failed");
			expect(host.seen[0]).toContain("127.0.0.1:1/o/r.git/info/refs?service=git-receive-pack");
			expect(mine.seen).toEqual([]);
			await scan();
			expect(leaks).toEqual([]);
			// Origin rewritten by the host to a destination a host `http.<prefix>.proxy` names: the
			// argument is the destination, so origin's proxy (keyed on it) still wins (Devin).
			await git(["config", "--unset", "remote.origin.proxy"]);
			await git(["remote", "set-url", "origin", "http://alias.example/org/repo.git"]);
			await writeFile(
				globalConfig,
				`${HOST_USER}[remote "origin"]\n\tproxy = http://127.0.0.1:${host.server.port}\n[url "http://127.0.0.1:1/org/"]\n\tinsteadOf = http://alias.example/org/\n[http "http://127.0.0.1:1/org/"]\n\tproxy = http://127.0.0.1:${mine.server.port}\n`,
			);
			host.seen.length = 0;
			expect((await teamRepoGit(repo).fetchBaseFromOrigin("main")).ok).toBe(false);
			expect(host.seen[0]).toContain("127.0.0.1:1/org/repo.git/info/refs");
			expect(mine.seen).toEqual([]);
			host.seen.length = 0;
			const target = await teamRepoGit(repo).originTarget();
			expect(target?.resolved).toBe("http://127.0.0.1:1/org/repo.git");
			const viaAlias = await teamRepoGit(repo).pushBranch({
				url: target?.url ?? "",
				head: await git(["rev-parse", "HEAD"]),
				branch: "team/x",
			});
			expect(viaAlias.outcome).toBe("failed");
			expect(host.seen[0]).toContain("127.0.0.1:1/org/repo.git/info/refs");
			expect(mine.seen).toEqual([]);
		} finally {
			clearInterval(timer);
			host.server.stop(true);
			mine.server.stop(true);
			for (const key of keys)
				if (saved[key] === undefined) delete process.env[key];
				else process.env[key] = saved[key];
		}
	});

	test("an explicitly empty insteadOf matches every URL, as in git: a catch-all after a specific rule is refused (Devin)", async () => {
		const head = await commitFile("a.txt", "a\n", "base");
		const primary = join(temporary, `primary-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", primary], temporary);
		await git(["push", "-q", primary, "main"]);
		const backup = join(temporary, `backup-${Math.random().toString(36).slice(2)}`);
		await writeFile(
			globalConfig,
			`${HOST_USER}[url "${primary}"]\n\tinsteadOf = prim:\n[url "${backup}"]\n\tinsteadOf =\n`,
		);
		// Real git: the empty prefix rewrites any URL.
		await git(["remote", "add", "probe", primary]);
		expect(await git(["remote", "get-url", "probe"])).toBe(`${backup}${primary}`);
		await git(["remote", "remove", "probe"]);
		await git(["remote", "add", "origin", "prim:"]);
		// prim: → the primary, which the catch-all would rewrite again: refused, never followed.
		const fetched = await teamRepoGit(repo).fetchBaseFromOrigin("main");
		expect(fetched).toMatchObject({
			ok: false,
			message: expect.stringContaining("would rewrite again"),
		});
		expect(await git(["for-each-ref", "refs/remotes/"])).toBe("");
		await expect(teamRepoGit(repo).originTarget()).rejects.toMatchObject({
			code: "TEAM_REMOTE_CONFIG_UNSAFE",
		});
		await expect(
			teamRepoGit(repo).pushBranch({ url: "prim:", head, branch: "team/x" }),
		).rejects.toMatchObject({ code: "TEAM_REMOTE_CONFIG_UNSAFE" });
		expect(await git(["for-each-ref", "refs/heads/team/"], primary)).toBe("");
		// The resolver: the empty rule is the shortest match.
		const rule = (key: string, value: string): ScopedConfigEntry => ({
			scope: "global",
			key,
			value,
		});
		expect(() =>
			resolveRemoteArgument("/srv/primary/app.git", [rule("url./backup.insteadof", "")], "fetch"),
		).toThrow(expect.objectContaining({ code: "TEAM_REMOTE_CONFIG_UNSAFE" }));
		// The repository's own catch-all is refused like any repository rule.
		await writeFile(globalConfig, HOST_USER);
		await git(["remote", "set-url", "origin", primary]);
		await git(["config", `url.${backup}.insteadOf`, ""]);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toMatchObject({ ok: false });
		expect(await git(["for-each-ref", "refs/remotes/"])).toBe("");
	});

	test("equally long prefixes: the first base in first-appearance order wins, as in git (review 3)", async () => {
		await commitFile("a.txt", "a\n", "base");
		const a = join(temporary, "tie-A/");
		const b = join(temporary, "tie-B/");
		await writeFile(
			globalConfig,
			`${HOST_USER}[url "${a}"]\n\tinsteadOf = zz:\n[url "${b}"]\n\tinsteadOf = p:\n[url "${a}"]\n\tinsteadOf = p:\n`,
		);
		await git(["remote", "add", "origin", "p:app.git"]);
		// What git itself makes of it.
		expect(await git(["remote", "get-url", "origin"])).toBe(`${a}app.git`);
		expect((await teamRepoGit(repo).originTarget())?.resolved).toBe(`${a}app.git`);
	});

	test("an empty user with a password and a host rule on the URL without it: refused, not followed (review 4)", () => {
		// `https://@host/…` would dodge the rule, but git then never asks the helper for the password.
		expect(() =>
			resolveRemoteArgument(
				"https://:pw@github.com/o/r",
				[
					{
						scope: "global",
						key: "url.https://x-access-token:T0K@github.com/.insteadof",
						value: "https://github.com/",
					},
				],
				"fetch",
			),
		).toThrow(expect.objectContaining({ code: "TEAM_REMOTE_CONFIG_UNSAFE" }));
		// With a user, the user kept dodges it.
		expect(
			resolveRemoteArgument(
				"https://ci:pw@github.com/o/r",
				[
					{
						scope: "global",
						key: "url.https://x-access-token:T0K@github.com/.insteadof",
						value: "https://github.com/",
					},
				],
				"fetch",
			),
		).toMatchObject({ url: "https://ci@github.com/o/r" });
	});

	test("a refusal never carries a login: not the rule's key, not origin's URL (review 1)", async () => {
		await commitFile("a.txt", "a\n", "base");
		await writeFile(
			globalConfig,
			`${HOST_USER}[url "https://github.com/"]\n\tinsteadOf = gh:\n[url "https://x-access-token:T0K@github.com/"]\n\tinsteadOf = https://github.com/\n`,
		);
		await git(["remote", "add", "origin", "gh:acme/app.git"]);
		const error = await teamRepoGit(repo)
			.originTarget()
			.then(
				() => null,
				(caught: unknown) => caught as UnsafeRemoteConfigError,
			);
		expect(error).toMatchObject({ code: "TEAM_REMOTE_CONFIG_UNSAFE" });
		expect(`${error?.key} ${error?.message}`).not.toContain("T0K");
		expect(error?.message).toContain("host's");
		const fetched = await teamRepoGit(repo).fetchBaseFromOrigin("main");
		expect(JSON.stringify(fetched)).not.toContain("T0K");
		expect(new UnsafeRemoteConfigError("url.https://u:pw@h/.insteadof").message).not.toContain(
			"pw@",
		);
	});

	test("up → upstream.git (a prefix of it): fetched from ./upstream.git (Devin)", async () => {
		await commitFile("a.txt", "a\n", "base");
		const upstream = join(repo, "upstream.git");
		await git(["init", "-q", "--bare", "-b", "main", upstream], temporary);
		const other = await mkdtemp(join(temporary, "clone-"));
		await git(["clone", "-q", repo, other], temporary);
		const upstreamHead = await commitFile("u.txt", "u\n", "upstream's", other);
		await git(["push", "-q", upstream, "HEAD:main"], other);
		await git(["remote", "add", "origin", "up"]);
		await writeFile(globalConfig, `${HOST_USER}[url "upstream.git"]\n\tinsteadOf = up\n`);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toEqual({ ok: true });
		expect(await git(["rev-parse", "refs/remotes/origin/main"])).toBe(upstreamHead);
		// Devin's redirect: a rule on ./upstream.git would send git elsewhere; refused.
		const elsewhere = join(temporary, `elsewhere-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", elsewhere], temporary);
		await writeFile(
			globalConfig,
			`${HOST_USER}[url "upstream.git"]\n\tinsteadOf = up\n[url "${elsewhere}"]\n\tinsteadOf = ./upstream.git\n`,
		);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toMatchObject({
			ok: false,
			message: expect.stringContaining("would rewrite again"),
		});
	});

	test("a bare name the host rewrites to a URL another host rule rewrites again is refused", async () => {
		await commitFile("a.txt", "a\n", "base");
		const target = join(temporary, `chained-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", target], temporary);
		await git(["remote", "add", "origin", "up"]);
		await writeFile(
			globalConfig,
			`${HOST_USER}[url "https://mirror.example/r.git"]\n\tinsteadOf = up\n[url "${target}"]\n\tinsteadOf = https://mirror.example/r.git\n`,
		);
		const refused = await teamRepoGit(repo).fetchBaseFromOrigin("main");
		expect(refused).toMatchObject({ ok: false });
		if (!refused.ok) {
			expect(refused.message).toContain("would rewrite again");
			expect(refused.message).toContain("rewrites a remote's URL once");
		}
		expect(await git(["for-each-ref", "refs/remotes/"])).toBe("");
	});

	test("only refs/remotes/origin/<base> moves, whatever origin's fetch refspecs say", async () => {
		await commitFile("a.txt", "a\n", "base");
		const origin = join(temporary, `origin-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", origin], temporary);
		await git(["push", "-q", origin, "main"]);
		const local = await git(["rev-parse", "main"]);
		const other = await mkdtemp(join(temporary, "clone-"));
		await git(["clone", "-q", origin, other], temporary);
		const moved = await commitFile("b.txt", "b\n", "upstream", other);
		await git(["push", "-q", "origin", "main", "main:refs/heads/side"], other);
		await git(["remote", "add", "origin", origin]);
		await git(["config", "--add", "remote.origin.fetch", "+refs/heads/side:refs/heads/main"]);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toEqual({ ok: true });
		expect(await git(["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(
			`refs/heads/main ${local}\nrefs/remotes/origin/main ${moved}`,
		);
	});

	test("a repository rewrite of the URL without its login, or a password on ssh, refuses it", async () => {
		await commitFile("a.txt", "a\n", "base");
		const ran = marker("fetch-rewrite");
		await git(["remote", "add", "origin", "https://alice:s3cr3t@github.com/acme/app.git"]);
		await git(["config", `url.ext::sh -c touch% ${ran}.insteadOf`, "https://github.com/"]);
		const refused = await teamRepoGit(repo).fetchBaseFromOrigin("main");
		expect(refused).toMatchObject({ ok: false });
		if (!refused.ok) expect(refused.message).toContain(".insteadof");
		expect(existsSync(ran)).toBe(false);
		await git(["config", "--remove-section", `url.ext::sh -c touch% ${ran}`]);
		await git(["config", "remote.https://github.com/acme/app.git.receivepack", "x"]);
		expect(await teamRepoGit(repo).fetchBaseFromOrigin("main")).toMatchObject({ ok: false });
		await git(["config", "--remove-section", "remote.https://github.com/acme/app.git"]);
		await git(["remote", "set-url", "origin", "ssh://alice:s3cr3t@127.0.0.1:1/o/r.git"]);
		const ssh = await teamRepoGit(repo).fetchBaseFromOrigin("main");
		expect(ssh).toMatchObject({ ok: false });
		if (!ssh.ok) expect(ssh.message).toContain("password");
	});
});
