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
 * v1/hybrid `name=systemd` hierarchy, else the unified `0::` line). Scopes (a login session,
 * a terminal window) and the user manager itself do not count: stopping them is
 * not a service restart.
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
	const unit = segments.at(-1);
	if (!unit?.endsWith(".service")) return null;
	const manager = segments.findIndex((segment) => /^user@\d+\.service$/.test(segment));
	if (manager === segments.length - 1) return null;
	return { kind: manager === -1 ? "system" : "user", unit };
}

/** Arguments placed before the executor's own command line under a user unit. */
export function userScopeArgs(): string[] {
	return [
		"--user",
		"--scope",
		"--quiet",
		"--collect",
		"--description=NarraFork local executor",
		"--",
	];
}

export interface ScopeProbeResult {
	ok: boolean;
	detail?: string;
}

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_OUTPUT_BYTES = 4096;

/** Whether `systemd-run --user --scope` works here: run `true` through it. */
export function probeUserScope(systemdRun: string): Promise<ScopeProbeResult> {
	return new Promise((resolve) => {
		let stderr = "";
		let settled = false;
		const finish = (result: ScopeProbeResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const child = spawn(systemdRun, [...userScopeArgs(), "true"], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish({ ok: false, detail: `no answer within ${PROBE_TIMEOUT_MS / 1000}s` });
		}, PROBE_TIMEOUT_MS);
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < PROBE_OUTPUT_BYTES)
				stderr += chunk.toString("utf8").slice(0, PROBE_OUTPUT_BYTES - stderr.length);
		});
		child.once("error", (error) => finish({ ok: false, detail: String(error) }));
		child.once("close", (code) =>
			finish(code === 0 ? { ok: true } : { ok: false, detail: stderr.trim() || `exit ${code}` }),
		);
	});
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
	return [systemdRun, ...userScopeArgs()];
}
