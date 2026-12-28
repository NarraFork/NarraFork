/** A time limit whose clock stands still while someone is asked for permission. */
export function startTimeLimit(ms: number, onExpired: () => void) {
	let left = ms;
	let runningSince = performance.now();
	let asking = 0;
	let over = false;
	let timer = setTimeout(onExpired, ms);
	return {
		stop() {
			over = true;
			clearTimeout(timer);
		},
		/** Runs `ask` with the clock stopped. Several can overlap. */
		async whileAsking<T>(ask: () => Promise<T>): Promise<T> {
			if (asking++ === 0) {
				clearTimeout(timer);
				left -= performance.now() - runningSince;
			}
			try {
				return await ask();
			} finally {
				if (--asking === 0 && !over) {
					runningSince = performance.now();
					timer = setTimeout(onExpired, Math.max(left, 0));
				}
			}
		},
	};
}
