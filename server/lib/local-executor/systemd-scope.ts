/**
 * Keeping the local executor out of NarraFork's systemd unit.
 *
 * Stopping or restarting a systemd service kills every process in its cgroup, and
 * setsid does not leave the cgroup: an executor started from NarraFork running as a
 * unit would die with it, and with it every terminal and background command it
 * holds, which is what the executor exists to prevent.
 *
 * Under a user unit (inside `user@<uid>.service`) the executor is started through
 * `systemd-run --user --scope`, which moves it into a transient scope of the same
 * user manager before it runs (systemd-run execs the program, so the pid is the
 * one NarraFork spawned). Under a system unit that is not possible: the user
 * manager may not run at all, and a process cannot be moved out of a system
 * cgroup without privileges. There the executor stays where it is and the log
 * says once how to keep it alive (`KillMode=process`, or a user unit).
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { logger } from "../logger";

export interface SystemdUnit {
	kind: "user" | "system";
	/** The `.service` unit NarraFork runs in. */
	unit: string;
}

/**
 * The service unit a process runs in, from its `/proc/<pid>/cgroup` text (the
 * v1/hybrid `name=systemd` hierarchy, else the unified `0::` line). The innermost
 * unit on the path decides, so a delegated service's own subgroups
 * (`DelegateSubgroup=`, `…/narrafork.service/app`) still count as that service.
 * Scopes (a login session, a terminal window) and the user manager itself do not
 * count: stopping them is not a service restart.
 */
export function systemdUnitOf(cgroupText: string): SystemdUnit | null {
	const lines = cgroupText.split("\n");
	// Hybrid hierarchies keep systemd's units in name=systemd; pure v2 has only 0::.
	const line =
		lines.find((entry) => entry.includes(":name=systemd:")) ??
		lines.find((entry) => entry.startsWith("0::"));
	if (!line) return null;
	const path = line.slice(line.indexOf(":", line.indexOf(":") + 1) + 1);
	const segments = path.split("/").filter(Boolean);
	const innermost = segments.findLastIndex(
		(segment) => segment.endsWith(".service") || segment.endsWith(".scope"),
	);
	const unit = segments[innermost];
	if (!unit?.endsWith(".service") || /^user@\d+\.service$/.test(unit)) return null;
	const inUserManager = segments
		.slice(0, innermost)
		.some((segment) => /^user@\d+\.service$/.test(segment));
	return { kind: inUserManager ? "user" : "system", unit };
}

/** systemd-run gained `--expand-environment=` (and expansion of scope commands) in 254. */
export const EXPAND_ENVIRONMENT_SINCE = 254;

/**
 * Arguments placed before the executor's own command line under a user unit. Where
 * systemd-run can expand `${VAR}` in the command, expansion is turned off: the
 * executor's path and arguments are literal (a data directory may contain `$`).
 */
export function userScopeArgs(systemdVersion: number | null): string[] {
	return [
		"--user",
		"--scope",
		"--quiet",
		"--collect",
		...(systemdVersion !== null && systemdVersion >= EXPAND_ENVIRONMENT_SINCE
			? ["--expand-environment=no"]
			: []),
		"--description=NarraFork local executor",
		"--",
	];
}

/** The version from `systemd-run --version` ("systemd 255 (255.4-1ubuntu8)"). */
export function parseSystemdVersion(output: string): number | null {
	const match = /^systemd (\d+)\b/m.exec(output);
	return match ? Number(match[1]) : null;
}

export interface ScopeProbeResult {
	ok: boolean;
	detail?: string;
	/** The arguments that worked (`userScopeArgs` for the version found). */
	args?: string[];
}

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_OUTPUT_BYTES = 4096;

interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	error?: string;
}

/** Run a command with a deadline, keeping at most a few KiB of its output. */
function runBounded(command: string, args: string[]): Promise<RunResult> {
	return new Promise((resolve) => {
		const out = { stdout: "", stderr: "" };
		let settled = false;
		const finish = (result: Omit<RunResult, "stdout" | "stderr">) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ ...result, ...out });
		};
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish({ code: null, error: `no answer within ${PROBE_TIMEOUT_MS / 1000}s` });
		}, PROBE_TIMEOUT_MS);
		for (const stream of ["stdout", "stderr"] as const)
			child[stream]?.on("data", (chunk: Buffer) => {
				if (out[stream].length < PROBE_OUTPUT_BYTES)
					out[stream] += chunk.toString("utf8").slice(0, PROBE_OUTPUT_BYTES - out[stream].length);
			});
		child.once("error", (error) => finish({ code: null, error: String(error) }));
		child.once("close", (code) => finish({ code }));
	});
}

/**
 * Whether `systemd-run --user --scope` works here: read its version (to choose the
 * arguments), then run `true` through it with exactly those arguments.
 */
export async function probeUserScope(systemdRun: string): Promise<ScopeProbeResult> {
	const version = await runBounded(systemdRun, ["--version"]);
	if (version.code !== 0)
		return {
			ok: false,
			detail: version.error ?? (version.stderr.trim() || `exit ${version.code}`),
		};
	const args = userScopeArgs(parseSystemdVersion(version.stdout));
	const result = await runBounded(systemdRun, [...args, "true"]);
	if (result.code === 0) return { ok: true, args };
	return { ok: false, detail: result.error ?? (result.stderr.trim() || `exit ${result.code}`) };
}

export interface LaunchPrefixDeps {
	platform?: NodeJS.Platform;
	readCgroup?: () => Promise<string>;
	which?: (command: string) => string | null;
	probe?: (systemdRun: string) => Promise<ScopeProbeResult>;
}

/**
 * What to run the executor through: `systemd-run … --` when NarraFork runs in a
 * user unit and that works, otherwise nothing. Never throws; decided once per
 * process (the unit NarraFork runs in does not change).
 */
export async function executorLaunchPrefix(deps: LaunchPrefixDeps = {}): Promise<string[]> {
	if ((deps.platform ?? process.platform) !== "linux") return [];
	const cgroup = await (deps.readCgroup ?? (() => readFile("/proc/self/cgroup", "utf8")))().catch(
		() => "",
	);
	const unit = systemdUnitOf(cgroup);
	if (!unit) return [];
	if (unit.kind === "system") {
		logger.warn(
			"NarraFork runs in a system service; stopping or restarting it also stops the local executor and its terminals",
			{ unit: unit.unit, fix: "set KillMode=process in the unit, or run NarraFork as a user unit" },
		);
		return [];
	}
	const systemdRun = (deps.which ?? Bun.which)("systemd-run");
	const probe = systemdRun
		? await (deps.probe ?? probeUserScope)(systemdRun)
		: { ok: false, detail: "systemd-run not found" };
	if (!systemdRun || !probe.ok) {
		logger.warn(
			"The local executor cannot leave NarraFork's user unit; stopping or restarting the unit also stops its terminals",
			{ unit: unit.unit, error: probe.detail },
		);
		return [];
	}
	logger.info("The local executor starts in its own systemd scope", { unit: unit.unit });
	return [systemdRun, ...(probe.args ?? userScopeArgs(null))];
}
