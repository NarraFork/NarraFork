import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IS_WINDOWS } from "../lib/platform";
import { ProcessSnapshot } from "./dtach-service";
import { spawnPortablePty } from "./runtime-pty";

/**
 * Closing a terminal asks first when a command still runs in it. Real shells, because
 * the answer rests on how they group processes; the helpers are started the ways
 * plugins start theirs, not by any plugin's name.
 */

const cleanups: (() => unknown)[] = [];
afterAll(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

/** A terminal on an interactive shell whose startup file is `rc`. */
async function openShell(shell: "bash" | "zsh", rc: string) {
	const home = await mkdtemp(join(tmpdir(), "shell-jobs-"));
	cleanups.push(() => rm(home, { recursive: true, force: true }));
	const rcFile = join(home, shell === "bash" ? "bashrc" : ".zshrc");
	await writeFile(rcFile, `${rc}\nPS1='ready> '\n`);
	let output = "";
	// Like the executor, it makes the PTY the shell's controlling terminal.
	const runtime = spawnPortablePty({
		cmd: shell === "bash" ? ["bash", "--noprofile", "--rcfile", rcFile, "-i"] : ["zsh", "-d", "-i"],
		cwd: home,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "xterm", HOME: home, ZDOTDIR: home },
		cols: 80,
		rows: 24,
		onData: (data) => {
			output += data;
		},
	});
	const pid = runtime.pid as number;
	cleanups.push(async () => {
		const snapshot = await ProcessSnapshot.create();
		for (const child of [...snapshot.getDescendants(pid), pid]) {
			try {
				process.kill(child, "SIGKILL");
			} catch {
				// already gone
			}
		}
		runtime.close();
	});
	const processes = async () => {
		const snapshot = await ProcessSnapshot.create();
		const children = snapshot.getDescendants(pid);
		return { children, jobs: children.filter((child) => snapshot.isShellJob(pid, child)) };
	};
	const until = async (what: string, done: () => boolean | Promise<boolean>) => {
		const deadline = Date.now() + 10_000;
		while (!(await done())) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${output}`);
			await Bun.sleep(50);
		}
	};
	await until("the prompt", () => output.includes("ready> "));
	return { processes, until, type: (line: string) => runtime.write(`${line}\n`) };
}

const HELPERS: { name: string; shell: "bash" | "zsh"; rc: string }[] = [
	{
		// What a plugin loaded into the shell does (AnduinOS's command suggestions).
		name: "a child forked without job control",
		shell: "bash",
		rc: "set +m; sleep 1000 </dev/null >/dev/null 2>&1 & set -m",
	},
	{
		name: "a process substitution kept open",
		shell: "bash",
		rc: "exec 7> >(exec sleep 1000)",
	},
	{
		name: "a helper in a session of its own",
		shell: "bash",
		rc: `set +m; python3 -c 'import os, time; os.setsid(); time.sleep(1000)' & set -m`,
	},
	{
		// zsh-async, and the prompts built on it.
		name: "a worker on its own pseudo-terminal",
		shell: "zsh",
		rc: "zmodload zsh/zpty; worker() { while read -r line; do :; done }; zpty -b worker worker",
	},
	{
		name: "a process substitution kept open",
		shell: "zsh",
		rc: "exec {fd}< <(exec sleep 1000)",
	},
	{
		name: "a background job of the startup file",
		shell: "bash",
		rc: "set -m; sleep 1000 &",
	},
	{
		name: "a background job of the startup file",
		shell: "zsh",
		rc: "sleep 1000 &!",
	},
];

describe.skipIf(IS_WINDOWS)("commands still running in a terminal", () => {
	for (const helper of HELPERS) {
		test.skipIf(!Bun.which(helper.shell))(
			`${helper.shell}: ${helper.name} does not count, a command beside it does`,
			async () => {
				const shell = await openShell(helper.shell, helper.rc);
				await shell.until("the helper", async () => (await shell.processes()).children.length > 0);
				expect((await shell.processes()).jobs).toEqual([]);
				shell.type("sleep 1000");
				await shell.until("the command", async () => (await shell.processes()).jobs.length === 1);
			},
		);
	}

	for (const name of ["bash", "zsh"] as const) {
		for (const command of ["sleep 1000", "sleep 1000 | cat", "sh -c 'sleep 1000; true'"]) {
			test.skipIf(!Bun.which(name))(`${name}: ${command}`, async () => {
				const shell = await openShell(name, "");
				expect((await shell.processes()).children).toEqual([]);
				shell.type(command);
				await shell.until("the command", async () => (await shell.processes()).jobs.length > 0);
			});
		}

		test.skipIf(!Bun.which(name))(
			`${name}: background jobs`,
			async () => {
				const shell = await openShell(name, "");
				// Past the time in which a background process belongs to the startup files.
				await Bun.sleep(5000);
				shell.type("sleep 1000 &");
				await shell.until("the job", async () => (await shell.processes()).jobs.length === 1);
				shell.type("sleep 1000 </dev/null >/dev/null 2>&1 &");
				await shell.until("both jobs", async () => (await shell.processes()).jobs.length === 2);
			},
			30_000,
		);
	}
});
