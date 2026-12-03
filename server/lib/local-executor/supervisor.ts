/**
 * Starting, reusing and restarting the local executor (general-executor phase 2).
 *
 * The executor listens on a Unix socket in a directory private to this user and
 * authenticates NarraFork with the direct-mode HMAC handshake, keyed by a token
 * only this user can read. It is started in its own session (setsid), and out of
 * NarraFork's systemd user unit when there is one (`systemd-scope.ts`), so it
 * outlives the NarraFork process that started it: a
 * restarted NarraFork reconnects to the same executor, whose sessions kept
 * running. NarraFork never stops it.
 *
 * On Windows there is no Unix socket to use: the executor listens on a loopback
 * TCP port it picks (`--listen 127.0.0.1:0`) and writes the address, with its
 * pid, to listen.json; the HMAC handshake is what keeps other local users out.
 * It is started through its own `detach` launcher, which gives it no console,
 * a process group of its own and, where the job NarraFork runs in allows it, no
 * job object, so it outlives NarraFork there too.
 *
 * Layout under `<NARRAFORK_HOME>/executor/` (0700):
 *   executor.sock  the listener (Unix)
 *   listen.json    the listener's address and the executor's pid (Windows)
 *   token          the shared secret (0600; read by the executor via --token-file)
 *   state/         the executor's durable session records
 *   executor.log   its stdout/stderr
 *   process.json   pid and program digest of the executor this side last started
 *
 * Connections go through `device-connection-service` under the reserved endpoint
 * id ({@link LOCAL_EXECUTOR_ENDPOINT_ID}).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	open,
	readFile,
	rename,
	rm,
	stat,
	truncate,
	writeFile,
} from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { EXECUTOR_REEXEC_FEATURE } from "../../../shared/executor-protocol";
import {
	getLocalExecutorDialState,
	hasDeviceProtocolFeature,
	isDeviceOnline,
	type LocalExecutorCredential,
	sendRpc,
	startLocalExecutorDial,
	stopLocalExecutorDial,
} from "../../services/device-connection-service";
import { eventBus } from "../event-bus";
import { hotSafe } from "../hot-safe";
import { logger } from "../logger";
import { getNarraforkPath } from "../narrafork-home";
import { type LocalExecutorBinary, resolveLocalExecutorBinary } from "./binary";
import {
	LOCAL_EXECUTOR_DEVICE_REF,
	LOCAL_EXECUTOR_ENDPOINT_ID,
	localExecutorEnabledOnPlatform,
} from "./endpoint";
import { executorLaunchPrefix } from "./systemd-scope";

export interface LocalExecutorPaths {
	dir: string;
	socket: string;
	listenFile: string;
	token: string;
	stateDir: string;
	log: string;
	processFile: string;
}

export function localExecutorPaths(dir = getNarraforkPath("executor")): LocalExecutorPaths {
	return {
		dir,
		socket: join(dir, "executor.sock"),
		listenFile: join(dir, "listen.json"),
		token: join(dir, "token"),
		stateDir: join(dir, "state"),
		log: join(dir, "executor.log"),
		processFile: join(dir, "process.json"),
	};
}

/** sun_path holds 104 bytes on macOS and 108 on Linux, including the terminator. */
const MAX_SOCKET_PATH_BYTES = 103;
/** Kept across starts; truncated when a new executor starts and it is larger than this. */
const MAX_LOG_BYTES = 8 * 1024 * 1024;
/** How long an already running executor gets to answer before one is started. */
const REUSE_WAIT_MS = 1_500;
/** How long a freshly started executor gets to listen and authenticate. */
const START_WAIT_MS = 15_000;
/** Restart budget after unexpected exits: at most this many starts per window. */
const MAX_STARTS_PER_WINDOW = 3;
const START_WINDOW_MS = 10 * 60_000;
/** How long an executor that accepted executor.reexec gets to exec (it replies first). */
const UPGRADE_EXEC_WAIT_MS = 5_000;
/** How long the connection may stay down before the executor is presumed gone. */
const OFFLINE_GRACE_MS = 3_000;

export type LocalExecutorStatus =
	| { status: "ready"; endpointId: string; started: boolean }
	| { status: "unavailable"; reason: string };

export interface ProcessRecord {
	pid: number;
	digest: string;
	source: "embedded" | "built";
	startedAt: string;
	/** SHA-256 of the program file it runs; absent in records written before upgrades. */
	programSha256?: string;
	/** When it last replaced its program in place. */
	upgradedAt?: string;
}

/** What upgradeIfStale did. */
export type LocalExecutorUpgrade =
	| { outcome: "current" | "upgraded" | "offline" }
	| { outcome: "unsupported" | "unavailable" | "declined" | "failed"; reason: string };

/** An executor this side started. */
export interface SpawnedExecutor {
	pid: number;
	hasExited(): boolean;
}

/**
 * Whether anything listens on the socket: "absent" only when connecting fails
 * with ENOENT or ECONNREFUSED (no socket, or one left by an executor that died).
 */
export type SocketProbe = "answers" | "absent" | { error: string };

export interface SupervisorDeps {
	paths?: LocalExecutorPaths;
	resolveBinary?: () => Promise<LocalExecutorBinary>;
	/**
	 * Command placed before the executor's own (e.g. `systemd-run --user --scope --`
	 * under a user unit, so stopping NarraFork's unit does not stop it); none by default.
	 */
	launchPrefix?: () => Promise<string[]>;
	/** Starts the executor detached. */
	spawnExecutor?: (
		program: string,
		args: string[],
		paths: LocalExecutorPaths,
	) => SpawnedExecutor | Promise<SpawnedExecutor>;
	/** Whether something listens: on the socket (Unix) or at listen.json's address (Windows). */
	probeSocket?: (path: string) => Promise<SocketProbe>;
	/** Where to dial (Windows: from listen.json); null while nothing listens. */
	resolveUrl?: () => Promise<string | null>;
	startDial?: (url: string, credential: LocalExecutorCredential) => void;
	stopDial?: () => void;
	isOnline?: () => boolean;
	/** Resolves true once the endpoint is online, false after `timeoutMs`. */
	waitOnline?: (timeoutMs: number) => Promise<boolean>;
	/** Resolves true once the endpoint is offline, false after `timeoutMs`. */
	waitOffline?: (timeoutMs: number) => Promise<boolean>;
	hasFeature?: (feature: string) => boolean;
	rpc?: (method: "executor.reexec", params: Record<string, unknown>) => Promise<unknown>;
	fileSha256?: (path: string) => Promise<string>;
	now?: () => number;
	platform?: NodeJS.Platform;
}

/** Private directory: created 0700; an existing one must be ours and not a symlink. */
async function ensurePrivateDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const info = await lstat(dir);
	if (!info.isDirectory()) throw new Error(`${dir} is not a directory`);
	if (typeof process.getuid === "function" && info.uid !== process.getuid())
		throw new Error(`${dir} belongs to another user`);
	if ((info.mode & 0o077) !== 0) await chmod(dir, 0o700);
}

const TOKEN_PATTERN = /^nfl_[A-Za-z0-9_-]{43}$/;

/** The shared secret, created once (0600) and kept so a later NarraFork can reconnect. */
export async function ensureLocalExecutorToken(path: string): Promise<string> {
	try {
		const info = await lstat(path);
		if (!info.isFile()) throw new Error(`${path} is not a regular file`);
		if ((info.mode & 0o077) !== 0) await chmod(path, 0o600);
		const token = (await readFile(path, "utf8")).trim();
		if (TOKEN_PATTERN.test(token)) return token;
		logger.warn("Local executor token is malformed; replacing it", { path });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const token = `nfl_${randomBytes(32).toString("base64url")}`;
	const temporary = `${path}.${process.pid}.tmp`;
	const handle = await open(temporary, "wx", 0o600);
	try {
		await handle.writeFile(`${token}\n`);
	} finally {
		await handle.close();
	}
	await rename(temporary, path);
	return token;
}

export function localExecutorCredential(token: string): LocalExecutorCredential {
	return {
		deviceRef: LOCAL_EXECUTOR_DEVICE_REF,
		tokenHash: createHash("sha256").update(token).digest("hex"),
	};
}

export function localExecutorSocketUrl(socket: string): string {
	return `ws+unix://${socket}:/ws/device`;
}

export function localExecutorArgs(
	paths: LocalExecutorPaths,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const listen =
		platform === "win32"
			? ["--listen", "127.0.0.1:0", "--listen-file", paths.listenFile]
			: ["--listen", `unix:${paths.socket}`];
	return [
		...listen,
		"--token-file",
		paths.token,
		"--device",
		LOCAL_EXECUTOR_DEVICE_REF,
		"--state-dir",
		paths.stateDir,
		"--cwd",
		homedir(),
	];
}

export function probeLocalExecutorSocket(path: string): Promise<SocketProbe> {
	return probeConnection({ path });
}

function probeConnection(
	target: { path: string } | { host: string; port: number },
): Promise<SocketProbe> {
	return new Promise((resolve) => {
		const socket = connect(target);
		const timer = setTimeout(() => {
			socket.destroy();
			// Accepted but slow to complete: something holds the socket.
			resolve("answers");
		}, 2_000);
		socket.once("connect", () => {
			clearTimeout(timer);
			socket.destroy();
			resolve("answers");
		});
		socket.once("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			resolve(
				error.code === "ENOENT" || error.code === "ECONNREFUSED"
					? "absent"
					: { error: error.code ?? String(error) },
			);
		});
	});
}

/** What listen.json holds: written by the executor once it listens. */
export interface ListenRecord {
	address: string;
	pid: number;
}

const LOOPBACK_ADDRESS = /^(127\.0\.0\.1|\[::1\]):(\d{1,5})$/;

/** The listen record, when there is a well-formed one for a loopback address. */
export async function readListenRecord(path: string): Promise<ListenRecord | null> {
	try {
		const record = JSON.parse(await readFile(path, "utf8")) as ListenRecord;
		if (typeof record.address !== "string" || !LOOPBACK_ADDRESS.test(record.address)) return null;
		return Number.isInteger(record.pid) && record.pid > 0 ? record : null;
	} catch {
		return null;
	}
}

/** Whether a process with this pid exists (signal 0 only checks). */
export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Windows: whether an executor listens at listen.json's address. "absent" when
 * there is no record, its process has ended (its port may since be someone
 * else's), or connecting is refused.
 */
export async function probeLocalExecutorListenFile(path: string): Promise<SocketProbe> {
	const record = await readListenRecord(path);
	if (!record || !processAlive(record.pid)) return "absent";
	const match = LOOPBACK_ADDRESS.exec(record.address);
	if (!match) return "absent";
	const host = match[1] === "[::1]" ? "::1" : (match[1] as string);
	return probeConnection({ host, port: Number(match[2]) });
}

let launchPrefix: Promise<string[]> | undefined;
/** Decided once per process: the unit NarraFork runs in does not change. */
function defaultLaunchPrefix(): Promise<string[]> {
	launchPrefix ??= executorLaunchPrefix();
	return launchPrefix;
}

/** setsid'd, output to the log, not referenced: it must outlive this process. */
function defaultSpawnExecutor(
	program: string,
	args: string[],
	paths: LocalExecutorPaths,
): SpawnedExecutor | Promise<SpawnedExecutor> {
	if (process.platform === "win32") return spawnDetachedOnWindows(program, args, paths);
	const logFd = openSync(paths.log, "a", 0o600);
	let child: ChildProcess;
	try {
		child = spawn(program, args, {
			cwd: homedir(),
			env: process.env,
			stdio: ["ignore", logFd, logFd],
			detached: true,
		});
	} finally {
		closeSync(logFd);
	}
	let exited = false;
	child.once("exit", () => {
		exited = true;
	});
	child.unref();
	if (child.pid === undefined) throw new Error("the executor process did not start");
	return { pid: child.pid, hasExited: () => exited };
}

/** How long the Windows `detach` launcher gets to start the executor. */
const DETACH_TIMEOUT_MS = 15_000;

/**
 * Windows: the executor's own `detach` launcher starts it (no console, its own
 * process group, out of NarraFork's job where allowed) and prints its pid.
 */
async function spawnDetachedOnWindows(
	program: string,
	args: string[],
	paths: LocalExecutorPaths,
): Promise<SpawnedExecutor> {
	const launcher = Bun.spawn([program, "detach", "--log", paths.log, "--", ...args], {
		cwd: homedir(),
		env: process.env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
		timeout: DETACH_TIMEOUT_MS,
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(launcher.stdout).text(),
		new Response(launcher.stderr).text(),
		launcher.exited,
	]);
	if (code !== 0) throw new Error(`detach exited with ${code}: ${stderr.trim().slice(0, 500)}`);
	const result = JSON.parse(stdout) as { pid?: unknown; breakaway?: unknown };
	const pid = result.pid;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
		throw new Error(`detach printed no pid: ${stdout.trim().slice(0, 200)}`);
	if (result.breakaway === false)
		logger.warn(
			"The local executor could not leave NarraFork's job object; it stops when NarraFork's job ends",
		);
	return { pid, hasExited: () => !processAlive(pid) };
}

function waitForStatus(wanted: "online" | "offline", timeoutMs: number): Promise<boolean> {
	const reached = () => isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID) === (wanted === "online");
	if (reached()) return Promise.resolve(true);
	return new Promise((resolve) => {
		const onStatus = (event: { deviceId: string; status: string }) => {
			if (event.deviceId === LOCAL_EXECUTOR_ENDPOINT_ID && event.status === wanted) finish(true);
		};
		const timer = setTimeout(() => finish(reached()), timeoutMs);
		const finish = (result: boolean) => {
			clearTimeout(timer);
			eventBus.off("device:status", onStatus);
			resolve(result);
		};
		eventBus.on("device:status", onStatus);
	});
}

const defaultWaitOnline = (timeoutMs: number) => waitForStatus("online", timeoutMs);
const defaultWaitOffline = (timeoutMs: number) => waitForStatus("offline", timeoutMs);

async function sha256File(path: string): Promise<string> {
	return createHash("sha256")
		.update(await readFile(path))
		.digest("hex");
}

/**
 * Replaces the record atomically: it is how a later NarraFork knows to reconnect
 * to a running executor, so an interrupted write must leave the previous one.
 */
export async function writeProcessRecord(path: string, record: ProcessRecord): Promise<void> {
	const temporary = `${path}.${process.pid}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		logger.warn("Could not record the local executor process", { error: String(error) });
	}
}

async function trimLog(path: string): Promise<void> {
	try {
		if ((await stat(path)).size > MAX_LOG_BYTES) await truncate(path, 0);
	} catch {
		// absent
	}
}

export async function readProcessRecord(path: string): Promise<ProcessRecord | null> {
	try {
		const record = JSON.parse(await readFile(path, "utf8")) as ProcessRecord;
		return Number.isInteger(record.pid) && record.pid > 0 ? record : null;
	} catch {
		return null;
	}
}

export class LocalExecutorSupervisor {
	private readonly paths: LocalExecutorPaths;
	private readonly deps: Required<Omit<SupervisorDeps, "paths">>;
	private inflight: Promise<LocalExecutorStatus> | undefined;
	private starts: number[] = [];
	private offlineTimer: ReturnType<typeof setTimeout> | undefined;
	private onStatus: ((event: { deviceId: string; status: string }) => void) | undefined;
	private wanted = false;
	private dial: { url: string; credential: LocalExecutorCredential } | undefined;
	private upgrading: Promise<LocalExecutorUpgrade> | undefined;
	/** Between an accepted executor.reexec and the reconnection: the drop is expected. */
	private execInProgress = false;

	constructor(deps: SupervisorDeps = {}) {
		this.paths = deps.paths ?? localExecutorPaths();
		const platform = deps.platform ?? process.platform;
		const windows = platform === "win32";
		const paths = this.paths;
		this.deps = {
			resolveBinary: deps.resolveBinary ?? (() => resolveLocalExecutorBinary()),
			launchPrefix: deps.launchPrefix ?? defaultLaunchPrefix,
			spawnExecutor: deps.spawnExecutor ?? defaultSpawnExecutor,
			probeSocket:
				deps.probeSocket ?? (windows ? probeLocalExecutorListenFile : probeLocalExecutorSocket),
			resolveUrl:
				deps.resolveUrl ??
				(windows
					? async () => {
							const record = await readListenRecord(paths.listenFile);
							return record ? `ws://${record.address}/ws/device` : null;
						}
					: async () => localExecutorSocketUrl(paths.socket)),
			startDial: deps.startDial ?? startLocalExecutorDial,
			stopDial: deps.stopDial ?? stopLocalExecutorDial,
			isOnline: deps.isOnline ?? (() => isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)),
			waitOnline: deps.waitOnline ?? defaultWaitOnline,
			waitOffline: deps.waitOffline ?? defaultWaitOffline,
			hasFeature:
				deps.hasFeature ??
				((feature) => hasDeviceProtocolFeature(LOCAL_EXECUTOR_ENDPOINT_ID, feature)),
			rpc:
				deps.rpc ??
				((method, params) =>
					sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, method, params, { timeoutMs: 60_000 })),
			fileSha256: deps.fileSha256 ?? sha256File,
			now: deps.now ?? Date.now,
			platform,
		};
	}

	/** What says whether the executor listens: its socket, or (Windows) listen.json. */
	private get listenTarget(): string {
		return this.deps.platform === "win32" ? this.paths.listenFile : this.paths.socket;
	}

	/**
	 * Connect to the local executor, starting one when none answers. Concurrent
	 * callers share one attempt. After success the supervisor keeps it running:
	 * an executor that goes away is started again (within a restart budget).
	 */
	ensure(): Promise<LocalExecutorStatus> {
		// Online through this supervisor's own dial (another's could be going away).
		if (this.dial && this.deps.isOnline())
			return Promise.resolve({
				status: "ready",
				endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
				started: false,
			});
		this.inflight ??= this.connectOrStart().finally(() => {
			this.inflight = undefined;
		});
		return this.inflight;
	}

	private async connectOrStart(): Promise<LocalExecutorStatus> {
		if (
			this.deps.platform !== "win32" &&
			Buffer.byteLength(this.paths.socket) > MAX_SOCKET_PATH_BYTES
		)
			return {
				status: "unavailable",
				reason: `socket path is longer than ${MAX_SOCKET_PATH_BYTES} bytes: ${this.paths.socket}`,
			};
		let credential: LocalExecutorCredential;
		try {
			await ensurePrivateDir(this.paths.dir);
			credential = localExecutorCredential(await ensureLocalExecutorToken(this.paths.token));
		} catch (error) {
			return { status: "unavailable", reason: `executor directory: ${String(error)}` };
		}
		this.wanted = true;
		this.watch();
		// An executor started by an earlier NarraFork keeps running; prefer it,
		// and bring its program up to date in place if this one is newer.
		const url = await this.deps.resolveUrl();
		if (url) {
			this.dial = { url, credential };
			this.deps.startDial(url, credential);
			if (await this.deps.waitOnline(REUSE_WAIT_MS)) {
				this.upgradeInBackground();
				return { status: "ready", endpointId: LOCAL_EXECUTOR_ENDPOINT_ID, started: false };
			}
		}
		// Start one only when none can be running: a second executor must never
		// share the first one's session records.
		const target = this.listenTarget;
		const probe = await this.deps.probeSocket(target);
		if (probe === "answers") {
			const { lastError } = getLocalExecutorDialState();
			return {
				status: "unavailable",
				reason: `something answers at ${target} but did not authenticate as the local executor${lastError ? ` (${lastError})` : ""}`,
			};
		}
		if (probe !== "absent")
			return { status: "unavailable", reason: `cannot reach ${target}: ${probe.error}` };
		return this.start(credential);
	}

	/** Stop keeping the executor connected and running (it keeps running). */
	stop(): void {
		this.wanted = false;
		clearTimeout(this.offlineTimer);
		this.offlineTimer = undefined;
		if (this.onStatus) eventBus.off("device:status", this.onStatus);
		this.onStatus = undefined;
		this.deps.stopDial();
	}

	private async start(credential: LocalExecutorCredential): Promise<LocalExecutorStatus> {
		const now = this.deps.now();
		this.starts = this.starts.filter((at) => now - at < START_WINDOW_MS);
		if (this.starts.length >= MAX_STARTS_PER_WINDOW)
			return {
				status: "unavailable",
				reason: `the executor stopped ${MAX_STARTS_PER_WINDOW} times within ${START_WINDOW_MS / 60_000} minutes; see ${this.paths.log}`,
			};
		const binary = await this.deps.resolveBinary();
		if (binary.status !== "ready") return { status: "unavailable", reason: binary.reason };
		this.starts.push(now);
		let child: SpawnedExecutor;
		try {
			await mkdir(this.paths.stateDir, { recursive: true, mode: 0o700 });
			await trimLog(this.paths.log);
			const [program, ...args] = [
				...(await this.deps.launchPrefix()),
				binary.path,
				...localExecutorArgs(this.paths, this.deps.platform),
			];
			child = await this.deps.spawnExecutor(program as string, args, this.paths);
		} catch (error) {
			return { status: "unavailable", reason: `starting the executor: ${String(error)}` };
		}
		// Dial once it listens, rather than waiting out the loop's backoff.
		const listenDeadline = Date.now() + START_WAIT_MS;
		while (!child.hasExited() && Date.now() < listenDeadline) {
			if ((await this.deps.probeSocket(this.listenTarget)) === "answers") break;
			await Bun.sleep(25);
		}
		// On Windows the address is the new executor's (or, when it exited at once
		// because one already ran, that one's).
		const url = await this.deps.resolveUrl();
		if (!url)
			return {
				status: "unavailable",
				reason: `the executor did not start listening; see ${this.paths.log}`,
			};
		this.dial = { url, credential };
		this.deps.startDial(url, credential);
		if (await this.deps.waitOnline(START_WAIT_MS)) {
			// Recorded only while it runs: an executor that found the socket taken
			// exits at once, and the one that answered is not ours to describe.
			if (child.hasExited())
				return { status: "ready", endpointId: LOCAL_EXECUTOR_ENDPOINT_ID, started: false };
			await writeProcessRecord(this.paths.processFile, {
				pid: child.pid,
				digest: binary.digest,
				source: binary.source,
				startedAt: new Date(now).toISOString(),
				programSha256: await this.deps.fileSha256(binary.path).catch(() => undefined),
			});
			logger.info("Local executor started", { pid: child.pid, source: binary.source });
			return { status: "ready", endpointId: LOCAL_EXECUTOR_ENDPOINT_ID, started: true };
		}
		const { lastError } = getLocalExecutorDialState();
		return {
			status: "unavailable",
			reason: `the executor did not answer${lastError ? ` (${lastError})` : ""}; see ${this.paths.log}`,
		};
	}

	/** Whether the connected local executor declares a protocol feature. */
	hasFeature(feature: string): boolean {
		return this.deps.isOnline() && this.deps.hasFeature(feature);
	}

	private upgradeInBackground(): void {
		void this.upgradeIfStale().then((result) => {
			if (result.outcome === "upgraded") logger.info("Local executor upgraded in place");
			else if ("reason" in result)
				logger.warn("Local executor not upgraded", {
					outcome: result.outcome,
					reason: result.reason,
				});
		});
	}

	/**
	 * If the running executor's program is not this NarraFork's, replace it in
	 * place (executor.reexec): same process, running sessions kept. Recorded in
	 * process.json once the executor is back. An executor that predates in-place
	 * upgrades, and any on Windows (no exec there), keeps its program until it
	 * exits; work that needs a feature it lacks takes its other path meanwhile.
	 */
	upgradeIfStale(): Promise<LocalExecutorUpgrade> {
		this.upgrading ??= this.upgrade().finally(() => {
			this.upgrading = undefined;
		});
		return this.upgrading;
	}

	private async upgrade(): Promise<LocalExecutorUpgrade> {
		const dial = this.dial;
		if (!this.deps.isOnline() || !dial) return { outcome: "offline" };
		const binary = await this.deps.resolveBinary();
		if (binary.status !== "ready") return { outcome: "unavailable", reason: binary.reason };
		let sha256: string;
		try {
			sha256 = await this.deps.fileSha256(binary.path);
		} catch (error) {
			return { outcome: "unavailable", reason: String(error) };
		}
		const record = await readProcessRecord(this.paths.processFile);
		if (record?.programSha256 === sha256) return { outcome: "current" };
		if (!this.deps.hasFeature(EXECUTOR_REEXEC_FEATURE))
			return {
				outcome: "unsupported",
				reason: "the running executor cannot replace its program in place",
			};
		// Only from here is a dropped connection expected: an exit noticed while
		// the program was being checked is handled as usual.
		this.execInProgress = true;
		try {
			return await this.reexec(binary, sha256, record, dial);
		} finally {
			this.execInProgress = false;
			// The drop was not the exec, or the new program did not come back:
			// recover like after any exit.
			if (this.wanted && !this.deps.isOnline()) this.scheduleOfflineCheck();
		}
	}

	private async reexec(
		binary: Extract<LocalExecutorBinary, { status: "ready" }>,
		sha256: string,
		record: ProcessRecord | null,
		dial: { url: string; credential: LocalExecutorCredential },
	): Promise<LocalExecutorUpgrade> {
		try {
			await this.deps.rpc("executor.reexec", { program: binary.path, sha256 });
		} catch (error) {
			// Declined (e.g. a session could not be paused): it keeps running as it was.
			return {
				outcome: "declined",
				reason: error instanceof Error ? error.message : String(error),
			};
		}
		if (!(await this.deps.waitOffline(UPGRADE_EXEC_WAIT_MS)))
			return { outcome: "failed", reason: "the executor did not replace its program" };
		// Reconnect as soon as the new program listens, not after the loop's backoff.
		const listenDeadline = Date.now() + START_WAIT_MS;
		while (Date.now() < listenDeadline) {
			if ((await this.deps.probeSocket(this.listenTarget)) === "answers") break;
			await Bun.sleep(25);
		}
		this.deps.startDial(dial.url, dial.credential);
		if (!(await this.deps.waitOnline(START_WAIT_MS)))
			return { outcome: "failed", reason: "the executor did not come back after the exec" };
		if (record)
			await writeProcessRecord(this.paths.processFile, {
				...record,
				digest: binary.digest,
				source: binary.source,
				programSha256: sha256,
				upgradedAt: new Date(this.deps.now()).toISOString(),
			});
		return { outcome: "upgraded" };
	}

	/** Start a replacement when the connection stays down (the executor exited). */
	private watch(): void {
		if (this.onStatus) return;
		this.onStatus = (event) => {
			if (event.deviceId !== LOCAL_EXECUTOR_ENDPOINT_ID || !this.wanted) return;
			if (event.status === "online") {
				clearTimeout(this.offlineTimer);
				this.offlineTimer = undefined;
				return;
			}
			// An upgrade in place drops the connection on purpose and reconnects itself.
			if (!this.execInProgress) this.scheduleOfflineCheck();
		};
		eventBus.on("device:status", this.onStatus);
	}

	/** Once the connection has stayed down for a moment, recover (start one if needed). */
	private scheduleOfflineCheck(): void {
		clearTimeout(this.offlineTimer);
		this.offlineTimer = setTimeout(() => {
			this.offlineTimer = undefined;
			if (!this.wanted || this.deps.isOnline()) return;
			void this.ensure().then((result) => {
				if (result.status === "unavailable")
					logger.warn("Local executor unavailable", { reason: result.reason });
			});
		}, OFFLINE_GRACE_MS);
		this.offlineTimer.unref?.();
	}
}

/** The process-wide supervisor; one across hot reloads, like the connections it drives. */
export function localExecutorSupervisor(): LocalExecutorSupervisor {
	return hotSafe("narrafork:localExecutorSupervisor", () => new LocalExecutorSupervisor());
}

/**
 * At startup: reconnect to an executor an earlier NarraFork started (its
 * sessions may still be running), without starting one when none ever was.
 */
export async function resumeLocalExecutorIfStarted(): Promise<LocalExecutorStatus | null> {
	if (!localExecutorEnabledOnPlatform()) return null;
	const paths = localExecutorPaths();
	if (!(await readProcessRecord(paths.processFile))) return null;
	return localExecutorSupervisor().ensure();
}
