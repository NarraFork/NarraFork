/**
 * Cross-platform terminal runtime — wraps bun-pty (Rust portable-pty + Bun FFI).
 *
 * Works on Linux, macOS, and Windows (ConPTY).
 * Used as the default on Windows and as a fallback on Unix when Bun.Terminal
 * is unavailable.
 */

import { spawn as ptySpawn } from "bun-pty";
import { killWindowsProcessTree } from "../lib/spawn";
import { clearInheritableHandlesBeforeSpawn } from "../lib/win-handle-guard";
import {
	createUtf8StreamDecoder,
	type TerminalRuntime,
	type TerminalSpawnOptions,
} from "./runtime";

export function spawnPortablePty(opts: TerminalSpawnOptions): TerminalRuntime {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(opts.env)) {
		if (v !== undefined) env[k] = v;
	}

	clearInheritableHandlesBeforeSpawn();
	const pty = ptySpawn(opts.cmd[0], opts.cmd.slice(1), {
		name: "xterm-256color",
		cols: opts.cols,
		rows: opts.rows,
		cwd: opts.cwd,
		env,
	});

	const exitPromise = new Promise<number | null>((resolve) => {
		pty.onExit((e) => resolve(e.exitCode));
	});

	pty.onData((data) => opts.onData(data));

	const decode = createUtf8StreamDecoder();

	return {
		write(data: string | Uint8Array) {
			pty.write(typeof data === "string" ? data : decode(data));
		},
		resize(cols: number, rows: number) {
			pty.resize(cols, rows);
		},
		close() {
			// bun-pty has no explicit close — kill is the cleanup path
		},
		kill() {
			pty.kill();
			// On Windows, pty.kill() only terminates the direct child (ConPTY host).
			// Shell processes and their children (e.g. cmd.exe → node.exe) may survive.
			// Use taskkill /T /F to recursively kill the entire process tree, without waiting on
			// it: a synchronous taskkill holds the event loop (see `killWindowsProcessTree`).
			if (process.platform === "win32" && pty.pid) void killWindowsProcessTree(pty.pid);
		},
		get pid() {
			return pty.pid;
		},
		get exited() {
			return exitPromise;
		},
	};
}
