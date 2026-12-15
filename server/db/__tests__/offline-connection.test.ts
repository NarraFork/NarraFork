/**
 * Offline operator tools (`db:migrate`, `server/scripts/repair-plugin-authority.ts`) write the
 * main database through `openOfflineDatabase()`: it takes the data directory's instance lock
 * first, so they refuse while a live service holds it and the service cannot start while they
 * write.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { __testing, getInstanceLockPath, releaseInstanceLock } from "../../lib/instance-lock";
import { LiveServiceHoldsDatabaseError, openOfflineDatabase } from "../offline-connection";

const IS_LINUX = process.platform === "linux";
const repoRoot = resolve(import.meta.dir, "..", "..", "..");
const tempDirs: string[] = [];
const helpers: Array<() => Promise<void>> = [];

function tempHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "narrafork-offline-db-"));
	tempDirs.push(dir);
	return dir;
}

/** Kernel start ticks of a live pid, so the lock payload names exactly that process. */
function startTicks(pid: number): number {
	const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
	return Number(raw.slice(raw.lastIndexOf(")") + 2).split(" ")[19]);
}

/** A real long-lived process recorded as the lock holder, as a running service would be. */
async function holdLockWithLiveProcess(dbPath: string): Promise<number> {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	const pid = child.pid;
	if (!pid) throw new Error("failed to spawn the lock holder");
	const exited = new Promise<void>((done) => child.once("exit", () => done()));
	helpers.push(async () => {
		child.kill("SIGKILL");
		await exited;
	});
	for (let i = 0; i < 200 && __testing.observeProcess(pid).kind !== "present"; i++)
		await Bun.sleep(10);
	writeFileSync(
		getInstanceLockPath(dbPath),
		`${JSON.stringify({
			version: 2,
			pid,
			token: "service-token",
			dbPath,
			startedAt: new Date().toISOString(),
			argv: ["bun", "server/index.ts"],
			bootId: __testing.currentBootId(),
			procStartTicks: startTicks(pid),
			execPath: process.execPath,
			hostname: "self",
			uid: process.getuid?.() ?? null,
		})}\n`,
	);
	return pid;
}

/** Run an operator entry point against `home`, bounded in time and output. */
function runTool(home: string, args: string[]) {
	const result = Bun.spawnSync([process.execPath, ...args], {
		cwd: repoRoot,
		env: {
			...process.env,
			NARRAFORK_HOME: home,
			NF_DATABASE_BACKEND: "sqlite",
			NARRAFORK_FORCE_UNLOCK: "",
			NARRAFORK_ALLOW_MULTIPLE: "",
		},
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
		maxBuffer: 256 * 1024,
	});
	return {
		exitCode: result.exitCode,
		output: `${result.stdout?.toString() ?? ""}${result.stderr?.toString() ?? ""}`,
	};
}

afterEach(async () => {
	releaseInstanceLock();
	for (const stop of helpers.splice(0)) await stop();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("openOfflineDatabase", () => {
	test("takes the instance lock, then opens a writable connection", () => {
		const dbPath = join(tempHome(), "narrafork.db");
		const db = openOfflineDatabase(dbPath);
		try {
			db.run("CREATE TABLE t (x INTEGER)");
			db.run("INSERT INTO t VALUES (1)");
			const lock = JSON.parse(readFileSync(getInstanceLockPath(dbPath), "utf8")) as {
				pid: number;
			};
			expect(lock.pid).toBe(process.pid);
		} finally {
			db.close();
		}
		releaseInstanceLock();
		expect(existsSync(getInstanceLockPath(dbPath))).toBe(false);
	});

	test.skipIf(!IS_LINUX)("refuses while a live service holds the lock", async () => {
		const dbPath = join(tempHome(), "narrafork.db");
		const pid = await holdLockWithLiveProcess(dbPath);
		let caught: unknown;
		try {
			openOfflineDatabase(dbPath).close();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(LiveServiceHoldsDatabaseError);
		expect((caught as LiveServiceHoldsDatabaseError).pid).toBe(pid);
		// Refused before any connection: nothing was created or written.
		expect(existsSync(dbPath)).toBe(false);
		expect(JSON.parse(readFileSync(getInstanceLockPath(dbPath), "utf8")).pid).toBe(pid);
	});

	test.skipIf(!IS_LINUX)(
		"db:migrate and the plugin authority repair refuse to write beside a running service",
		async () => {
			const home = tempHome();
			const dbPath = join(home, "narrafork.db");
			const pid = await holdLockWithLiveProcess(dbPath);
			for (const args of [
				["server/db/migrate.ts"],
				["server/scripts/repair-plugin-authority.ts", "com.example.plugin"],
			]) {
				const { exitCode, output } = runTool(home, args);
				expect(exitCode, output).toBe(1);
				expect(output).toContain("Refusing to write");
				expect(output).toContain(`pid ${pid}`);
				expect(existsSync(dbPath)).toBe(false);
			}
			expect(JSON.parse(readFileSync(getInstanceLockPath(dbPath), "utf8")).pid).toBe(pid);
		},
		60_000,
	);
});
