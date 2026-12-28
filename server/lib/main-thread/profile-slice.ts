import type { Profiler } from "node:inspector";
import type { MainThreadFunctionTime, MainThreadStack } from "@shared/main-thread-diagnostics";

/*
 * Pure helpers over a JSC `.cpuprofile` (as `node:inspector`'s `Profiler.stop` returns it in Bun).
 *
 * Bun's sampler only records a sample while JavaScript (or native code it called, such as a
 * `bun:sqlite` statement or `JSON.parse`) is running, never while the thread is idle, so a
 * sample count times the interval is busy main-thread time. Sample times are wall-clock
 * microseconds, as `Date.now()`; `performance.timeOrigin + performance.now()` drifts from that
 * whenever the system clock is adjusted.
 */

type Profile = Profiler.Profile;
type ProfileNode = Profiler.ProfileNode;

export interface ProfileIndex {
	readonly byId: Map<number, ProfileNode>;
	readonly parent: Map<number, number>;
	/** Epoch ms of each sample, parallel to `profile.samples`. */
	readonly times: Float64Array;
}

export function indexProfile(profile: Profile): ProfileIndex {
	const byId = new Map<number, ProfileNode>();
	const parent = new Map<number, number>();
	for (const node of profile.nodes) {
		byId.set(node.id, node);
		for (const child of node.children ?? []) parent.set(child, node.id);
	}
	const samples = profile.samples ?? [];
	const deltas = profile.timeDeltas ?? [];
	const times = new Float64Array(samples.length);
	let at = profile.startTime;
	for (let i = 0; i < samples.length; i++) {
		at += deltas[i] ?? 0;
		times[i] = at / 1000;
	}
	return { byId, parent, times };
}

function shortUrl(url: string): string {
	const path = url.replace(/^file:\/\//, "");
	const source = path.match(/\/((?:server|shared|frontend|scripts)\/.+)$/);
	if (source) return source[1] as string;
	return path.slice(path.lastIndexOf("/") + 1);
}

/** `name (file:line)`, or the bare name for runtime builtins that have no source. */
export function frameLabel(frame: Profiler.ProfileNode["callFrame"]): string {
	const name = frame.functionName || "(anonymous)";
	if (!frame.url || frame.lineNumber < 0) return name;
	return `${name} (${shortUrl(frame.url)}:${frame.lineNumber + 1})`;
}

const ROOT = "(root)";

/**
 * Frames every entry adds (the AsyncLocalStorage hop and the entry wrapper): no information, as
 * long as something else is on the stack.
 */
function isPlumbing(frame: Profiler.ProfileNode["callFrame"]): boolean {
	return frame.url === "node:async_hooks" || frame.functionName === "runMainThreadEntry";
}

/** Frame labels of a node and its ancestors, innermost first, without the root. */
function stackOf(index: ProfileIndex, nodeId: number, cache: Map<number, string[]>): string[] {
	const cached = cache.get(nodeId);
	if (cached) return cached;
	const node = index.byId.get(nodeId);
	if (!node || node.callFrame.functionName === ROOT) {
		cache.set(nodeId, []);
		return [];
	}
	const parentId = index.parent.get(nodeId);
	const parentStack = parentId === undefined ? [] : stackOf(index, parentId, cache);
	const stack = isPlumbing(node.callFrame)
		? parentStack
		: [frameLabel(node.callFrame), ...parentStack];
	cache.set(nodeId, stack);
	return stack;
}

/**
 * What a sample is reported as: its stack without the entry plumbing. A sample taken inside the
 * plumbing itself (a timer callback's wrapper, before the callback starts) has nothing else on its
 * stack; it was busy time all the same, so it keeps those frames instead of going uncounted.
 */
function sampleStack(index: ProfileIndex, nodeId: number, cache: Map<number, string[]>): string[] {
	const stack = stackOf(index, nodeId, cache);
	if (stack.length > 0) return stack;
	const plumbing: string[] = [];
	for (let id: number | undefined = nodeId; id !== undefined; id = index.parent.get(id)) {
		const node = index.byId.get(id);
		if (node && node.callFrame.functionName !== ROOT) plumbing.push(frameLabel(node.callFrame));
	}
	return plumbing;
}

export interface SampleSummary {
	readonly samples: number;
	readonly topStacks: MainThreadStack[];
	readonly topFunctions: MainThreadFunctionTime[];
}

const MAX_STACK_FRAMES = 12;

/** What ran in `[startMs, endMs]` (epoch ms), by stack and by function self time. */
export function summarizeSamples(
	profile: Profile,
	index: ProfileIndex,
	startMs: number,
	endMs: number,
	intervalMs: number,
	limits = { stacks: 5, functions: 10 },
): SampleSummary {
	const cache = new Map<number, string[]>();
	const byStack = new Map<string, { frames: string[]; samples: number }>();
	const byFunction = new Map<string, number>();
	let samples = 0;
	const ids = profile.samples ?? [];
	for (let i = 0; i < ids.length; i++) {
		const at = index.times[i] as number;
		if (at < startMs || at > endMs) continue;
		const stack = sampleStack(index, ids[i] as number, cache);
		if (stack.length === 0) continue;
		samples++;
		const frames = stack.slice(0, MAX_STACK_FRAMES);
		const key = frames.join("\n");
		const entry = byStack.get(key);
		if (entry) entry.samples++;
		else byStack.set(key, { frames, samples: 1 });
		const self = stack[0] as string;
		byFunction.set(self, (byFunction.get(self) ?? 0) + 1);
	}
	return {
		samples,
		topStacks: [...byStack.values()]
			.sort((a, b) => b.samples - a.samples)
			.slice(0, limits.stacks)
			.map((entry) => ({ ...entry, ms: entry.samples * intervalMs })),
		topFunctions: [...byFunction.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, limits.functions)
			.map(([name, count]) => ({ name, samples: count, ms: count * intervalMs })),
	};
}

/** Add every sample's self function and each distinct function on its stack to the counters. */
export function accumulateSamples(
	profile: Profile,
	index: ProfileIndex,
	self: Map<string, number>,
	inclusive: Map<string, number>,
	maxKeys: number,
): number {
	const cache = new Map<number, string[]>();
	const distinct = new Map<number, string[]>();
	let counted = 0;
	for (const id of profile.samples ?? []) {
		const stack = sampleStack(index, id, cache);
		if (stack.length === 0) continue;
		counted++;
		bump(self, stack[0] as string, maxKeys);
		let names = distinct.get(id);
		if (!names) {
			names = [...new Set(stack)];
			distinct.set(id, names);
		}
		for (const name of names) bump(inclusive, name, maxKeys);
	}
	return counted;
}

function bump(map: Map<string, number>, key: string, maxKeys: number): void {
	const value = map.get(key);
	if (value !== undefined) map.set(key, value + 1);
	else if (map.size < maxKeys) map.set(key, 1);
}

/**
 * A copy of `profile` holding only the samples in `[startMs, endMs]` and the nodes they use, so
 * one stall can be downloaded and opened in Chrome DevTools or speedscope on its own.
 */
export function trimProfile(
	profile: Profile,
	index: ProfileIndex,
	startMs: number,
	endMs: number,
): Profile {
	const samples: number[] = [];
	const timeDeltas: number[] = [];
	const keep = new Set<number>();
	// Viewers need the root even when the range holds no samples.
	const root = profile.nodes.find((node) => !index.parent.has(node.id));
	if (root) keep.add(root.id);
	let previous = Math.round(startMs * 1000);
	const ids = profile.samples ?? [];
	for (let i = 0; i < ids.length; i++) {
		const at = index.times[i] as number;
		if (at < startMs || at > endMs) continue;
		const id = ids[i] as number;
		samples.push(id);
		const micros = Math.round(at * 1000);
		timeDeltas.push(micros - previous);
		previous = micros;
		for (let node: number | undefined = id; node !== undefined; node = index.parent.get(node)) {
			if (keep.has(node)) break;
			keep.add(node);
		}
	}
	const nodes = profile.nodes
		.filter((node) => keep.has(node.id))
		.map((node) => ({
			...node,
			children: node.children?.filter((child) => keep.has(child)),
			hitCount: 0,
		}));
	const hits = new Map<number, number>();
	for (const id of samples) hits.set(id, (hits.get(id) ?? 0) + 1);
	for (const node of nodes) node.hitCount = hits.get(node.id) ?? 0;
	return {
		nodes,
		startTime: Math.round(startMs * 1000),
		endTime: Math.round(endMs * 1000),
		samples,
		timeDeltas,
	};
}
