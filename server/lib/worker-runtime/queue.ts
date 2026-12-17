/**
 * Bounded admission for worker jobs. The queue never executes the job or owns its resources:
 * abort/deadline signals request cancellation, but only release() returns an active slot.
 */

export type TaskClass = "normal" | "short";
export type TaskQueueFullReason =
	| "total-count"
	| "total-bytes"
	| "normal-count"
	| "normal-bytes"
	| "key-count"
	| "active-bytes";
export type TaskQueueWaitReason = "capacity" | "key" | "active-bytes";

export class TaskQueueError extends Error {
	constructor(
		readonly code: "TASK_QUEUE_FULL" | "TASK_QUEUE_TIMEOUT" | "TASK_QUEUE_CLOSED",
		readonly reason?: TaskQueueFullReason,
	) {
		super(
			{
				TASK_QUEUE_FULL: "Worker task queue is full",
				TASK_QUEUE_TIMEOUT: "Worker task deadline exceeded",
				TASK_QUEUE_CLOSED: "Worker task queue is closed",
			}[code],
		);
		this.name = "TaskQueueError";
	}
}

export interface TaskQueueOptions {
	concurrency: number;
	/** Waiting jobs only; 0 refuses to queue, without disabling immediate admission. */
	maxQueued?: number;
	/** Waiting input bytes only. Callers retain their own per-job input/output limits. */
	maxQueuedBytes?: number;
	/** Optional existing in-flight resource budget; omitted/+Infinity adds no active byte cap. */
	maxActiveBytes?: number;
	/** Used only when a caller does not supply its operation's absolute deadline. */
	timeoutMs?: number;
	/** Optional existing domain quotas (e.g. one active editor job per user). */
	maxActivePerKey?: number;
	maxQueuedPerKey?: number;
	/** Enable two-class scheduling and limit normal waiters within the global waiting budget. */
	normalQueue?: { maxQueued: number; maxQueuedBytes: number };
	/**
	 * Active limits for named lanes inside this queue's slots. A full lane makes its jobs wait
	 * while other work goes ahead; every waiting and per-key limit still counts lane jobs.
	 */
	laneCapacity?: Readonly<Record<string, number>>;
}

export interface TaskAdmissionEvent {
	phase: "queued" | "granted";
	taskClass: TaskClass;
	at: number;
	reason?: TaskQueueWaitReason;
}

export interface TaskQueueAdmission {
	signal?: AbortSignal;
	/** Epoch milliseconds, never reset on admission; +Infinity preserves domain-owned phase budgets. */
	deadlineAt?: number;
	/** Optional finite wait on this queue only; cleared on grant. Zero allows immediate grant only. */
	waitTimeoutMs?: number;
	/** Byte reservation for waiting input and any configured active budget; 0 for payload-free control. */
	bytes?: number;
	/** An opaque domain identity. Keyed jobs rotate fairly; unkeyed jobs remain FIFO. */
	key?: string;
	taskClass?: TaskClass;
	/** A lane named in the queue's laneCapacity; omitted work is limited only by concurrency. */
	lane?: string;
	/** Observes committed admission state. Throwing observers cannot affect scheduling. */
	onAdmission?: (event: Readonly<TaskAdmissionEvent>) => void;
}

/** @internal Resource claims are installed by WorkerPool, never by task admission options. */
export interface TaskQueueClaim {
	release(): void;
}

/** @internal Synchronous resource ownership, supplied only by the pool constructing this queue. */
export interface TaskQueueGate {
	canGrant(taskClass: TaskClass): boolean;
	claim(taskClass: TaskClass): TaskQueueClaim;
}

export interface TaskQueuePermit {
	readonly signal: AbortSignal;
	readonly deadlineAt: number;
	/** @internal The resource claim is acquired before queue admission is committed. */
	readonly claim?: TaskQueueClaim;
	/** Idempotent. Call only after the job and its resource cleanup have actually finished. */
	release(): void;
}

interface Waiting {
	key?: string;
	taskClass: TaskClass;
	lane?: string;
	onAdmission?: TaskQueueAdmission["onAdmission"];
	bytes: number;
	deadlineAt: number;
	waitDeadlineAt?: number;
	controller: AbortController;
	resolve(permit: TaskQueuePermit): void;
	reject(reason: unknown): void;
	cleanup(): void;
}

const MAX_TIMER_MS = 2_147_483_647;

function integer(value: number, minimum: number, name: string): number {
	if (!Number.isSafeInteger(value) || value < minimum)
		throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
	return value;
}

/**
 * The rotation group of a job: its key, or all unkeyed work as one group. Lane jobs take
 * turns among themselves, so a team's ordinary grants never cost it a turn in a full lane.
 */
function rotationGroup(entry: Pick<Waiting, "key" | "lane">): string {
	const group = entry.key === undefined ? "u" : `k:${entry.key}`;
	return entry.lane === undefined ? group : `l:${entry.lane}\0${group}`;
}

export class TaskQueue {
	private readonly options: Required<Omit<TaskQueueOptions, "normalQueue" | "laneCapacity">> &
		Pick<TaskQueueOptions, "normalQueue">;
	private readonly laneCapacity = new Map<string, number>();
	private readonly activeByLane = new Map<string, number>();
	private readonly classified: boolean;
	private readonly waiting: Waiting[] = [];
	private readonly activeKeys = new Map<string, number>();
	private readonly activeByClass = { normal: 0, short: 0 };
	private readonly queuedByClass = { normal: 0, short: 0 };
	private readonly queuedBytesByClass = { normal: 0, short: 0 };
	/** Waiting jobs per key, so per-key limits and rotation never rescan the queue. */
	private readonly queuedKeys = new Map<string, number>();
	/**
	 * When each key (and unkeyed work as one group) was last granted. The least recently
	 * served waiting group goes next, so one busy key cannot crowd out a third one. A group
	 * with nothing active or waiting is forgotten; when it comes back it ranks just ahead of
	 * the group served last, behind every group that has waited longer.
	 */
	private readonly servedGroups = new Map<string, number>();
	/** Jobs waiting or active per rotation group, so an idle group is forgotten. */
	private readonly groupLoad = new Map<string, number>();
	private grants = 0;
	private active = 0;
	private activeBytes = 0;
	private queuedBytes = 0;
	private lastClass: TaskClass | undefined;
	private pumping = false;
	private pumpAgain = false;
	private closed = false;
	private closeReason: unknown;
	private closing: Promise<void> | undefined;
	private drained: (() => void) | undefined;

	constructor(
		options: TaskQueueOptions,
		private readonly gate?: TaskQueueGate,
	) {
		this.options = {
			concurrency: integer(options.concurrency, 1, "concurrency"),
			maxQueued: integer(options.maxQueued ?? 32, 0, "maxQueued"),
			maxQueuedBytes: integer(options.maxQueuedBytes ?? 64 * 1024 * 1024, 0, "maxQueuedBytes"),
			maxActiveBytes:
				options.maxActiveBytes === undefined || options.maxActiveBytes === Infinity
					? Infinity
					: integer(options.maxActiveBytes, 0, "maxActiveBytes"),
			timeoutMs: integer(options.timeoutMs ?? 30_000, 1, "timeoutMs"),
			maxActivePerKey: integer(
				options.maxActivePerKey ?? options.concurrency,
				1,
				"maxActivePerKey",
			),
			maxQueuedPerKey: integer(
				options.maxQueuedPerKey ?? options.maxQueued ?? 32,
				0,
				"maxQueuedPerKey",
			),
			normalQueue: options.normalQueue
				? {
						maxQueued: integer(options.normalQueue.maxQueued, 0, "normalQueue.maxQueued"),
						maxQueuedBytes: integer(
							options.normalQueue.maxQueuedBytes,
							0,
							"normalQueue.maxQueuedBytes",
						),
					}
				: undefined,
		};
		for (const [lane, capacity] of Object.entries(options.laneCapacity ?? {}))
			this.laneCapacity.set(lane, integer(capacity, 1, `laneCapacity.${lane}`));
		this.classified = this.options.normalQueue !== undefined || gate !== undefined;
	}

	get stats() {
		return {
			active: this.active,
			activeBytes: this.activeBytes,
			queued: this.waiting.length,
			queuedBytes: this.queuedBytes,
			closed: this.closed,
			...(this.laneCapacity.size ? { activeByLane: Object.fromEntries(this.lanes()) } : {}),
			...(this.classified
				? {
						activeByClass: { ...this.activeByClass },
						queuedByClass: { ...this.queuedByClass },
						queuedBytesByClass: { ...this.queuedBytesByClass },
					}
				: {}),
		};
	}

	async acquire(options: TaskQueueAdmission = {}): Promise<TaskQueuePermit> {
		const { signal } = options;
		signal?.throwIfAborted();
		if (this.closed) throw this.closeReason;
		const taskClass = options.taskClass ?? "normal";
		if (taskClass !== "normal" && taskClass !== "short")
			throw new RangeError("taskClass must be normal or short");
		const { lane } = options;
		if (lane !== undefined && !this.laneCapacity.has(lane))
			throw new RangeError(`lane ${lane} has no laneCapacity`);
		const bytes = integer(options.bytes ?? 0, 0, "bytes");
		if (bytes > this.options.maxActiveBytes)
			throw new TaskQueueError("TASK_QUEUE_FULL", "active-bytes");
		const waitTimeoutMs =
			options.waitTimeoutMs === undefined
				? undefined
				: integer(options.waitTimeoutMs, 0, "waitTimeoutMs");
		const deadlineAt = options.deadlineAt ?? Date.now() + this.options.timeoutMs;
		if (!Number.isFinite(deadlineAt) && deadlineAt !== Number.POSITIVE_INFINITY)
			throw new RangeError("deadlineAt must be finite or +Infinity");
		if (deadlineAt <= Date.now()) throw new TaskQueueError("TASK_QUEUE_TIMEOUT");
		// Existing eligible waiters get the available resources before a new arrival.
		this.pump();
		if (this.closed) throw this.closeReason;
		signal?.throwIfAborted();
		const waitReason =
			this.waitReason(taskClass, options.key, bytes, lane) ??
			(this.pumping && this.next() ? "capacity" : undefined);
		const canStart = waitReason === undefined;
		if (!canStart) {
			const fullReason = this.fullReason(taskClass, options.key, bytes);
			if (fullReason) throw new TaskQueueError("TASK_QUEUE_FULL", fullReason);
		}

		return new Promise((resolve, reject) => {
			const controller = new AbortController();
			let timer: ReturnType<typeof setTimeout> | undefined;
			let waitTimer: ReturnType<typeof setTimeout> | undefined;
			const forwardAbort = () => controller.abort(signal?.reason);
			const cancelWaiting = () => {
				this.remove(entry);
				entry.cleanup();
				reject(controller.signal.reason);
				this.pump();
			};
			const entry: Waiting = {
				key: options.key,
				taskClass,
				lane,
				onAdmission: options.onAdmission,
				bytes,
				deadlineAt,
				// A ready slot never consumes a queue-only deadline, even at a 1ms domain budget.
				waitDeadlineAt:
					!canStart && waitTimeoutMs !== undefined ? Date.now() + waitTimeoutMs : undefined,
				controller,
				resolve: (permit) => {
					clearTimeout(waitTimer);
					waitTimer = undefined;
					entry.waitDeadlineAt = undefined;
					controller.signal.removeEventListener("abort", cancelWaiting);
					resolve(permit);
				},
				reject,
				cleanup: () => {
					clearTimeout(timer);
					clearTimeout(waitTimer);
					signal?.removeEventListener("abort", forwardAbort);
					controller.signal.removeEventListener("abort", cancelWaiting);
				},
			};
			const armDeadline = () => {
				if (deadlineAt === Number.POSITIVE_INFINITY) return;
				const remaining = deadlineAt - Date.now();
				if (remaining <= 0) controller.abort(new TaskQueueError("TASK_QUEUE_TIMEOUT"));
				else timer = setTimeout(armDeadline, Math.min(remaining, MAX_TIMER_MS));
			};
			const armWait = () => {
				if (entry.waitDeadlineAt === undefined) return;
				const remaining = entry.waitDeadlineAt - Date.now();
				if (remaining <= 0) controller.abort(new TaskQueueError("TASK_QUEUE_TIMEOUT"));
				else waitTimer = setTimeout(armWait, Math.min(remaining, MAX_TIMER_MS));
			};
			controller.signal.addEventListener("abort", cancelWaiting, { once: true });
			signal?.addEventListener("abort", forwardAbort, { once: true });
			if (signal?.aborted) forwardAbort();
			else {
				armDeadline();
				if (!controller.signal.aborted) armWait();
			}
			if (controller.signal.aborted) return;
			if (canStart) this.grant(entry);
			else {
				this.waiting.push(entry);
				this.queuedBytes += bytes;
				this.queuedByClass[taskClass]++;
				this.queuedBytesByClass[taskClass] += bytes;
				if (entry.key !== undefined)
					this.queuedKeys.set(entry.key, (this.queuedKeys.get(entry.key) ?? 0) + 1);
				const group = rotationGroup(entry);
				this.addLoad(group, 1);
				if (!this.servedGroups.has(group)) this.servedGroups.set(group, this.grants - 0.5);
				this.notify(entry, "queued", waitReason);
			}
		});
	}

	async run<T>(
		work: (permit: TaskQueuePermit) => T | Promise<T>,
		options?: TaskQueueAdmission,
	): Promise<T> {
		const permit = await this.acquire(options);
		try {
			permit.signal.throwIfAborted();
			if (Date.now() >= permit.deadlineAt) throw new TaskQueueError("TASK_QUEUE_TIMEOUT");
			return await work(permit);
		} finally {
			permit.release();
		}
	}

	/** Stop admission and reject waiting jobs; active jobs retain their permits until cleanup. */
	close(reason: unknown = new TaskQueueError("TASK_QUEUE_CLOSED")): Promise<void> {
		if (this.closing) return this.closing;
		this.closed = true;
		this.closeReason = reason;
		this.closing = new Promise((resolve) => {
			this.drained = resolve;
		});
		for (const entry of [...this.waiting]) entry.controller.abort(reason);
		if (this.active === 0) this.drained?.();
		return this.closing;
	}

	/** Resource retirement can finish after its request; no new arrival is needed to make progress. */
	wake(): void {
		this.pump();
	}

	private keyAvailable(key: string | undefined): boolean {
		return key === undefined || (this.activeKeys.get(key) ?? 0) < this.options.maxActivePerKey;
	}

	private *lanes(): Iterable<[string, number]> {
		for (const lane of this.laneCapacity.keys()) yield [lane, this.activeByLane.get(lane) ?? 0];
	}

	private waitReason(
		taskClass: TaskClass,
		key: string | undefined,
		bytes: number,
		lane?: string,
	): TaskQueueWaitReason | undefined {
		if (this.active >= this.options.concurrency || (this.gate && !this.gate.canGrant(taskClass)))
			return "capacity";
		if (
			lane !== undefined &&
			(this.activeByLane.get(lane) ?? 0) >= (this.laneCapacity.get(lane) ?? Infinity)
		)
			return "capacity";
		if (!this.keyAvailable(key)) return "key";
		if (bytes > this.options.maxActiveBytes - this.activeBytes) return "active-bytes";
		return undefined;
	}

	private fullReason(
		taskClass: TaskClass,
		key: string | undefined,
		bytes: number,
	): TaskQueueFullReason | undefined {
		if (this.waiting.length >= this.options.maxQueued) return "total-count";
		if (bytes > this.options.maxQueuedBytes - this.queuedBytes) return "total-bytes";
		if (taskClass === "normal" && this.options.normalQueue) {
			if (this.queuedByClass.normal >= this.options.normalQueue.maxQueued) return "normal-count";
			if (bytes > this.options.normalQueue.maxQueuedBytes - this.queuedBytesByClass.normal)
				return "normal-bytes";
		}
		if (key !== undefined && (this.queuedKeys.get(key) ?? 0) >= this.options.maxQueuedPerKey)
			return "key-count";
		return undefined;
	}

	private servedAt(entry: Waiting): number {
		return this.servedGroups.get(rotationGroup(entry)) ?? this.grants;
	}

	private nextInClass(taskClass?: TaskClass): Waiting | undefined {
		let best: Waiting | undefined;
		let bestServedAt = Number.POSITIVE_INFINITY;
		for (const entry of this.waiting) {
			if (
				(taskClass !== undefined && entry.taskClass !== taskClass) ||
				this.waitReason(entry.taskClass, entry.key, entry.bytes, entry.lane) !== undefined
			)
				continue;
			// An unkeyed head keeps plain FIFO, as before keys existed.
			if (best === undefined && entry.key === undefined) return entry;
			// Ties go to queue order: the first waiting job of the least recently served group.
			const servedAt = this.servedAt(entry);
			if (servedAt < bestServedAt) {
				best = entry;
				bestServedAt = servedAt;
			}
		}
		return best;
	}

	private addLoad(group: string, delta: number): void {
		const load = (this.groupLoad.get(group) ?? 0) + delta;
		if (load > 0) this.groupLoad.set(group, load);
		else {
			this.groupLoad.delete(group);
			this.servedGroups.delete(group);
		}
	}

	private next(): Waiting | undefined {
		if (!this.classified) return this.nextInClass();
		const normal = this.nextInClass("normal");
		const short = this.nextInClass("short");
		if (!normal) return short;
		if (!short) return normal;
		if (this.lastClass === undefined)
			return this.waiting.indexOf(normal) < this.waiting.indexOf(short) ? normal : short;
		return this.lastClass === "normal" ? short : normal;
	}

	private remove(entry: Waiting): boolean {
		const index = this.waiting.indexOf(entry);
		if (index < 0) return false;
		this.waiting.splice(index, 1);
		this.queuedBytes -= entry.bytes;
		this.queuedByClass[entry.taskClass]--;
		this.queuedBytesByClass[entry.taskClass] -= entry.bytes;
		if (entry.key !== undefined) {
			const count = (this.queuedKeys.get(entry.key) ?? 1) - 1;
			if (count) this.queuedKeys.set(entry.key, count);
			else this.queuedKeys.delete(entry.key);
		}
		this.addLoad(rotationGroup(entry), -1);
		return true;
	}

	private pump(): void {
		if (this.pumping) {
			this.pumpAgain = true;
			return;
		}
		this.pumping = true;
		try {
			do {
				this.pumpAgain = false;
				while (!this.closed && this.active < this.options.concurrency) {
					const entry = this.next();
					if (!entry) break;
					this.remove(entry);
					this.grant(entry);
				}
			} while (this.pumpAgain && !this.closed);
		} finally {
			this.pumping = false;
		}
	}

	private notify(entry: Waiting, phase: TaskAdmissionEvent["phase"], reason?: TaskQueueWaitReason) {
		try {
			entry.onAdmission?.({ phase, taskClass: entry.taskClass, at: Date.now(), reason });
		} catch {
			// Diagnostics cannot alter committed admission or resource ownership.
		}
	}

	private grant(entry: Waiting): void {
		const now = Date.now();
		if (
			entry.deadlineAt <= now ||
			(entry.waitDeadlineAt !== undefined && entry.waitDeadlineAt <= now)
		) {
			const error = new TaskQueueError("TASK_QUEUE_TIMEOUT");
			entry.cleanup();
			entry.controller.abort(error);
			entry.reject(error);
			return;
		}
		// No observer or await is allowed between resource claim and committed queue state.
		const claim = this.gate?.claim(entry.taskClass);
		this.active++;
		this.activeBytes += entry.bytes;
		this.activeByClass[entry.taskClass]++;
		this.lastClass = entry.taskClass;
		this.grants++;
		const group = rotationGroup(entry);
		this.servedGroups.set(group, this.grants);
		this.addLoad(group, 1);
		if (entry.key !== undefined)
			this.activeKeys.set(entry.key, (this.activeKeys.get(entry.key) ?? 0) + 1);
		if (entry.lane !== undefined)
			this.activeByLane.set(entry.lane, (this.activeByLane.get(entry.lane) ?? 0) + 1);
		let released = false;
		entry.resolve({
			signal: entry.controller.signal,
			deadlineAt: entry.deadlineAt,
			claim,
			release: () => {
				if (released) return;
				released = true;
				entry.cleanup();
				this.active--;
				this.activeBytes -= entry.bytes;
				this.activeByClass[entry.taskClass]--;
				if (entry.key !== undefined) {
					const count = (this.activeKeys.get(entry.key) ?? 1) - 1;
					if (count) this.activeKeys.set(entry.key, count);
					else this.activeKeys.delete(entry.key);
				}
				this.addLoad(rotationGroup(entry), -1);
				if (entry.lane !== undefined)
					this.activeByLane.set(entry.lane, (this.activeByLane.get(entry.lane) ?? 1) - 1);
				claim?.release();
				this.pump();
				if (this.closed && this.active === 0) this.drained?.();
			},
		});
		this.notify(entry, "granted");
	}
}
