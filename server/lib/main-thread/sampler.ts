import { type Profiler, Session } from "node:inspector";
import { setTimeout as delay } from "node:timers/promises";
import { inspectorInUse, postToInspector } from "../../services/cpu-profiler";

/*
 * The main-thread profiler's continuous sampler.
 *
 * Keeps JSC's sampling profiler running on this thread and cuts its stream into windows: every
 * `windowMs` (and sooner when asked, after a stall) it stops the profiler, starts it again at
 * once and hands the closed window to `onWindow`. Only the window being recorded and what
 * `onWindow` keeps stay in memory.
 *
 * Measured on Bun 1.5: a 10 ms interval costs about 0.6% CPU on a busy loop, 1 ms about 5%.
 * Stopping a few seconds' window takes 1-5 ms of main-thread time.
 */

export const MAIN_THREAD_SAMPLING_INTERVAL_MS = 10;
const DEFAULT_WINDOW_MS = 10_000;

type Profile = Profiler.Profile;

export class MainThreadSamplerUnavailable extends Error {}

export class MainThreadSampler {
	private session?: Session;
	private timer?: ReturnType<typeof setInterval>;
	/** Rotations and stop run one at a time, in order. */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(
		/** `closedAt`: when the window was cut, on the `performance.now()` clock. The profile's own
		 *  `endTime` is its last sample. */
		private readonly onWindow: (profile: Profile, closedAt: number) => void,
		private readonly windowMs = DEFAULT_WINDOW_MS,
	) {}

	get running(): boolean {
		return !!this.session;
	}

	/** Throws {@link MainThreadSamplerUnavailable} with the reason when sampling cannot start. */
	async start(): Promise<void> {
		if (this.session) return;
		if (inspectorInUse()) {
			throw new MainThreadSamplerUnavailable(
				"a debugger or command-line CPU profiling owns the inspector",
			);
		}
		const session = new Session();
		session.connect();
		try {
			await postToInspector(session, "Profiler.enable");
			await postToInspector(session, "Profiler.setSamplingInterval", {
				interval: MAIN_THREAD_SAMPLING_INTERVAL_MS * 1000,
			});
			await postToInspector(session, "Profiler.start");
		} catch (error) {
			session.disconnect();
			const message = error instanceof Error ? error.message : String(error);
			throw new MainThreadSamplerUnavailable(
				message.includes("while profiler is running")
					? "a CPU profile is being recorded"
					: `the inspector refused to start sampling: ${message}`,
			);
		}
		this.session = session;
		const rotateMainThreadSamples = () => void this.rotate();
		this.timer = setInterval(rotateMainThreadSamples, this.windowMs);
		this.timer.unref?.();
	}

	/** Close the current window (handing it to `onWindow`) and keep sampling. */
	rotate(): Promise<Profile | null> {
		const next = this.queue.then(() => this.cut(true));
		this.queue = next.catch(() => {});
		return next;
	}

	/** Hand the last window to `onWindow` and release the inspector. */
	stop(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		const next = this.queue.then(async () => {
			const session = this.session;
			if (!session) return;
			try {
				await this.cut(false);
			} finally {
				this.session = undefined;
				session.disconnect();
			}
		});
		this.queue = next.catch(() => {});
		return next;
	}

	/**
	 * A window of exactly `durationMs` for a manual CPU profile: rotate, wait, rotate. Both windows
	 * also go to `onWindow` as usual.
	 */
	async capture(durationMs: number, signal: AbortSignal): Promise<Profile> {
		signal.throwIfAborted();
		await this.rotate();
		let aborted = false;
		try {
			await delay(durationMs, undefined, { signal });
		} catch {
			aborted = true;
		}
		// An aborted wait still closes the window, so the next rotation starts clean.
		const profile = await this.rotate();
		if (aborted) signal.throwIfAborted();
		if (!profile) throw new MainThreadSamplerUnavailable("the sampler stopped");
		return profile;
	}

	private async cut(restart: boolean): Promise<Profile | null> {
		const session = this.session;
		if (!session) return null;
		const closedAt = performance.now();
		const { profile } = await postToInspector<Profiler.StopReturnType>(session, "Profiler.stop");
		if (restart) {
			try {
				await postToInspector(session, "Profiler.start");
			} catch {
				// Sampling is gone (another session took it); report the window and stop cleanly.
				this.session = undefined;
				if (this.timer) clearInterval(this.timer);
				this.timer = undefined;
				session.disconnect();
			}
		}
		if (profile) this.onWindow(profile, closedAt);
		return profile ?? null;
	}
}
