import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../../logger";
import {
	executorLaunchPrefix,
	probeUserScope,
	systemdUnitOf,
	userScopeArgs,
} from "../systemd-scope";

const warnings = spyOn(logger, "warn").mockImplementation(() => {});
const infos = spyOn(logger, "info").mockImplementation(() => {});
const dirs: string[] = [];
afterEach(async () => {
	warnings.mockClear();
	infos.mockClear();
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const USER_UNIT = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/narrafork.service\n";
const SYSTEM_UNIT = "0::/system.slice/narrafork.service\n";

describe("systemdUnitOf", () => {
	test("finds the service unit, user or system, in cgroup v2 and v1", () => {
		expect(systemdUnitOf(USER_UNIT)).toEqual({ kind: "user", unit: "narrafork.service" });
		expect(systemdUnitOf(SYSTEM_UNIT)).toEqual({ kind: "system", unit: "narrafork.service" });
		expect(
			systemdUnitOf("2:cpu:/\n1:name=systemd:/system.slice/narrafork.service\n0::/\n"),
		).toEqual({ kind: "system", unit: "narrafork.service" });
		expect(systemdUnitOf("12:pids:/\n1:name=systemd:/system.slice/nf.service\n")).toEqual({
			kind: "system",
			unit: "nf.service",
		});
	});

	test("scopes, the user manager itself and no systemd are not a service", () => {
		expect(systemdUnitOf("0::/user.slice/user-1000.slice/session-3.scope\n")).toBeNull();
		expect(
			systemdUnitOf("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-x.scope\n"),
		).toBeNull();
		expect(systemdUnitOf("0::/user.slice/user-1000.slice/user@1000.service\n")).toBeNull();
		expect(systemdUnitOf("0::/\n")).toBeNull();
		expect(systemdUnitOf("")).toBeNull();
	});
});

describe("executorLaunchPrefix", () => {
	const which = () => "/usr/bin/systemd-run";

	test("under a user unit, runs the executor through systemd-run when it works", async () => {
		const probed: string[] = [];
		const prefix = await executorLaunchPrefix({
			platform: "linux",
			readCgroup: async () => USER_UNIT,
			which,
			probe: async (path) => {
				probed.push(path);
				return { ok: true };
			},
		});
		expect(prefix).toEqual(["/usr/bin/systemd-run", ...userScopeArgs()]);
		expect(prefix.at(-1)).toBe("--");
		expect(probed).toEqual(["/usr/bin/systemd-run"]);
		expect(warnings).not.toHaveBeenCalled();
	});

	test("falls back to a plain start, with one warning, when it cannot leave the unit", async () => {
		for (const deps of [
			{ which, probe: async () => ({ ok: false, detail: "Failed to connect to bus" }) },
			{ which: () => null },
		]) {
			warnings.mockClear();
			expect(
				await executorLaunchPrefix({
					platform: "linux",
					readCgroup: async () => USER_UNIT,
					...deps,
				}),
			).toEqual([]);
			expect(warnings).toHaveBeenCalledTimes(1);
		}
	});

	test("under a system unit it stays put and says how to keep it alive", async () => {
		let probed = false;
		const prefix = await executorLaunchPrefix({
			platform: "linux",
			readCgroup: async () => SYSTEM_UNIT,
			which,
			probe: async () => {
				probed = true;
				return { ok: true };
			},
		});
		expect(prefix).toEqual([]);
		expect(probed).toBe(false);
		expect(warnings).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(warnings.mock.calls[0])).toContain("KillMode=process");
	});

	test("outside a service, off Linux, or without a readable cgroup: nothing to do", async () => {
		const probe = async () => {
			throw new Error("must not probe");
		};
		for (const deps of [
			{ platform: "linux" as const, readCgroup: async () => "0::/user.slice/x/session-1.scope\n" },
			{ platform: "darwin" as const, readCgroup: async () => USER_UNIT },
			{
				platform: "linux" as const,
				readCgroup: () => Promise.reject(new Error("no /proc")),
			},
		])
			expect(await executorLaunchPrefix({ ...deps, which, probe })).toEqual([]);
		expect(warnings).not.toHaveBeenCalled();
	});
});

describe("probeUserScope", () => {
	async function fakeSystemdRun(body: string): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "nf-systemd-run-"));
		dirs.push(dir);
		const path = join(dir, "systemd-run");
		await writeFile(path, `#!/bin/sh\n${body}\n`);
		await chmod(path, 0o755);
		return path;
	}

	test("runs true through it with the scope arguments", async () => {
		const dir = await mkdtemp(join(tmpdir(), "nf-systemd-args-"));
		dirs.push(dir);
		const args = join(dir, "args");
		const path = await fakeSystemdRun(`printf '%s\\n' "$@" > ${JSON.stringify(args)}`);
		expect(await probeUserScope(path)).toEqual({ ok: true });
		expect((await Bun.file(args).text()).trim().split("\n")).toEqual([...userScopeArgs(), "true"]);
	});

	test("reports the failure it printed", async () => {
		const path = await fakeSystemdRun(
			'echo "Failed to connect to bus: No medium found" >&2; exit 1',
		);
		expect(await probeUserScope(path)).toEqual({
			ok: false,
			detail: "Failed to connect to bus: No medium found",
		});
		expect((await probeUserScope("/nonexistent/systemd-run")).ok).toBe(false);
	});
});
