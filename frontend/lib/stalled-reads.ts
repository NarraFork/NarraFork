/**
 * GET requests that recover from connections that died without a word.
 *
 * A request sent while the network was gone (or through a proxy that lost the way) may
 * never be answered and never fail. Over HTTP/1.1 the browser opens six connections per
 * host, so a handful of these leaves the page connected but unable to load anything until
 * it is refreshed, which cancels them. The narrator socket finds out first that the old
 * connections are dead; it calls `retryStalledReads` once it is through again.
 *
 * Each such reconnect resends a request at most once. There is no deadline of our own, so
 * a slow endpoint or server is never asked twice for being slow.
 */

/** Attempts whose response headers have not arrived. */
const unanswered = new Set<AbortController>();
/** Off until a narrator socket is up: without one nobody would notice dead connections. */
let tracking = false;

export function trackReads(): void {
	tracking = true;
}

export function retryStalledReads(): void {
	for (const attempt of [...unanswered]) attempt.abort();
}

export async function fetchRead(path: string, init?: RequestInit): Promise<Response> {
	if (!tracking) return fetch(path, init);
	const callerSignal = init?.signal ?? undefined;
	for (;;) {
		const attempt = new AbortController();
		const signal = callerSignal ? AbortSignal.any([callerSignal, attempt.signal]) : attempt.signal;
		unanswered.add(attempt);
		try {
			return await fetch(path, { ...init, signal });
		} catch (error) {
			if (!attempt.signal.aborted || callerSignal?.aborted) throw error;
		} finally {
			unanswered.delete(attempt);
		}
	}
}
