import { readFileSync, unlinkSync } from "node:fs";

/**
 * Lightweight pre-manager / pre-server CLI mode for `agy` hooks (`PreToolUse` and `PreInvocation`).
 *
 * In compiled single-file NarraFork builds (`narrafork.exe`), `process.execPath` points to the
 * compiled host executable rather than a standalone `bun` interpreter. Spawning
 * `<narrafork.exe> <script.js>` directly enters `shouldRunManager()` on Windows, posting
 * `WM_OPEN_FRONTEND` to the already-running manager — which calls `SetForegroundWindow` on the
 * NarraFork browser window (or flashes its taskbar icon) on every Antigravity model turn, while
 * never executing the hook script itself.
 *
 * Routing compiled hook commands through `<narrafork.exe> --agy-hook <action> [...]` handles both
 * hooks synchronously at the top of `server/index.ts` before manager, DB, lock, or HTTP startup.
 */
export const AGY_HOOK_CLI_FLAG = "--agy-hook";

export const AGY_DENY_INTERNAL_PAYLOAD = JSON.stringify({
	decision: "deny",
	reason:
		"Internal Antigravity CLI tool is disabled in NarraFork. Use only declared mcp_n_* tools.",
});

export function evaluateAgyHook(args: readonly string[]): string {
	const action = args[0];
	if (action === "deny") {
		return AGY_DENY_INTERNAL_PAYLOAD;
	}
	if (action === "pre-invoke") {
		const file = args[1];
		if (file) {
			try {
				const raw = readFileSync(file, "utf8");
				try {
					unlinkSync(file);
				} catch {
					// Ignore concurrent unlink races.
				}
				const data = JSON.parse(raw) as { text?: unknown } | null;
				if (data && typeof data.text === "string" && data.text.trim()) {
					return JSON.stringify({
						injectSteps: [{ systemMessage: { systemMessage: data.text } }],
					});
				}
			} catch {
				// Absent or unreadable pending injection file -> safe no-op.
			}
		}
		return "{}";
	}
	return "{}";
}

export function runAgyHookCli(args: readonly string[]): number {
	process.stdout.write(`${evaluateAgyHook(args)}\n`);
	return 0;
}
