import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { fetchRead, retryStalledReads, trackReads } from "./stalled-reads";

interface Call {
	path: string;
	signal: AbortSignal | undefined;
	answer: () => void;
}

/** Fetches stay unanswered until the test answers them, like requests on a dead connection. */
let calls: Call[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
	calls = [];
	trackReads();
	jest.useFakeTimers();
	globalThis.fetch = ((path: string, init?: RequestInit) =>
		new Promise<Response>((resolve, reject) => {
			const signal = init?.signal ?? undefined;
			const fail = () => reject(signal?.reason);
			if (signal?.aborted) return fail();
			signal?.addEventListener("abort", fail, { once: true });
			calls.push({ path, signal, answer: () => resolve(new Response("ok")) });
		})) as typeof fetch;
});

afterEach(() => {
	jest.useRealTimers();
	globalThis.fetch = realFetch;
});

/** Let settled promises run; fake timers do not hold microtasks back. */
const settle = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("fetchRead", () => {
	test("a request stuck since before the reconnect is cancelled and sent again", async () => {
		const response = fetchRead("/api/a");
		jest.advanceTimersByTime(60_000);
		expect(calls).toHaveLength(1);
		retryStalledReads();
		await settle();
		expect(calls).toHaveLength(2);
		expect(calls[0].signal?.aborted).toBe(true);
		calls[1].answer();
		expect(await (await response).text()).toBe("ok");
	});

	test("a slow request is never cut off for being slow, not even right after a recovery", async () => {
		retryStalledReads();
		const response = fetchRead("/api/slow");
		jest.advanceTimersByTime(300_000);
		await settle();
		expect(calls).toHaveLength(1);
		calls[0].answer();
		expect((await response).status).toBe(200);
	});

	test("an answered request is not touched, so its body can keep streaming", async () => {
		retryStalledReads();
		const response = fetchRead("/api/stream");
		calls[0].answer();
		await response;
		retryStalledReads();
		jest.advanceTimersByTime(20_000);
		expect(calls).toHaveLength(1);
		expect(calls[0].signal?.aborted).toBe(false);
	});

	test("the caller's own cancellation ends the request instead of retrying it", async () => {
		const controller = new AbortController();
		const response = fetchRead("/api/a", { signal: controller.signal });
		controller.abort(new Error("left the page"));
		await expect(response).rejects.toThrow("left the page");
		expect(calls).toHaveLength(1);
	});
});
