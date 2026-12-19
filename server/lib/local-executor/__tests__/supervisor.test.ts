import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eventBus } from "../../event-bus";
import type { LocalExecutorBinary } from "../binary";
import {
	LOCAL_EXECUTOR_DEVICE_REF,
	LOCAL_EXECUTOR_ENDPOINT_ID,
	LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID,
} from "../endpoint";
import {
	ensureLocalExecutorToken,
	hasSessionRecords,
	LocalExecutorSupervisor,
	localExecutorArgs,
	localExecutorCredential,
	localExecutorPaths,
	localExecutorSlotPaths,
	type ProcessRecord,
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
	/** Features the executor declares besides executor.reexec.v1. */
	features?: string[];
	proxyEnv?: Record<string, string>;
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
		hasFeature: (feature) =>
			(options.reexec === true && feature === "executor.reexec.v1") ||
			(options.features ?? []).includes(feature),
		proxyEnv: () => options.proxyEnv ?? {},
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

	test("hands the executor this NarraFork's proxy variables whenever it connects", async () => {
		const h = await harness({
			running: true,
			features: ["executor.proxy-env.v1"],
			proxyEnv: { HTTPS_PROXY: "http://proxy.example:8080", no_proxy: "localhost", OTHER: "x" },
		});
		expect((await h.supervisor.ensure()).status).toBe("ready");
		const online = () =>
			eventBus.emit({
				type: "device:status",
				deviceId: LOCAL_EXECUTOR_ENDPOINT_ID,
				status: "online",
			});
		online();
		online();
		await Bun.sleep(0);
		const sent = h.rpcCalls.filter((call) => call.method === "executor.proxyEnv");
		expect(sent).toHaveLength(2);
		expect(sent[0]?.params).toEqual({
			vars: { HTTPS_PROXY: "http://proxy.example:8080", no_proxy: "localhost" },
		});
	});

	test("sends no proxy variables to an executor that cannot take them", async () => {
		const h = await harness({ running: true, proxyEnv: { HTTPS_PROXY: "http://p:1" } });
		await h.supervisor.ensure();
		eventBus.emit({
			type: "device:status",
			deviceId: LOCAL_EXECUTOR_ENDPOINT_ID,
			status: "online",
		});
		await Bun.sleep(0);
		expect(h.rpcCalls.filter((call) => call.method === "executor.proxyEnv")).toEqual([]);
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

/*
Windows cannot replace a running executor's program: a newer one starts in the
other slot, the old one drains, and calls about the sessions it still holds go
to it until it exits.
*/
describe("session records left in a state directory", () => {
	test("are session directories; the store's lock file is not one", async () => {
		const stateDir = await tempDir();
		const sessions = join(stateDir, "registration", "sessions");
		await mkdir(sessions, { recursive: true });
		expect(await hasSessionRecords(stateDir)).toBe(false);
		await writeFile(join(sessions, ".lock"), "");
		expect(await hasSessionRecords(stateDir)).toBe(false);
		await mkdir(join(sessions, "nf-term-1"));
		expect(await hasSessionRecords(stateDir)).toBe(true);
	});
});

describe("succeeding a Windows executor", () => {
	const OLD_PID = 500;
	const OLD_SHA = "0".repeat(64);
	const NEW_SHA = "b".repeat(64);
	const PRED = LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID;

	/** Executors listening per listen file; the old one runs in slot 0 holding `held`. */
	async function world(
		options: {
			held?: string[];
			drain?: () => Promise<unknown>;
			/** What the predecessor says it holds when asked over its own connection. */
			predecessorHolds?: () => string[];
			writeRecord?: (path: string, record: ProcessRecord) => Promise<void>;
			noOldExecutor?: boolean;
		} = {},
	) {
		const paths = localExecutorPaths(join(await tempDir(), "executor"));
		await mkdir(paths.dir, { recursive: true, mode: 0o700 });
		const alive = new Set<number>();
		const listening = new Map<string, { address: string; pid: number }>();
		const listen = async (file: string, pid: number) => {
			const record = { address: `127.0.0.1:${40_000 + pid}`, pid };
			listening.set(file, record);
			alive.add(pid);
			await writeFile(file, JSON.stringify(record));
		};
		if (!options.noOldExecutor) {
			await listen(paths.listenFile, OLD_PID);
			await writeFile(
				paths.processFile,
				JSON.stringify({
					pid: OLD_PID,
					digest: "old",
					source: "embedded",
					startedAt: "2026-01-01T00:00:00.000Z",
					programSha256: OLD_SHA,
				}),
			);
		}
		let connectedTo: string | null = null;
		let pid = 600;
		const state = { recordsLeft: false };
		const log = {
			spawned: [] as string[][],
			dials: [] as string[],
			predecessorDials: [] as Array<string | null>,
			routes: [] as string[][],
			stopped: [] as number[],
			rpc: [] as string[],
			predecessorRpc: 0,
		};
		const supervisor = new LocalExecutorSupervisor({
			paths,
			platform: "win32",
			resolveBinary: async () => READY_BINARY,
			launchPrefix: async () => [],
			spawnExecutor: async (_program, args, at) => {
				log.spawned.push(args);
				pid += 1;
				await listen(at.listenFile, pid);
				const own = pid;
				return { pid: own, hasExited: () => !alive.has(own) };
			},
			probeSocket: async (file) => {
				const record = listening.get(file);
				return record && alive.has(record.pid) ? "answers" : "absent";
			},
			startDial: (url) => {
				log.dials.push(url);
				connectedTo = url;
			},
			stopDial: () => {
				connectedTo = null;
			},
			dialPredecessor: (target) => log.predecessorDials.push(target?.url ?? null),
			routePredecessorSessions: (ids) => log.routes.push([...ids]),
			processAlive: (candidate) => alive.has(candidate),
			stopProcess: (candidate) => {
				log.stopped.push(candidate);
				alive.delete(candidate);
			},
			isOnline: () => connectedTo !== null,
			waitOnline: async () => connectedTo !== null,
			waitOffline: async () => connectedTo === null,
			waitPredecessorOnline: async () => true,
			predecessorRpc: async () => {
				log.predecessorRpc += 1;
				return { sessions: options.predecessorHolds?.() ?? [] };
			},
			hasSessionRecords: async () => state.recordsLeft,
			...(options.writeRecord ? { writeRecord: options.writeRecord } : {}),
			hasFeature: (feature) => feature === "executor.drain.v1",
			rpc: async (method) => {
				log.rpc.push(method);
				return options.drain ? options.drain() : { sessions: options.held ?? [] };
			},
			fileSha256: async () => NEW_SHA,
			predecessorCheckMs: 10,
		});
		supervisors.push(supervisor);
		const urlOf = (pid: number) => `ws://127.0.0.1:${40_000 + pid}/ws/device`;
		const predecessorStatus = (status: "online" | "offline") =>
			eventBus.emit({ type: "device:status", deviceId: PRED, status });
		const record = () => readProcessRecord(paths.processFile);
		return {
			paths,
			supervisor,
			log,
			alive,
			listen,
			state,
			urlOf,
			predecessorStatus,
			record,
			connected: () => connectedTo,
		};
	}

	async function until(what: string, cond: () => boolean | Promise<boolean>) {
		for (let i = 0; i < 200; i++) {
			if (await cond()) return;
			await Bun.sleep(5);
		}
		throw new Error(`timed out waiting for ${what}`);
	}

	test("starts the new program in the other slot, recorded before the old one drains", async () => {
		let recordAtDrain: ProcessRecord | null = null;
		const w = await world({
			drain: async () => {
				recordAtDrain = await readProcessRecord(w.paths.processFile);
				return { sessions: ["held-term", "held-job"] };
			},
		});
		expect((await w.supervisor.ensure()).status).toBe("ready");
		expect(await w.supervisor.upgradeIfStale()).toEqual({ outcome: "succeeded" });

		const slot1 = localExecutorSlotPaths(w.paths, 1);
		expect(w.log.spawned).toEqual([localExecutorArgs(slot1, "win32")]);
		expect(w.log.spawned[0]).toEqual(expect.arrayContaining([slot1.listenFile, slot1.stateDir]));
		// Both executors were on record before anything was handed over.
		expect(recordAtDrain).toMatchObject({
			pid: 601,
			slot: 1,
			predecessor: { pid: OLD_PID, slot: 0, sessions: [] },
		});
		expect(w.log.rpc).toEqual(["executor.drain"]);
		expect(w.log.routes).toEqual([["held-term", "held-job"]]);
		expect(w.log.predecessorDials).toEqual([w.urlOf(OLD_PID)]);
		expect(w.connected()).toBe(w.urlOf(601));
		expect(await w.record()).toMatchObject({
			pid: 601,
			programSha256: NEW_SHA,
			slot: 1,
			predecessor: { pid: OLD_PID, slot: 0, sessions: ["held-term", "held-job"] },
		});
		// Up to date now; and nothing is started for a third generation meanwhile.
		expect(await w.supervisor.upgradeIfStale()).toEqual({ outcome: "current" });
	});

	test("a failed record leaves the old executor in use, undrained", async () => {
		const w = await world({
			held: ["held"],
			writeRecord: async () => {
				throw new Error("EPERM");
			},
		});
		await w.supervisor.ensure();
		const result = await w.supervisor.upgradeIfStale();
		expect(result.outcome).toBe("failed");
		expect("reason" in result && result.reason).toContain("EPERM");
		expect(w.log.rpc).toEqual([]);
		expect(w.log.stopped).toEqual([601]);
		expect(w.connected()).toBe(w.urlOf(OLD_PID));
		expect(await w.record()).toMatchObject({ pid: OLD_PID, programSha256: OLD_SHA });
	});

	test("an unrecorded executor left in the target slot is stopped first", async () => {
		const w = await world({ held: [] });
		// Started by a succession that stopped before recording it.
		await w.listen(localExecutorSlotPaths(w.paths, 1).listenFile, 700);
		await w.supervisor.ensure();
		expect(await w.supervisor.upgradeIfStale()).toEqual({ outcome: "succeeded" });
		expect(w.log.stopped).toEqual([700]);
		expect(w.log.spawned.length).toBe(1);
		expect(w.connected()).toBe(w.urlOf(601));
	});

	test("forgets the predecessor once it has exited, leaving no records", async () => {
		const w = await world({ held: ["held"] });
		await w.supervisor.ensure();
		expect((await w.supervisor.upgradeIfStale()).outcome).toBe("succeeded");
		// Its last session released, it exits and its connection drops.
		w.alive.delete(OLD_PID);
		w.predecessorStatus("offline");
		await until("the predecessor to be forgotten", async () => !(await w.record())?.predecessor);
		expect(w.log.routes.at(-1)).toEqual([]);
		expect(w.log.predecessorDials.at(-1)).toBeNull();
		expect(await w.record()).toMatchObject({ pid: 601, slot: 1 });
	});

	test("a predecessor that stopped leaving records is started again in its slot and drained", async () => {
		const w = await world({ held: ["held"], predecessorHolds: () => ["held"] });
		await w.supervisor.ensure();
		expect((await w.supervisor.upgradeIfStale()).outcome).toBe("succeeded");
		// It crashed: its session's recorded output is only in slot 0.
		w.state.recordsLeft = true;
		w.alive.delete(OLD_PID);
		w.predecessorStatus("offline");
		await until("the predecessor to be restarted", () => w.log.spawned.length === 2);
		expect(w.log.spawned[1]).toEqual(localExecutorArgs(w.paths, "win32"));
		await until("it to be asked what it holds", () => w.log.predecessorRpc > 0);
		expect(w.log.predecessorDials.at(-1)).toBe(w.urlOf(602));
		expect(w.log.routes.at(-1)).toEqual(["held"]);
		await until("the record to name it", async () => (await w.record())?.predecessor?.pid === 602);
		expect(await w.record()).toMatchObject({
			pid: 601,
			slot: 1,
			predecessor: { pid: 602, slot: 0, sessions: ["held"] },
		});
		// Released and expired: it exits, leaving nothing, and is forgotten.
		w.state.recordsLeft = false;
		w.alive.delete(602);
		w.predecessorStatus("offline");
		await until("the predecessor to be forgotten", async () => !(await w.record())?.predecessor);
		expect(w.log.routes.at(-1)).toEqual([]);
	});

	test("a predecessor that dies before it ever connects is still seen to", async () => {
		const w = await world({ held: ["held"] });
		await w.supervisor.ensure();
		expect((await w.supervisor.upgradeIfStale()).outcome).toBe("succeeded");
		// Gone before its connection authenticated: no status event ever comes.
		w.alive.delete(OLD_PID);
		await until("the predecessor to be forgotten", async () => !(await w.record())?.predecessor);
		expect(w.log.routes.at(-1)).toEqual([]);
		expect(w.log.predecessorDials.at(-1)).toBeNull();
	});

	test("an old executor holding nothing is followed until it has exited", async () => {
		const w = await world({ held: [] });
		await w.supervisor.ensure();
		expect(await w.supervisor.upgradeIfStale()).toEqual({ outcome: "succeeded" });
		expect(w.log.routes).toEqual([[]]);
		expect(await w.record()).toMatchObject({
			pid: 601,
			slot: 1,
			predecessor: { pid: OLD_PID, sessions: [] },
		});
		w.alive.delete(OLD_PID);
		w.predecessorStatus("offline");
		await until("the predecessor to be forgotten", async () => !(await w.record())?.predecessor);
	});

	test("a drain reply lost with the connection is asked again over the predecessor's", async () => {
		const w = await world({
			drain: async () => {
				throw Object.assign(new Error("device offline"), { name: "DeviceOfflineError" });
			},
			predecessorHolds: () => ["still-held"],
		});
		await w.supervisor.ensure();
		expect(await w.supervisor.upgradeIfStale()).toEqual({ outcome: "succeeded" });
		expect(w.log.routes).toEqual([[]]);
		w.predecessorStatus("online");
		await until("the routes to be refreshed", () => w.log.routes.length === 2);
		expect(w.log.routes.at(-1)).toEqual(["still-held"]);
		await until(
			"the record to list it",
			async () => (await w.record())?.predecessor?.sessions.length === 1,
		);
	});

	test("a refused drain keeps the old executor in use and ends the new one", async () => {
		const w = await world({
			drain: async () => {
				throw Object.assign(new Error("this executor cannot drain"), { name: "DeviceRpcError" });
			},
		});
		await w.supervisor.ensure();
		expect(await w.supervisor.upgradeIfStale()).toEqual({
			outcome: "declined",
			reason: "this executor cannot drain",
		});
		expect(w.log.stopped).toEqual([601]);
		expect(w.connected()).toBe(w.urlOf(OLD_PID));
		const record = await w.record();
		expect(record).toMatchObject({ pid: OLD_PID, programSha256: OLD_SHA });
		expect(record?.predecessor).toBeUndefined();
	});

	test("a restarted NarraFork learns what a running predecessor holds before connecting", async () => {
		const w = await world({ predecessorHolds: () => ["older", "newer"] });
		await writeFile(
			w.paths.processFile,
			JSON.stringify({
				pid: OLD_PID,
				digest: "x",
				source: "embedded",
				startedAt: "2026-01-01T00:00:00.000Z",
				programSha256: OLD_SHA,
				predecessor: { pid: 450, slot: 1, sessions: ["older"], since: "2026-01-01T00:00:00.000Z" },
			}),
		);
		// The predecessor still runs in slot 1.
		await writeFile(
			localExecutorSlotPaths(w.paths, 1).listenFile,
			JSON.stringify({ address: "127.0.0.1:40450", pid: 450 }),
		);
		w.alive.add(450);
		await w.supervisor.ensure();
		expect(w.log.predecessorDials).toEqual(["ws://127.0.0.1:40450/ws/device"]);
		// Routed as recorded, then as it reports, before the executor in use was dialed.
		expect(w.log.routes).toEqual([["older"], ["older", "newer"]]);
		expect(w.connected()).toBe(w.urlOf(OLD_PID));
		// A further upgrade waits for it.
		expect(await w.supervisor.upgradeIfStale()).toEqual({
			outcome: "deferred",
			reason: "the previous executor is still finishing its sessions",
		});
		expect(w.log.spawned).toEqual([]);
	});

	test("a restarted NarraFork forgets a predecessor that is gone, and reuses slot 1", async () => {
		const w = await world({ noOldExecutor: true });
		await writeFile(
			w.paths.processFile,
			JSON.stringify({
				pid: OLD_PID,
				digest: "x",
				source: "embedded",
				startedAt: "2026-01-01T00:00:00.000Z",
				programSha256: NEW_SHA,
				slot: 1,
				predecessor: { pid: 450, slot: 0, sessions: ["older"], since: "2026-01-01T00:00:00.000Z" },
			}),
		);
		await writeFile(
			localExecutorSlotPaths(w.paths, 1).listenFile,
			JSON.stringify({ address: `127.0.0.1:${40_000 + OLD_PID}`, pid: OLD_PID }),
		);
		w.alive.add(OLD_PID);
		expect(await w.supervisor.ensure()).toMatchObject({ status: "ready", started: false });
		expect(w.connected()).toBe(w.urlOf(OLD_PID));
		expect(w.log.routes).toEqual([["older"], []]);
		const record = await w.record();
		expect(record).toMatchObject({ pid: OLD_PID, slot: 1 });
		expect(record?.predecessor).toBeUndefined();
	});
});
