import {
	CANVAS_DATA_LIMITS,
	CANVAS_DATA_MESSAGE,
	type CanvasDataFrame,
	type CanvasDataQuery,
	type CanvasDataUpdate,
	isCanvasDataQuery,
} from "@shared/canvas-data";

/**
 * One query a canvas can open. `watch` emits whole results until it is stopped, and must be safe
 * to stop and start again: the host does that whenever the canvas is hidden and shown.
 */
export interface CanvasDataSource {
	/** The input this source accepts, or null when it is not valid. */
	parse(input: Record<string, unknown>): unknown;
	/** A one-time read closes synchronously on the first result, so it must be complete. */
	watch(input: never, emit: (update: CanvasDataUpdate) => void, live: boolean): () => void;
}
export type CanvasDataSources = Record<CanvasDataQuery, CanvasDataSource>;

interface Entry {
	live: boolean;
	/** Null while the canvas is hidden. */
	stop: (() => void) | null;
	start: () => () => void;
	/** The newest update not posted yet. */
	next?: CanvasDataUpdate;
	timer?: ReturnType<typeof setTimeout>;
	postedAt: number;
	posted?: string;
}

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/**
 * Answers one frame's data requests. The frame is untrusted: it can only name a query and give
 * plain input. What it may see is decided by the sources, which read as the signed-in viewer.
 */
export class CanvasDataHost {
	private entries = new Map<number, Entry>();
	private visible = false;
	private disposed = false;

	constructor(
		private readonly sources: CanvasDataSources,
		private readonly post: (frame: CanvasDataFrame) => void,
	) {}

	receive(message: unknown): void {
		if (this.disposed || !message || typeof message !== "object") return;
		const { op, id, query, input, live } = message as Record<string, unknown>;
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return;
		if (op === "close") return this.close(id);
		if (op !== "open" || this.entries.has(id)) return;
		const refuse = () =>
			this.post({ type: CANVAS_DATA_MESSAGE, id, status: "error", code: "invalid" });
		if (this.entries.size >= CANVAS_DATA_LIMITS.open || !isCanvasDataQuery(query)) return refuse();
		if (!input || typeof input !== "object" || Array.isArray(input)) return refuse();
		let parsed: unknown;
		try {
			if (bytes(JSON.stringify(input)) > CANVAS_DATA_LIMITS.inputBytes) return refuse();
			parsed = this.sources[query].parse(input as Record<string, unknown>);
		} catch {
			return refuse();
		}
		if (!parsed) return refuse();
		const source = this.sources[query];
		const entry: Entry = {
			live: live === true,
			stop: null,
			start: () =>
				source.watch(parsed as never, (update) => this.accept(id, entry, update), entry.live),
			postedAt: 0,
		};
		this.entries.set(id, entry);
		if (this.visible) this.start(entry);
	}

	/** A hidden canvas holds no subscription. Showing it again reads everything anew. */
	setVisible(visible: boolean): void {
		if (this.disposed || this.visible === visible) return;
		this.visible = visible;
		// Copied: a source may answer at once, and an answered read removes its own entry.
		for (const entry of [...this.entries.values()]) {
			if (visible) this.start(entry);
			else this.pause(entry);
		}
	}

	dispose(): void {
		this.disposed = true;
		for (const id of [...this.entries.keys()]) this.close(id);
	}

	private start(entry: Entry): void {
		let ended = false;
		let stop: (() => void) | undefined;
		entry.stop = () => {
			ended = true;
			stop?.();
		};
		stop = entry.start();
		// The source answered a one-time read before returning its own way to stop.
		if (ended) stop();
	}

	private pause(entry: Entry): void {
		clearTimeout(entry.timer);
		entry.timer = undefined;
		entry.next = undefined;
		const { stop } = entry;
		entry.stop = null;
		stop?.();
	}

	private close(id: number): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		this.entries.delete(id);
		this.pause(entry);
	}

	private accept(id: number, entry: Entry, update: CanvasDataUpdate): void {
		if (this.entries.get(id) !== entry || !entry.stop) return;
		entry.next = update;
		if (entry.timer !== undefined) return;
		const wait = entry.postedAt + CANVAS_DATA_LIMITS.coalesceMs - Date.now();
		if (wait <= 0) return this.flush(id, entry);
		entry.timer = setTimeout(() => {
			entry.timer = undefined;
			this.flush(id, entry);
		}, wait);
	}

	private flush(id: number, entry: Entry): void {
		let update = entry.next;
		entry.next = undefined;
		if (!update) return;
		let text = JSON.stringify(update);
		if (bytes(text) > CANVAS_DATA_LIMITS.resultBytes) {
			update = { status: "error", code: "too_large" };
			text = JSON.stringify(update);
		}
		if (entry.posted === text) return;
		entry.posted = text;
		entry.postedAt = Date.now();
		this.post({ type: CANVAS_DATA_MESSAGE, id, ...update });
		if (!entry.live && update.status !== "reconnecting") this.close(id);
	}
}
