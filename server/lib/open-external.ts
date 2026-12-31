/**
 * Launch a user-configured external file opener on the server desktop.
 *
 * Security invariants:
 * - Only caller-supplied `openerId` ("system" or an id already saved in the user's
 *   `fileOpenConfig.openers`) is accepted; the request body can never supply a command string.
 * - Arguments are expanded into an argv array and spawned without any shell.
 * - Only local requests (browser on the server machine) may launch GUI apps on its desktop.
 */

import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { expandOpenerCommand, type FileOpenConfig, SYSTEM_FILE_OPENER_ID } from "@shared/file-open";
import { AppError, ValidationError } from "./errors";
import { shellExecute } from "./shell-exec";

export interface OpenExternalDeps {
	which: (command: string) => string | null;
	isMacos: boolean;
	isWindows: boolean;
	isLinux: boolean;
	launch: (cmd: string, args: string[]) => Promise<void>;
	shellExecuteFile: (path: string) => boolean;
}

/** Returns a symlink-resolved path or null when the path cannot be resolved. */
export function realpathOrNull(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
}

export function isRegularFileSync(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export function defaultOpenExternalDeps(platform: {
	isMacos: boolean;
	isWindows: boolean;
	isLinux: boolean;
}): OpenExternalDeps {
	return {
		which: (command) => Bun.which(command),
		isMacos: platform.isMacos,
		isWindows: platform.isWindows,
		isLinux: platform.isLinux,
		launch: launchDetachedProcess,
		shellExecuteFile: (target) => shellExecute(target),
	};
}

/** Spawn a GUI/editor command detached from the server and resolve once it has spawned. */
export function launchDetachedProcess(cmd: string, args: string[]): Promise<void> {
	return new Promise<void>((resolvePromise, reject) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(cmd, args, { detached: true, stdio: "ignore" });
		} catch (error) {
			reject(new AppError(`Could not launch (${cmd}): ${(error as Error).message}`, 500));
			return;
		}
		child.once("error", (error) => {
			reject(new AppError(`Could not launch (${cmd}): ${error.message}`, 500));
		});
		child.once("spawn", () => {
			child.unref();
			resolvePromise();
		});
	});
}

/**
 * Resolve and start the requested opener on `absPath`. Throws AppError with actionable
 * messages on unknown opener id, missing executable or failed launch.
 */
export async function openFileWithExternalOpener(
	input: { absPath: string; openerId: string; config: FileOpenConfig },
	deps: OpenExternalDeps,
): Promise<void> {
	const { absPath, openerId, config } = input;
	if (!openerId || openerId.length > 64) {
		throw new ValidationError("openerId is required");
	}

	if (openerId === SYSTEM_FILE_OPENER_ID) {
		if (deps.isMacos) {
			await deps.launch("open", [absPath]);
			return;
		}
		if (deps.isWindows) {
			// ShellExecuteW opens the registered association directly with no console flash.
			if (deps.shellExecuteFile(absPath)) return;
			await deps.launch("explorer", [absPath]);
			return;
		}
		if (deps.isLinux) {
			await deps.launch("xdg-open", [absPath]);
			return;
		}
		throw new ValidationError("System open is not supported on this platform");
	}

	const opener = config.openers.find((o) => o.id === openerId);
	if (!opener) {
		throw new AppError(`Unknown or unconfigured file opener: ${openerId}`, 422, "OPENER_NOT_FOUND");
	}

	const resolvedCommand = deps.which(opener.command);
	if (!resolvedCommand) {
		throw new AppError(
			`Executable not found: ${opener.command}. Make sure it is installed and available on the server PATH.`,
			422,
			"OPENER_NOT_FOUND",
		);
	}

	let expanded: { command: string; args: string[] };
	try {
		expanded = expandOpenerCommand(opener, { path: absPath });
	} catch (error) {
		throw new ValidationError(
			`Invalid opener args template for "${opener.label}": ${(error as Error).message}`,
		);
	}
	await deps.launch(resolvedCommand, expanded.args);
}
