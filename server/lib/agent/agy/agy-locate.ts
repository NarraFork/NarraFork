/**
 * Locate the user-installed `agy` CLI executable without bundling or downloading it.
 *
 * Looking it up touches the file system and, on Windows, the registry. Model lists and
 * readiness checks run on every model request, so they only read the remembered result
 * (`peekAgyExecutable`), "not found" included. `locateAgyExecutable` does the real lookup
 * and runs only at startup, after a settings change and on an explicit refresh.
 */

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const EXECUTABLE = process.platform === "win32" ? "agy.exe" : "agy";
const REGISTRY_TIMEOUT_MS = 800;
const execFileAsync = promisify(execFile);

interface LocatedAgy {
	configured: string;
	executable: string | null;
	/** Path, size and mtime at lookup time, so an upgraded `agy` invalidates its caches. */
	fingerprint: string;
}

interface AgyLookup {
	configured: string;
	result: Promise<string | null>;
}

let located: LocatedAgy | null = null;
let lookup: AgyLookup | null = null;

/** Home directory as `agy` (Go `os.UserHomeDir`) resolves it. */
export function agyHomeDir(): string {
	const fromEnv = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME;
	return fromEnv || homedir();
}

function knownInstallPaths(): string[] {
	const home = agyHomeDir();
	const paths = [join(home, ".local", "bin", EXECUTABLE)];
	if (process.platform === "win32") {
		const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
		const roaming = process.env.APPDATA ?? join(home, "AppData", "Roaming");
		paths.push(
			join(local, "Programs", "antigravity", EXECUTABLE),
			join(local, "antigravity", EXECUTABLE),
			join(local, "agy", EXECUTABLE),
			join(roaming, "agy", EXECUTABLE),
			join(process.env.ProgramFiles ?? "C:\\Program Files", "Antigravity", EXECUTABLE),
			join(home, "scoop", "shims", EXECUTABLE),
			join(process.env.ChocolateyInstall ?? "C:\\ProgramData\\chocolatey", "bin", EXECUTABLE),
		);
	} else if (process.platform === "darwin") {
		paths.push("/opt/homebrew/bin/agy", "/usr/local/bin/agy");
	} else {
		paths.push("/usr/local/bin/agy", "/usr/bin/agy", join(home, "bin", EXECUTABLE));
	}
	return paths;
}

async function registryInstallPaths(): Promise<string[]> {
	if (process.platform !== "win32") return [];
	const keys = [
		"HKCU\\Software\\Antigravity\\CLI",
		"HKLM\\Software\\Antigravity\\CLI",
		"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AntigravityCLI",
	];
	const found = await Promise.all(
		keys.map(async (key) => {
			try {
				const { stdout } = await execFileAsync("reg", ["query", key, "/v", "InstallLocation"], {
					encoding: "utf8",
					timeout: REGISTRY_TIMEOUT_MS,
					windowsHide: true,
				});
				const value = /InstallLocation\s+REG_[A-Z_]+\s+(.+)/.exec(stdout)?.[1]?.trim();
				return value && isAbsolute(value) ? join(value, EXECUTABLE) : null;
			} catch {
				// Registry key absent or `reg` unavailable: fall through to PATH.
				return null;
			}
		}),
	);
	return found.filter((path): path is string => path !== null);
}

function pathCandidates(): string[] {
	return (process.env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((dir) => join(dir, EXECUTABLE));
}

async function isRunnable(candidate: string): Promise<boolean> {
	if (!isAbsolute(candidate)) return false;
	try {
		if (!(await stat(candidate)).isFile()) return false;
		if (process.platform !== "win32") await access(candidate, constants.X_OK);
		else if (!candidate.toLowerCase().endsWith(".exe")) return false;
		return true;
	} catch {
		return false;
	}
}

async function firstRunnable(candidates: readonly string[]): Promise<string | null> {
	for (const candidate of candidates) if (await isRunnable(candidate)) return candidate;
	return null;
}

async function findExecutable(configured: string): Promise<string | null> {
	// An explicitly configured path never silently falls back to another binary.
	if (configured) return firstRunnable([configured]);
	return (
		(await firstRunnable(knownInstallPaths())) ??
		(await firstRunnable(await registryInstallPaths())) ??
		(await firstRunnable(pathCandidates()))
	);
}

async function fingerprintOf(executable: string): Promise<string> {
	try {
		const info = await stat(executable);
		return `${executable}|${info.size}|${Math.trunc(info.mtimeMs)}`;
	} catch {
		return executable;
	}
}

/** Look `agy` up now and remember the answer for `peekAgyExecutable`. */
export function locateAgyExecutable(configuredPath?: string): Promise<string | null> {
	const configured = configuredPath?.trim() ?? "";
	if (lookup?.configured === configured) return lookup.result;
	const current: AgyLookup = { configured, result: Promise.resolve(null) };
	lookup = current;
	current.result = (async () => {
		try {
			const executable = await findExecutable(configured);
			const fingerprint = executable ? await fingerprintOf(executable) : "";
			// A lookup for an older path that finishes late must not replace the current one.
			if (lookup === current) located = { configured, executable, fingerprint };
			return executable;
		} finally {
			if (lookup === current) lookup = null;
		}
	})();
	return current.result;
}

/**
 * Last lookup result without touching the file system: the path, `null` when `agy` was not
 * found, `undefined` when this configured path has not been looked up yet.
 */
export function peekAgyExecutable(configuredPath?: string): string | null | undefined {
	return located?.configured === (configuredPath?.trim() ?? "") ? located.executable : undefined;
}

/** Cache key of an executable; carries its version once that executable has been located. */
export function agyExecutableFingerprint(executable: string): string {
	return located?.executable === executable ? located.fingerprint : executable;
}

export function agyInstallUrl(): string {
	return "https://antigravity.google/docs/cli";
}

/** Seed or clear the remembered lookup (tests only). */
export function setLocatedAgyForTest(executable: string | null | undefined, configured = ""): void {
	lookup = null;
	located =
		executable === undefined ? null : { configured, executable, fingerprint: executable ?? "" };
}
