import { describe, expect, test } from "bun:test";
import {
	HELD_OUTPUT_LIMITS,
	HeldOutputBudget,
	type HeldOutputQueue,
	type HeldOutputRetry,
	HeldOutputTooLargeError,
	HELD_OUTPUT_ITEM_BYTES as OVERHEAD,
} from "./held-output";

function blocked(result: undefined | HeldOutputRetry): HeldOutputRetry {
	expect(result).toBeDefined();
	if (!result) throw new Error("expected blocked output");
	return result;
}

function requireLease(queue: HeldOutputQueue) {
	const lease = queue.take();
	expect(lease).toBeDefined();
	if (!lease) throw new Error("expected held output lease");
	return lease;
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const work = async () => {};
const empty = { bytes: 0, items: 0 };

describe("HeldOutputBudget", () => {
	test("defaults and snapshots expose usage only", () => {
		expect(HELD_OUTPUT_LIMITS).toEqual({
			perTerminalBytes: 1024 * 1024,
			totalBytes: 8 * 1024 * 1024,
			perTerminalItems: 1024,
			totalItems: 8192,
		});
		const budget = new HeldOutputBudget();
		const queue = budget.createQueue();
		queue.tryPushData("秘密😀", 4, new Uint8Array(3));
		expect(queue.snapshot()).toEqual({ bytes: OVERHEAD + 4 * 2 + 3, items: 1 });
		expect(budget.snapshot()).toEqual(queue.snapshot());
		queue.dispose();
		expect(budget.snapshot()).toEqual(empty);
	});

	test("per-terminal byte limit includes UTF16, raw bytes, and reservations", async () => {
		const cost = OVERHEAD + 8;
		const budget = new HeldOutputBudget({ perTerminalBytes: cost });
		const queue = budget.createQueue();
		expect(queue.tryPushData("😀", 1, new Uint8Array(4))).toBeUndefined();
		const retry = blocked(queue.tryPushData("😀", 2, new Uint8Array(4)));
		expect(queue.length).toBe(1);
		const lease = requireLease(queue);
		expect(queue.length).toBe(0);
		expect(queue.snapshot()).toEqual({ bytes: cost, items: 1 });
		lease.release();
		await retry.retryAfter;
		expect(queue.snapshot()).toEqual({ bytes: cost, items: 1 });
		expect(queue.tryPushData("😀", 2, new Uint8Array(4))).toBeUndefined();
		queue.dispose();
		expect(budget.snapshot()).toEqual(empty);
	});

	test("global byte limit spans queues and does not release on take", async () => {
		const budget = new HeldOutputBudget({ totalBytes: OVERHEAD + 2 });
		const first = budget.createQueue();
		const second = budget.createQueue();
		first.tryPushData("x");
		const retry = blocked(second.tryPushData("y"));
		let ready = false;
		void retry.retryAfter.then(() => {
			ready = true;
		});
		const lease = requireLease(first);
		await Promise.resolve();
		expect(ready).toBe(false);
		lease.release();
		await retry.retryAfter;
		expect(second.tryPushData("y")).toBeUndefined();
		expect(budget.snapshot()).toEqual({ bytes: OVERHEAD + 2, items: 1 });
		second.dispose();
	});

	test("tiny chunks obey local item limit even with spare bytes", async () => {
		const budget = new HeldOutputBudget({ perTerminalItems: 2 });
		const queue = budget.createQueue();
		queue.tryPushData("");
		queue.tryPushData("");
		const retry = blocked(queue.tryPushData(""));
		expect(queue.snapshot()).toEqual({ bytes: OVERHEAD * 2, items: 2 });
		requireLease(queue).release();
		await retry.retryAfter;
		expect(queue.tryPushData("")).toBeUndefined();
		queue.dispose();
	});

	test("work callbacks obey shared item limit and stay charged during await", async () => {
		const budget = new HeldOutputBudget({ totalItems: 1 });
		const first = budget.createQueue();
		const second = budget.createQueue();
		const gate = deferred();
		let called = 0;
		first.tryPushWork(async () => {
			called++;
			await gate.promise;
		});
		const retry = blocked(second.tryPushWork(work));
		const lease = requireLease(first);
		expect(lease.item.kind).toBe("work");
		if (lease.item.kind !== "work") throw new Error("expected work");
		const running = lease.item.work();
		expect(called).toBe(1);
		expect(budget.snapshot()).toEqual({ bytes: OVERHEAD, items: 1 });
		gate.resolve();
		await running;
		expect(budget.snapshot().items).toBe(1);
		lease.release();
		await retry.retryAfter;
		expect(second.tryPushWork(work)).toBeUndefined();
		second.dispose();
	});

	test("copies a tiny view without keeping or sharing its giant parent buffer", () => {
		const budget = new HeldOutputBudget();
		const queue = budget.createQueue();
		const parent = new Uint8Array(4 * 1024 * 1024);
		const view = parent.subarray(100, 103);
		view.set([1, 2, 3]);
		queue.tryPushData("", 17, view);
		view.fill(9);
		const lease = requireLease(queue);
		if (lease.item.kind !== "data") throw new Error("expected data");
		const bytes = lease.item.bytes;
		expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
		if (!bytes) throw new Error("expected held output bytes");
		expect(bytes.buffer.byteLength).toBe(3);
		expect(lease.item.streamSeq).toBe(17);
		lease.release();
	});

	test("dispose clears queued and in-flight references, wakes local waiters, and is idempotent", async () => {
		const budget = new HeldOutputBudget({ perTerminalItems: 2 });
		const queue = budget.createQueue();
		queue.tryPushData("a");
		queue.tryPushWork(work);
		const lease = requireLease(queue);
		const retry = blocked(queue.tryPushData("b"));
		queue.dispose();
		await retry.retryAfter;
		expect(queue.disposed).toBe(true);
		expect(queue.length).toBe(0);
		expect(queue.take()).toBeUndefined();
		expect(() => lease.item).toThrow("released");
		lease.release();
		lease.release();
		queue.dispose();
		expect(queue.snapshot()).toEqual(empty);
		expect(budget.snapshot()).toEqual(empty);
		expect(() => queue.tryPushData("x")).toThrow("disposed");
	});

	test("FIFO reservations stop aggressive newcomer starvation", async () => {
		const budget = new HeldOutputBudget({ totalItems: 1 });
		const owner = budget.createQueue();
		const first = budget.createQueue();
		const second = budget.createQueue();
		owner.tryPushWork(work);
		const a = blocked(first.tryPushWork(work));
		const b = blocked(second.tryPushWork(work));
		let secondReady = false;
		void b.retryAfter.then(() => {
			secondReady = true;
		});
		requireLease(owner).release();
		await a.retryAfter;
		expect(secondReady).toBe(false);
		const newcomer = blocked(owner.tryPushWork(work));
		expect(first.tryPushWork(work)).toBeUndefined();
		requireLease(first).release();
		await b.retryAfter;
		expect(second.tryPushWork(work)).toBeUndefined();
		requireLease(second).release();
		await newcomer.retryAfter;
		expect(owner.tryPushWork(work)).toBeUndefined();
		owner.dispose();
		expect(budget.snapshot()).toEqual(empty);
	});

	test("local saturation does not head-of-line block another queue", async () => {
		const budget = new HeldOutputBudget({ perTerminalItems: 1, totalItems: 2 });
		const first = budget.createQueue();
		first.tryPushWork(work);
		const local = blocked(first.tryPushWork(work));
		const second = budget.createQueue();
		const next = blocked(second.tryPushWork(work));
		await next.retryAfter;
		expect(second.tryPushWork(work)).toBeUndefined();
		first.dispose();
		await local.retryAfter;
		second.dispose();
		expect(budget.snapshot()).toEqual(empty);
	});

	test("disposing a granted reservation transfers capacity to the next waiter", async () => {
		const budget = new HeldOutputBudget({ totalItems: 1 });
		const owner = budget.createQueue();
		const first = budget.createQueue();
		const second = budget.createQueue();
		owner.tryPushWork(work);
		const a = blocked(first.tryPushWork(work));
		const b = blocked(second.tryPushWork(work));
		owner.dispose();
		await a.retryAfter;
		expect(first.length).toBe(0);
		expect(first.snapshot().items).toBe(1);
		first.dispose();
		await b.retryAfter;
		expect(second.tryPushWork(work)).toBeUndefined();
		second.dispose();
		expect(budget.snapshot()).toEqual(empty);
	});

	test("repeated rejected attempts share one metadata-only waiter", async () => {
		const budget = new HeldOutputBudget({ perTerminalItems: 1 });
		const queue = budget.createQueue();
		queue.tryPushWork(work);
		const first = blocked(queue.tryPushWork(work));
		for (let i = 0; i < 100; i++) {
			expect(blocked(queue.tryPushWork(async () => {})).retryAfter).toBe(first.retryAfter);
		}
		queue.dispose();
		await first.retryAfter;
		expect(budget.snapshot()).toEqual(empty);
	});

	test("changed-cost replay relinquishes reservations and respects peer priority", async () => {
		const budget = new HeldOutputBudget({ totalItems: 1 });
		const owner = budget.createQueue();
		const replay = budget.createQueue();
		const peer = budget.createQueue();
		owner.tryPushWork(work);
		const original = blocked(replay.tryPushData("original"));
		const peerRetry = blocked(peer.tryPushWork(work));
		owner.dispose();
		await original.retryAfter;
		const replacement = blocked(replay.tryPushWork(work));
		await peerRetry.retryAfter;
		expect(peer.tryPushWork(work)).toBeUndefined();
		peer.dispose();
		await replacement.retryAfter;
		expect(replay.tryPushWork(work)).toBeUndefined();
		replay.dispose();
		expect(budget.snapshot()).toEqual(empty);
	});

	test("larger replay replaces a work reservation without leaking its previous charge", async () => {
		const budget = new HeldOutputBudget({ totalBytes: OVERHEAD + 20 });
		const owner = budget.createQueue();
		const replay = budget.createQueue();
		owner.tryPushData("1234567890");
		const original = blocked(replay.tryPushWork(work));
		owner.dispose();
		await original.retryAfter;
		expect(replay.tryPushData("control")).toBeUndefined();
		expect(budget.snapshot()).toEqual({ bytes: OVERHEAD + 14, items: 1 });
		replay.dispose();
		expect(budget.snapshot()).toEqual(empty);
	});

	test("oversized replacement reclaims its old reservation before throwing", async () => {
		const budget = new HeldOutputBudget({ totalBytes: OVERHEAD });
		const owner = budget.createQueue();
		const replay = budget.createQueue();
		owner.tryPushWork(work);
		const original = blocked(replay.tryPushWork(work));
		owner.dispose();
		await original.retryAfter;
		expect(() => replay.tryPushData("oversized")).toThrow(HeldOutputTooLargeError);
		expect(budget.snapshot()).toEqual(empty);
		replay.dispose();
	});

	test("old large demand cannot be starved by smaller demands", async () => {
		const budget = new HeldOutputBudget({ totalBytes: OVERHEAD * 2 + 2 });
		const owner = budget.createQueue();
		owner.tryPushWork(work);
		owner.tryPushWork(work);
		const large = budget.createQueue();
		const small = budget.createQueue();
		const a = blocked(large.tryPushData("x".repeat(OVERHEAD / 2 + 1)));
		const b = blocked(small.tryPushWork(work));
		const first = requireLease(owner);
		const second = requireLease(owner);
		first.release();
		let smallReady = false;
		void b.retryAfter.then(() => {
			smallReady = true;
		});
		await Promise.resolve();
		expect(smallReady).toBe(false);
		second.release();
		await a.retryAfter;
		expect(large.tryPushData("x".repeat(OVERHEAD / 2 + 1))).toBeUndefined();
		large.dispose();
		await b.retryAfter;
		small.dispose();
		expect(budget.snapshot()).toEqual(empty);
	});

	test("changed pending demand is replaced and old wakeup remains cancellable", async () => {
		const budget = new HeldOutputBudget({ totalItems: 1 });
		const owner = budget.createQueue();
		const replay = budget.createQueue();
		owner.tryPushWork(work);
		const original = blocked(replay.tryPushData("old"));
		const replacement = blocked(replay.tryPushWork(work));
		await original.retryAfter;
		replay.dispose();
		await replacement.retryAfter;
		owner.dispose();
		expect(budget.snapshot()).toEqual(empty);
	});

	test("oversized items and zero item limits fail explicitly, never wait", () => {
		const budget = new HeldOutputBudget({ perTerminalBytes: OVERHEAD + 2 });
		const queue = budget.createQueue();
		expect(() => queue.tryPushData("xx")).toThrow(HeldOutputTooLargeError);
		expect(() => queue.tryPushData("", undefined, new Uint8Array(3))).toThrow(
			HeldOutputTooLargeError,
		);
		expect(budget.snapshot()).toEqual(empty);
		const noItems = new HeldOutputBudget({ totalItems: 0 }).createQueue();
		expect(() => noItems.tryPushWork(work)).toThrow(HeldOutputTooLargeError);
		const noBytes = new HeldOutputBudget({ totalBytes: OVERHEAD - 1 }).createQueue();
		expect(() => noBytes.tryPushWork(work)).toThrow(HeldOutputTooLargeError);
	});

	test("cursor compaction preserves ordering and releases every item", () => {
		const budget = new HeldOutputBudget({ perTerminalItems: 5000 });
		const queue = budget.createQueue();
		for (let i = 0; i < 4000; i++) queue.tryPushData("", i);
		for (let i = 0; i < 4000; i++) {
			const lease = requireLease(queue);
			if (lease.item.kind !== "data") throw new Error("expected data");
			expect(lease.item.streamSeq).toBe(i);
			lease.release();
		}
		expect(queue.length).toBe(0);
		expect(budget.snapshot()).toEqual(empty);
	});
});
