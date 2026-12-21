import { randomUUID } from "node:crypto";
import type { EditorFileServerMessage } from "@shared/editor-file-events";
import { isIgnoredEventPath } from "../lib/watcher/parcel-ignore";
import { isWithinRoot } from "../lib/watcher/parcel-watcher";
import {
	CHANGE_SOURCE_SAFETY_POLL_MS,
	workspaceChangeSource,
	type WorkspaceChangeSourceLike,
	type WorkspaceChangeSubscription,
} from "./workspace-change-source";

export interface EditorWatchTarget {
	resourceId: string;
	authorize(signal: AbortSignal): Promise<string>;
	/**
	 * Host paths of a document on this server's own filesystem, used only to match
	 * change events (never to read). Absent for remote devices, which keep polling.
	 */
	localPath?: { root: string; paths: string[] };
}
interface Observer {
	id: string;
	narratorId: string;
	controller: AbortController;
	generation: string;
	seq: number;
	epoch: number;
	running: boolean;
	pending: boolean;
	runtime?: string;
	target: EditorWatchTarget;
	/** Live change events for the document's root, when available. */
	changes?: WorkspaceChangeSubscription;
	reason: "poll" | "hint";
	lastCheckedAt: number;
	live(): boolean;
	send(frame: EditorFileServerMessage): void;
}

/** Host polling adapter, not an executor/native watcher. One timer, four auth jobs,
 * 128 authorized resources, coalesced hints; no bodies, persistent log or doc pins.
 * A local document whose root has live change events is hinted when a change event
 * names it, and otherwise re-checked only every `safetyIntervalMs`. */
export class EditorFileSubscriptions {
	private groups = new Map<string, Set<Observer>>();
	private timer?: ReturnType<typeof setInterval>;
	private running = 0;
	/** Poll period; tests shorten it before the first subscription creates the timer. */
	constructor(
		public intervalMs = 15_000,
		private changes?: WorkspaceChangeSourceLike,
		public safetyIntervalMs = CHANGE_SOURCE_SAFETY_POLL_MS,
	) {}

	subscribe(options: {
		id: string;
		narratorId: string;
		target: EditorWatchTarget;
		live(): boolean;
		send(frame: EditorFileServerMessage): void;
	}) {
		let group = this.groups.get(options.target.resourceId);
		if (!group && this.groups.size >= 128) throw new Error("Editor watch capacity exceeded");
		if (group && group.size >= 16) throw new Error("Editor watch reference capacity exceeded");
		if (!group) {
			group = new Set();
			this.groups.set(options.target.resourceId, group);
		}
		const observer: Observer = {
			...options,
			controller: new AbortController(),
			generation: randomUUID(),
			seq: 0,
			epoch: 0,
			running: false,
			pending: true,
			reason: "poll",
			lastCheckedAt: 0,
		};
		group.add(observer);
		observer.changes = this.watchChanges(observer);
		this.timer ??= setInterval(() => this.poll(), this.intervalMs);
		this.timer.unref?.();
		this.pump();
		return () => this.remove(observer);
	}
	/** Call synchronously at authority/context mutations: fences all pre-await work. */
	hint(narratorId?: string) {
		for (const group of this.groups.values())
			for (const observer of group) {
				if (narratorId && observer.narratorId !== narratorId) continue;
				observer.epoch++;
				observer.pending = true;
			}
		this.pump();
	}
	/** Shared timer: every document without live change events, the rest at the safety interval. */
	private poll() {
		const now = Date.now();
		for (const group of this.groups.values())
			for (const observer of group) {
				if (observer.changes?.live && now - observer.lastCheckedAt < this.safetyIntervalMs)
					continue;
				observer.epoch++;
				observer.pending = true;
			}
		this.pump();
	}
	private watchChanges(observer: Observer): WorkspaceChangeSubscription | undefined {
		const local = observer.target.localPath;
		if (!this.changes || !local) return undefined;
		// Paths the recursive watcher ignores (build output, vendor, logs) keep the poll.
		const paths = local.paths.filter(
			(path) => isWithinRoot(local.root, path) && !isIgnoredEventPath(local.root, path),
		);
		if (!paths.length || paths.length !== local.paths.length) return undefined;
		return this.changes.subscribe(local.root, {
			changed: (batch) => {
				if (observer.controller.signal.aborted) return;
				if (!batch.overflow && !batch.paths.some((path) => paths.includes(path))) return;
				observer.epoch++;
				observer.pending = true;
				observer.reason = "hint";
				this.pump();
			},
		});
	}
	private remove(observer: Observer) {
		observer.controller.abort();
		observer.changes?.close();
		observer.changes = undefined;
		observer.pending = false;
		const group = this.groups.get(observer.target.resourceId);
		group?.delete(observer);
		if (!group?.size) this.groups.delete(observer.target.resourceId);
		if (!this.groups.size) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}
	private pump() {
		for (const group of this.groups.values())
			for (const observer of group) {
				if (this.running >= 4) return;
				if (!observer.running && observer.pending) void this.run(observer);
			}
	}
	private async run(observer: Observer) {
		observer.running = true;
		observer.pending = false;
		this.running++;
		const epoch = observer.epoch;
		const current = () =>
			!observer.controller.signal.aborted && observer.live() && epoch === observer.epoch;
		try {
			if (!current()) {
				if (!observer.live()) this.remove(observer);
				return;
			}
			const signal = AbortSignal.any([observer.controller.signal, AbortSignal.timeout(20_000)]);
			const runtime = await observer.target.authorize(signal);
			if (!current()) return;
			// Re-read authority after asynchronous provider resolution, immediately before publish.
			if ((await observer.target.authorize(signal)) !== runtime || !current()) return;
			const initial = observer.seq === 0;
			const rebind = observer.runtime !== undefined && observer.runtime !== runtime;
			observer.runtime = runtime;
			const reason = observer.reason;
			observer.reason = "poll";
			observer.lastCheckedAt = Date.now();
			observer.send({
				type: initial ? "editor_file_subscribed" : "editor_file_changed",
				subscriptionId: observer.id,
				resourceId: observer.target.resourceId,
				generation: observer.generation,
				seq: ++observer.seq,
				reason: rebind ? "rebind" : reason,
			});
		} catch (error) {
			if (!current()) return;
			const status = (error as { statusCode?: number }).statusCode;
			if (status !== undefined && status >= 400 && status < 500) {
				observer.send({
					type: "editor_file_error",
					subscriptionId: observer.id,
					code: "access_denied",
				});
				this.remove(observer);
			}
			// Transport/offline failure is not revocation; the next shared tick retries.
		} finally {
			observer.running = false;
			this.running--;
			this.pump();
		}
	}
	get diagnostics() {
		let references = 0;
		for (const group of this.groups.values()) references += group.size;
		return {
			resources: this.groups.size,
			references,
			running: this.running,
			timers: this.timer ? 1 : 0,
		};
	}
}

export const editorFileSubscriptions = new EditorFileSubscriptions(15_000, workspaceChangeSource);
