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

const ALLOW_PAYLOAD = JSON.stringify({ decision: "allow" });

export const AGY_DENY_INTERNAL_PAYLOAD = JSON.stringify({
	decision: "deny",
	reason:
		"Internal Antigravity CLI tool is disabled in NarraFork. Use only declared mcp_n_* tools.",
});

/** `agy`'s generic MCP dispatcher names its target server in the arguments. */
function targetsServer(args: unknown, server: string): boolean {
	return (
		!!args &&
		typeof args === "object" &&
		Object.entries(args).some(([key, value]) => /server/i.test(key) && value === server)
	);
}

/**
 * Decide one `PreToolUse` call: only tools whose name starts with `allowed` may run, plus the
 * generic dispatcher when it calls NarraFork's own MCP server. Anything unreadable is denied,
 * because an internal tool would skip NarraFork's permissions.
 */
export function gateAgyTool(allowed: string | undefined, input: string): string {
	try {
		const payload = JSON.parse(input) as { toolCall?: { name?: unknown; args?: unknown } } | null;
		const name = payload?.toolCall?.name;
		if (allowed && typeof name === "string") {
			if (name.startsWith(allowed)) return ALLOW_PAYLOAD;
			const server = /^mcp_(.+)_$/.exec(allowed)?.[1];
			if (server && name === "call_mcp_tool" && targetsServer(payload?.toolCall?.args, server)) {
				return ALLOW_PAYLOAD;
			}
		}
	} catch {
		// Unreadable payload: deny below.
	}
	return AGY_DENY_INTERNAL_PAYLOAD;
}

function readStdin(): string {
	try {
		return readFileSync(0, "utf8");
	} catch {
		return "";
	}
}

export function evaluateAgyHook(args: readonly string[], input: () => string = readStdin): string {
	const action = args[0];
	if (action === "tool-gate") return gateAgyTool(args[1], input());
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
