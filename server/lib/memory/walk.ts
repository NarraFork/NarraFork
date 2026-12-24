import { estimateShallowMemoryUsageOf } from "bun:jsc";
import { types } from "node:util";
import type { MemorySideTable } from "./holders";

/** Main-thread work between two yields to the event loop. */
const SLICE_MS = 5;
/** Strings at least this long are counted once however many objects point at them. */
const DEDUPE_STRING_CHARS = 256;
const SLOT_BYTES = 8;
/** Hash table slots per Map or Set entry, on average. */
const TABLE_ENTRY_BYTES = 40;
/** What a typed array over an existing ArrayBuffer reports for itself. */
const VIEW_CELL_BYTES = 48;
/** Properties stored inside the object cell itself. */
const INLINE_PROPERTIES = 6;

export interface HeldMemory {
	bytes: number;
	objects: number;
	/** The parts of `bytes` that are text, and typed arrays or ArrayBuffers. */
	stringBytes: number;
	bufferBytes: number;
	/** Functions reached. What they capture is in no count, and can be most of what is held. */
	functions: number;
}

export const noMemory = (): HeldMemory => ({
	bytes: 0,
	objects: 0,
	stringBytes: 0,
	bufferBytes: 0,
	functions: 0,
});

export function addMemory(total: HeldMemory, more: HeldMemory): void {
	total.bytes += more.bytes;
	total.objects += more.objects;
	total.stringBytes += more.stringBytes;
	total.bufferBytes += more.bufferBytes;
	total.functions += more.functions;
}

export interface WalkLimits {
	/** Objects and long strings remembered to avoid counting them twice. */
	readonly maxVisited: number;
	readonly deadlineAt: number;
	readonly signal?: AbortSignal;
}

/**
 * Estimates what an object graph holds, in short slices. An object or long string shared by
 * several holders counts for the first one that reaches it. The graph can change between
 * slices, and closures, private `#fields`, weak references and native memory are not visible,
 * so the result is an estimate and usually a low one.
 */
export class MemoryWalker {
	private readonly seen = new Set<unknown>();
	private readonly side: readonly (MemorySideTable & { readonly held: HeldMemory })[];
	private mark = performance.now();
	/** Why the walk stopped early; null while everything reached was counted. */
	stopped: "objects" | "time" | null = null;

	constructor(
		private readonly limits: WalkLimits,
		sideTables: readonly MemorySideTable[] = [],
	) {
		this.side = sideTables.map((table) => ({
			name: table.name,
			lookup: (owner) => table.lookup(owner),
			held: noMemory(),
		}));
	}

	get sideTotals(): readonly { readonly name: string; readonly held: HeldMemory }[] {
		return this.side;
	}

	/** Leaves an object out of every count (another holder's root, the diagnostics' own state). */
	skip(value: unknown): void {
		if (value !== null && typeof value === "object") this.seen.add(value);
	}

	async measure(root: unknown): Promise<HeldMemory> {
		const held = noMemory();
		const values: unknown[] = [root];
		const owners: HeldMemory[] = [held];
		let steps = 0;
		while (values.length > 0 && !this.stopped) {
			if ((++steps & 127) === 0) await this.pause();
			const value = values.pop();
			const owner = owners.pop() as HeldMemory;
			if (typeof value === "string") this.countString(value, owner);
			else if (typeof value === "function") {
				if (!this.seen.has(value)) owner.functions++;
				this.seen.add(value);
			} else if (value !== null && typeof value === "object" && !this.seen.has(value)) {
				this.seen.add(value);
				owner.objects++;
				const shallow = estimateShallowMemoryUsageOf(value);
				const from = values.length;
				owner.bytes += shallow + pushChildren(value, shallow, values);
				if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value))
					owner.bufferBytes += shallow;
				while (owners.length < values.length) owners.push(owner);
				for (const table of this.side) {
					const extra = table.lookup(value);
					if (extra === undefined || extra === null) continue;
					values.push(extra);
					owners.push(table.held);
				}
				// A large container is a long step of its own.
				if (values.length - from > 10_000) await this.pause();
			}
			if (this.seen.size >= this.limits.maxVisited) this.stopped = "objects";
		}
		return held;
	}

	private countString(value: string, owner: HeldMemory): void {
		const shallow = estimateShallowMemoryUsageOf(value);
		// A rope reports only its own cell. Hashing it would flatten it, so count its length.
		if (shallow < value.length) {
			owner.bytes += shallow + value.length;
			owner.stringBytes += shallow + value.length;
			return;
		}
		if (value.length >= DEDUPE_STRING_CHARS) {
			if (this.seen.has(value)) return;
			this.seen.add(value);
		}
		owner.bytes += shallow;
		owner.stringBytes += shallow;
	}

	private async pause(): Promise<void> {
		const now = performance.now();
		if (now - this.mark < SLICE_MS) return;
		this.limits.signal?.throwIfAborted();
		if (Date.now() >= this.limits.deadlineAt) {
			this.stopped = "time";
			return;
		}
		await Bun.sleep(0);
		this.mark = performance.now();
	}
}

/** Queues what `value` points at and returns the bytes of the storage holding those pointers. */
function pushChildren(value: object, shallow: number, out: unknown[]): number {
	// Reading through a proxy runs its handler; the rest keep nothing readable here.
	if (types.isProxy(value) || types.isPromise(value)) return 0;
	if (ArrayBuffer.isView(value)) {
		// A view that owns its bytes reports them. Asking it for `.buffer` would create one.
		if (shallow < value.byteLength + VIEW_CELL_BYTES) out.push(value.buffer);
		return 0;
	}
	if (types.isAnyArrayBuffer(value)) return 0;
	if (Array.isArray(value)) {
		for (const item of value) if (isCounted(item)) out.push(item);
		return value.length * SLOT_BYTES;
	}
	let bytes = 0;
	if (types.isMap(value)) {
		for (const [key, item] of Map.prototype.entries.call(value)) {
			if (isCounted(key)) out.push(key);
			if (isCounted(item)) out.push(item);
		}
		bytes += value.size * TABLE_ENTRY_BYTES;
	} else if (types.isSet(value)) {
		for (const item of Set.prototype.values.call(value)) if (isCounted(item)) out.push(item);
		bytes += value.size * TABLE_ENTRY_BYTES;
	}
	const keys = Reflect.ownKeys(value);
	for (const key of keys) {
		// Descriptors, not reads: a getter could compute, throw or have side effects.
		const item = Reflect.getOwnPropertyDescriptor(value, key)?.value;
		if (isCounted(item)) out.push(item);
	}
	return bytes + Math.max(0, keys.length - INLINE_PROPERTIES) * SLOT_BYTES;
}

function isCounted(value: unknown): boolean {
	return (
		typeof value === "string" ||
		typeof value === "function" ||
		(typeof value === "object" && value !== null)
	);
}
