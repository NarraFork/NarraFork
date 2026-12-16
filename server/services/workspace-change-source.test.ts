import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWithinRoot } from "../lib/watcher/parcel-watcher";
import {
	ParcelWorkspaceChangeBackend,
	type WorkspaceChangeBackend,
	type WorkspaceChangeBatch,
	type WorkspaceChangeSink,
	WorkspaceChangeSource,
} from "./workspace-change-source";

const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, timeout = 2000) {
	const deadline = Date.now() + timeout;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("condition timed out");
		await pause();
	}
}

/** A watcher stand-in: tests drive its events and liveness directly. */
class FakeBackend implements WorkspaceChangeBackend {
	live = new Map<string, { plain: boolean; git: boolean }>();
	starts: { root: string; gitMetadata: boolean }[] = [];
	stops: string[] = [];
	available = true;
	constructor(readonly sink: WorkspaceChangeSink) {}
	async start(root: string, options: { gitMetadata: boolean }) {
		this.starts.push({ root, ...options });
		if (!this.available) return false;
		const state = this.live.get(root) ?? { plain: true, git: false };
		if (options.gitMetadata) state.git = true;
		this.live.set(root, state);
		return true;
	}
	async stop(root: string) {
		this.stops.push(root);
		this.live.delete(root);
	}
	isLive(root: string, gitMetadata: boolean) {
		const state = this.live.get(root);
		return !!state?.plain && (!gitMetadata || state.git);
	}
	async shutdown() {
		this.live.clear();
	}
	fail(root: string) {
		this.live.set(root, { plain: false, git: false });
		this.sink.health(root);
	}
}
function fixture(timing = { debounceMs: 10, maxWaitMs: 40 }) {
	let backend: FakeBackend | undefined;
	const source = new WorkspaceChangeSource((sink) => {
		backend = new FakeBackend(sink);
		return backend;
	}, timing);
	if (!backend) throw new Error("backend not created");
	return { source, backend };
}

test("events are debounced per root into one batch of unique paths", async () => {
	const { source, backend } = fixture();
	const batches: WorkspaceChangeBatch[] = [];
	const sub = source.subscribe("/repo", { changed: (batch) => batches.push(batch) });
	await waitFor(() => sub.live);
	backend.sink.events("/repo", ["/repo/a", "/repo/b"], false);
	backend.sink.events("/repo", ["/repo/a"], false);
	backend.sink.events("/other", ["/other/x"], false);
	await waitFor(() => batches.length === 1);
	await pause(30);
	expect(batches).toEqual([{ root: "/repo", paths: ["/repo/a", "/repo/b"], overflow: false }]);
	sub.close();
});

test("a continuous burst is delivered by the max wait, and a huge one as overflow", async () => {
	const { source, backend } = fixture({ debounceMs: 20, maxWaitMs: 50 });
	const batches: WorkspaceChangeBatch[] = [];
	const sub = source.subscribe("/repo", { changed: (batch) => batches.push(batch) });
	await waitFor(() => sub.live);
	const started = Date.now();
	while (!batches.length && Date.now() - started < 1000) {
		backend.sink.events("/repo", ["/repo/a"], false);
		await pause(5);
	}
	expect(batches.length).toBe(1);
	expect(Date.now() - started).toBeLessThan(500);
	await pause(40);
	batches.length = 0;
	backend.sink.events(
		"/repo",
		Array.from({ length: 300 }, (_, i) => `/repo/f${i}`),
		false,
	);
	await waitFor(() => batches.length === 1);
	expect(batches[0]).toEqual({ root: "/repo", paths: [], overflow: true });
	sub.close();
});

test("roots are refcounted and stopped with their last subscriber", async () => {
	const { source, backend } = fixture();
	const a = source.subscribe("/repo", { changed: () => {} });
	const b = source.subscribe("/repo", { changed: () => {} });
	await waitFor(() => a.live && b.live);
	expect(backend.starts).toHaveLength(1);
	a.close();
	expect(backend.stops).toEqual([]);
	expect(b.live).toBe(true);
	b.close();
	await pause();
	expect(backend.stops).toEqual(["/repo"]);
	expect(source.rootCount).toBe(0);
	expect(b.live).toBe(false);
});

test("Git metadata extends a running root without dropping plain subscribers", async () => {
	const { source, backend } = fixture();
	const plain = source.subscribe("/repo", { changed: () => {} });
	await waitFor(() => plain.live);
	const git = source.subscribe("/repo", { changed: () => {} }, { gitMetadata: true });
	expect(plain.live).toBe(true);
	await waitFor(() => git.live);
	expect(backend.starts).toEqual([
		{ root: "/repo", gitMetadata: false },
		{ root: "/repo", gitMetadata: true },
	]);
	plain.close();
	git.close();
});

test("subscribers hear when a root goes live and when it stops being live", async () => {
	const { source, backend } = fixture();
	const changes: boolean[] = [];
	const sub = source.subscribe("/repo", {
		changed: () => {},
		liveChanged: (live) => changes.push(live),
	});
	await waitFor(() => changes.length === 1);
	backend.fail("/repo");
	expect(changes).toEqual([true, false]);
	expect(sub.live).toBe(false);
	sub.close();
});

test("an unavailable backend never goes live, so consumers keep polling", async () => {
	let backend: FakeBackend | undefined;
	const source = new WorkspaceChangeSource((sink) => {
		backend = new FakeBackend(sink);
		backend.available = false;
		return backend;
	});
	const changes: boolean[] = [];
	const sub = source.subscribe("/repo", {
		changed: () => {},
		liveChanged: (live) => changes.push(live),
	});
	await pause(20);
	expect(sub.live).toBe(false);
	expect(changes).toEqual([]);
	sub.close();
});

test("the parcel backend starts nothing while the native watcher is disabled", async () => {
	const events: string[] = [];
	const backend = new ParcelWorkspaceChangeBackend(
		{ events: (root) => events.push(root), health: () => {} },
		() => false,
	);
	const root = await mkdtemp(join(tmpdir(), "nf-change-source-"));
	try {
		expect(await backend.start(root, { gitMetadata: true })).toBe(false);
		expect(backend.isLive(root, false)).toBe(false);
		await backend.shutdown();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("root matching accepts nested paths for both separators only at a boundary", () => {
	expect(isWithinRoot("/repo", "/repo")).toBe(true);
	expect(isWithinRoot("/repo", "/repo/a/b")).toBe(true);
	expect(isWithinRoot("/repo", "/repository/a")).toBe(false);
	expect(isWithinRoot("C:\\repo", "C:\\repo\\a.txt")).toBe(true);
	expect(isWithinRoot("C:\\repo", "C:\\repo2\\a.txt")).toBe(false);
});
