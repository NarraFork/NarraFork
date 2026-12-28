import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startEventLoopMonitor } from "../../lib/event-loop-monitor";
import { hotTimerClear } from "../../lib/hot-safe";
import { runMainThreadEntry } from "../../lib/main-thread/entries";
import {
	type MainThreadSampler,
	MainThreadSamplerUnavailable,
} from "../../lib/main-thread/sampler";
import { instrumentConnectionsForObserver, instrumentSqliteConnection } from "../../lib/sql-trace";
import { cpuProfiler } from "../cpu-profiler";
import { MainThreadProfiler } from "../main-thread-profiler";

function serializeHugeSnapshotForTest(ms: number): number {
	const until = performance.now() + ms;
	let x = 0;
	while (performance.now() < until) x += Math.sqrt(x + 1);
	return x;
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `check` passes; stalls are recorded once the sampler's window is closed. */
async function eventually<T>(read: () => T | undefined, timeoutMs = 3_000): Promise<T> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value !== undefined) return value;
		if (performance.now() > deadline) throw new Error("timed out");
		await tick(20);
	}
}

beforeAll(() => {
	startEventLoopMonitor({ intervalMs: 10, warnThresholdMs: 60_000 });
});

afterAll(() => {
	hotTimerClear("narrafork.eventLoopMonitor.timer");
});

describe("main-thread profiler", () => {
	test("names the code, the entry and the narrator that blocked the main thread", async () => {
		const profiler = new MainThreadProfiler();
		await profiler.configure({ enabled: true, stallThresholdMs: 100 });
		try {
			expect(profiler.snapshot().status.state).toBe("running");
			await tick(30);
			runMainThreadEntry("ws", "ws narrator subscribe", () => serializeHugeSnapshotForTest(300), {
				narratorId: "narr_blocker",
			});
			const stall = await eventually(() => profiler.snapshot().stalls[0]);
			expect(stall.durationMs).toBeGreaterThanOrEqual(200);
			expect(stall.segments[0]).toMatchObject({
				kind: "ws",
				label: "ws narrator subscribe",
				narratorId: "narr_blocker",
			});
			expect(stall.segments[0]?.overlapMs).toBeGreaterThanOrEqual(200);
			expect(stall.measuredMs).toBeGreaterThanOrEqual(200);
			const frames = stall.sampled?.topStacks.flatMap((stack) => stack.frames).join("\n");
			expect(frames).toContain("serializeHugeSnapshotForTest");
			expect(stall.sampled?.samples).toBeGreaterThanOrEqual(10);
			expect(stall.hasProfile).toBe(true);
			const profile = profiler.stallProfile(stall.id);
			expect(profile?.samples?.length).toBe(stall.sampled?.samples);

			// While sampling runs, a manual CPU profile is cut from the same stream.
			const manual = await cpuProfiler.capture(100);
			expect(manual.nodes.length).toBeGreaterThan(0);
			expect(profiler.snapshot().status.state).toBe("running");

			const composition = profiler.snapshot().composition;
			expect(composition.functions.map((fn) => fn.name).join("\n")).toContain(
				"serializeHugeSnapshotForTest",
			);
			expect(composition.narrators[0]?.narratorId).toBe("narr_blocker");
		} finally {
			await profiler.configure({ enabled: false });
		}
		expect(profiler.snapshot().status).toEqual({ state: "off" });
		// Off: stalls are no longer recorded.
		const before = profiler.snapshot().stalls.length;
		serializeHugeSnapshotForTest(200);
		await tick(100);
		expect(profiler.snapshot().stalls.length).toBe(before);
	});

	test.each([-1_500, 1_500])(
		"finds a stall's samples after the system clock moved by %d ms",
		async (shiftMs) => {
			// Date.now() and the sampler follow the system clock; timeOrigin keeps the offset of start.
			const origin = Object.getOwnPropertyDescriptor(performance, "timeOrigin");
			Object.defineProperty(performance, "timeOrigin", {
				value: performance.timeOrigin - shiftMs,
				configurable: true,
			});
			const profiler = new MainThreadProfiler();
			try {
				await profiler.configure({ enabled: true, stallThresholdMs: 100 });
				await tick(30);
				const startedAt = Date.now();
				serializeHugeSnapshotForTest(300);
				const stall = await eventually(() => profiler.snapshot().stalls[0]);
				expect(stall.sampled?.samples).toBeGreaterThanOrEqual(10);
				expect(stall.sampled?.topStacks.flatMap((stack) => stack.frames).join("\n")).toContain(
					"serializeHugeSnapshotForTest",
				);
				expect(Math.abs(stall.at - startedAt)).toBeLessThan(200);
			} finally {
				await profiler.configure({ enabled: false });
				if (origin) Object.defineProperty(performance, "timeOrigin", origin);
				else Reflect.deleteProperty(performance, "timeOrigin");
			}
		},
	);

	test("without the sampler, stalls still name measured callbacks and their SQLite", async () => {
		const sampler = {
			running: false,
			start: async () => {
				throw new MainThreadSamplerUnavailable("a debugger owns the inspector");
			},
			stop: async () => {},
			rotate: async () => null,
		} as unknown as MainThreadSampler;
		const profiler = new MainThreadProfiler(sampler);
		instrumentConnectionsForObserver();
		const db = instrumentSqliteConnection(new Database(":memory:"));
		await profiler.configure({ enabled: true, stallThresholdMs: 100 });
		try {
			expect(profiler.snapshot().status).toMatchObject({
				state: "unavailable",
				reason: "a debugger owns the inspector",
			});
			await tick(30);
			runMainThreadEntry(
				"http",
				"GET /api/narrators/:id/activity",
				() => {
					const until = performance.now() + 250;
					while (performance.now() < until) {
						db.query(
							"WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 20000) SELECT count(*) FROM n",
						).get();
					}
				},
				{ narratorId: "narr_sql" },
			);
			const stall = await eventually(() => profiler.snapshot().stalls[0]);
			expect(stall.sampled).toBeNull();
			expect(stall.hasProfile).toBe(false);
			expect(stall.segments[0]).toMatchObject({ kind: "http", narratorId: "narr_sql" });
			expect(stall.statements[0]?.sql).toContain("WITH RECURSIVE n(x)");
			expect(stall.statements[0]?.label).toBe("GET /api/narrators/:id/activity");
			// Many short runs of one statement shape add up to most of the stall.
			expect(stall.statements[0]?.count).toBeGreaterThan(1);
			expect(stall.statements[0]?.overlapMs).toBeGreaterThan(150);
			const entry = profiler
				.snapshot()
				.composition.entries.find((row) => row.label === "GET /api/narrators/:id/activity");
			expect(entry?.sqlMs).toBeGreaterThan(100);
		} finally {
			await profiler.configure({ enabled: false });
			db.close();
		}
	});
});
