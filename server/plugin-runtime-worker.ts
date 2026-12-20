import { pathToFileURL } from "node:url";
import { WINDOWS_PLUGIN_LAUNCHER_MODE } from "./lib/plugins/windows-plugin-launcher";

/**
 * Plugin runtime worker mode — self-hosted plugin runtime.
 *
 * A compiled NarraFork binary embeds the Bun runtime, so instead of requiring
 * users to install a system Bun to spawn `local-process` plugins (which fails
 * silently on Windows when no Bun is found and previously fell back to
 * spawning the host binary itself → instance lock conflict → QUARANTINED),
 * the host spawns *itself* with this flag:
 *
 *   <narrafork-exe> --plugin-runtime-worker <absolute-entry-path> [plugin args...]
 *
 * The entry point branches here BEFORE importing ./main, so this mode never
 * opens the database, never takes the instance lock, and never starts the
 * HTTP server. The plugin entry module is loaded in-process; because plugin
 * transport is stdio RPC (`narrafork.rpc/1`), the plugin simply owns the
 * stdin/stdout channel it was spawned with — plugin code does not need to
 * know how it is hosted, and `import.meta.url` still points at the real
 * entry file (relative sibling imports like `../manifest.json` keep working).
 *
 * Dev mode is unaffected: when the host runs under Bun directly, the manager
 * keeps spawning `bun <entry>` as before.
 */
export const PLUGIN_RUNTIME_WORKER_FLAG = "--plugin-runtime-worker";

export async function runPluginRuntimeWorker(): Promise<void> {
	const flagIndex = process.argv.indexOf(PLUGIN_RUNTIME_WORKER_FLAG);
	const entryPath = flagIndex >= 0 ? process.argv[flagIndex + 1] : undefined;
	if (entryPath === WINDOWS_PLUGIN_LAUNCHER_MODE) {
		// The trusted Windows shim joins its dedicated Job before running any plugin command.
		// Keep this inside the existing pre-main plugin mode: no server, DB or instance lock.
		const { runWindowsPluginLauncher } = await import("./lib/plugins/windows-plugin-launcher");
		return runWindowsPluginLauncher(process.argv.slice(flagIndex + 2));
	}
	if (!entryPath) {
		console.error(`[${PLUGIN_RUNTIME_WORKER_FLAG}] missing plugin entry path`);
		process.exit(2);
	}
	try {
		await import(pathToFileURL(entryPath).href);
	} catch (error) {
		console.error(`[${PLUGIN_RUNTIME_WORKER_FLAG}] failed to load plugin entry: ${entryPath}`);
		console.error(error);
		process.exit(1);
	}
	// Let the plugin's stdin listener keep RPC alive after hello. Forcing exit here
	// breaks initialize; leaving the caller's top-level await pending makes Bun 1.5
	// exit with code 13 once the event loop drains.
}
