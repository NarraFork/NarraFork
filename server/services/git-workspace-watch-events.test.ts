import { expect, test } from "bun:test";
import type { GitWorkspaceTarget } from "./git-workspace";
import { type GitWatchChanges, GitWorkspaceWatchPool } from "./git-workspace-watch";
import type {
	WorkspaceChangeListener,
	WorkspaceChangeSourceLike,
	WorkspaceChangeSubscribeOptions,
} from "./workspace-change-source";

const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, timeout = 3000) {
	const deadline = Date.now() + timeout;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("watch condition timed out");
		await pause();
	}
}

/** A change-source stand-in: tests drive events and liveness directly. */
function fakeChanges(initiallyLive = true) {
	let live = initiallyLive;
	const subscribers = new Set<{
		root: string;
		listener: WorkspaceChangeListener;
		options?: WorkspaceChangeSubscribeOptions;
	}>();
	const source: WorkspaceChangeSourceLike = {
		subscribe(root, listener, options) {
			const entry = { root, listener, options };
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
		emit(root: string) {
			for (const entry of subscribers)
				if (entry.root === root) entry.listener.changed({ root, paths: [], overflow: true });
		},
		setLive(value: boolean) {
			live = value;
			for (const entry of subscribers) entry.listener.liveChanged?.(value);
		},
	};
}

const localTarget = (root = "/repo"): GitWorkspaceTarget =>
	({
		workspace: { deviceId: "local", workspaceKey: root, repositoryKey: root, rootPath: root },
		backend: { kind: "local" },
	}) as GitWorkspaceTarget;
const remoteTarget = (): GitWorkspaceTarget =>
	({
		workspace: { deviceId: "remote", workspaceKey: "/r", repositoryKey: "/r", rootPath: "/r" },
		backend: { kind: "remote", runtimeGeneration: 1, supportsGitWorkspaceWatch: true },
	}) as GitWorkspaceTarget;

function pool(changes: GitWatchChanges, interval = 20) {
	let probes = 0;
	const watch = new GitWorkspaceWatchPool(
		async () => {
			probes++;
			return { fingerprints: { worktree: "stable", head: "h" }, uncertain: [] };
		},
		interval,
		{
			status: async () => {
				throw new Error("unused");
			},
			lineStats: async () => {
				throw new Error("unused");
			},
			invalidate: () => {},
			validate: () => {},
		},
		{},
		changes,
	);
	return { watch, probes: () => probes };
}

test("a live local workspace probes on change events plus a slow safety poll", async () => {
	const changes = fakeChanges();
	const { watch, probes } = pool({ source: changes.source, safetyPollMs: 60_000 });
	const stop = watch.subscribe(localTarget(), () => {});
	try {
		await waitFor(() => probes() === 1);
		expect([...changes.subscribers][0].options).toEqual({ gitMetadata: true });
		// Ten regular intervals pass without a probe: only events or the safety poll probe.
		await pause(200);
		expect(probes()).toBe(1);
		changes.emit("/repo");
		await waitFor(() => probes() === 2);
		await pause(100);
		expect(probes()).toBe(2);
	} finally {
		stop();
	}
	expect(changes.subscribers.size).toBe(0);
});

test("events never probe more often than the regular interval", async () => {
	const changes = fakeChanges();
	const { watch, probes } = pool({ source: changes.source, safetyPollMs: 60_000 }, 150);
	const stop = watch.subscribe(localTarget(), () => {});
	try {
		await waitFor(() => probes() === 1);
		const started = Date.now();
		while (Date.now() - started < 120) {
			changes.emit("/repo");
			await pause(5);
		}
		// The first probe ran under 150 ms ago, so the burst waits for the interval.
		expect(probes()).toBe(1);
		await waitFor(() => probes() === 2);
		await pause(60);
		expect(probes()).toBe(2);
	} finally {
		stop();
	}
});

test("losing live events returns to the regular poll at once", async () => {
	const changes = fakeChanges();
	const { watch, probes } = pool({ source: changes.source, safetyPollMs: 60_000 });
	const stop = watch.subscribe(localTarget(), () => {});
	try {
		await waitFor(() => probes() === 1);
		await pause(60);
		expect(probes()).toBe(1);
		changes.setLive(false);
		await waitFor(() => probes() >= 3);
	} finally {
		stop();
	}
});

test("a workspace the watcher cannot fully cover keeps the regular poll", async () => {
	const changes = fakeChanges();
	const { watch, probes } = pool({
		source: changes.source,
		covers: async () => false,
		safetyPollMs: 60_000,
	});
	const stop = watch.subscribe(localTarget(), () => {});
	try {
		await waitFor(() => probes() >= 4);
	} finally {
		stop();
	}
});

test("remote workspaces never subscribe to local change events", async () => {
	const changes = fakeChanges();
	const { watch } = pool({ source: changes.source });
	const stop = watch.subscribe(remoteTarget(), () => {});
	try {
		expect(changes.subscribers.size).toBe(0);
	} finally {
		stop();
	}
});
