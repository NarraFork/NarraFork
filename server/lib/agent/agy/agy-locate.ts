/**
 * Locate the user-installed `agy` CLI executable without bundling or downloading it.
 */

import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

const EXECUTABLE = process.platform === "win32" ? "agy.exe" : "agy";

function knownInstallPaths(): string[] {
	const home = homedir();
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

function registryInstallPaths(): string[] {
	if (process.platform !== "win32") return [];
	const keys = [
		"HKCU\\Software\\Antigravity\\CLI",
		"HKLM\\Software\\Antigravity\\CLI",
		"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AntigravityCLI",
	];
	const paths: string[] = [];
	for (const key of keys) {
		try {
			const output = execFileSync("reg", ["query", key, "/v", "InstallLocation"], {
				encoding: "utf8",
				timeout: 800,
				windowsHide: true,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const value = /InstallLocation\s+REG_[A-Z_]+\s+(.+)/.exec(output)?.[1]?.trim();
			if (value && isAbsolute(value)) paths.push(join(value, EXECUTABLE));
		} catch {
			// Registry key absent or `reg` unavailable — fall through to PATH.
		}
	}
	return paths;
}

function pathCandidates(): string[] {
	return (process.env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((dir) => join(dir, EXECUTABLE));
}

function isRunnable(candidate: string): boolean {
	if (!isAbsolute(candidate)) return false;
	try {
		if (!statSync(candidate).isFile()) return false;
		if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
		else if (!candidate.toLowerCase().endsWith(".exe")) return false;
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolve an executable path for `agy`.
 *
 * When an explicit path is configured, never silently fall back to another binary.
 * Otherwise check known install locations, Windows registry, and finally PATH.
 */
export function resolveAgyExecutable(configured?: string): string | null {
	if (configured?.trim()) {
		const explicit = configured.trim();
		return isRunnable(explicit) ? explicit : null;
	}
	for (const candidate of knownInstallPaths()) if (isRunnable(candidate)) return candidate;
	for (const candidate of registryInstallPaths()) if (isRunnable(candidate)) return candidate;
	for (const candidate of pathCandidates()) if (isRunnable(candidate)) return candidate;
	return null;
}

/** Cheap fingerprint combining path, size and mtime to invalidate probe caches on upgrade. */
export function agyExecutableFingerprint(executable: string): string {
	try {
		const stat = statSync(executable);
		return `${executable}|${stat.size}|${Math.trunc(stat.mtimeMs)}`;
	} catch {
		return executable;
	}
}

export function agyInstallUrl(): string {
	return "https://antigravity.google/docs/cli";
}
