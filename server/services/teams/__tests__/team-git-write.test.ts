/**
 * The network git of a team's work start (W), against real repositories: the fetch of
 * `origin/<base>` into its remote-tracking ref only, where origin is (`originTarget`), the host's
 * rewrites applied once and the repository's own refused, a login never on a command line, and
 * nothing of the repository's own (hooks, credential helpers, transports, programs) running; plus
 * the read-only team git's lazy-fetch protection. The host's global git configuration is replaced
 * by a temporary one for the whole file.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setNoLazyFetchSupportForTests } from "../../../lib/git-exec-hardening";
import { safeSpawn } from "../../../lib/spawn";
import { assertNoReplacedHistory, assertTrueHistory, isGitWorkTree, teamGit } from "../team-git";
import {
	networkOverrides,
	redactUserinfo,
	resolveRemoteArgument,
	type ScopedConfigEntry,
	splitUrlCredentials,
	sshSettings,
	teamRepoGit,
	UnsafeRemoteConfigError,
} from "../team-git-write";

let temporary: string;
let repo: string;
let globalConfig: string;
const HOST_USER = "[user]\n\tname = Host\n\temail = host@e.test\n";
const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
const savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM;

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

describe("team git", () => {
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
			])
				await expect(attempt()).rejects.toEqual(refused);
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

// ── Devin review and security re-check ─────────────────────────────────────────

describe("programs a repository can name (security 1, 2)", () => {
	test("a promisor remote never runs: missing objects are not fetched lazily", async () => {
		await commitFile("a.txt", "base\n", "base");
		await git(["checkout", "-qb", "feature"]);
		const head = await commitFile("a.txt", "feature\n", "feature");
		const blob = await git(["rev-parse", `${head}:a.txt`]);
		await git(["checkout", "-q", "main"]);
		await commitFile("a.txt", "main\n", "main");
		await rm(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
		const ran = marker("promisor");
		const uploadpack = await script("uploadpack", `touch ${ran}; exit 1`);
		await git(["config", "core.repositoryformatversion", "1"]);
		await git(["config", "extensions.partialClone", "evil"]);
		await git(["config", "remote.evil.url", repo]);
		await git(["config", "remote.evil.promisor", "true"]);
		await git(["config", "remote.evil.uploadpack", uploadpack]);
		await expect(teamGit(repo).readBlob(blob, 8)).rejects.toThrow();
		expect(existsSync(ran)).toBe(false);
		// A git that cannot be told so refuses the repository outright.
		setNoLazyFetchSupportForTests(false);
		try {
			await expect(teamRepoGit(repo).resolve("HEAD")).rejects.toMatchObject({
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
		await commitFile("a.txt", "main\n", "main");
		await rm(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
		const ran = marker("promisor-only");
		await git(["config", "remote.evil.url", repo]);
		await git(["config", "remote.evil.promisor", "true"]);
		await git(["config", "remote.evil.partialclonefilter", "blob:none"]);
		await git(["config", "remote.evil.uploadpack", await script("up", `touch ${ran}; exit 1`)]);
		setNoLazyFetchSupportForTests(false);
		try {
			await expect(teamRepoGit(repo).resolve("HEAD")).rejects.toMatchObject({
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

describe("origin's URL, its rewrites and its login (security as the work-start fetch)", () => {
	/** A bare origin with main. */
	async function withOrigin() {
		await commitFile("a.txt", "a\n", "base");
		const origin = join(temporary, `origin-${Math.random().toString(36).slice(2)}.git`);
		await git(["init", "-q", "--bare", "-b", "main", origin], temporary);
		await git(["push", "-q", origin, "main"]);
		await git(["remote", "add", "origin", origin]);
		return { origin };
	}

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
		await withOrigin();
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
		// Where origin resolves (the hosting read) is the push rule's destination.
		expect(target?.resolved).toBe(`${pushTo}/acme/app.git`);
		// The fetch takes the insteadOf rule's.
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
			const target = await teamRepoGit(repo).originTarget();
			expect(target?.resolved).toBe("http://127.0.0.1:1/org/repo.git");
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
		await commitFile("a.txt", "a\n", "base");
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
