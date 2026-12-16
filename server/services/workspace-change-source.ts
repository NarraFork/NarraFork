/**
 * Workspace change source: file and Git-metadata change events for local roots.
 *
 * Consumers that used to poll (the Git panel watch, open editor documents) subscribe
 * per root. While the source is `live` for a root, they refresh on its events and
 * keep only a slow safety poll; whenever it is not live they keep their own poll.
 *
 * The events come from the isolated @parcel/watcher subprocess
 * (`lib/watcher/parcel-watcher.ts`): the server never loads the native addon and
 * never falls back to recursive watching in-process. The native watcher is opt-in
 * (`NARRAFORK_ENABLE_NATIVE_WATCHER=1`); without it no root is ever live and every
 * consumer polls as before. Roots on filesystems where native events are unreliable
 * (network shares, FUSE, WSL's 9p mounts, Windows UNC paths) are never live either.
 *
 * Git keeps HEAD, index and reflogs under `.git`, which the recursive watcher
 * excludes. For subscribers that ask for Git metadata, the backend adds two
 * non-recursive watches (the Git directory and its `logs/`), which see commits,
 * checkouts, resets and staging done outside NarraFork.
 */
import { type FSWatcher, watch as watchDirectory } from "node:fs";
import { lstat, readFile, realpath, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import { safeSpawn } from "../lib/spawn";
import {
	DEFAULT_EXCLUDE_FILE_SUFFIXES,
	DEFAULT_EXCLUDE_SEGMENTS,
} from "../lib/watcher/parcel-ignore";
import {
	isNativeWatcherEnabled,
	isWithinRoot,
	ParcelRecursiveWatcher,
} from "../lib/watcher/parcel-watcher";

/** Safety poll for consumers while their root is live. */
export const CHANGE_SOURCE_SAFETY_POLL_MS = 60_000;
const DEBOUNCE_MS = 200;
const MAX_WAIT_MS = 1_000;
const MAX_BATCH_PATHS = 256;
const MAX_ROOTS = 32;

export interface WorkspaceChangeBatch {
	root: string;
	/** Changed paths under `root` (as the subscriber spelled the root); empty on overflow. */
	paths: string[];
	/** Too many changes to list: treat every path under the root as changed. */
	overflow: boolean;
}
export interface WorkspaceChangeListener {
	changed(batch: WorkspaceChangeBatch): void;
	/** The root became live or stopped being live; consumers re-plan their poll. */
	liveChanged?(live: boolean): void;
}
export interface WorkspaceChangeSubscription {
	readonly root: string;
	/** Events for this root are being delivered; a slow safety poll is enough. */
	readonly live: boolean;
	close(): void;
}
export interface WorkspaceChangeSubscribeOptions {
	/** Also report HEAD/index/reflog changes inside the Git directory of `root`. */
	gitMetadata?: boolean;
}
export interface WorkspaceChangeSourceLike {
	subscribe(
		root: string,
		listener: WorkspaceChangeListener,
		options?: WorkspaceChangeSubscribeOptions,
	): WorkspaceChangeSubscription;
}

/** What a backend tells the source. */
export interface WorkspaceChangeSink {
	events(root: string, paths: string[], overflow: boolean): void;
	/** Liveness may have changed for `root`, or for every root when omitted. */
	health(root?: string): void;
}
export interface WorkspaceChangeBackend {
	/** Start (or extend) watching; resolves whether the root is live afterwards. */
	start(root: string, options: { gitMetadata: boolean }): Promise<boolean>;
	stop(root: string): Promise<void>;
	isLive(root: string, gitMetadata: boolean): boolean;
	shutdown(): Promise<void>;
}

interface Subscriber {
	listener: WorkspaceChangeListener;
	gitMetadata: boolean;
	lastLive: boolean;
}
interface RootEntry {
	root: string;
	subscribers: Set<Subscriber>;
	gitMetadata: boolean;
	started: boolean;
	starting?: Promise<void>;
	paths: Set<string>;
	overflow: boolean;
	timer?: ReturnType<typeof setTimeout>;
	firstEventAt?: number;
}

/** Refcounted per root, debounced, and safe to use with any backend (tests inject a fake). */
export class WorkspaceChangeSource implements WorkspaceChangeSourceLike {
	private readonly roots = new Map<string, RootEntry>();
	private readonly backend: WorkspaceChangeBackend;

	constructor(
		createBackend: (sink: WorkspaceChangeSink) => WorkspaceChangeBackend,
		private readonly timing: { debounceMs?: number; maxWaitMs?: number } = {},
	) {
		this.backend = createBackend({
			events: (root, paths, overflow) => this.onEvents(root, paths, overflow),
			health: (root) => this.onHealth(root),
		});
	}

	subscribe(
		root: string,
		listener: WorkspaceChangeListener,
		options: WorkspaceChangeSubscribeOptions = {},
	): WorkspaceChangeSubscription {
		const subscriber: Subscriber = {
			listener,
			gitMetadata: options.gitMetadata === true,
			lastLive: false,
		};
		let entry = this.roots.get(root);
		if (!entry && this.roots.size >= MAX_ROOTS) return inertSubscription(root);
		if (!entry) {
			entry = {
				root,
				subscribers: new Set(),
				gitMetadata: false,
				started: false,
				paths: new Set(),
				overflow: false,
			};
			this.roots.set(root, entry);
		}
		const firstSubscriber = entry.subscribers.size === 0;
		entry.subscribers.add(subscriber);
		if (subscriber.gitMetadata && !entry.gitMetadata) {
			// Extend the running watch with Git metadata; plain subscribers stay live.
			entry.gitMetadata = true;
			this.start(entry);
		} else if (firstSubscriber) this.start(entry);
		const current = entry;
		const backend = this.backend;
		let closed = false;
		return {
			root,
			get live() {
				return !closed && current.started && backend.isLive(current.root, subscriber.gitMetadata);
			},
			close: () => {
				if (closed) return;
				closed = true;
				current.subscribers.delete(subscriber);
				if (current.subscribers.size || this.roots.get(root) !== current) return;
				this.roots.delete(root);
				clearTimeout(current.timer);
				void this.backend.stop(root).catch(() => {});
			},
		};
	}

	/** Roots with at least one subscriber (diagnostics and tests). */
	get rootCount(): number {
		return this.roots.size;
	}

	shutdown(): Promise<void> {
		for (const entry of this.roots.values()) clearTimeout(entry.timer);
		this.roots.clear();
		return this.backend.shutdown();
	}

	private start(entry: RootEntry): void {
		const gitMetadata = entry.gitMetadata;
		const run = async () => {
			try {
				await this.backend.start(entry.root, { gitMetadata });
			} catch {
				// Unavailable: subscribers keep polling.
			}
			if (this.roots.get(entry.root) !== entry) {
				// Every subscriber left while the backend was starting.
				if (!this.roots.has(entry.root)) void this.backend.stop(entry.root).catch(() => {});
				return;
			}
			entry.started = true;
			this.onHealth(entry.root);
		};
		const previous = entry.starting ?? Promise.resolve();
		const starting = previous.then(run);
		entry.starting = starting;
		void starting.finally(() => {
			if (entry.starting === starting) entry.starting = undefined;
		});
	}

	private onHealth(root?: string): void {
		const entries = root === undefined ? [...this.roots.values()] : [this.roots.get(root)];
		for (const entry of entries) {
			if (!entry) continue;
			for (const subscriber of entry.subscribers) {
				const live = entry.started && this.backend.isLive(entry.root, subscriber.gitMetadata);
				if (live === subscriber.lastLive) continue;
				subscriber.lastLive = live;
				try {
					subscriber.listener.liveChanged?.(live);
				} catch (error) {
					logger.warn("Workspace change listener failed", { error: String(error) });
				}
			}
		}
	}

	private onEvents(root: string, paths: string[], overflow: boolean): void {
		const entry = this.roots.get(root);
		if (!entry) return;
		if (overflow) entry.overflow = true;
		for (const path of paths) {
			if (entry.overflow) break;
			entry.paths.add(path);
			if (entry.paths.size > MAX_BATCH_PATHS) entry.overflow = true;
		}
		if (entry.overflow) entry.paths.clear();
		const now = Date.now();
		entry.firstEventAt ??= now;
		clearTimeout(entry.timer);
		const maxWait = this.timing.maxWaitMs ?? MAX_WAIT_MS;
		const delay = Math.min(
			this.timing.debounceMs ?? DEBOUNCE_MS,
			Math.max(0, entry.firstEventAt + maxWait - now),
		);
		entry.timer = setTimeout(() => this.deliver(entry), delay);
		entry.timer.unref?.();
	}

	private deliver(entry: RootEntry): void {
		entry.timer = undefined;
		entry.firstEventAt = undefined;
		const batch: WorkspaceChangeBatch = {
			root: entry.root,
			paths: entry.overflow ? [] : [...entry.paths],
			overflow: entry.overflow,
		};
		entry.paths.clear();
		entry.overflow = false;
		if (this.roots.get(entry.root) !== entry) return;
		for (const subscriber of [...entry.subscribers]) {
			try {
				subscriber.listener.changed(batch);
			} catch (error) {
				logger.warn("Workspace change listener failed", { error: String(error) });
			}
		}
	}
}

function inertSubscription(root: string): WorkspaceChangeSubscription {
	return { root, live: false, close: () => {} };
}

// ── Reliability ─────────────────────────────────────────────────────────────

/** Linux `statfs` magic numbers of filesystems whose native events miss changes. */
const UNRELIABLE_LINUX_FILESYSTEMS = new Set([
	0x6969, // NFS
	0x517b, // SMB
	0xff534d42, // CIFS
	0xfe534d42, // SMB2
	0x65735546, // FUSE (sshfs, rclone, ...)
	0x01021997, // 9p (WSL drvfs, VM shares)
	0x73757245, // Coda
	0x5346414f, // AFS
	0x00c36400, // Ceph
	0x0bd00bd0, // Lustre
	0x01161970, // GFS2
]);

/** Whether native events can be trusted for a root; unknown answers count as no. */
export async function isReliableWatchRoot(path: string): Promise<boolean> {
	if (process.platform === "win32") {
		// UNC shares (\\server\share, \\?\UNC\...) report changes made elsewhere late or not at all.
		return !/^\\\\(?!\?\\[A-Za-z]:)/.test(path);
	}
	if (process.platform !== "linux") return true;
	try {
		const info = await statfs(path);
		return !UNRELIABLE_LINUX_FILESYSTEMS.has(Number(info.type));
	} catch {
		return false;
	}
}

/**
 * The recursive watcher ignores build/vendor/IDE directories and log/db files. A
 * repository that tracks files there would miss Git-relevant edits between safety
 * polls, so such a repository keeps polling. Unknown answers count as yes.
 */
export async function hasTrackedFilesUnderWatcherExcludes(
	root: string,
	signal?: AbortSignal,
): Promise<boolean> {
	const pathspecs = [
		...[...DEFAULT_EXCLUDE_SEGMENTS]
			.filter((segment) => segment !== ".git")
			.map((segment) => `:(glob)**/${segment}/**`),
		...DEFAULT_EXCLUDE_FILE_SUFFIXES.map((suffix) => `:(glob)**/*${suffix}`),
	];
	try {
		const result = await safeSpawn({
			cmd: [
				"git",
				"--no-optional-locks",
				"-C",
				root,
				"ls-files",
				"-z",
				"--cached",
				"--",
				...pathspecs,
			],
			timeout: 5_000,
			maxOutputBytes: 1024,
			signal,
		});
		return result.exitCode !== 0 || result.stdout.length > 0 || !!result.stdoutTruncated;
	} catch {
		return true;
	}
}

// ── Default backend: isolated parcel subprocess + Git metadata watches ─────

async function resolveGitDirectory(root: string): Promise<string | null> {
	const dotGit = join(root, ".git");
	const info = await lstat(dotGit).catch(() => null);
	if (!info) return null;
	if (info.isDirectory()) return dotGit;
	if (!info.isFile() || info.size > 4096) return null;
	const match = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8").catch(() => ""));
	return match ? resolve(root, match[1]) : null;
}

interface BackendRoot {
	real: string;
	metadata: "off" | "starting" | "live" | "failed";
	watchers: FSWatcher[];
}

export class ParcelWorkspaceChangeBackend implements WorkspaceChangeBackend {
	private watcher: ParcelRecursiveWatcher | undefined;
	private readonly roots = new Map<string, BackendRoot>();
	private readonly realRefs = new Map<string, number>();

	constructor(
		private readonly sink: WorkspaceChangeSink,
		private readonly enabled: () => boolean = isNativeWatcherEnabled,
	) {}

	async start(root: string, options: { gitMetadata: boolean }): Promise<boolean> {
		if (!this.enabled()) return false;
		let state = this.roots.get(root);
		if (!state) {
			const real = await realpath(root).catch(() => null);
			if (!real || !(await isReliableWatchRoot(real))) return false;
			if (this.roots.has(root)) state = this.roots.get(root);
			else {
				state = { real, metadata: "off", watchers: [] };
				this.roots.set(root, state);
				this.realRefs.set(real, (this.realRefs.get(real) ?? 0) + 1);
			}
		}
		if (!state) return false;
		this.watcher ??= new ParcelRecursiveWatcher(
			(watched, events) =>
				this.onNativeEvents(
					watched,
					events.map((event) => event.path),
				),
			() => this.sink.health(),
		);
		await this.watcher.watch(state.real);
		if (options.gitMetadata && state.metadata === "off") await this.startMetadata(root, state);
		return this.isLive(root, options.gitMetadata);
	}

	async stop(root: string): Promise<void> {
		const state = this.roots.get(root);
		if (!state) return;
		this.roots.delete(root);
		for (const watcher of state.watchers.splice(0)) watcher.close();
		const refs = (this.realRefs.get(state.real) ?? 1) - 1;
		if (refs > 0) {
			this.realRefs.set(state.real, refs);
			return;
		}
		this.realRefs.delete(state.real);
		await this.watcher?.unwatch(state.real);
	}

	isLive(root: string, gitMetadata: boolean): boolean {
		const state = this.roots.get(root);
		if (!state || !this.watcher?.isActive(state.real)) return false;
		return !gitMetadata || state.metadata === "live";
	}

	async shutdown(): Promise<void> {
		for (const state of this.roots.values())
			for (const watcher of state.watchers.splice(0)) watcher.close();
		this.roots.clear();
		this.realRefs.clear();
		const watcher = this.watcher;
		this.watcher = undefined;
		await watcher?.shutdown();
	}

	private onNativeEvents(watchedReal: string, paths: string[]): void {
		for (const [root, state] of this.roots) {
			if (state.real !== watchedReal) continue;
			// Report paths under the root as the subscriber spelled it (symlinked roots).
			const mapped = paths
				.filter((path) => isWithinRoot(state.real, path))
				.map((path) => (root === state.real ? path : root + path.slice(state.real.length)));
			if (mapped.length) this.sink.events(root, mapped, false);
		}
		// A deleted root stops its instance; liveness must be re-read.
		if (!this.watcher?.isActive(watchedReal)) this.sink.health();
	}

	private async startMetadata(root: string, state: BackendRoot): Promise<void> {
		state.metadata = "starting";
		const gitDir = await resolveGitDirectory(state.real).catch(() => null);
		if (this.roots.get(root) !== state) return;
		if (!gitDir) {
			state.metadata = "failed";
			return;
		}
		const fail = () => {
			if (state.metadata === "failed") return;
			state.metadata = "failed";
			for (const watcher of state.watchers.splice(0)) watcher.close();
			this.sink.health(root);
		};
		try {
			for (const directory of [gitDir, join(gitDir, "logs")]) {
				const exists = await lstat(directory).catch(() => null);
				if (!exists?.isDirectory()) {
					if (directory === gitDir) throw new Error("Git directory unavailable");
					continue;
				}
				if (this.roots.get(root) !== state) return;
				const watcher = watchDirectory(directory, { persistent: false }, (_event, name) => {
					const file = name ? String(name) : "";
					// Lock files come and go around every Git write; the final rename is reported.
					if (file.endsWith(".lock")) return;
					this.sink.events(root, [file ? join(directory, file) : directory], false);
				});
				watcher.on("error", fail);
				state.watchers.push(watcher);
			}
			state.metadata = "live";
		} catch {
			fail();
		}
	}
}

/** The process-wide source. Its backend starts nothing until the native watcher is enabled. */
export const workspaceChangeSource = hotSafe(
	"narrafork.workspaceChangeSource",
	() => new WorkspaceChangeSource((sink) => new ParcelWorkspaceChangeBackend(sink)),
);
