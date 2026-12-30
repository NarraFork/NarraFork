import { afterEach, expect, jest, test } from "bun:test";
import { ApiError } from "@frontend/lib/api/client";
import {
	CANVAS_DATA_LIMITS,
	CANVAS_DATA_MESSAGE,
	type CanvasDataFrame,
	type CanvasDataUpdate,
} from "@shared/canvas-data";
import { CanvasDataHost, type CanvasDataSource, type CanvasDataSources } from "./canvas-data";
import {
	type CanvasDataDependencies,
	createCanvasDataSources,
	toCanvasGraph,
	toCanvasNarrator,
} from "./canvas-data-sources";

afterEach(() => jest.useRealTimers());

const open = (id: number, query = "narrators.list", input: unknown = {}, live = true) => ({
	type: CANVAS_DATA_MESSAGE,
	op: "open",
	id,
	query,
	input,
	live,
});

function setup() {
	const watchers: Array<{ emit: (update: CanvasDataUpdate) => void; stopped: boolean }> = [];
	const source: CanvasDataSource = {
		parse: (input) => (input.bad ? null : input),
		watch: (_input, emit) => {
			const watcher = { emit, stopped: false };
			watchers.push(watcher);
			return () => {
				watcher.stopped = true;
			};
		},
	};
	const frames: CanvasDataFrame[] = [];
	const host = new CanvasDataHost(
		{
			"narrators.list": source,
			"narrators.get": source,
			"narrators.graph": source,
			"narrators.messages": source,
			"narrators.tasks": source,
			"projects.list": source,
			"models.list": source,
		},
		(frame) => frames.push(frame),
	);
	return { host, frames, watchers };
}

test("a hidden canvas reads nothing, and showing it again reads anew", () => {
	const { host, watchers } = setup();
	host.receive(open(1));
	expect(watchers).toHaveLength(0);
	host.setVisible(true);
	expect(watchers).toHaveLength(1);
	host.setVisible(false);
	expect(watchers[0].stopped).toBe(true);
	host.setVisible(true);
	expect(watchers).toHaveLength(2);
	host.dispose();
	expect(watchers[1].stopped).toBe(true);
	host.receive(open(2));
	expect(watchers).toHaveLength(2);
});

test("bad requests are refused and open queries are bounded", () => {
	const { host, frames, watchers } = setup();
	host.setVisible(true);
	for (const message of [null, 1, {}, open(0), open(1.5), { ...open(1), op: "run" }])
		host.receive(message);
	expect(frames).toEqual([]);
	const refused = [
		open(1, "narrators.delete"),
		open(2, "constructor"),
		open(3, "narrators.list", []),
		open(4, "narrators.list", { bad: true }),
		open(5, "narrators.list", { text: "x".repeat(CANVAS_DATA_LIMITS.inputBytes) }),
	];
	for (const message of refused) host.receive(message);
	expect(frames.map((frame) => frame.status === "error" && frame.code)).toEqual(
		refused.map(() => "invalid" as const),
	);
	for (let id = 10; id < 10 + CANVAS_DATA_LIMITS.open + 1; id++) host.receive(open(id));
	expect(watchers).toHaveLength(CANVAS_DATA_LIMITS.open);
	host.receive({ type: CANVAS_DATA_MESSAGE, op: "close", id: 10 });
	expect(watchers[0].stopped).toBe(true);
	host.receive(open(30));
	expect(watchers).toHaveLength(CANVAS_DATA_LIMITS.open + 1);
});

test("a burst is merged, a repeat is not posted and an oversized result says so", () => {
	jest.useFakeTimers();
	const { host, frames, watchers } = setup();
	host.setVisible(true);
	host.receive(open(1));
	const { emit } = watchers[0];
	for (let value = 0; value < 50; value++) emit({ status: "live", data: value });
	expect(frames.map((frame) => "data" in frame && frame.data)).toEqual([0]);
	jest.advanceTimersByTime(CANVAS_DATA_LIMITS.coalesceMs);
	expect(frames.map((frame) => "data" in frame && frame.data)).toEqual([0, 49]);
	jest.advanceTimersByTime(CANVAS_DATA_LIMITS.coalesceMs);
	emit({ status: "live", data: 49 });
	expect(frames).toHaveLength(2);
	emit({ status: "live", data: "x".repeat(CANVAS_DATA_LIMITS.resultBytes) });
	expect(frames.at(-1)).toMatchObject({ id: 1, status: "error", code: "too_large" });
});

test("a one-time read ends with its first answer, also a synchronous one", () => {
	jest.useFakeTimers();
	const { host, frames, watchers } = setup();
	host.setVisible(true);
	host.receive(open(1, "narrators.list", {}, false));
	watchers[0].emit({ status: "reconnecting" });
	expect(watchers[0].stopped).toBe(false);
	host.setVisible(false);
	host.setVisible(true);
	watchers[1].emit({ status: "live", data: 1 });
	jest.advanceTimersByTime(CANVAS_DATA_LIMITS.coalesceMs);
	expect(watchers[1].stopped).toBe(true);
	watchers[1].emit({ status: "live", data: 2 });
	expect(frames.at(-1)).toMatchObject({ status: "live", data: 1 });

	let stopped = 0;
	const sync: CanvasDataSource = {
		parse: (input) => input,
		watch: (_input, emit) => {
			emit({ status: "live", data: "now" });
			return () => {
				stopped++;
			};
		},
	};
	const immediate = new CanvasDataHost({ "narrators.list": sync } as CanvasDataSources, () => {});
	immediate.setVisible(true);
	immediate.receive(open(1, "narrators.list", {}, false));
	expect(stopped).toBe(1);
});

const row = (id: string, extra: Record<string, unknown> = {}) => ({
	id,
	title: id.toUpperCase(),
	status: "idle",
	createdAt: "t",
	updatedAt: "t",
	...extra,
});

function sources(overrides: Partial<CanvasDataDependencies["api"]> = {}) {
	const listeners = new Set<{
		types?: string[];
		typePrefixes?: string[];
		callback: (data: Record<string, unknown>) => void;
	}>();
	const connection = new Set<(connected: boolean) => void>();
	const watched: string[][] = [];
	const deps = {
		api: {
			listNarratorsPaginated: async () => ({ items: [row("a")], nextCursor: null }),
			getNarrator: async (id: string) => row(id),
			getNarratorGitSummary: async () => ({ branch: "main" }),
			listProjects: async () => [],
			...overrides,
		},
		ws: {
			subscribe: () => ({}),
			updateSubscription: (_handle: unknown, ids: string[]) => watched.push(ids),
			unsubscribe: () => watched.push([]),
			addListener: (options: object, callback: () => void) => {
				const entry = { ...options, callback };
				listeners.add(entry);
				return entry;
			},
			removeListener: (entry: never) => listeners.delete(entry),
			onConnectionChange: (callback: (connected: boolean) => void) => {
				connection.add(callback);
				return () => connection.delete(callback);
			},
			isStatusVersionStale: () => false,
		},
		communication: {
			watch: () => () => {},
			getSnapshot: () => ({ topology: null, status: "live" }),
		},
		mayReadToolInputs: async ({ id }: { id: string }) => id !== "hidden",
	} as unknown as CanvasDataDependencies;
	const updates: CanvasDataUpdate[] = [];
	const host = new CanvasDataHost(createCanvasDataSources(deps), (frame) => updates.push(frame));
	host.setVisible(true);
	return {
		host,
		listeners,
		connection,
		watched,
		updates,
		send: (frame: Record<string, unknown>) => {
			for (const { types, typePrefixes, callback } of listeners)
				if (
					types?.includes(frame.type as string) ||
					typePrefixes?.some((prefix) => (frame.type as string).startsWith(prefix))
				)
					callback(frame);
		},
		watch: (query: keyof CanvasDataSources, input: Record<string, unknown>) => {
			const source = createCanvasDataSources(deps)[query];
			return source.watch(source.parse(input) as never, (update) => updates.push(update), true);
		},
		parse: (query: keyof CanvasDataSources, input: Record<string, unknown>) =>
			createCanvasDataSources(deps)[query].parse(input),
		items: () => (updates.at(-1) as { data: { items: Record<string, unknown>[] } }).data.items,
	};
}

test("one-time list and detail reads never reattach IDs after releasing their handle", async () => {
	const { host, watched, listeners, updates } = sources();
	host.receive(open(1, "narrators.list", {}, false));
	host.receive(open(2, "narrators.get", { ids: ["b"] }, false));
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(updates).toHaveLength(2);
	expect(listeners.size).toBe(0);
	expect(watched).toEqual([[], []]);
});

test("a branch delays only the one-time answer, not the initial live rows", async () => {
	const branch = Promise.withResolvers<{ branch: string }>();
	const { host, updates } = sources({ getNarratorGitSummary: () => branch.promise });
	const input = { ids: ["a"], branch: true };
	host.receive(open(1, "narrators.get", input, false));
	host.receive(open(2, "narrators.get", input, true));
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(updates).toMatchObject([{ id: 2, status: "live" }]);
	branch.resolve({ branch: "release" });
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(updates[1]).toMatchObject({ id: 1, data: { items: [{ id: "a", branch: "release" }] } });
	host.dispose();
});

test("read waits for every visible session's branch and activity snapshot", async () => {
	const branch = Promise.withResolvers<{ branch: string }>();
	const fixture = sources({
		getNarrator: async (id) => {
			if (id === "denied") throw new ApiError("no", 403);
			return row(id);
		},
		getNarratorGitSummary: async (id) => (id === "a" ? branch.promise : null),
	});
	const input = { ids: ["a", "denied", "hidden"], branch: true, recentTools: true };
	fixture.host.receive(open(1, "narrators.get", input, false));
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(fixture.updates).toEqual([]);
	fixture.send({ type: "activity_snapshot", narratorId: "a", toolCalls: [] });
	fixture.send({ type: "title_updated", narratorId: "a", title: "New" });
	branch.resolve({ branch: "main" });
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(fixture.updates).toEqual([]);
	const tool = { toolUseId: "t", toolName: "Read", status: "success" };
	fixture.send({
		type: "activity_snapshot",
		narratorId: "hidden",
		toolCalls: [{ ...tool, inputSummary: { file_path: "/private" } }],
	});
	expect(fixture.updates).toHaveLength(1);
	expect(fixture.items()).toMatchObject([
		{ id: "a", title: "New", branch: "main", recentTools: [] },
		{ id: "hidden", branch: null, recentTools: [tool] },
	]);
	expect(fixture.items()[1].recentTools).toEqual([tool]);
	expect(fixture.watched).toEqual([["a", "hidden"], []]);
	expect(fixture.listeners.size).toBe(0);
});

test("an unanswered activity snapshot fails a read and releases its subscription", async () => {
	jest.useFakeTimers();
	const fixture = sources();
	fixture.host.receive(open(1, "narrators.get", { ids: ["a"], recentTools: true }, false));
	for (let i = 0; i < 20; i++) await Promise.resolve();
	fixture.send({ type: "tool_started", narratorId: "a", toolUseId: "t", toolName: "Read" });
	jest.advanceTimersByTime(60_000);
	expect(fixture.updates).toMatchObject([{ status: "error", code: "failed" }]);
	expect(fixture.watched).toEqual([["a"], []]);
	expect(fixture.listeners.size).toBe(0);
});

test("input is checked field by field, and an unknown field is refused", () => {
	const { parse } = sources();
	for (const [query, input] of [
		["narrators.list", { limit: 0 }],
		["narrators.list", { limit: CANVAS_DATA_LIMITS.page + 1 }],
		["narrators.list", { status: "deleted" }],
		["narrators.list", { projectId: "../users" }],
		["narrators.list", { project: "p" }],
		["narrators.get", {}],
		["narrators.get", { ids: [] }],
		["narrators.get", { ids: ["a/b"] }],
		[
			"narrators.get",
			{ ids: Array.from({ length: CANVAS_DATA_LIMITS.ids + 1 }, (_, i) => `n${i}`) },
		],
		["narrators.get", { ids: ["a"], recentTools: "yes" }],
		["narrators.graph", { id: "a?b" }],
		["narrators.graph", { id: "a", team: "x" }],
		["projects.list", { q: "x" }],
	] as const)
		expect(parse(query, input)).toBeNull();
	expect(parse("narrators.get", { ids: ["a", "a", "b"] })).toEqual({
		ids: ["a", "b"],
		branch: false,
		recentTools: false,
	});
	expect(parse("narrators.list", {})).toMatchObject({ limit: 50 });
});

test("a session row carries no path, prompt or setting that was not asked for", () => {
	const narrator = toCanvasNarrator(
		row("a", {
			cwd: "/home/someone/secret-client/repo/",
			systemPrompt: "private",
			ownerUserId: "u",
			contextProjectId: "p",
			substatus: ["unread", 3],
		}),
	);
	expect(narrator).toMatchObject({ directory: "repo", projectId: "p", substatus: ["unread"] });
	expect(JSON.stringify(narrator)).not.toMatch(/secret-client|private|ownerUserId/);
});

test("rows follow status, title and settings, also changes that arrive during the read", async () => {
	jest.useFakeTimers();
	let answer: (value: unknown) => void = () => {};
	let model = "one";
	const fixture = sources({
		getNarrator: (id) =>
			model === "one"
				? new Promise((resolve) => {
						answer = () => resolve(row(id, { model }));
					})
				: Promise.resolve(row(id, { model })),
	});
	const stop = fixture.watch("narrators.get", { ids: ["a"], branch: true });
	const settle = async () => {
		for (let i = 0; i < 20; i++) await Promise.resolve();
	};
	await settle();
	answer(null);
	await settle();
	expect(fixture.items()).toMatchObject([{ id: "a", model: "one", branch: "main" }]);
	fixture.send({ type: "status_change", narratorId: "a", status: "working", substatus: [] });
	fixture.send({ type: "title_updated", narratorId: "a", title: "New" });
	fixture.send({ type: "title_updated", narratorId: "other", title: "No" });
	expect(fixture.items()).toMatchObject([{ status: "working", title: "New" }]);
	model = "two";
	fixture.send({ type: "model_settings_changed", narratorId: "a" });
	fixture.send({ type: "model_switched", narratorId: "a" });
	jest.advanceTimersByTime(1000);
	await settle();
	expect(fixture.items()).toMatchObject([{ model: "two" }]);

	// The read after a reconnect may have started before this change.
	model = "one";
	for (const callback of fixture.connection) callback(false);
	expect(fixture.updates.at(-1)).toEqual({ status: "reconnecting" });
	for (const callback of fixture.connection) callback(true);
	await settle();
	fixture.send({ type: "status_change", narratorId: "a", status: "waiting" });
	answer(null);
	await settle();
	expect(fixture.items()).toMatchObject([{ status: "waiting" }]);

	stop();
	expect(fixture.listeners.size).toBe(0);
	expect(fixture.connection.size).toBe(0);
	expect(fixture.watched.at(-1)).toEqual([]);
});

test("a session the viewer cannot read is left out, and one that is taken away leaves", async () => {
	jest.useFakeTimers();
	const denied = new Set(["b"]);
	const fixture = sources({
		getNarrator: async (id) => {
			if (denied.has(id)) throw new ApiError("no", 404);
			return row(id);
		},
	});
	const settle = async () => {
		for (let i = 0; i < 20; i++) await Promise.resolve();
	};
	fixture.watch("narrators.get", { ids: ["a", "b", "c"] });
	await settle();
	expect(fixture.items().map(({ id }) => id)).toEqual(["a", "c"]);
	denied.add("c");
	fixture.send({ type: "narrator_access_changed", narratorId: "c" });
	jest.advanceTimersByTime(1000);
	await settle();
	expect(fixture.items().map(({ id }) => id)).toEqual(["a"]);

	const failing = sources({
		listNarratorsPaginated: async () => {
			throw new ApiError("no", 403);
		},
	});
	failing.watch("narrators.list", {});
	await settle();
	expect(failing.updates).toEqual([{ status: "error", code: "denied" }]);
});

test("a graph holds parent and peer links, but no parent that is not a node", () => {
	const node = (id: string, parentNarratorId: string | null) => ({
		id,
		title: id,
		status: "idle",
		parentNarratorId,
		canManage: true,
	});
	const graph = toCanvasGraph({
		nodes: [node("a", "gone"), node("b", "a"), node("c", null)],
		peers: [{ id: "p", endpointLo: "b", endpointHi: "c" }],
		truncated: false,
	} as unknown as Parameters<typeof toCanvasGraph>[0]);
	expect(graph.links).toEqual([
		{ id: "a:b", from: "a", to: "b", kind: "parent" },
		{ id: "p", from: "b", to: "c", kind: "peer" },
	]);
	expect(graph.nodes[0]).toMatchObject({ parentId: "gone", team: null, substatus: [] });
});

test("recent tool calls are live and never carry more than a short input", async () => {
	const fixture = sources();
	fixture.watch("narrators.get", { ids: ["a", "hidden"], recentTools: true });
	await new Promise((resolve) => setTimeout(resolve, 0));
	const call = { toolUseId: "1", toolName: "Bash", inputSummary: { command: "ls" } };
	for (const narratorId of ["a", "hidden"])
		fixture.send({
			type: "activity_snapshot",
			narratorId,
			toolCalls: [{ ...call, status: "running", output: "private" }],
		});
	fixture.send({ type: "tool_completed", narratorId: "a", toolUseId: "1", status: "success" });
	fixture.send({
		type: "tool_started",
		narratorId: "a",
		toolUseId: "2",
		toolName: "Write",
		input: { file_path: "/x/a.ts", content: "the whole file" },
	});
	fixture.send({ type: "tool_started", narratorId: "other", toolUseId: "3", toolName: "Read" });
	expect(fixture.items().map(({ recentTools }) => recentTools)).toEqual([
		[
			{ ...call, status: "success" },
			{
				toolUseId: "2",
				toolName: "Write",
				status: "initializing",
				inputSummary: { file_path: "/x/a.ts" },
			},
		],
		[{ toolUseId: "1", toolName: "Bash", status: "running" }],
	]);

	const plain = sources();
	plain.watch("narrators.get", { ids: ["a"] });
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(plain.items()[0]).not.toHaveProperty("recentTools");
});
