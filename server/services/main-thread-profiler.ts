import type { Profiler } from "node:inspector";
import {
	MAIN_THREAD_STALL_THRESHOLD_DEFAULT_MS,
	MAIN_THREAD_STALL_THRESHOLD_MAX_MS,
	MAIN_THREAD_STALL_THRESHOLD_MIN_MS,
	type MainThreadDiagnostics,
	type MainThreadProfilerStatus,
	type MainThreadStall,
	type MainThreadStallStatement,
} from "@shared/main-thread-diagnostics";
import { setEventLoopStallListener } from "../lib/event-loop-monitor";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import {
	inFlightMainThreadEntries,
	installMainThreadTimerTiming,
	mainThreadEntryComposition,
	mainThreadSegmentsBetween,
	mainThreadStatementsBetween,
	noteMainThreadSqlStatement,
	resetMainThreadEntryTiming,
	setMainThreadEntryTimingEnabled,
} from "../lib/main-thread/entries";
import {
	accumulateSamples,
	indexProfile,
	type ProfileIndex,
	summarizeSamples,
	trimProfile,
} from "../lib/main-thread/profile-slice";
import {
	MAIN_THREAD_SAMPLING_INTERVAL_MS,
	MainThreadSampler,
	MainThreadSamplerUnavailable,
} from "../lib/main-thread/sampler";
import { normalizeSql, setSqlStatementObserver, sqlStatementsTimed } from "../lib/sql-trace";
import { cpuProfiler } from "./cpu-profiler";

/*
 * "Who blocked the main thread": the always-on sampler plus entry timing, switched on in
 * Settings > Maintenance & diagnostics (`diagnostics.mainThreadProfiler`, off by default).
 *
 * When the event-loop monitor sees a stall of at least the threshold, the sampler's current window
 * is closed early and the stall gets a record: the stacks the sampler saw during it, the measured
 * callbacks (request, WebSocket message, timer, …) and main-thread SQLite statements that ran in
 * it, and what was still in flight. Over the whole time it also counts where busy main-thread time
 * went, by function and by entry.
 */

export interface MainThreadProfilerSettings {
	enabled?: boolean;
	stallThresholdMs?: number;
}

const MAX_STALLS = 100;
const MAX_STALL_PROFILES = 20;
const MAX_FUNCTION_KEYS = 5_000;
/** The monitor notices a stall up to one tick (50ms) after the work that caused it began. */
const STALL_LEAD_MS = 50;
/** At most one early rotation per this long; later stalls wait for the next window. */
const EARLY_ROTATION_MS = 1_000;
const LOG_THROTTLE_MS = 10_000;
const MAX_SQL_TEXT = 300;

interface Window {
	readonly profile: Profiler.Profile;
	readonly index: ProfileIndex;
	/** `performance.now()` clock, like the stalls. */
	readonly start: number;
	readonly end: number;
	/** Add to a `performance.now()` time to get the wall clock the samples are on. */
	readonly toWallClock: number;
}

/**
 * Wall clock minus `performance.now()`, now. Not `performance.timeOrigin`, which keeps the offset
 * of process start: after the system clock is adjusted, no sample would fall into its stall.
 */
const wallClockOffset = () => Date.now() - performance.now();
const round = (ms: number) => Math.round(ms * 10) / 10;

function clampThreshold(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return MAIN_THREAD_STALL_THRESHOLD_DEFAULT_MS;
	return Math.min(
		MAIN_THREAD_STALL_THRESHOLD_MAX_MS,
		Math.max(MAIN_THREAD_STALL_THRESHOLD_MIN_MS, Math.round(value)),
	);
}

export class MainThreadProfiler {
	private enabled = false;
	private thresholdMs = MAIN_THREAD_STALL_THRESHOLD_DEFAULT_MS;
	private status: MainThreadProfilerStatus = { state: "off" };
	private readonly sampler: MainThreadSampler;
	private windows: Window[] = [];
	private pending: { start: number; end: number }[] = [];
	private stalls: MainThreadStall[] = [];
	private profiles = new Map<string, Profiler.Profile>();
	private selfCounts = new Map<string, number>();
	private inclusiveCounts = new Map<string, number>();
	private sampledCount = 0;
	private since = Date.now();
	private nextStallId = 1;
	private lastEarlyRotation = Number.NEGATIVE_INFINITY;
	private lastLogAt = 0;
	private suppressedLogs = 0;
	private retryTimer?: ReturnType<typeof setTimeout>;
	/** Serialises configure() so quick toggles end in the last requested state. */
	private configuring: Promise<void> = Promise.resolve();

	constructor(sampler?: MainThreadSampler) {
		this.sampler =
			sampler ?? new MainThreadSampler((profile, closedAt) => this.onWindow(profile, closedAt));
	}

	/** Apply settings; safe to call on every settings change. */
	configure(input: MainThreadProfilerSettings | undefined): Promise<void> {
		const next = this.configuring.then(() => this.apply(input));
		this.configuring = next.catch(() => {});
		return next;
	}

	private async apply(input: MainThreadProfilerSettings | undefined): Promise<void> {
		this.thresholdMs = clampThreshold(input?.stallThresholdMs);
		const want = input?.enabled === true;
		if (want === this.enabled) {
			if (want && this.status.state === "unavailable") await this.startSampler();
			return;
		}
		this.enabled = want;
		if (want) {
			this.reset();
			installMainThreadTimerTiming();
			setMainThreadEntryTimingEnabled(true);
			setSqlStatementObserver(noteMainThreadSqlStatement);
			setEventLoopStallListener((start, end) => this.onStall(start, end));
			await this.startSampler();
			logger.info("Main-thread profiler started", {
				stallThresholdMs: this.thresholdMs,
				sampling: this.status.state,
				sqlTiming: sqlStatementsTimed(),
			});
		} else {
			if (this.retryTimer) clearTimeout(this.retryTimer);
			this.retryTimer = undefined;
			setEventLoopStallListener(null);
			setSqlStatementObserver(null);
			setMainThreadEntryTimingEnabled(false);
			cpuProfiler.setContinuousCapture(undefined);
			await this.sampler.stop();
			this.status = { state: "off" };
			logger.info("Main-thread profiler stopped");
		}
	}

	private async startSampler(): Promise<void> {
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		// A manual capture owns the sampler until it ends; start right after.
		const reason = cpuProfiler.busy ? "a CPU profile is being recorded" : undefined;
		try {
			if (reason) throw new MainThreadSamplerUnavailable(reason);
			await this.sampler.start();
			this.status = { state: "running", since: Date.now() };
			cpuProfiler.setContinuousCapture((durationMs, signal) =>
				this.sampler.capture(durationMs, signal),
			);
		} catch (error) {
			const message = error instanceof MainThreadSamplerUnavailable ? error.message : String(error);
			this.status = { state: "unavailable", reason: message, since: Date.now() };
			// Entry timing keeps running; sampling is retried, since most causes are temporary.
			const retry = () => {
				this.retryTimer = undefined;
				if (this.enabled)
					void this.configure({ enabled: true, stallThresholdMs: this.thresholdMs });
			};
			this.retryTimer = setTimeout(retry, 30_000);
			this.retryTimer.unref?.();
		}
	}

	shutdown(): Promise<void> {
		return this.configure({ enabled: false });
	}

	/** Forget recorded stalls and counters; keeps running. */
	reset(): void {
		this.windows = [];
		this.pending = [];
		this.stalls = [];
		this.profiles.clear();
		this.selfCounts.clear();
		this.inclusiveCounts.clear();
		this.sampledCount = 0;
		this.since = Date.now();
		resetMainThreadEntryTiming();
	}

	/** Event-loop monitor callback, inside its tick: keep it cheap and never throw. */
	private onStall(start: number, end: number): void {
		try {
			if (!this.enabled || end - start < this.thresholdMs) return;
			this.pending.push({ start, end });
			if (!this.sampler.running) {
				this.flushPending();
				return;
			}
			const now = performance.now();
			if (now - this.lastEarlyRotation < EARLY_ROTATION_MS) return;
			this.lastEarlyRotation = now;
			void this.sampler.rotate().catch(() => {});
		} catch (error) {
			logger.debug("Main-thread stall bookkeeping failed", { error: String(error) });
		}
	}

	/** Sampler callback: one closed window. */
	private onWindow(profile: Profiler.Profile, closedAt: number): void {
		if (!this.enabled) return;
		const index = indexProfile(profile);
		this.sampledCount += accumulateSamples(
			profile,
			index,
			this.selfCounts,
			this.inclusiveCounts,
			MAX_FUNCTION_KEYS,
		);
		const toWallClock = wallClockOffset();
		const window: Window = {
			profile,
			index,
			start: profile.startTime / 1000 - toWallClock,
			end: closedAt,
			toWallClock,
		};
		this.windows = [...this.windows.slice(-1), window];
		this.flushPending();
	}

	private flushPending(): void {
		const lastEnd = this.windows.at(-1)?.end ?? 0;
		const keep: { start: number; end: number }[] = [];
		for (const stall of this.pending) {
			// Still inside the window being recorded: wait for it unless nothing samples.
			if (this.sampler.running && stall.end > lastEnd) keep.push(stall);
			else this.record(stall.start, stall.end);
		}
		this.pending = keep;
	}

	private record(start: number, end: number): void {
		const durationMs = end - start;
		// The newest: right after a cut, the lead time still reaches into the window before.
		const window = this.windows.findLast((w) => w.start <= end && w.end >= start - STALL_LEAD_MS);
		const id = `s${(this.nextStallId++).toString(36)}`;
		let sampled: MainThreadStall["sampled"] = null;
		if (window) {
			const sliceStart = start - STALL_LEAD_MS + window.toWallClock;
			const sliceEnd = end + window.toWallClock;
			sampled = summarizeSamples(
				window.profile,
				window.index,
				sliceStart,
				sliceEnd,
				MAIN_THREAD_SAMPLING_INTERVAL_MS,
			);
			this.profiles.set(id, trimProfile(window.profile, window.index, sliceStart, sliceEnd));
			if (this.profiles.size > MAX_STALL_PROFILES) {
				this.profiles.delete(this.profiles.keys().next().value as string);
			}
		}
		const overlap = (s: number, e: number) =>
			Math.max(0, Math.min(end, e) - Math.max(start - STALL_LEAD_MS, s));
		const segments = mainThreadSegmentsBetween(start - STALL_LEAD_MS, end);
		const measuredMs = segments
			.filter((segment) => segment.depth === 0)
			.reduce((sum, segment) => sum + overlap(segment.start, segment.end), 0);
		const stall: MainThreadStall = {
			id,
			at: Math.round(start + wallClockOffset()),
			durationMs: round(durationMs),
			sampled,
			segments: segments
				.map((segment) => {
					const span = segment.end - segment.start;
					const share = span > 0 ? segment.selfMs / span : 1;
					return {
						kind: segment.kind,
						label: segment.label,
						...(segment.narratorId ? { narratorId: segment.narratorId } : {}),
						...(segment.parent ? { parent: segment.parent } : {}),
						overlapMs: round(overlap(segment.start, segment.end) * share),
					};
				})
				.filter((segment) => segment.overlapMs >= 1)
				.sort((a, b) => b.overlapMs - a.overlapMs)
				.slice(0, 10),
			measuredMs: round(Math.min(measuredMs, durationMs + STALL_LEAD_MS)),
			statements: this.statementsDuring(start - STALL_LEAD_MS, end, overlap),
			inFlight: inFlightMainThreadEntries(end).slice(0, 10),
			hasProfile: this.profiles.has(id),
		};
		this.stalls = [stall, ...this.stalls].slice(0, MAX_STALLS);
		this.log(stall);
	}

	/** Statements in the stall grouped by shape and caller: a loop of short queries adds up. */
	private statementsDuring(
		start: number,
		end: number,
		overlap: (s: number, e: number) => number,
	): MainThreadStall["statements"] {
		const groups = new Map<
			string,
			Omit<MainThreadStallStatement, "overlapMs" | "count"> & { overlapMs: number; count: number }
		>();
		for (const statement of mainThreadStatementsBetween(start, end)) {
			const sql = normalizeSql(statement.sql).slice(0, MAX_SQL_TEXT);
			const key = [sql, statement.kind, statement.label, statement.narratorId].join("\u0000");
			const group = groups.get(key) ?? {
				sql,
				overlapMs: 0,
				count: 0,
				...(statement.kind ? { kind: statement.kind } : {}),
				...(statement.label ? { label: statement.label } : {}),
				...(statement.narratorId ? { narratorId: statement.narratorId } : {}),
			};
			group.overlapMs += overlap(statement.start, statement.end);
			group.count++;
			groups.set(key, group);
		}
		return [...groups.values()]
			.filter((group) => group.overlapMs >= 1)
			.sort((a, b) => b.overlapMs - a.overlapMs)
			.slice(0, 5)
			.map((group) => ({ ...group, overlapMs: round(group.overlapMs) }));
	}

	private log(stall: MainThreadStall): void {
		const now = Date.now();
		if (now - this.lastLogAt < LOG_THROTTLE_MS) {
			this.suppressedLogs++;
			return;
		}
		this.lastLogAt = now;
		const topStack = stall.sampled?.topStacks[0];
		const topSegment = stall.segments[0];
		const topStatement = stall.statements[0];
		logger.warn("Main thread blocked", {
			durationMs: stall.durationMs,
			topStack: topStack?.frames.slice(0, 6).join(" < "),
			topStackMs: topStack?.ms,
			sampledMs: stall.sampled ? stall.sampled.samples * MAIN_THREAD_SAMPLING_INTERVAL_MS : null,
			entry: topSegment?.label,
			entryKind: topSegment?.kind,
			narratorId: topSegment?.narratorId ?? topStatement?.narratorId,
			measuredMs: stall.measuredMs,
			sql: topStatement?.sql.slice(0, 120),
			sqlMs: topStatement?.overlapMs,
			sqlCount: topStatement?.count,
			suppressedSinceLastLog: this.suppressedLogs,
		});
		this.suppressedLogs = 0;
	}

	snapshot(): MainThreadDiagnostics {
		const top = (map: Map<string, number>) =>
			[...map.entries()]
				.sort((a, b) => b[1] - a[1])
				.slice(0, 30)
				.map(([name, samples]) => ({
					name,
					samples,
					ms: samples * MAIN_THREAD_SAMPLING_INTERVAL_MS,
				}));
		const entries = mainThreadEntryComposition();
		return {
			generatedAt: Date.now(),
			enabled: this.enabled,
			status: this.status,
			stallThresholdMs: this.thresholdMs,
			samplingIntervalMs: MAIN_THREAD_SAMPLING_INTERVAL_MS,
			sqlTiming: sqlStatementsTimed(),
			stalls: this.stalls,
			composition: {
				since: Math.min(this.since, entries.since),
				sampledMs: this.sampledCount * MAIN_THREAD_SAMPLING_INTERVAL_MS,
				functions: top(this.selfCounts),
				inclusive: top(this.inclusiveCounts),
				entries: entries.entries,
				narrators: entries.narrators,
			},
		};
	}

	/** The trimmed profile of one recent stall, or null when it has aged out. */
	stallProfile(id: string): Profiler.Profile | null {
		return this.profiles.get(id) ?? null;
	}
}

export const mainThreadProfiler = hotSafe(
	"narrafork.main-thread-profiler",
	() => new MainThreadProfiler(),
);
