import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LocalExecutorBinary } from "../binary";
import { LOCAL_EXECUTOR_DEVICE_REF, LOCAL_EXECUTOR_ENDPOINT_ID } from "../endpoint";
import {
	ensureLocalExecutorToken,
	LocalExecutorSupervisor,
	localExecutorArgs,
	localExecutorCredential,
	localExecutorPaths,
	probeLocalExecutorListenFile,
	readListenRecord,
	readProcessRecord,
	type SocketProbe,
	type SupervisorDeps,
	writeProcessRecord,
} from "../supervisor";

const dirs: string[] = [];
const supervisors: LocalExecutorSupervisor[] = [];

afterEach(async () => {
	for (const supervisor of supervisors.splice(0)) supervisor.stop();
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp("/tmp/nfls-");
	dirs.push(dir);
	return dir;
}

const READY_BINARY: LocalExecutorBinary = {
	status: "ready",
	path: "/opt/executor",
	source: "built",
	digest: "d".repeat(64),
};

/** A world where the executor answers once started (or already runs). */
async function harness(options: {
	running?: boolean;
	probe?: SocketProbe;
	binary?: LocalExecutorBinary;
	childExits?: boolean;
	dir?: string;
	waitOnline?: () => Promise<boolean>;
	/** SHA-256 of the current program file. */
	programSha?: string;
	reexec?: boolean;
	rpc?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	waitOffline?: () => Promise<boolean>;
	launchPrefix?: string[];
	platform?: NodeJS.Platform;
	/** Windows: what the started executor writes to listen.json. */
	listenAddress?: string;
}) {
	const paths = localExecutorPaths(join(options.dir ?? (await tempDir()), "executor"));
	let online = false;
	let running = options.running ?? false;
	const spawned: Array<{ program: string; args: string[] }> = [];
	const dials: Array<{ url: string; tokenHash: string }> = [];
	const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
	let pid = 1000;
	const deps: SupervisorDeps = {
		paths,
		resolveBinary: async () => options.binary ?? READY_BINARY,
		launchPrefix: async () => options.launchPrefix ?? [],
		spawnExecutor: async (program, args) => {
			spawned.push({ program, args });
			running = !options.childExits;
			pid += 1;
			if (options.listenAddress)
				await writeFile(
					paths.listenFile,
					`${JSON.stringify({ address: options.listenAddress, pid })}\n`,
				);
			return { pid, hasExited: () => !!options.childExits };
		},
		probeSocket: async () => options.probe ?? (running ? "answers" : "absent"),
		startDial: (url, credential) => {
			dials.push({ url, tokenHash: credential.tokenHash });
			online = running || options.probe === "answers";
		},
		stopDial: () => {
			online = false;
		},
		isOnline: () => online,
		waitOnline: options.waitOnline ?? (async () => online),
		waitOffline: options.waitOffline ?? (async () => true),
		hasFeature: (feature) => options.reexec === true && feature === "executor.reexec.v1",
		rpc: async (method, params) => {
			rpcCalls.push({ method, params });
			return options.rpc ? options.rpc(method, params) : {};
		},
		fileSha256: async () => options.programSha ?? "a".repeat(64),
		platform: options.platform ?? "linux",
	};
	const supervisor = new LocalExecutorSupervisor(deps);
	supervisors.push(supervisor);
	return {
		paths,
		supervisor,
		spawned,
		dials,
		rpcCalls,
		goAway: () => {
			running = false;
			online = false;
		},
	};
}

describe("local executor supervisor", () => {
	test("reuses an executor that already answers", async () => {
		const h = await harness({ running: true });
		expect(await h.supervisor.ensure()).toEqual({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: false,
		});
		expect(h.spawned).toEqual([]);
		expect(h.dials[0]?.url).toBe(`ws+unix://${h.paths.socket}:/ws/device`);
	});

	test("starts one when nothing listens, and records it", async () => {
		const h = await harness({});
		expect(await h.supervisor.ensure()).toEqual({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: true,
		});
		expect(h.spawned).toEqual([{ program: "/opt/executor", args: localExecutorArgs(h.paths) }]);
		expect(h.spawned[0]?.args).toEqual(
			expect.arrayContaining([
				`unix:${h.paths.socket}`,
				h.paths.token,
				LOCAL_EXECUTOR_DEVICE_REF,
				h.paths.stateDir,
			]),
		);
		const record = await readProcessRecord(h.paths.processFile);
		expect(record).toMatchObject({ pid: 1001, digest: READY_BINARY.digest, source: "built" });
		expect((await stat(h.paths.processFile)).mode & 0o777).toBe(0o600);
		expect((await stat(h.paths.dir)).mode & 0o777).toBe(0o700);
		// The dial and the executor share the token's hash.
		const token = (await readFile(h.paths.token, "utf8")).trim();
		expect(h.dials.at(-1)?.tokenHash).toBe(localExecutorCredential(token).tokenHash);
	});

	test("starts it through the launch prefix, keeping the executor's own command line", async () => {
		const prefix = ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--"];
		const h = await harness({ launchPrefix: prefix });
		expect((await h.supervisor.ensure()).status).toBe("ready");
		expect(h.spawned).toEqual([
			{
				program: "/usr/bin/systemd-run",
				args: [...prefix.slice(1), "/opt/executor", ...localExecutorArgs(h.paths)],
			},
		]);
		// systemd-run execs the executor: the pid spawned is the executor's.
		expect(await readProcessRecord(h.paths.processFile)).toMatchObject({ pid: 1001 });
	});

	test("never starts a second executor while something holds the socket", async () => {
		// Something answers on the socket but the dial does not authenticate it.
		const h = await harness({ probe: "answers", waitOnline: async () => false });
		const result = await h.supervisor.ensure();
		expect(result.status).toBe("unavailable");
		expect(result.status === "unavailable" && result.reason).toContain("did not authenticate");
		expect(h.spawned).toEqual([]);
	});

	test("reports a socket it cannot reach instead of starting", async () => {
		const h = await harness({ probe: { error: "EACCES" } });
		const result = await h.supervisor.ensure();
		expect(result).toEqual({
			status: "unavailable",
			reason: `cannot reach ${h.paths.socket}: EACCES`,
		});
		expect(h.spawned).toEqual([]);
	});

	test("does not record an executor that exited (another one answered)", async () => {
		let waits = 0;
		const h = await harness({
			childExits: true,
			probe: "absent",
			waitOnline: async () => ++waits > 1,
		});
		const result = await h.supervisor.ensure();
		expect(result).toEqual({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: false,
		});
		expect(h.spawned.length).toBe(1);
		expect(await readProcessRecord(h.paths.processFile)).toBeNull();
	});

	test("passes on why no program is available", async () => {
		const h = await harness({ binary: { status: "unavailable", reason: "Go is not installed" } });
		expect(await h.supervisor.ensure()).toEqual({
			status: "unavailable",
			reason: "Go is not installed",
		});
	});

	test("stops restarting after the budget is spent", async () => {
		const h = await harness({});
		for (let start = 0; start < 3; start++) {
			expect((await h.supervisor.ensure()).status).toBe("ready");
			h.goAway();
		}
		const result = await h.supervisor.ensure();
		expect(result.status).toBe("unavailable");
		expect(result.status === "unavailable" && result.reason).toContain("3 times");
		expect(h.spawned.length).toBe(3);
	});

	test("concurrent callers share one start", async () => {
		const h = await harness({});
		const [a, b] = await Promise.all([h.supervisor.ensure(), h.supervisor.ensure()]);
		expect(a).toEqual(b);
		expect(h.spawned.length).toBe(1);
	});

	test("refuses socket paths that do not fit", async () => {
		const long = await harness({ dir: `/tmp/${"x".repeat(100)}` });
		const result = await long.supervisor.ensure();
		expect(result.status === "unavailable" && result.reason).toContain("longer than 103 bytes");
	});
});

describe("local executor supervisor on Windows", () => {
	test("starts one on a loopback port and dials the address it recorded", async () => {
		const h = await harness({ platform: "win32", listenAddress: "127.0.0.1:54321" });
		expect(await h.supervisor.ensure()).toEqual({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: true,
		});
		const args = h.spawned[0]?.args ?? [];
		expect(args.slice(0, 4)).toEqual([
			"--listen",
			"127.0.0.1:0",
			"--listen-file",
			h.paths.listenFile,
		]);
		expect(h.dials).toEqual([
			{ url: "ws://127.0.0.1:54321/ws/device", tokenHash: expect.any(String) },
		]);
	});

	test("reuses the executor listen.json names", async () => {
		const h = await harness({ platform: "win32", running: true });
		await mkdir(h.paths.dir, { recursive: true });
		await writeFile(h.paths.listenFile, JSON.stringify({ address: "127.0.0.1:40000", pid: 7 }));
		expect(await h.supervisor.ensure()).toMatchObject({ status: "ready", started: false });
		expect(h.spawned).toEqual([]);
		expect(h.dials[0]?.url).toBe("ws://127.0.0.1:40000/ws/device");
	});

	test("an executor that never records its address is reported, not dialed", async () => {
		const h = await harness({ platform: "win32" });
		const result = await h.supervisor.ensure();
		expect(result.status === "unavailable" && result.reason).toContain("did not start listening");
		expect(h.dials).toEqual([]);
	});
});

describe("listen.json", () => {
	test("is read only for a loopback address and a pid", async () => {
		const dir = await tempDir();
		const path = join(dir, "listen.json");
		await writeFile(path, JSON.stringify({ address: "127.0.0.1:41000", pid: 12 }));
		expect(await readListenRecord(path)).toEqual({ address: "127.0.0.1:41000", pid: 12 });
		await writeFile(path, JSON.stringify({ address: "[::1]:41000", pid: 12 }));
		expect(await readListenRecord(path)).toEqual({ address: "[::1]:41000", pid: 12 });
		for (const record of [
			{ address: "10.0.0.5:41000", pid: 12 },
			{ address: "localhost:41000", pid: 12 },
			{ address: "127.0.0.1:41000" },
			"not json",
		]) {
			await writeFile(path, typeof record === "string" ? record : JSON.stringify(record));
			expect(await readListenRecord(path)).toBeNull();
		}
		expect(await readListenRecord(join(dir, "absent.json"))).toBeNull();
	});

	test("answers only while its process runs and something accepts there", async () => {
		const dir = await tempDir();
		const path = join(dir, "listen.json");
		expect(await probeLocalExecutorListenFile(path)).toBe("absent");
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: { data() {} },
		});
		try {
			const address = `127.0.0.1:${server.port}`;
			await writeFile(path, JSON.stringify({ address, pid: process.pid }));
			expect(await probeLocalExecutorListenFile(path)).toBe("answers");
			// A record whose process has ended: its port may be someone else's now.
			const ended = Bun.spawn(["true"]);
			await ended.exited;
			await writeFile(path, JSON.stringify({ address, pid: ended.pid }));
			expect(await probeLocalExecutorListenFile(path)).toBe("absent");
		} finally {
			server.stop(true);
		}
		await writeFile(
			path,
			JSON.stringify({ address: `127.0.0.1:${server.port}`, pid: process.pid }),
		);
		expect(await probeLocalExecutorListenFile(path)).toBe("absent");
	});
});

describe("local executor token", () => {
	test("is created private, kept, and replaced when malformed", async () => {
		const dir = await tempDir();
		const path = join(dir, "token");
		const token = await ensureLocalExecutorToken(path);
		expect(token).toMatch(/^nfl_[A-Za-z0-9_-]{43}$/);
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect(await ensureLocalExecutorToken(path)).toBe(token);

		await writeFile(path, "not a token\n", { mode: 0o644 });
		const replaced = await ensureLocalExecutorToken(path);
		expect(replaced).not.toBe(token);
		expect((await stat(path)).mode & 0o777).toBe(0o600);
	});

	test("must be a regular file", async () => {
		const dir = await tempDir();
		await mkdir(join(dir, "token"));
		await expect(ensureLocalExecutorToken(join(dir, "token"))).rejects.toThrow(
			"not a regular file",
		);
	});
});

describe("upgrading the running executor in place", () => {
	async function running(options: Parameters<typeof harness>[0], record?: object) {
		const h = await harness({ running: true, ...options });
		if (record) {
			await mkdir(h.paths.dir, { recursive: true, mode: 0o700 });
			await writeFile(h.paths.processFile, JSON.stringify(record));
		}
		// Connect (the reuse path starts an upgrade in the background; wait it out).
		await h.supervisor.ensure();
		await h.supervisor.upgradeIfStale();
		h.rpcCalls.length = 0;
		return h;
	}
	const startedRecord = {
		pid: 4242,
		digest: "old",
		source: "embedded",
		startedAt: "2026-01-01T00:00:00.000Z",
		programSha256: "0".repeat(64),
	};

	test("leaves an executor already running this program alone", async () => {
		const h = await running({ reexec: true, programSha: "0".repeat(64) }, startedRecord);
		expect(await h.supervisor.upgradeIfStale()).toEqual({ outcome: "current" });
		expect(h.rpcCalls).toEqual([]);
	});

	test("replaces an older program in place and records the new one", async () => {
		const sha = "b".repeat(64);
		const h = await harness({ running: true, reexec: true, programSha: sha });
		await mkdir(h.paths.dir, { recursive: true, mode: 0o700 });
		await writeFile(h.paths.processFile, JSON.stringify(startedRecord));
		await h.supervisor.ensure();
		expect(await h.supervisor.upgradeIfStale()).toEqual({ outcome: "upgraded" });
		expect(h.rpcCalls).toEqual([
			{ method: "executor.reexec", params: { program: "/opt/executor", sha256: sha } },
		]);
		const record = await readProcessRecord(h.paths.processFile);
		expect(record).toMatchObject({
			pid: 4242,
			programSha256: sha,
			digest: READY_BINARY.digest,
			source: "built",
		});
		expect(record?.upgradedAt).toBeString();
		expect(h.spawned).toEqual([]);
		// Done: a later check finds it current.
		expect(await h.supervisor.upgradeIfStale()).toEqual({ outcome: "current" });
	});

	test("an executor without in-place upgrades keeps its program", async () => {
		const h = await running({ reexec: false, programSha: "b".repeat(64) }, startedRecord);
		const result = await h.supervisor.upgradeIfStale();
		expect(result.outcome).toBe("unsupported");
		expect(h.rpcCalls).toEqual([]);
	});

	test("a declined upgrade changes nothing", async () => {
		const h = await running(
			{
				reexec: true,
				programSha: "b".repeat(64),
				rpc: async () => {
					throw new Error("session t: an input write is still in progress");
				},
			},
			startedRecord,
		);
		const result = await h.supervisor.upgradeIfStale();
		expect(result).toEqual({
			outcome: "declined",
			reason: "session t: an input write is still in progress",
		});
		expect(await readProcessRecord(h.paths.processFile)).toEqual(startedRecord as never);
	});

	test("an executor that accepted but never exec'd is reported, not recorded", async () => {
		const h = await running(
			{ reexec: true, programSha: "b".repeat(64), waitOffline: async () => false },
			startedRecord,
		);
		expect((await h.supervisor.upgradeIfStale()).outcome).toBe("failed");
		expect((await readProcessRecord(h.paths.processFile))?.programSha256).toBe("0".repeat(64));
	});
});

describe("the process record", () => {
	test("is replaced atomically, so a failed write keeps the previous one", async () => {
		const dir = await tempDir();
		const path = join(dir, "process.json");
		const first = { pid: 7, digest: "a", source: "built" as const, startedAt: "x" };
		await writeProcessRecord(path, first);
		expect(await readProcessRecord(path)).toEqual(first);
		// The temporary file cannot be created: the old record stays whole.
		await mkdir(`${path}.${process.pid}.tmp`);
		await writeProcessRecord(path, { ...first, pid: 8 });
		expect(await readProcessRecord(path)).toEqual(first);
		// readdir has no defined order.
		expect((await readdir(dir)).sort()).toEqual([
			"process.json",
			`process.json.${process.pid}.tmp`,
		]);
	});
});
