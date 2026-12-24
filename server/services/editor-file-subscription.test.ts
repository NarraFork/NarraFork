import { expect, mock, test } from "bun:test";
import type { EditorFileServerMessage } from "@shared/editor-file-events";
import { AppError } from "../lib/errors";
import { EditorFileSubscriptions, type EditorWatchTarget } from "./editor-file-subscription";
import type { WorkspaceChangeListener, WorkspaceChangeSourceLike } from "./workspace-change-source";

const flush = async () => {
	for (let i = 0; i < 40; i++) await Promise.resolve();
};
function fixture() {
	const pool = new EditorFileSubscriptions();
	const frames: EditorFileServerMessage[] = [];
	let runtime = "runtime1",
		allowed = true,
		live = true;
	const authorize = mock(async () => {
		if (!allowed) throw new AppError("revoked /private/path", 403, "DENIED");
		return runtime;
	});
	const options = {
		id: "opaque",
		narratorId: "n",
		target: { resourceId: "verified-scope", authorize },
		live: () => live,
		send: (frame: EditorFileServerMessage) => {
			frames.push(frame);
		},
	};
	return {
		pool,
		frames,
		authorize,
		options,
		runtime: () => {
			runtime = "runtime2";
		},
		revoke: () => {
			allowed = false;
		},
		disconnect: () => {
			live = false;
		},
	};
}
test("one shared timer/refcounted resource, opaque notifications and final cleanup", async () => {
	const f = fixture();
	const a = f.pool.subscribe(f.options),
		b = f.pool.subscribe({ ...f.options, id: "second" });
	try {
		await flush();
		expect(f.pool.diagnostics).toEqual({ resources: 1, references: 2, running: 0, timers: 1 });
		expect(f.frames).toHaveLength(2);
		expect(Object.keys(f.frames[0]).sort()).toEqual([
			"generation",
			"reason",
			"resourceId",
			"seq",
			"subscriptionId",
			"type",
		]);
		expect(f.authorize).toHaveBeenCalledTimes(4);
		a();
		expect(f.pool.diagnostics.references).toBe(1);
	} finally {
		a();
		b();
	}
	expect(f.pool.diagnostics).toEqual({ resources: 0, references: 0, running: 0, timers: 0 });
});
test("runtime rebind keeps stable resource, generation belongs to each new subscription", async () => {
	const f = fixture(),
		stop = f.pool.subscribe(f.options);
	await flush();
	const first = f.frames[0];
	f.runtime();
	f.pool.hint();
	await flush();
	expect(f.frames[1]).toMatchObject({
		type: "editor_file_changed",
		reason: "rebind",
		seq: 2,
		resourceId: "verified-scope",
	});
	stop();
	const stop2 = f.pool.subscribe(f.options);
	await flush();
	stop2();
	expect(
		"generation" in first &&
			"generation" in f.frames[2] &&
			first.generation !== f.frames[2].generation,
	).toBe(true);
});
test.each(["acl", "root", "user", "oauth", "device", "cwd"])(
	"%s mutation fences a queued authorization, rechecks, and never publishes late",
	async () => {
		const f = fixture();
		let resolve!: (value: string) => void;
		f.authorize.mockImplementationOnce(
			() =>
				new Promise((yes) => {
					resolve = yes;
				}),
		);
		const stop = f.pool.subscribe(f.options);
		f.revoke();
		f.pool.hint("n");
		resolve("runtime1");
		await flush();
		stop();
		expect(f.frames).toEqual([
			{ type: "editor_file_error", subscriptionId: "opaque", code: "access_denied" },
		]);
		expect(JSON.stringify(f.frames)).not.toContain("/private/path");
		expect(f.pool.diagnostics.references).toBe(0);
	},
);
test("unsubscribe/disconnect while final authorization awaits drops ACK and pending work", async () => {
	for (const disconnect of [false, true]) {
		const f = fixture();
		let resolve!: (value: string) => void;
		f.authorize
			.mockImplementationOnce(async () => "runtime1")
			.mockImplementationOnce(
				() =>
					new Promise((yes) => {
						resolve = yes;
					}),
			);
		const stop = f.pool.subscribe(f.options);
		await flush();
		if (disconnect) f.disconnect();
		else stop();
		resolve("runtime1");
		await flush();
		stop();
		expect(f.frames).toHaveLength(0);
		expect(f.pool.diagnostics.timers).toBe(0);
	}
});
test("burst coalesces to one pending run and authorization concurrency is four", async () => {
	const pool = new EditorFileSubscriptions();
	const releases: (() => void)[] = [];
	const resolves: ((value: string) => void)[] = [];
	let active = 0,
		peak = 0;
	const authorize = async () => {
		active++;
		peak = Math.max(peak, active);
		await new Promise<string>((yes) => resolves.push(yes));
		active--;
		return "r";
	};
	for (let i = 0; i < 12; i++)
		releases.push(
			pool.subscribe({
				id: `${i}`,
				narratorId: "n",
				target: { resourceId: `${i}`, authorize },
				live: () => true,
				send: () => {},
			}),
		);
	for (let i = 0; i < 1000; i++) pool.hint();
	expect(pool.diagnostics.running).toBe(4);
	for (const stop of releases) stop();
	for (const resolve of resolves) resolve("r");
	await flush();
	expect(peak).toBe(4);
	expect(pool.diagnostics).toEqual({ resources: 0, references: 0, running: 0, timers: 0 });
});

/** A change-source stand-in: tests drive events and liveness directly. */
function fakeChanges(initiallyLive = true) {
	let live = initiallyLive;
	const subscribers = new Set<{ root: string; listener: WorkspaceChangeListener }>();
	const source: WorkspaceChangeSourceLike = {
		subscribe(root, listener) {
			const entry = { root, listener };
			subscribers.add(entry);
			return {
				root,
				get live() {
					return live && subscribers.has(entry);
				},
				close: () => {
					subscribers.delete(entry);
				},
			};
		},
	};
	return {
		source,
		subscribers,
		emit(root: string, paths: string[], overflow = false) {
			for (const entry of subscribers)
				if (entry.root === root) entry.listener.changed({ root, paths, overflow });
		},
		setLive(value: boolean) {
			live = value;
		},
	};
}
function eventFixture(
	changes: ReturnType<typeof fakeChanges>,
	localPath?: EditorWatchTarget["localPath"],
) {
	const pool = new EditorFileSubscriptions(5, changes.source, 60_000);
	const frames: EditorFileServerMessage[] = [];
	const stop = pool.subscribe({
		id: "doc",
		narratorId: "n",
		target: {
			resourceId: "scope",
			authorize: async () => "runtime",
			localPath: localPath ?? { root: "/repo", paths: ["/repo/src/a.ts"] },
		},
		live: () => true,
		send: (frame) => {
			frames.push(frame);
		},
	});
	return { pool, frames, stop };
}
const changedFrames = (frames: EditorFileServerMessage[]) =>
	frames.filter((frame) => frame.type === "editor_file_changed");

test("a live local document is checked on its change events, not on every poll tick", async () => {
	const changes = fakeChanges();
	const f = eventFixture(changes);
	try {
		await flush();
		expect(f.frames.map((frame) => frame.type)).toEqual(["editor_file_subscribed"]);
		// Several 5 ms poll ticks pass: the safety interval (60 s) has not elapsed.
		await new Promise((resolve) => setTimeout(resolve, 40));
		await flush();
		expect(changedFrames(f.frames)).toHaveLength(0);
		changes.emit("/repo", ["/repo/src/other.ts"]);
		await flush();
		expect(changedFrames(f.frames)).toHaveLength(0);
		changes.emit("/repo", ["/repo/src/a.ts"]);
		await flush();
		expect(changedFrames(f.frames)).toEqual([
			expect.objectContaining({ type: "editor_file_changed", reason: "hint", seq: 2 }),
		]);
		changes.emit("/repo", [], true);
		await flush();
		expect(changedFrames(f.frames)).toHaveLength(2);
	} finally {
		f.stop();
	}
	expect(changes.subscribers.size).toBe(0);
});

test("without live events the document falls back to the regular poll", async () => {
	const changes = fakeChanges(false);
	const f = eventFixture(changes);
	try {
		await new Promise((resolve) => setTimeout(resolve, 40));
		await flush();
		expect(changedFrames(f.frames).length).toBeGreaterThan(0);
		expect(changedFrames(f.frames)[0]).toMatchObject({ reason: "poll" });
	} finally {
		f.stop();
	}
});

test("remote documents and paths the watcher ignores never subscribe to change events", async () => {
	const changes = fakeChanges();
	for (const localPath of [
		undefined,
		{ root: "/repo", paths: ["/repo/node_modules/x/index.js"] },
		{ root: "/repo", paths: ["/elsewhere/a.ts"] },
	]) {
		const pool = new EditorFileSubscriptions(5, changes.source);
		const stop = pool.subscribe({
			id: "doc",
			narratorId: "n",
			target: { resourceId: "scope", authorize: async () => "runtime", localPath },
			live: () => true,
			send: () => {},
		});
		expect(changes.subscribers.size).toBe(0);
		stop();
	}
});
