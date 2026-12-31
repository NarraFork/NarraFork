import { afterEach, expect, spyOn, test } from "bun:test";
import { logger } from "../../lib/logger";
import { MAILBOX_LIMITS } from "./limits";
import {
	createPublicationDeliveryLoop,
	type PublicationDeliveryLoop,
} from "./publication-delivery-loop";

/** A durable queue whose reads take time: a scan delivers what was committed before its read. */
function deliveryFixture(readMs = 5) {
	const committed: string[] = [];
	const delivered: string[] = [];
	const state = { scans: 0, active: 0, peak: 0, fail: 0, blocked: false };
	const loop = createPublicationDeliveryLoop(async () => {
		state.scans++;
		state.peak = Math.max(state.peak, ++state.active);
		try {
			const page = [...committed];
			await Bun.sleep(readMs);
			if (state.fail > 0) {
				state.fail--;
				throw new Error("reader unavailable");
			}
			if (state.blocked) return page.length > 0;
			for (const item of page) {
				if (!committed.includes(item)) continue;
				committed.splice(committed.indexOf(item), 1);
				delivered.push(item);
			}
			return page.length > 0;
		} finally {
			state.active--;
		}
	});
	loops.push(loop);
	return { committed, delivered, state, loop };
}
const loops: PublicationDeliveryLoop[] = [];
const warn = spyOn(logger, "warn").mockImplementation(() => {});
afterEach(() => {
	for (const loop of loops.splice(0)) loop.stop();
	warn.mockClear();
});

test("requests during a scan share one follow-up, and the last commit is delivered", async () => {
	const { committed, delivered, state, loop } = deliveryFixture(10);
	loop.schedule();
	await Bun.sleep(3);
	expect(state.active).toBe(1);
	// Committed after the running scan read its (empty) page: only a follow-up can see them.
	for (let i = 0; i < 100; i++) {
		committed.push(`item-${i}`);
		loop.schedule();
	}
	expect(state.scans).toBe(1);
	await Bun.sleep(40);
	expect(delivered).toHaveLength(100);
	expect(delivered.at(-1)).toBe("item-99");
	expect(state.peak).toBe(1);
	// The empty scan and the follow-up; the retry after a non-empty page waits 100 ms.
	expect(state.scans).toBe(2);
});

test("a steady stream of requests never overlaps scans and drops nothing", async () => {
	const { committed, delivered, state, loop } = deliveryFixture(4);
	for (let i = 0; i < 60; i++) {
		committed.push(String(i));
		loop.schedule();
		if (i % 3 === 0) await Bun.sleep(1);
	}
	await Bun.sleep(30);
	expect(delivered).toEqual(Array.from({ length: 60 }, (_, i) => String(i)));
	expect(state.peak).toBe(1);
});

test("a failed scan is retried without another request, also when one came meanwhile", async () => {
	const { committed, delivered, state, loop } = deliveryFixture(2);
	committed.push("first");
	state.fail = 1;
	loop.schedule();
	// The retry after 100 ms delivers; the one 200 ms later finds nothing and ends the series.
	await Bun.sleep(400);
	expect(delivered).toEqual(["first"]);
	expect(state.scans).toBe(3);

	state.fail = 1;
	loop.schedule();
	await Bun.sleep(1);
	committed.push("second");
	loop.schedule();
	await Bun.sleep(30);
	expect(delivered).toEqual(["first", "second"]);
	expect(warn).toHaveBeenCalledTimes(2);
});

test("blocked intents are retried a bounded number of times until something asks again", async () => {
	const delays: number[] = [];
	const realSetTimeout = globalThis.setTimeout;
	const fake = spyOn(globalThis, "setTimeout").mockImplementation(((
		callback: () => void,
		ms?: number,
	) => {
		if (callback.name === "deliverPendingPublications") delays.push(ms ?? 0);
		return realSetTimeout(callback, 0);
	}) as typeof setTimeout);
	try {
		const { committed, delivered, state, loop } = deliveryFixture(0);
		committed.push("waits for a free slot");
		state.blocked = true;
		loop.schedule();
		await new Promise((resolve) => realSetTimeout(resolve, 100));
		expect(state.scans).toBe(1 + MAILBOX_LIMITS.claimMaxAttempts);
		expect(delays).toEqual([0, 100, 200, 400, 800, 1000]);

		state.blocked = false;
		loop.schedule();
		await new Promise((resolve) => realSetTimeout(resolve, 50));
		expect(delivered).toEqual(["waits for a free slot"]);
	} finally {
		fake.mockRestore();
	}
});

test("stopping lets a running scan finish and starts no other; a new loop takes over", async () => {
	const { committed, delivered, state, loop } = deliveryFixture(5);
	committed.push("running");
	loop.schedule();
	await Bun.sleep(2);
	committed.push("left for the next process");
	loop.schedule();
	loop.stop();
	loop.schedule();
	await Bun.sleep(30);
	expect(delivered).toEqual(["running"]);
	expect(state.scans).toBe(1);

	const next = createPublicationDeliveryLoop(async () => {
		delivered.push(...committed.splice(0));
		return false;
	});
	loops.push(next);
	next.schedule();
	await Bun.sleep(5);
	expect(delivered).toEqual(["running", "left for the next process"]);
});
