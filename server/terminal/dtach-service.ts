/**
 * dtach service — terminals an older NarraFork started in dtach sessions. None are
 * created any more (local terminals run in the local executor, or in a direct PTY);
 * existing ones are re-attached, inspected and stopped until they end.
 *
 * All process queries use async Bun.spawn() to avoid blocking the main thread.
 */

import { existsSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { detectShell } from "../lib/agent/shell";
import { logger } from "../lib/logger";
import { getNarraforkPath } from "../lib/narrafork-home";
import { envWithAmbientProxy } from "../lib/net/proxy-env";
import { IS_WINDOWS } from "../lib/platform";
import { createDtachRecoveryProbe } from "./dtach-recovery-probe";
import type { TerminalRuntime } from "./runtime";
import { spawnBunTerminal } from "./runtime-bun";

// === Async command runner ===

/**
 * Run a command asynchronously via Bun.spawn and return stdout as string.
 * Returns null on failure or timeout.
 */
async function runCommand(
	cmd: string[],
	opts?: { timeout?: number; env?: Record<string, string> },
): Promise<string | null> {
	try {
		const proc = Bun.spawn(cmd, {
			stdout: "pipe",
			stderr: "ignore",
			stdin: "ignore",
			env: opts?.env,
			windowsHide: true,
		});
		const timeoutMs = opts?.timeout ?? 5000;
		const result = await Promise.race([
			proc.exited.then(async (code) => {
				if (code !== 0) return null;
				return new Response(proc.stdout).text();
			}),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
		]);
		// Kill if still running after timeout
		try {
			proc.kill();
		} catch {
			// already exited
		}
		return result;
	} catch {
		return null;
	}
}

// === Process tree utilities ===

export interface ProcessInfo {
	pid: number;
	ppid: number;
	command: string;
	state: string;
	rss: number;
	cpu: number;
	elapsed: string;
	/** Process group and terminal; Windows has neither. */
	pgid?: number;
	tty?: string;
}

/**
 * Columns of a process snapshot. One `-o` per column: BSD ps (macOS) reads everything
 * after the first `=` of an argument as that column's header. The name and the command
 * line can contain spaces, so they come last.
 */
const PS_SNAPSHOT_ARGS = "pid ppid pgid tty stat rss %cpu etime comm args"
	.split(" ")
	.flatMap((column) => ["-o", `${column}=`]);

/** How long after its shell a background process still counts as part of the startup files. */
const SHELL_STARTUP_SECONDS = 3;

/** Seconds in a ps `etime` (`[[dd-]hh:]mm:ss`). */
function elapsedSeconds(etime: string): number {
	const [days, time] = etime.includes("-") ? etime.split("-") : ["0", etime];
	return (
		time.split(":").reduce((total, part) => total * 60 + Number(part), 0) + Number(days) * 86_400
	);
}

type WinRunner = { type: "gitbash"; bash: string } | { type: "powershell"; pwsh: string } | null;
let _cachedWinRunner: WinRunner | undefined;
function getWinRunner(): WinRunner {
	if (_cachedWinRunner !== undefined) return _cachedWinRunner;
	const shell = detectShell();
	if (shell.loginWrap) {
		_cachedWinRunner = { type: "gitbash", bash: shell.path };
	} else {
		const pwsh = Bun.which("pwsh") ?? Bun.which("powershell.exe") ?? null;
		_cachedWinRunner = pwsh ? { type: "powershell", pwsh } : null;
	}
	return _cachedWinRunner;
}

async function runGitBash(
	bash: string,
	command: string,
	timeoutMs = 10000,
): Promise<string | null> {
	return runCommand([bash, "--login", "-c", command], {
		timeout: timeoutMs,
		env: { ...process.env, MSYS2_PATH_TYPE: "inherit" },
	});
}

async function runPowerShell(
	pwsh: string,
	command: string,
	timeoutMs = 10000,
): Promise<string | null> {
	return runCommand([pwsh, "-NoProfile", "-NonInteractive", "-Command", command], {
		timeout: timeoutMs,
	});
}

/**
 * Snapshot of all system processes (async construction).
 * Use the static `create()` factory method.
 */
export class ProcessSnapshot {
	private infoByPid = new Map<number, ProcessInfo>();
	private childrenByPid = new Map<number, number[]>();
	private argsByPid = new Map<number, string>();

	private constructor() {}

	static async create(): Promise<ProcessSnapshot> {
		const snap = new ProcessSnapshot();
		try {
			if (IS_WINDOWS) {
				await snap._buildFromWindows();
			} else {
				await snap._buildFromUnix();
			}
		} catch {
			// ignore — snapshot will be empty
		}
		return snap;
	}

	private async _buildFromUnix(): Promise<void> {
		const result = await runCommand(["ps", "-ax", ...PS_SNAPSHOT_ARGS], { timeout: 5000 });
		if (result) this._parseUnixPs(result);
	}

	private async _buildFromWindows(): Promise<void> {
		const runner = getWinRunner();
		if (!runner) return;

		if (runner.type === "gitbash") {
			const result = await runGitBash(runner.bash, `ps -ax ${PS_SNAPSHOT_ARGS.join(" ")}`);
			if (result) {
				this._parseUnixPs(result);
			}
			return;
		}

		const result = await runPowerShell(
			runner.pwsh,
			'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)|$($_.WorkingSetSize)|$($_.CommandLine)" }',
		);
		if (!result) return;
		for (const line of result.trim().split(/\r?\n/)) {
			const parts = line.split("|");
			if (parts.length < 5) continue;
			const pid = Number.parseInt(parts[0], 10);
			const ppid = Number.parseInt(parts[1], 10);
			if (Number.isNaN(pid)) continue;
			this.infoByPid.set(pid, {
				pid,
				ppid: Number.isNaN(ppid) ? 0 : ppid,
				command: parts[2] || "",
				state: "running",
				rss: Math.round((Number.parseInt(parts[3], 10) || 0) / 1024),
				cpu: 0,
				elapsed: "",
			});
			if (parts[4]) this.argsByPid.set(pid, parts[4]);
			if (!Number.isNaN(ppid)) this._addChild(ppid, pid);
		}
	}

	private _parseUnixPs(output: string): void {
		for (const line of output.trim().split(/\r?\n/)) {
			const trimmed = line.trim();
			const parts = trimmed.split(/\s+/);
			if (parts.length < 9) continue;
			const pid = Number.parseInt(parts[0], 10);
			const ppid = Number.parseInt(parts[1], 10);
			if (Number.isNaN(pid) || Number.isNaN(ppid)) continue;
			this.infoByPid.set(pid, {
				pid,
				ppid,
				pgid: Number.parseInt(parts[2], 10),
				tty: parts[3],
				state: parts[4],
				rss: Number.parseInt(parts[5], 10),
				cpu: Number.parseFloat(parts[6]),
				elapsed: parts[7],
				command: parts[8],
			});
			// The rest of the line, whitespace preserved: the full command line.
			const args = /^(?:\S+\s+){9}(.*)$/.exec(trimmed)?.[1];
			if (args) this.argsByPid.set(pid, args);
			this._addChild(ppid, pid);
		}
	}

	private _addChild(ppid: number, pid: number): void {
		let list = this.childrenByPid.get(ppid);
		if (!list) {
			list = [];
			this.childrenByPid.set(ppid, list);
		}
		list.push(pid);
	}

	getInfo(pid: number): ProcessInfo | null {
		return this.infoByPid.get(pid) ?? null;
	}

	getDescendants(pid: number): number[] {
		const descendants: number[] = [];
		const queue = [...(this.childrenByPid.get(pid) ?? [])];
		while (queue.length > 0) {
			const child = queue.shift();
			if (child === undefined) break;
			descendants.push(child);
			const grandchildren = this.childrenByPid.get(child);
			if (grandchildren) queue.push(...grandchildren);
		}
		return descendants;
	}

	getChildren(pid: number): number[] {
		return this.childrenByPid.get(pid) ?? [];
	}

	/**
	 * Whether a descendant of a terminal's shell is something started from its prompt,
	 * rather than a helper that the shell's own setup keeps running (prompt themes,
	 * command suggestions and the like). Shell job control tells most apart: every
	 * command, in the foreground or with `&`, gets a process group of its own on the
	 * shell's terminal, while a helper stays in the shell's group or has another
	 * terminal. A startup file can also start a helper as a background job; that one is
	 * known by having started together with the shell.
	 */
	isShellJob(shellPid: number, pid: number): boolean {
		const shell = this.infoByPid.get(shellPid);
		const info = this.infoByPid.get(pid);
		if (!shell || !info || pid === shellPid || info.state.startsWith("Z")) return false;
		// No process groups (Windows) or no controlling terminal ("?", "??", "-"), so no
		// job control: any descendant may be a running command.
		if (shell.pgid === undefined || !shell.tty || /^[?-]/.test(shell.tty)) return true;
		if (info.pgid === shell.pgid || info.tty !== shell.tty) return false;
		const foreground = info.state.includes("+");
		return (
			foreground ||
			elapsedSeconds(shell.elapsed) - elapsedSeconds(info.elapsed) > SHELL_STARTUP_SECONDS
		);
	}

	/** Find PIDs whose command line contains `searchArg` (in-memory, no subprocess). */
	findByArg(searchArg: string): number[] {
		const pids: number[] = [];
		for (const [pid, args] of this.argsByPid) {
			if (args.includes(searchArg)) pids.push(pid);
		}
		return pids;
	}
}

/**
 * Find PIDs whose command line contains `searchArg`.
 */
export async function findProcessesByArg(searchArg: string): Promise<number[]> {
	const pids: number[] = [];
	try {
		if (IS_WINDOWS) {
			const runner = getWinRunner();
			if (!runner) return pids;

			if (runner.type === "gitbash") {
				const result = await runGitBash(runner.bash, `pgrep -f "${searchArg}"`);
				if (result) {
					for (const line of result.trim().split(/\r?\n/)) {
						const pid = Number.parseInt(line, 10);
						if (!Number.isNaN(pid)) pids.push(pid);
					}
				}
				return pids;
			}

			const escaped = searchArg.replace(/'/g, "''").replace(/"/g, '\\"');
			const result = await runPowerShell(
				runner.pwsh,
				`Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${escaped}*' } | ForEach-Object { $_.ProcessId }`,
			);
			if (!result) return pids;
			for (const line of result.trim().split(/\r?\n/)) {
				const pid = Number.parseInt(line.trim(), 10);
				if (!Number.isNaN(pid)) pids.push(pid);
			}
		} else {
			const result = await runCommand(["pgrep", "-f", searchArg], { timeout: 5000 });
			if (result) {
				for (const line of result.trim().split("\n")) {
					const pid = Number.parseInt(line, 10);
					if (!Number.isNaN(pid)) pids.push(pid);
				}
			}
		}
	} catch {
		// No matches or command not available
	}
	return pids;
}

/**
 * Get child PIDs recursively.
 */
export async function getDescendantPids(pid: number): Promise<number[]> {
	const descendants: number[] = [];
	try {
		const children = new Map<number, number[]>();

		if (IS_WINDOWS) {
			const runner = getWinRunner();
			if (!runner) return descendants;

			if (runner.type === "gitbash") {
				const result = await runGitBash(runner.bash, "ps -ax -o pid=,ppid=");
				if (result) {
					parseUnixPidPpid(result, children);
				}
				if (children.size === 0) return descendants;
			} else {
				const result = await runPowerShell(
					runner.pwsh,
					'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)" }',
				);
				if (!result) return descendants;
				for (const line of result.trim().split(/\r?\n/)) {
					const parts = line.split("|");
					if (parts.length < 2) continue;
					const childPid = Number.parseInt(parts[0], 10);
					const parentPid = Number.parseInt(parts[1], 10);
					if (Number.isNaN(childPid) || Number.isNaN(parentPid)) continue;
					let list = children.get(parentPid);
					if (!list) {
						list = [];
						children.set(parentPid, list);
					}
					list.push(childPid);
				}
			}
		} else {
			const result = await runCommand(["ps", "-ax", "-o", "pid=,ppid="], { timeout: 5000 });
			if (result) {
				parseUnixPidPpid(result, children);
			}
		}

		// BFS to collect all descendants
		const queue = children.get(pid) ?? [];
		while (queue.length > 0) {
			const child = queue.shift();
			if (child === undefined) break;
			descendants.push(child);
			const grandchildren = children.get(child);
			if (grandchildren) queue.push(...grandchildren);
		}
	} catch {
		// ignore
	}
	return descendants;
}

function parseUnixPidPpid(output: string, children: Map<number, number[]>): void {
	for (const line of output.trim().split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 2) continue;
		const childPid = Number.parseInt(parts[0], 10);
		const parentPid = Number.parseInt(parts[1], 10);
		if (Number.isNaN(childPid) || Number.isNaN(parentPid)) continue;
		let list = children.get(parentPid);
		if (!list) {
			list = [];
			children.set(parentPid, list);
		}
		list.push(childPid);
	}
}

async function killProcessTree(pid: number): Promise<void> {
	const descendants = await getDescendantPids(pid);
	for (const childPid of descendants.reverse()) {
		try {
			process.kill(childPid, "SIGKILL");
		} catch {
			// already exited
		}
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// already exited
	}
}

// === DtachService ===

let _available: boolean | null = null;

export const dtachService = {
	socketsDir: getNarraforkPath("sockets"),

	async isAvailable(): Promise<boolean> {
		if (_available === null) {
			if (IS_WINDOWS) {
				_available = false;
			} else {
				const result = await runCommand(["which", "dtach"], { timeout: 3000 });
				_available = result !== null;
			}
			logger.info("dtach availability", { available: _available });
		}
		return _available;
	},

	getSocketPath(terminalId: string): string {
		return join(this.socketsDir, `terminal-${terminalId}.sock`);
	},

	attachSession(opts: {
		terminalId: string;
		cols: number;
		rows: number;
		onData: (data: string) => void;
	}): TerminalRuntime {
		const socketPath = this.getSocketPath(opts.terminalId);

		return spawnBunTerminal({
			cmd: ["sh", "-c", 'stty -echoctl && exec dtach -a "$1" -z', "_", socketPath],
			cwd: process.cwd(),
			env: envWithAmbientProxy({ TERM: "xterm-256color" }),
			cols: opts.cols,
			rows: opts.rows,
			onData: opts.onData,
		});
	},

	/** Shared, bounded, tri-state probe for startup only; runtime probes stay compatible. */
	createRecoveryProbe: createDtachRecoveryProbe,

	async isSocketAlive(terminalId: string): Promise<boolean> {
		const socketPath = this.getSocketPath(terminalId);
		if (!existsSync(socketPath)) return false;
		try {
			const stats = statSync(socketPath);
			if (!stats.isSocket()) return false;
		} catch {
			return false;
		}
		const pids = await findProcessesByArg(socketPath);
		return pids.length > 0;
	},

	async killSession(terminalId: string): Promise<void> {
		const socketPath = this.getSocketPath(terminalId);
		const dtachPids = await findProcessesByArg(socketPath);
		for (const pid of dtachPids) {
			await killProcessTree(pid);
		}
		try {
			if (existsSync(socketPath)) unlinkSync(socketPath);
		} catch {
			// ignore
		}
	},
};
