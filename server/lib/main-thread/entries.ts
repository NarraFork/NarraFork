import { AsyncLocalStorage } from "node:async_hooks";
import type { MainThreadEntryKind } from "@shared/main-thread-diagnostics";

/*
 * Entry timing for the main-thread profiler.
 *
 * Every place where the runtime hands the main thread new work (an HTTP request, a WebSocket
 * message, a timer callback, an event-bus listener, an agent run, a tool call) runs its callback
 * through `runMainThreadEntry`. While timing is on, that measures the callback's synchronous run
 * (until it returns or reaches its first `await`), minus callbacks nested in it, and makes the
 * entry the current one (AsyncLocalStorage) for everything it starts: a timer an agent run
 * schedules, or an SQLite statement a request runs after an await, is charged to that run's
 * narrator.
 *
 * What it cannot see: code that runs in a promise continuation after an `await` is not inside any
 * measured callback (Bun has no hook for continuations). Its SQLite statements are still charged
 * to the entry (`noteMainThreadSqlStatement`); other work there shows only in the sampler's
 * stacks. A stall record says how much of the stall measured callbacks cover.
 *
 * Off by default and close to free while off: each entry point checks one boolean.
 */

interface EntryContext {
	readonly id: number;
	readonly kind: MainThreadEntryKind;
	/** Refined while the entry runs (route pattern, message type); read when reported. */
	label: string;
	narratorId?: string;
	/** Label of the entry that started this one. A label, not the context: chains of timers that
	 *  schedule timers would otherwise keep every ancestor alive. */
	readonly parent?: string;
	readonly startedAt: number;
	syncMs: number;
	sqlMs: number;
	/** Added to the totals; later SQL time goes straight to them. */
	counted: boolean;
}

interface Frame {
	readonly ctx: EntryContext;
	readonly start: number;
	childMs: number;
}

interface KeptSegment {
	readonly ctx: EntryContext;
	readonly start: number;
	readonly end: number;
	readonly selfMs: number;
	readonly depth: number;
}

interface KeptStatement {
	readonly sql: string;
	readonly start: number;
	readonly end: number;
	readonly ctx?: EntryContext;
}

export interface MeasuredSegment {
	readonly kind: MainThreadEntryKind;
	readonly label: string;
	readonly narratorId?: string;
	readonly parent?: string;
	/** `performance.now()` clock. */
	readonly start: number;
	readonly end: number;
	/** Inclusive time minus nested measured callbacks. */
	readonly selfMs: number;
	/** 0 for a callback the runtime called directly, more for callbacks nested in it. */
	readonly depth: number;
}

export interface MeasuredStatement {
	readonly sql: string;
	readonly start: number;
	readonly end: number;
	readonly kind?: MainThreadEntryKind;
	readonly label?: string;
	readonly narratorId?: string;
}

interface Totals {
	count: number;
	syncMs: number;
	maxSyncMs: number;
	sqlMs: number;
}

/** Callbacks shorter than this are only counted, not kept for stall matching. */
const KEEP_MS = 2;
/** Lower for statements: a stall is often many short statements in a loop. */
const KEEP_STATEMENT_MS = 0.5;
const MAX_SEGMENTS = 2_000;
const MAX_STATEMENTS = 4_000;
const MAX_IN_FLIGHT = 5_000;
const MAX_ENTRY_KEYS = 2_000;
const MAX_NARRATOR_KEYS = 2_000;
const MAX_LABEL = 160;

let enabled = false;
let nextId = 1;
const als = new AsyncLocalStorage<EntryContext>();
const frames: Frame[] = [];
const segments: KeptSegment[] = [];
const statements: KeptStatement[] = [];
const inFlight = new Map<number, EntryContext>();
const entryTotals = new Map<string, Totals & { kind: MainThreadEntryKind; label: string }>();
const narratorTotals = new Map<string, Totals>();
let totalsSince = Date.now();

export function setMainThreadEntryTimingEnabled(on: boolean): void {
	enabled = on;
	if (!on) {
		inFlight.clear();
		frames.length = 0;
	}
}

export function isMainThreadEntryTimingEnabled(): boolean {
	return enabled;
}

export function resetMainThreadEntryTiming(): void {
	segments.length = 0;
	statements.length = 0;
	entryTotals.clear();
	narratorTotals.clear();
	totalsSince = Date.now();
}

function clip(label: string): string {
	return label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL - 1)}…` : label;
}

/**
 * Run `fn` as a main-thread entry. While timing is off this is `fn()`, and a `label` function is
 * not called.
 *
 * `narratorId` defaults to the enclosing entry's. A returned promise keeps the entry in flight
 * until it settles; its continuations stay attributed to it.
 */
export function runMainThreadEntry<T>(
	kind: MainThreadEntryKind,
	label: string | (() => string),
	fn: () => T,
	attrs?: { narratorId?: string },
): T {
	if (!enabled) return fn();
	const parent = als.getStore();
	const ctx: EntryContext = {
		id: nextId++,
		kind,
		label: clip(typeof label === "function" ? label() : label),
		narratorId: attrs?.narratorId ?? parent?.narratorId,
		parent: parent?.label,
		startedAt: performance.now(),
		syncMs: 0,
		sqlMs: 0,
		counted: false,
	};
	const frame: Frame = { ctx, start: ctx.startedAt, childMs: 0 };
	frames.push(frame);
	let result: T;
	try {
		result = als.run(ctx, fn);
	} catch (error) {
		closeFrame(frame);
		count(ctx);
		throw error;
	}
	closeFrame(frame);
	if (result instanceof Promise) {
		// Counted once settled, under the label it was refined to.
		if (inFlight.size < MAX_IN_FLIGHT) inFlight.set(ctx.id, ctx);
		const settle = () => {
			inFlight.delete(ctx.id);
			count(ctx);
		};
		result.then(settle, settle);
	} else {
		count(ctx);
	}
	return result;
}

function closeFrame(frame: Frame): void {
	const end = performance.now();
	// Frames close in order. One missing here was dropped by switching timing off mid-call.
	const index = frames.lastIndexOf(frame);
	if (index === -1) return;
	frames.length = index;
	const total = end - frame.start;
	const selfMs = Math.max(0, total - frame.childMs);
	const outer = frames[index - 1];
	if (outer) outer.childMs += total;
	frame.ctx.syncMs += selfMs;
	if (selfMs < KEEP_MS) return;
	segments.push({ ctx: frame.ctx, start: frame.start, end, selfMs, depth: index });
	if (segments.length > MAX_SEGMENTS) segments.splice(0, segments.length - MAX_SEGMENTS);
}

function totalsFor<K>(
	map: Map<K, Totals>,
	key: K,
	limit: number,
	extra: () => object = () => ({}),
): Totals | undefined {
	let totals = map.get(key);
	if (!totals && map.size < limit) {
		totals = { count: 0, syncMs: 0, maxSyncMs: 0, sqlMs: 0, ...extra() };
		map.set(key, totals);
	}
	return totals;
}

function addTotals(ctx: EntryContext, syncMs: number, sqlMs: number, finished: boolean): void {
	const targets = [
		totalsFor(entryTotals, `${ctx.kind}\u0000${ctx.label}`, MAX_ENTRY_KEYS, () => ({
			kind: ctx.kind,
			label: ctx.label,
		})),
		ctx.narratorId ? totalsFor(narratorTotals, ctx.narratorId, MAX_NARRATOR_KEYS) : undefined,
	];
	for (const totals of targets) {
		if (!totals) continue;
		if (finished) {
			totals.count++;
			totals.syncMs += syncMs;
			if (syncMs > totals.maxSyncMs) totals.maxSyncMs = syncMs;
		}
		totals.sqlMs += sqlMs;
	}
}

function count(ctx: EntryContext): void {
	if (ctx.counted || !enabled) return;
	ctx.counted = true;
	addTotals(ctx, ctx.syncMs, ctx.sqlMs, true);
}

/**
 * Refine the current entry once more is known: the matched route pattern, the WebSocket message
 * type, the narrator a message is about. No-op outside an entry or while timing is off.
 */
export function describeCurrentMainThreadEntry(update: {
	label?: string;
	narratorId?: string;
}): void {
	if (!enabled) return;
	const ctx = als.getStore();
	if (!ctx || ctx.counted) return;
	if (update.label) ctx.label = clip(update.label);
	if (update.narratorId) ctx.narratorId = update.narratorId;
}

/**
 * One synchronous SQLite statement finished on the main thread (`lib/sql-trace.ts` observer).
 * Charged to the current entry even when it runs after an await.
 */
export function noteMainThreadSqlStatement(sql: string, start: number, ms: number): void {
	if (!enabled) return;
	const ctx = als.getStore();
	if (ctx) {
		if (ctx.counted) addTotals(ctx, 0, ms, false);
		else ctx.sqlMs += ms;
	}
	if (ms < KEEP_STATEMENT_MS) return;
	statements.push({ sql, start, end: start + ms, ctx });
	if (statements.length > MAX_STATEMENTS) statements.splice(0, statements.length - MAX_STATEMENTS);
}

/** Kept callbacks overlapping `[start, end]` (`performance.now()` clock), oldest first. */
export function mainThreadSegmentsBetween(start: number, end: number): MeasuredSegment[] {
	return segments
		.filter((segment) => segment.end > start && segment.start < end)
		.map(({ ctx, ...segment }) => ({
			...segment,
			kind: ctx.kind,
			label: ctx.label,
			narratorId: ctx.narratorId,
			parent: ctx.parent,
		}));
}

export function mainThreadStatementsBetween(start: number, end: number): MeasuredStatement[] {
	return statements
		.filter((statement) => statement.end > start && statement.start < end)
		.map(({ ctx, ...statement }) => ({
			...statement,
			kind: ctx?.kind,
			label: ctx?.label,
			narratorId: ctx?.narratorId,
		}));
}

/** Entries still waiting on their promise, oldest first. */
export function inFlightMainThreadEntries(now = performance.now()): {
	kind: MainThreadEntryKind;
	label: string;
	narratorId?: string;
	ageMs: number;
}[] {
	return [...inFlight.values()].map((ctx) => ({
		kind: ctx.kind,
		label: ctx.label,
		...(ctx.narratorId ? { narratorId: ctx.narratorId } : {}),
		ageMs: Math.round(now - ctx.startedAt),
	}));
}

const round = (ms: number) => Math.round(ms * 10) / 10;

/** Main-thread time by entry and by narrator since timing started or was reset. */
export function mainThreadEntryComposition(limits = { entries: 50, narrators: 20 }) {
	const total = (t: Totals) => t.syncMs + t.sqlMs;
	return {
		since: totalsSince,
		entries: [...entryTotals.values()]
			.sort((a, b) => total(b) - total(a))
			.slice(0, limits.entries)
			.map((t) => ({
				kind: t.kind,
				label: t.label,
				count: t.count,
				syncMs: round(t.syncMs),
				maxSyncMs: round(t.maxSyncMs),
				sqlMs: round(t.sqlMs),
			})),
		narrators: [...narratorTotals.entries()]
			.sort((a, b) => total(b[1]) - total(a[1]))
			.slice(0, limits.narrators)
			.map(([narratorId, t]) => ({
				narratorId,
				syncMs: round(t.syncMs),
				sqlMs: round(t.sqlMs),
				count: t.count,
			})),
	};
}

/** An HTTP entry's label before routing: method and path with id-like segments collapsed. */
export function httpEntryLabel(method: string, path: string): string {
	return `${method} ${path.replace(/\/(?=[^/]*\d)[A-Za-z0-9_-]{8,}(?=\/|$)/g, "/:id")}`;
}

// ---------------------------------------------------------------------------
// Timers
// ---------------------------------------------------------------------------

export type TimerFn = (callback: unknown, ...rest: unknown[]) => unknown;
const TIMERS_KEY = Symbol.for("narrafork.mainThreadTimerTiming");
type TimerGlobal = typeof globalThis & { [TIMERS_KEY]?: true };

function timerLabel(callback: Function): string {
	if (callback.name) return `timer ${callback.name}`;
	const parent = als.getStore();
	if (!parent) return "timer (anonymous)";
	// A chain of unnamed timers stays one entry, under what started it.
	return parent.label.startsWith("timer in ") ? parent.label : `timer in ${parent.label}`;
}

/** `original` (a timer function) with every callback run as a timer entry while timing is on. */
export function timedTimer(original: TimerFn): TimerFn {
	const wrapped: TimerFn = (callback, ...rest) => {
		if (!enabled || typeof callback !== "function") return original(callback, ...rest);
		const fn = callback as (...args: unknown[]) => unknown;
		const label = timerLabel(fn);
		return original(
			(...args: unknown[]) => runMainThreadEntry("timer", label, () => fn(...args)),
			...rest,
		);
	};
	// Keep `setTimeout[util.promisify.custom]` and friends.
	for (const key of Reflect.ownKeys(original)) {
		if (key === "length" || key === "name" || key === "prototype") continue;
		const descriptor = Object.getOwnPropertyDescriptor(original, key);
		if (descriptor) Object.defineProperty(wrapped, key, descriptor);
	}
	return wrapped;
}

/**
 * Time timer callbacks (`setTimeout`, `setInterval`, `setImmediate`) on this thread.
 *
 * Installed once, the first time the profiler is switched on, and left in place: while timing is
 * off the wrappers hand the callback through unchanged. Code that captured a timer function
 * before this ran, or uses `node:timers`, is not covered.
 */
export function installMainThreadTimerTiming(): void {
	const g = globalThis as TimerGlobal;
	if (g[TIMERS_KEY]) return;
	g[TIMERS_KEY] = true;
	const target = globalThis as unknown as Record<string, TimerFn>;
	for (const name of ["setTimeout", "setInterval", "setImmediate"]) {
		const original = target[name];
		if (typeof original === "function") target[name] = timedTimer(original);
	}
}
