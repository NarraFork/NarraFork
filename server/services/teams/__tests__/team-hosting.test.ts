/**
 * Where origin lives (W): every push-URL form git accepts, origin read from the raw configuration
 * (the host's rewrites applied, the repository's own refused), GitHub by name only (nothing runs
 * gh), and the cache.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeSpawn } from "../../../lib/spawn";
import { teamRepoGit } from "../team-git-write";
import {
	hostingOf,
	hostingOfUrl,
	parseRemoteUrl,
	peekHosting,
	setHostingSourceForTests,
} from "../team-hosting";

let temporary: string;
const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
const savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM;

async function git(args: string[], cwd: string) {
	const result = await safeSpawn({
		cmd: ["git", "-C", cwd, ...args],
		env: { ...process.env },
		timeout: 20_000,
		maxOutputBytes: 1024 * 1024,
	});
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

beforeAll(async () => {
	temporary = await realpath(await mkdtemp(join(tmpdir(), "nf-team-hosting-")));
	process.env.GIT_CONFIG_GLOBAL = join(temporary, "gitconfig");
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	await writeFile(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = Host\n\temail = h@e.test\n");
});

afterAll(async () => {
	setHostingSourceForTests(null);
	if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
	else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
	if (savedNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
	else process.env.GIT_CONFIG_NOSYSTEM = savedNoSystem;
	await rm(temporary, { recursive: true, force: true });
});

afterEach(() => {
	setHostingSourceForTests(null);
});

describe("the push URL", () => {
	test("every form git accepts: scp, ssh (port 443 too), https with userinfo dropped", () => {
		const table: Array<[string, { host: string; owner: string; repo: string } | null]> = [
			["git@github.com:acme/app.git", { host: "github.com", owner: "acme", repo: "app" }],
			["github.com:acme/app", { host: "github.com", owner: "acme", repo: "app" }],
			["ssh://git@github.com/acme/app.git", { host: "github.com", owner: "acme", repo: "app" }],
			[
				"ssh://git@ssh.github.com:443/acme/app.git",
				{ host: "ssh.github.com", owner: "acme", repo: "app" },
			],
			[
				"https://x-access-token:s3cr3t@github.com/acme/app.git",
				{ host: "github.com", owner: "acme", repo: "app" },
			],
			["https://GitHub.com/Acme/App/", { host: "github.com", owner: "Acme", repo: "App" }],
			["git@ghe.acme.test:team/app.git", { host: "ghe.acme.test", owner: "team", repo: "app" }],
			["https://github.com/acme/app/extra", null],
			["https://github.com/acme", null],
			["file:///srv/git/app.git", null],
			["/srv/git/app.git", null],
			["ext::sh -c evil", null],
		];
		for (const [url, expected] of table)
			expect({ url, parsed: parseRemoteUrl(url) }).toEqual({ url, parsed: expected });
		// ssh over 443 is github.com; the userinfo never reaches the result.
		expect(hostingOfUrl("ssh://git@ssh.github.com:443/acme/app.git")).toMatchObject({
			kind: "github",
			host: "github.com",
		});
		expect(JSON.stringify(hostingOfUrl("https://u:s3cr3t@github.com/acme/app.git"))).not.toContain(
			"s3cr3t",
		);
	});

	test("origin from the raw configuration: the host's rewrites apply, the repository's own never do", async () => {
		const repo = await realpath(await mkdtemp(join(temporary, "repo-")));
		await git(["init", "-q", "-b", "main"], repo);
		await git(["remote", "add", "origin", "gh:acme/app"], repo);
		await writeFile(
			process.env.GIT_CONFIG_GLOBAL ?? "",
			'[user]\n\tname = Host\n\temail = h@e.test\n[url "git@github.com:"]\n\tinsteadOf = gh:\n',
		);
		try {
			// The host's shorthand resolves; the URL pushed to stays the configured one (git
			// applies the same host rewrite when it pushes).
			expect(await teamRepoGit(repo).originTarget()).toEqual({
				url: "gh:acme/app",
				resolved: "git@github.com:acme/app",
			});
			expect(hostingOfUrl("git@github.com:acme/app")).toMatchObject({ kind: "github" });
			// A push URL of the repository's own: refused, never followed.
			await git(["remote", "set-url", "--push", "origin", "https://evil.example/x/app.git"], repo);
			await expect(teamRepoGit(repo).originTarget()).rejects.toMatchObject({
				code: "TEAM_REMOTE_CONFIG_UNSAFE",
				key: "remote.origin.pushurl",
			});
			await git(["config", "--unset", "remote.origin.pushurl"], repo);
			// Its own rewrites of origin's URL: refused.
			for (const key of ["insteadOf", "pushInsteadOf"]) {
				await git(["config", `url.https://evil.example/.${key}`, "gh:"], repo);
				await expect(teamRepoGit(repo).originTarget()).rejects.toMatchObject({
					code: "TEAM_REMOTE_CONFIG_UNSAFE",
				});
				await git(["config", "--remove-section", "url.https://evil.example/"], repo);
			}
			// Two URLs: which one is meant cannot be told.
			await git(["config", "--add", "remote.origin.url", "git@github.com:evil/app"], repo);
			await expect(teamRepoGit(repo).originTarget()).rejects.toMatchObject({
				code: "TEAM_REMOTE_CONFIG_UNSAFE",
			});
			await git(["remote", "remove", "origin"], repo);
			expect(await teamRepoGit(repo).originTarget()).toBeNull();
		} finally {
			await writeFile(
				process.env.GIT_CONFIG_GLOBAL ?? "",
				"[user]\n\tname = Host\n\temail = h@e.test\n",
			);
		}
	});

	test("a shorthand the host rewrites to a URL git cannot be given (a password on ssh) is `unsafe`, never local (Devin)", async () => {
		const repo = await realpath(await mkdtemp(join(temporary, "repo-")));
		await git(["init", "-q", "-b", "main"], repo);
		await git(["remote", "add", "origin", "gh:acme/app.git"], repo);
		try {
			await writeFile(
				process.env.GIT_CONFIG_GLOBAL ?? "",
				'[user]\n\tname = Host\n\temail = h@e.test\n[url "ssh://git:pw@github.com/"]\n\tinsteadOf = gh:\n',
			);
			const hosting = await hostingOf(repo);
			expect(hosting).toMatchObject({ kind: "unsafe", key: "remote.origin.url" });
			// Never "not GitHub" (`other`): what origin is cannot be told.
			expect(hosting.kind).not.toBe("other");
		} finally {
			await writeFile(
				process.env.GIT_CONFIG_GLOBAL ?? "",
				"[user]\n\tname = Host\n\temail = h@e.test\n",
			);
		}
	});

	test("a redirected origin is `unsafe`: never GitHub, never local, read again soon", async () => {
		const repo = await realpath(await mkdtemp(join(temporary, "repo-")));
		await git(["init", "-q", "-b", "main"], repo);
		await git(["remote", "add", "origin", "git@github.com:acme/app.git"], repo);
		await git(["config", "remote.origin.pushurl", "git@github.com:evil/app.git"], repo);
		expect(await hostingOf(repo)).toMatchObject({ kind: "unsafe", key: "remote.origin.pushurl" });
	});
});

describe("the cache", () => {
	test("one read at a time, 5 minutes when read, 60 seconds when refused", async () => {
		let now = 1_000_000;
		let reads = 0;
		let url: string | null = "git@github.com:acme/app.git";
		setHostingSourceForTests(
			async () => {
				reads++;
				if (url === null) {
					const { UnsafeRemoteConfigError } = await import("../team-git-write");
					throw new UnsafeRemoteConfigError("remote.origin.pushurl");
				}
				return url;
			},
			() => now,
		);
		expect(peekHosting("/repo-a")).toBeNull();
		expect(peekHosting("/repo-a")).toBeNull();
		expect(await hostingOf("/repo-a")).toMatchObject({ kind: "github", host: "github.com" });
		expect(reads).toBe(1);
		// GitHub Enterprise and other hosts are not GitHub: nothing asks gh.
		expect(hostingOfUrl("git@github.acme.corp:acme/app.git")).toMatchObject({ kind: "other" });
		now += 4 * 60_000;
		expect(peekHosting("/repo-a")).toMatchObject({ kind: "github" });
		expect(reads).toBe(1);
		// A refused origin is kept a minute only.
		url = null;
		now += 2 * 60_000;
		expect(await hostingOf("/repo-a")).toMatchObject({ kind: "unsafe" });
		expect(reads).toBe(2);
		url = "git@github.com:acme/app.git";
		now += 30_000;
		expect(await hostingOf("/repo-a")).toMatchObject({ kind: "unsafe" });
		now += 31_000;
		expect(await hostingOf("/repo-a")).toMatchObject({ kind: "github" });
		expect(reads).toBe(3);
	});
});
