/**
 * The local executor end to end, with the real program built from source.
 *
 * Needs Go, so it is not a `*.test.ts` file: the executor workflow (which
 * has Go) runs it explicitly with
 *   bun test ./server/lib/local-executor/__tests__/supervisor.integration.ts
 * on Linux and on its Windows runners (loopback transport, detached start).
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	EXECUTOR_DRAIN_FEATURE,
	EXECUTOR_PROXY_ENV_FEATURE,
	EXECUTOR_REEXEC_FEATURE,
	SESSION_DURABLE_FEATURE,
} from "../../../../shared/executor-protocol";
import {
	getConnectedDeviceHello,
	hasDeviceProtocolFeature,
	isDeviceOnline,
	sendRpc,
} from "../../../services/device-connection-service";
import { resolveLocalExecutorBinary } from "../binary";
import { LOCAL_EXECUTOR_ENDPOINT_ID, LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID } from "../endpoint";
import {
	LocalExecutorSupervisor,
	localExecutorPaths,
	type ProcessRecord,
	processAlive,
	readProcessRecord,
} from "../supervisor";

const windows = process.platform === "win32";
/** Line ends in exec output: PowerShell writes CRLF. */
const EOL = windows ? "\r\n" : "\n";
// Short: the socket path must fit in sun_path.
const root = await mkdtemp(windows ? join(tmpdir(), "nfle-") : "/tmp/nfle-");
const paths = localExecutorPaths(join(root, "x"));
const resolveBinary = () => resolveLocalExecutorBinary({ cacheDir: join(root, "cache") });
const started: number[] = [];
const supervisors: LocalExecutorSupervisor[] = [];

afterEach(async () => {
	// The endpoint is process-wide: a test's supervisors and connection must not outlive it.
	for (const supervisor of supervisors) supervisor.stop();
	for (let i = 0; i < 100 && isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID); i++) await Bun.sleep(20);
});

afterAll(async () => {
	for (const supervisor of supervisors) supervisor.stop();
	for (const pid of started) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// gone
		}
	}
	// Windows cannot delete files (or a working directory) a process still holds,
	// and a terminated process lets go of them only once it is gone.
	for (const pid of started) for (let i = 0; i < 100 && processAlive(pid); i++) await Bun.sleep(50);
	for (let attempt = 1; ; attempt++) {
		try {
			await rm(root, { recursive: true, force: true });
			return;
		} catch (error) {
			if (attempt >= 50) {
				// Say what still holds it: an executor this test did not stop?
				const alive = started.map((pid) => `${pid}:${processAlive(pid) ? "alive" : "gone"}`);
				const tasks = windows
					? Bun.spawnSync([
							"tasklist",
							"/FI",
							"IMAGENAME eq narrafork-executor.exe",
							"/V",
						]).stdout.toString()
					: "";
				throw new Error(`${String(error)}; started ${alive.join(" ")}\n${tasks}`);
			}
			await Bun.sleep(100);
		}
	}
});

async function processRecord(): Promise<ProcessRecord> {
	const record = await readProcessRecord(paths.processFile);
	if (!record) throw new Error("no process record");
	return record;
}

async function runExec(sessionId: string, command: string): Promise<string> {
	await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.open", {
		sessionId,
		kind: "exec",
		command,
		cwd: root,
	});
	return (await attachAll(sessionId)).text;
}

async function attachAll(sessionId: string): Promise<{ text: string; result: unknown }> {
	const chunks: Uint8Array[] = [];
	const result = await sendRpc(
		LOCAL_EXECUTOR_ENDPOINT_ID,
		"session.attach",
		{ sessionId, since: 0 },
		{
			longLived: true,
			onStream: (channel, chunk) => {
				if (channel === "session.data") chunks.push(chunk);
			},
		},
	);
	return { text: Buffer.concat(chunks).toString("utf8"), result };
}

test(
	"starts, serves sessions, is reused by a restarted NarraFork and restarted when it exits",
	async () => {
		const first = new LocalExecutorSupervisor({ paths, resolveBinary });
		supervisors.push(first);
		expect(await first.ensure()).toEqual({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: true,
		});
		const record = await processRecord();
		started.push(record.pid);
		expect(hasDeviceProtocolFeature(LOCAL_EXECUTOR_ENDPOINT_ID, SESSION_DURABLE_FEATURE)).toBe(
			true,
		);
		expect((await readFile(paths.token, "utf8")).startsWith("nfl_")).toBe(true);

		expect(await runExec("first", "echo hello")).toBe(`hello${EOL}`);

		// A restarted NarraFork: the connection goes away, the executor stays.
		first.stop();
		await Bun.sleep(100);
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(false);
		const second = new LocalExecutorSupervisor({ paths, resolveBinary });
		supervisors.push(second);
		expect(await second.ensure()).toEqual({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: false,
		});
		expect((await processRecord()).pid).toBe(record.pid);
		const info = (await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.info", {
			sessionId: "first",
		})) as { state: string; exitCode?: number };
		expect(info).toMatchObject({ state: "exited", exitCode: 0 });

		// The executor goes away: the supervisor starts another, which still has the
		// first one's sessions on disk.
		process.kill(record.pid, "SIGKILL");
		const deadline = Date.now() + 30_000;
		let replacement = record;
		while (Date.now() < deadline) {
			await Bun.sleep(200);
			replacement = await processRecord();
			if (replacement.pid !== record.pid && isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)) break;
		}
		started.push(replacement.pid);
		expect(replacement.pid).not.toBe(record.pid);
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(true);
		expect(
			await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.info", { sessionId: "first" }),
		).toMatchObject({ state: "exited", exitCode: 0 });
	},
	{ timeout: 120_000 },
);

function numbered(prefix: string, count: number, eol: string): string {
	let text = "";
	for (let i = 1; i <= count; i++) text += `${prefix}${i}${eol}`;
	return text;
}

// In-place upgrades hand open descriptors to the new image (exec); Windows has no
// exec, and its upgrades are a later phase.
test.skipIf(windows)(
	"a restarted NarraFork with a newer program upgrades the executor in place, keeping its sessions",
	async () => {
		const upgradeRoot = join(root, "u");
		const upgradePaths = localExecutorPaths(join(upgradeRoot, "x"));
		// The same sources linked with two versions: two different programs.
		const program = (version: string) => () =>
			resolveLocalExecutorBinary({ cacheDir: join(root, "cache"), version });
		const older = new LocalExecutorSupervisor({
			paths: upgradePaths,
			resolveBinary: program("0.9.9-itest-a"),
		});
		supervisors.push(older);
		expect((await older.ensure()).status).toBe("ready");
		const before = await readProcessRecord(upgradePaths.processFile);
		if (!before) throw new Error("no process record");
		started.push(before.pid);
		expect(getConnectedDeviceHello(LOCAL_EXECUTOR_ENDPOINT_ID)?.agentVersion).toBe("0.9.9-itest-a");
		expect(hasDeviceProtocolFeature(LOCAL_EXECUTOR_ENDPOINT_ID, EXECUTOR_REEXEC_FEATURE)).toBe(
			true,
		);
		await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.open", {
			sessionId: "term",
			kind: "pty",
			cmd: [
				"/bin/sh",
				"-c",
				"i=1; while [ $i -le 400 ]; do echo line$i; i=$((i+1)); sleep 0.005; done; exit 6",
			],
			cwd: root,
		});
		await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.open", {
			sessionId: "job",
			kind: "exec",
			command: "i=1; while [ $i -le 400 ]; do echo out$i; i=$((i+1)); sleep 0.005; done; exit 3",
			cwd: root,
		});
		await Bun.sleep(300);

		// NarraFork restarts with the newer program.
		older.stop();
		for (let i = 0; i < 100 && isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID); i++) await Bun.sleep(20);
		const newer = new LocalExecutorSupervisor({
			paths: upgradePaths,
			resolveBinary: program("0.9.9-itest-b"),
		});
		supervisors.push(newer);
		expect(await newer.ensure()).toMatchObject({ status: "ready", started: false });
		expect(await newer.upgradeIfStale()).toEqual({ outcome: "upgraded" });
		expect(getConnectedDeviceHello(LOCAL_EXECUTOR_ENDPOINT_ID)?.agentVersion).toBe("0.9.9-itest-b");
		const after = await readProcessRecord(upgradePaths.processFile);
		expect(after?.pid).toBe(before.pid);
		expect(after?.programSha256).not.toBe(before.programSha256);
		expect(await newer.upgradeIfStale()).toEqual({ outcome: "current" });

		const term = await attachAll("term");
		expect(term.text).toBe(numbered("line", 400, "\r\n"));
		expect(term.result).toMatchObject({ exitCode: 6 });
		const job = await attachAll("job");
		expect(job.text).toBe(numbered("out", 400, "\n"));
		expect(job.result).toMatchObject({ exitCode: 3 });
	},
	{ timeout: 180_000 },
);

/*
 * How the installer upgrades an executor on another machine: a new program at
 * the same path, then SIGUSR2. The executor execs it in place — same pid, its
 * sessions handed over — and reconnects as the new version.
 */
test.skipIf(windows)(
	"SIGUSR2 runs the program now installed at the executor's path, keeping its sessions",
	async () => {
		const signalRoot = join(root, "s");
		const signalPaths = localExecutorPaths(join(signalRoot, "x"));
		const installed = join(signalRoot, "bin", "narrafork-executor");
		await mkdir(join(signalRoot, "bin"), { recursive: true });
		// install(1) leaves a new inode at the path; the running image keeps the old one.
		const install = async (version: string) => {
			const built = await resolveLocalExecutorBinary({ cacheDir: join(root, "cache"), version });
			if (built.status !== "ready") throw new Error(built.reason);
			await copyFile(built.path, `${installed}.new`);
			await chmod(`${installed}.new`, 0o755);
			await rename(`${installed}.new`, installed);
			return built;
		};
		const older = await install("0.9.9-itest-a");
		const supervisor = new LocalExecutorSupervisor({
			paths: signalPaths,
			resolveBinary: async () => ({ ...older, path: installed }),
		});
		supervisors.push(supervisor);
		expect((await supervisor.ensure()).status).toBe("ready");
		const record = await readProcessRecord(signalPaths.processFile);
		if (!record) throw new Error("no process record");
		started.push(record.pid);
		expect(getConnectedDeviceHello(LOCAL_EXECUTOR_ENDPOINT_ID)?.agentVersion).toBe("0.9.9-itest-a");
		await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.open", {
			sessionId: "sig-term",
			kind: "pty",
			cmd: [
				"/bin/sh",
				"-c",
				"i=1; while [ $i -le 400 ]; do echo line$i; i=$((i+1)); sleep 0.005; done; exit 5",
			],
			cwd: root,
		});
		await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.open", {
			sessionId: "sig-job",
			kind: "exec",
			command: "i=1; while [ $i -le 400 ]; do echo out$i; i=$((i+1)); sleep 0.005; done; exit 4",
			cwd: root,
		});
		await Bun.sleep(300);

		await install("0.9.9-itest-b");
		process.kill(record.pid, "SIGUSR2");
		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline) {
			const hello = getConnectedDeviceHello(LOCAL_EXECUTOR_ENDPOINT_ID);
			if (isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID) && hello?.agentVersion === "0.9.9-itest-b")
				break;
			await Bun.sleep(100);
		}
		expect(getConnectedDeviceHello(LOCAL_EXECUTOR_ENDPOINT_ID)?.agentVersion).toBe("0.9.9-itest-b");
		// What the installer checks: the same pid runs the file now at the path.
		expect(processAlive(record.pid)).toBe(true);
		if (process.platform === "linux")
			expect(await readlink(`/proc/${record.pid}/exe`)).toBe(await realpath(installed));
		expect((await readProcessRecord(signalPaths.processFile))?.pid).toBe(record.pid);

		const term = await attachAll("sig-term");
		expect(term.text).toBe(numbered("line", 400, "\r\n"));
		expect(term.result).toMatchObject({ exitCode: 5 });
		const job = await attachAll("sig-job");
		expect(job.text).toBe(numbered("out", 400, "\n"));
		expect(job.result).toMatchObject({ exitCode: 4 });
	},
	{ timeout: 180_000 },
);

/*
How a Windows executor makes way for a newer one (it cannot exec in place):
executor.drain stops it taking sessions, it keeps serving the ones it holds,
and it exits once none is left.
*/
test(
	"a drained executor keeps serving the sessions it holds and exits once none is left",
	async () => {
		const drainPaths = localExecutorPaths(join(root, "d", "x"));
		const supervisor = new LocalExecutorSupervisor({ paths: drainPaths, resolveBinary });
		supervisors.push(supervisor);
		expect((await supervisor.ensure()).status).toBe("ready");
		const record = await readProcessRecord(drainPaths.processFile);
		if (!record) throw new Error("no process record");
		started.push(record.pid);
		expect(hasDeviceProtocolFeature(LOCAL_EXECUTOR_ENDPOINT_ID, EXECUTOR_DRAIN_FEATURE)).toBe(true);
		expect(await runExec("drain-held", "echo held")).toBe(`held${EOL}`);

		expect(await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "executor.drain", {})).toEqual({
			sessions: ["drain-held"],
		});
		await expect(
			sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.open", {
				sessionId: "drain-new",
				kind: "exec",
				command: "echo new",
				cwd: root,
			}),
		).rejects.toThrow(/draining/);
		// Still served: what it holds stays readable.
		expect((await attachAll("drain-held")).text).toBe(`held${EOL}`);
		expect(processAlive(record.pid)).toBe(true);

		await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.release", { sessionId: "drain-held" });
		for (let i = 0; i < 200 && processAlive(record.pid); i++) await Bun.sleep(50);
		expect(processAlive(record.pid)).toBe(false);
	},
	{ timeout: 120_000 },
);

/*
A Windows upgrade with the real program: the newer executor starts beside the
old one, which drains. Its sessions stay reachable through the local endpoint
until it has exited. Elsewhere the same path runs with the in-place upgrade
hidden and the Windows listener layout (a loopback port and a listen file).
*/
test(
	"a newer program on Windows starts beside the old executor, which finishes its sessions",
	async () => {
		const successionPaths = localExecutorPaths(join(root, "w", "x"));
		const program = (version: string) => () =>
			resolveLocalExecutorBinary({ cacheDir: join(root, "cache"), version });
		const asWindows = {
			paths: successionPaths,
			platform: "win32" as const,
			hasFeature: (feature: string) =>
				feature !== EXECUTOR_REEXEC_FEATURE &&
				hasDeviceProtocolFeature(LOCAL_EXECUTOR_ENDPOINT_ID, feature),
			predecessorCheckMs: 200,
		};
		const older = new LocalExecutorSupervisor({
			...asWindows,
			resolveBinary: program("0.9.9-itest-a"),
		});
		supervisors.push(older);
		expect((await older.ensure()).status).toBe("ready");
		const before = await readProcessRecord(successionPaths.processFile);
		if (!before) throw new Error("no process record");
		started.push(before.pid);
		expect(await runExec("w-done", "echo done")).toBe(`done${EOL}`);
		await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.open", {
			sessionId: "w-running",
			kind: "exec",
			command: windows ? "Start-Sleep -Milliseconds 1500; echo late" : "sleep 1.5; echo late",
			cwd: root,
		});

		// NarraFork restarts with the newer program.
		older.stop();
		for (let i = 0; i < 100 && isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID); i++) await Bun.sleep(20);
		const newer = new LocalExecutorSupervisor({
			...asWindows,
			resolveBinary: program("0.9.9-itest-b"),
		});
		supervisors.push(newer);
		expect(await newer.ensure()).toMatchObject({ status: "ready", started: false });
		expect(await newer.upgradeIfStale()).toEqual({ outcome: "succeeded" });
		const after = await readProcessRecord(successionPaths.processFile);
		if (!after) throw new Error("no process record");
		started.push(after.pid);
		expect(after.pid).not.toBe(before.pid);
		expect(after).toMatchObject({
			slot: 1,
			predecessor: { pid: before.pid, slot: 0, sessions: ["w-done", "w-running"] },
		});
		expect(getConnectedDeviceHello(LOCAL_EXECUTOR_ENDPOINT_ID)?.agentVersion).toBe("0.9.9-itest-b");
		expect(processAlive(before.pid)).toBe(true);

		// New sessions go to the new executor; the old one's are still served by it.
		expect(await runExec("w-fresh", "echo fresh")).toBe(`fresh${EOL}`);
		expect((await attachAll("w-done")).text).toBe(`done${EOL}`);
		const running = await attachAll("w-running");
		expect(running.text).toBe(`late${EOL}`);
		expect(running.result).toMatchObject({ exitCode: 0 });

		// Released, the old executor exits and is forgotten.
		for (const sessionId of ["w-done", "w-running"])
			await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.release", { sessionId });
		for (let i = 0; i < 200 && processAlive(before.pid); i++) await Bun.sleep(50);
		expect(processAlive(before.pid)).toBe(false);
		for (let i = 0; i < 200; i++) {
			if (!(await readProcessRecord(successionPaths.processFile))?.predecessor) break;
			await Bun.sleep(50);
		}
		expect((await readProcessRecord(successionPaths.processFile))?.predecessor).toBeUndefined();
		expect(
			await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.info", { sessionId: "w-fresh" }),
		).toMatchObject({ state: "exited", exitCode: 0 });
	},
	{ timeout: 180_000 },
);

/*
The draining executor stops before its sessions are released (it crashed, or
was killed): their recorded output is only in its slot. An executor is started
there again, serves them, and is drained in turn.
*/
test(
	"a predecessor that stopped early is started again to serve what it recorded",
	async () => {
		const crashPaths = localExecutorPaths(join(root, "c", "x"));
		const program = (version: string) => () =>
			resolveLocalExecutorBinary({ cacheDir: join(root, "cache"), version });
		const asWindows = {
			paths: crashPaths,
			platform: "win32" as const,
			hasFeature: (feature: string) =>
				feature !== EXECUTOR_REEXEC_FEATURE &&
				hasDeviceProtocolFeature(LOCAL_EXECUTOR_ENDPOINT_ID, feature),
			predecessorCheckMs: 200,
		};
		const older = new LocalExecutorSupervisor({
			...asWindows,
			resolveBinary: program("0.9.9-itest-a"),
		});
		supervisors.push(older);
		expect((await older.ensure()).status).toBe("ready");
		const before = await readProcessRecord(crashPaths.processFile);
		if (!before) throw new Error("no process record");
		started.push(before.pid);
		expect(await runExec("c-kept", "echo kept")).toBe(`kept${EOL}`);
		older.stop();
		for (let i = 0; i < 100 && isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID); i++) await Bun.sleep(20);

		const newer = new LocalExecutorSupervisor({
			...asWindows,
			resolveBinary: program("0.9.9-itest-b"),
		});
		supervisors.push(newer);
		expect((await newer.ensure()).status).toBe("ready");
		expect(await newer.upgradeIfStale()).toEqual({ outcome: "succeeded" });
		const after = await readProcessRecord(crashPaths.processFile);
		if (!after) throw new Error("no process record");
		started.push(after.pid);

		// The old executor dies with its session unreleased.
		process.kill(before.pid, "SIGKILL");
		let revived = before.pid;
		for (let i = 0; i < 300; i++) {
			revived = (await readProcessRecord(crashPaths.processFile))?.predecessor?.pid ?? before.pid;
			if (
				revived !== before.pid &&
				isDeviceOnline(LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID) &&
				(await readProcessRecord(crashPaths.processFile))?.predecessor?.sessions.includes("c-kept")
			)
				break;
			await Bun.sleep(100);
		}
		expect(revived).not.toBe(before.pid);
		started.push(revived);
		expect((await readProcessRecord(crashPaths.processFile))?.predecessor).toMatchObject({
			slot: 0,
			sessions: ["c-kept"],
		});
		// What it recorded is served again, through the local endpoint.
		expect((await attachAll("c-kept")).text).toBe(`kept${EOL}`);

		await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.release", { sessionId: "c-kept" });
		for (let i = 0; i < 200 && processAlive(revived); i++) await Bun.sleep(50);
		expect(processAlive(revived)).toBe(false);
		for (let i = 0; i < 200; i++) {
			if (!(await readProcessRecord(crashPaths.processFile))?.predecessor) break;
			await Bun.sleep(50);
		}
		expect((await readProcessRecord(crashPaths.processFile))?.predecessor).toBeUndefined();
	},
	{ timeout: 180_000 },
);

test(
	"hands a connected executor NarraFork's proxy variables, which its processes inherit",
	async () => {
		const proxyPaths = localExecutorPaths(join(root, "p"));
		const supervisor = new LocalExecutorSupervisor({
			paths: proxyPaths,
			resolveBinary,
			proxyEnv: () => ({ HTTPS_PROXY: "http://proxy.invalid:3128" }),
		});
		supervisors.push(supervisor);
		expect((await supervisor.ensure()).status).toBe("ready");
		const record = await readProcessRecord(proxyPaths.processFile);
		if (record) started.push(record.pid);
		expect(hasDeviceProtocolFeature(LOCAL_EXECUTOR_ENDPOINT_ID, EXECUTOR_PROXY_ENV_FEATURE)).toBe(
			true,
		);
		// Sent after the connection comes up, through the connection's own handlers.
		const print = windows ? "echo $env:HTTPS_PROXY" : 'echo "$HTTPS_PROXY"';
		let seen = "";
		for (let i = 0; i < 50 && !seen.includes("proxy.invalid"); i++) {
			seen = await runExec(`proxy-${i}`, print);
			if (!seen.includes("proxy.invalid")) await Bun.sleep(100);
		}
		expect(seen).toBe(`http://proxy.invalid:3128${EOL}`);
	},
	{ timeout: 180_000 },
);
