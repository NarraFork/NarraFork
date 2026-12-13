/** Includes bookkeeping, queue entries, and work callback references. */
export const HELD_OUTPUT_ITEM_BYTES = 128;

export const HELD_OUTPUT_LIMITS = Object.freeze({
	perTerminalBytes: 1024 * 1024,
	totalBytes: 8 * 1024 * 1024,
	perTerminalItems: 1024,
	totalItems: 8192,
});

type Limits = {
	perTerminalBytes: number;
	totalBytes: number;
	perTerminalItems: number;
	totalItems: number;
};
type Usage = { bytes: number; items: number };
export type HeldOutputItem =
	| { kind: "data"; text: string; streamSeq: number | undefined; bytes: Uint8Array | undefined }
	| { kind: "work"; work: () => Promise<void> };
export type HeldOutputRetry = { retryAfter: Promise<void> };
export type HeldOutputLease = { readonly item: HeldOutputItem; release(): void };

type RecordEntry = { item: HeldOutputItem | undefined; bytes: number };
type Waiter = {
	queue: HeldOutputQueue;
	bytes: number;
	retryAfter: Promise<void>;
	resolve: () => void;
	reserved: boolean;
};

export class HeldOutputTooLargeError extends Error {
	readonly code = "HELD_OUTPUT_TOO_LARGE";
	constructor() {
		super("Held output item exceeds the per-terminal or global hard limit");
		this.name = "HeldOutputTooLargeError";
	}
}

/** Shared queued + leased + reserved capacity. No rejected payload is retained. */
export class HeldOutputBudget {
	readonly limits: Limits;
	private bytes = 0;
	private items = 0;
	private readonly waiters = new Set<Waiter>();

	constructor(limits: Partial<Limits> = {}) {
		this.limits = Object.freeze({ ...HELD_OUTPUT_LIMITS, ...limits });
		for (const value of Object.values(this.limits)) {
			if (!Number.isSafeInteger(value) || value < 0) {
				throw new RangeError("Held output limits must be nonnegative safe integers");
			}
		}
	}

	createQueue(): HeldOutputQueue {
		return new HeldOutputQueue(this);
	}

	snapshot(): Usage {
		return { bytes: this.bytes, items: this.items };
	}

	/** @internal */
	assertFits(bytes: number): void {
		if (
			!Number.isSafeInteger(bytes) ||
			bytes > Math.min(this.limits.perTerminalBytes, this.limits.totalBytes) ||
			this.limits.perTerminalItems < 1 ||
			this.limits.totalItems < 1
		) {
			throw new HeldOutputTooLargeError();
		}
	}

	/** @internal */
	admit(queue: HeldOutputQueue, bytes: number): boolean {
		if (this.waiters.size || !queue.hasCapacity(bytes) || !this.hasCapacity(bytes)) return false;
		this.charge(queue, bytes);
		return true;
	}

	private hasCapacity(bytes: number): boolean {
		return this.bytes + bytes <= this.limits.totalBytes && this.items < this.limits.totalItems;
	}

	private charge(queue: HeldOutputQueue, bytes: number): void {
		this.bytes += bytes;
		this.items++;
		queue.account(bytes, 1);
	}

	/** @internal */
	wait(queue: HeldOutputQueue, bytes: number): Waiter {
		let resolve!: () => void;
		const retryAfter = new Promise<void>((done) => {
			resolve = done;
		});
		const waiter = { queue, bytes, retryAfter, resolve, reserved: false };
		this.waiters.add(waiter);
		this.schedule();
		return waiter;
	}

	/** @internal */
	cancel(waiter: Waiter): void {
		this.waiters.delete(waiter);
		if (waiter.reserved) {
			waiter.reserved = false;
			this.free(waiter.queue, waiter.bytes);
		}
		waiter.resolve();
	}

	/** @internal */
	free(queue: HeldOutputQueue, bytes: number): void {
		this.bytes -= bytes;
		this.items--;
		queue.account(-bytes, -1);
		this.schedule();
	}

	private schedule(): void {
		for (const waiter of this.waiters) {
			// Local saturation must not block unrelated terminals from draining.
			if (!waiter.queue.hasCapacity(waiter.bytes)) continue;
			// Do not let small newcomers starve the oldest globally blocked request.
			if (!this.hasCapacity(waiter.bytes)) break;
			this.waiters.delete(waiter);
			this.charge(waiter.queue, waiter.bytes);
			waiter.reserved = true;
			waiter.resolve();
		}
	}
}

export class HeldOutputQueue {
	private readonly entries: (RecordEntry | undefined)[] = [];
	private cursor = 0;
	private readonly active = new Set<RecordEntry>();
	private waiter: Waiter | undefined;
	private bytes = 0;
	private items = 0;
	private isDisposed = false;

	constructor(private readonly budget: HeldOutputBudget) {}

	get disposed(): boolean {
		return this.isDisposed;
	}

	get length(): number {
		return this.entries.length - this.cursor;
	}

	snapshot(): Usage {
		return { bytes: this.bytes, items: this.items };
	}

	/** @internal */
	hasCapacity(bytes: number): boolean {
		return (
			!this.isDisposed &&
			this.bytes + bytes <= this.budget.limits.perTerminalBytes &&
			this.items < this.budget.limits.perTerminalItems
		);
	}

	/** @internal */
	account(bytes: number, items: number): void {
		this.bytes += bytes;
		this.items += items;
	}

	private acquire(bytes: number): HeldOutputRetry | undefined {
		if (this.isDisposed) throw new Error("Held output queue is disposed");
		if (this.waiter) {
			if (this.waiter.bytes === bytes) {
				if (!this.waiter.reserved) return { retryAfter: this.waiter.retryAfter };
				this.waiter = undefined; // Convert the reservation into an accepted item.
				return;
			}
			// Reattach may replace data with a differently sized control/work item.
			// Cancel the old demand first; existing peers keep their FIFO priority.
			const previous = this.waiter;
			this.waiter = undefined;
			this.budget.cancel(previous);
		}
		this.budget.assertFits(bytes);
		if (this.budget.admit(this, bytes)) return;
		this.waiter = this.budget.wait(this, bytes);
		return { retryAfter: this.waiter.retryAfter };
	}

	tryPushData(text: string, streamSeq?: number, bytes?: Uint8Array): undefined | HeldOutputRetry {
		const cost = HELD_OUTPUT_ITEM_BYTES + text.length * 2 + (bytes?.byteLength ?? 0);
		const retry = this.acquire(cost);
		if (retry) return retry;
		try {
			// Uint8Array#slice can be overridden (notably by Buffer); always allocate an exact copy.
			const copy = bytes === undefined ? undefined : new Uint8Array(bytes);
			this.entries.push({ item: { kind: "data", text, streamSeq, bytes: copy }, bytes: cost });
		} catch (error) {
			this.budget.free(this, cost);
			throw error;
		}
		return undefined;
	}

	tryPushWork(work: () => Promise<void>): undefined | HeldOutputRetry {
		const retry = this.acquire(HELD_OUTPUT_ITEM_BYTES);
		if (retry) return retry;
		this.entries.push({ item: { kind: "work", work }, bytes: HELD_OUTPUT_ITEM_BYTES });
		return undefined;
	}

	take(): HeldOutputLease | undefined {
		const entry = this.entries[this.cursor];
		if (!entry) return;
		this.entries[this.cursor++] = undefined;
		if (this.cursor === this.entries.length) {
			this.entries.length = 0;
			this.cursor = 0;
		} else if (this.cursor >= 1024 && this.cursor * 2 >= this.entries.length) {
			this.entries.splice(0, this.cursor);
			this.cursor = 0;
		}
		this.active.add(entry);
		return {
			get item() {
				if (!entry.item) throw new Error("Held output lease is released");
				return entry.item;
			},
			release: () => this.release(entry),
		};
	}

	private release(entry: RecordEntry): void {
		if (!entry.item) return;
		entry.item = undefined;
		this.active.delete(entry);
		this.budget.free(this, entry.bytes);
	}

	dispose(): void {
		if (this.isDisposed) return;
		this.isDisposed = true;
		const waiter = this.waiter;
		this.waiter = undefined;
		if (waiter) this.budget.cancel(waiter);
		for (let index = this.cursor; index < this.entries.length; index++) {
			const entry = this.entries[index];
			if (entry) this.release(entry);
		}
		this.entries.length = 0;
		this.cursor = 0;
		for (const entry of this.active) this.release(entry);
	}
}
