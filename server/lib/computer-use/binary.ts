import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { settings } from "../settings";

/**
 * Binary discovery for the optional ComputerUse tool.
 *
 * Upstream open-computer-use is a separately installed CLI/MCP server. NarraFork never
 * downloads or vendors it: it only finds an installation the user already made. The
 * configured path wins and fails loudly rather than silently falling back, so a user
 * who set `agent.computerUse.binaryPath` never believes they are running their own copy
 * while another copy on PATH executes instead.
 */

export type ComputerUseBinarySource = "setting" | "path" | "known";

export type ResolvedComputerUseBinary = {
	path: string;
	source: ComputerUseBinarySource;
};

export type MissingComputerUseBinary = {
	missing: true;
	tried: string[];
};

export type ComputerUseBinaryResolution = ResolvedComputerUseBinary | MissingComputerUseBinary;

// There is no settings page field for this; it is written through the settings API or the
// NarraForkAdmin tool, so the hint names the key instead of a UI location.
const FIX_SETTING_HINT =
	"An administrator can fix or clear agent.computerUse.binaryPath (settings API or NarraForkAdmin).";
const FIX_SETTING_HINT_LOWER =
	"an administrator can fix or clear agent.computerUse.binaryPath (settings API or NarraForkAdmin).";

/** Process-local cache, invalidated whenever the configured value or PATH changes. */
let cached: { key: string; value: ResolvedComputerUseBinary } | null = null;

function cacheKey(): string {
	return `${settings.agent.computerUse?.binaryPath ?? ""}\u0000${process.env.PATH ?? ""}`;
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

async function fileIsExecutable(path: string): Promise<boolean> {
	try {
		await access(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Places the upstream installer commonly leaves the binary, checked only when present. */
function knownBinaryPaths(): string[] {
	const home = homedir();
	const paths: string[] = [];
	if (process.platform === "win32") {
		const appData = process.env.APPDATA;
		if (appData) paths.push(join(appData, "npm", "open-computer-use.cmd"));
		return paths;
	}
	if (process.platform === "darwin") {
		paths.push(
			"/Applications/Open Computer Use.app/Contents/MacOS/OpenComputerUse",
			join(home, "Applications/Open Computer Use.app/Contents/MacOS/OpenComputerUse"),
		);
	}
	paths.push(
		join(home, ".npm-global/bin/open-computer-use"),
		"/usr/local/bin/open-computer-use",
		"/opt/homebrew/bin/open-computer-use",
	);
	return paths;
}

/**
 * Locate the `open-computer-use` executable.
 *
 * Throws when an explicitly configured setting path is unusable; that is a user
 * configuration error and must not be masked by falling through to PATH.
 */
export async function resolveComputerUseBinary(): Promise<ComputerUseBinaryResolution> {
	const key = cacheKey();
	if (cached && cached.key === key) return cached.value;

	const configuredRaw = settings.agent.computerUse?.binaryPath;
	const configured = typeof configuredRaw === "string" ? configuredRaw.trim() : "";
	if (configured) {
		if (!isAbsolute(configured)) {
			throw new Error(
				`Configured agent.computerUse.binaryPath must be an absolute path: "${configured}". ` +
					`${FIX_SETTING_HINT} ComputerUse will not fall back to PATH while it is set.`,
			);
		}
		if (!(await fileExists(configured))) {
			throw new Error(
				`Configured agent.computerUse.binaryPath does not exist: "${configured}". ` +
					`Install open-computer-use there, or ${FIX_SETTING_HINT_LOWER} ` +
					"ComputerUse will not fall back to PATH while it is set.",
			);
		}
		if (!(await fileIsExecutable(configured))) {
			throw new Error(
				`Configured agent.computerUse.binaryPath is not executable: "${configured}". ` +
					`Make it executable (chmod +x), or ${FIX_SETTING_HINT_LOWER}`,
			);
		}
		const value: ResolvedComputerUseBinary = { path: configured, source: "setting" };
		cached = { key, value };
		return value;
	}

	const tried: string[] = [];
	for (const name of ["open-computer-use", "ocu"]) {
		tried.push(`PATH: ${name}`);
		// Pass PATH explicitly: the lookup must use the same PATH the cache key was built from.
		const found = Bun.which(name, { PATH: process.env.PATH ?? "" });
		if (found) {
			const value: ResolvedComputerUseBinary = { path: found, source: "path" };
			cached = { key, value };
			return value;
		}
	}
	for (const candidate of knownBinaryPaths()) {
		tried.push(candidate);
		if (await fileExists(candidate)) {
			const value: ResolvedComputerUseBinary = { path: candidate, source: "known" };
			cached = { key, value };
			return value;
		}
	}
	// A miss is deliberately not cached so installing the binary takes effect immediately.
	return { missing: true, tried };
}

/** Actionable install instructions for a missing binary, platform-aware. */
export function missingComputerUseBinaryMessage(
	missing: MissingComputerUseBinary,
	platform: string = process.platform,
): string {
	const install =
		platform === "darwin"
			? 'npm i -g open-computer-use (or "brew tap ifuryst/open-computer-use && brew install open-computer-use")'
			: "npm i -g open-computer-use";
	const authorize =
		platform === "darwin"
			? " Then run open-computer-use doctor once to grant Accessibility and Screen Recording."
			: "";
	return (
		`open-computer-use is not installed. Install it with: ${install}.${authorize} ` +
		"Alternatively, an administrator can set agent.computerUse.binaryPath to the executable " +
		`path (settings API or NarraForkAdmin). Checked: ${missing.tried.join(", ")}.`
	);
}
