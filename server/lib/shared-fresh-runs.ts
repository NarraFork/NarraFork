/**
 * Shares one asynchronous read between callers that ask for the same key at the same time,
 * without ever handing out a result older than the request: a caller joins a run only before it
 * starts. While one is under way, later callers together wait for the next.
 *
 * Nothing is kept once a run settles. A run is aborted when its last caller has given up.
 */
interface Run<T> {
	readonly controller: AbortController;
	callers: number;
	readonly result: Promise<T>;
}

export class SharedFreshRuns<T> {
	private readonly running = new Map<string, Run<T>>();
	private readonly waiting = new Map<string, Run<T>>();

	constructor(private readonly read: (key: string, signal: AbortSignal) => Promise<T>) {}

	async get(key: string, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		let run = this.waiting.get(key);
		if (!run) {
			run = this.schedule(key);
			this.waiting.set(key, run);
		}
		run.callers++;
		if (!signal) return run.result;
		const joined = run;
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const leave = () => {
			reject(signal.reason);
			if (--joined.callers > 0) return;
			// Never let a new caller join a run that is being cancelled.
			if (this.waiting.get(key) === joined) this.waiting.delete(key);
			joined.controller.abort(signal.reason);
		};
		signal.addEventListener("abort", leave, { once: true });
		joined.result.then(resolve, reject);
		try {
			return await promise;
		} finally {
			signal.removeEventListener("abort", leave);
		}
	}

	private schedule(key: string): Run<T> {
		const controller = new AbortController();
		const previous = this.running.get(key)?.result;
		const start = async (): Promise<T> => {
			await previous?.then(
				() => {},
				() => {},
			);
			controller.signal.throwIfAborted();
			this.waiting.delete(key);
			this.running.set(key, run);
			try {
				return await this.read(key, controller.signal);
			} finally {
				if (this.running.get(key) === run) this.running.delete(key);
			}
		};
		// Starts in a microtask, so callers of the same turn share even the first run.
		const run: Run<T> = { controller, callers: 0, result: Promise.resolve().then(start) };
		// Every caller may have left by the time a cancelled run fails.
		run.result.catch(() => {});
		return run;
	}
}
