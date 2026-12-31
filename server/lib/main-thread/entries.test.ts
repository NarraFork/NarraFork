import { afterEach, describe, expect, test } from "bun:test";
import {
	describeCurrentMainThreadEntry,
	httpEntryLabel,
	inFlightMainThreadEntries,
	mainThreadEntryComposition,
	mainThreadSegmentsBetween,
	mainThreadStatementsBetween,
	noteMainThreadSqlStatement,
	resetMainThreadEntryTiming,
	runMainThreadEntry,
	setMainThreadEntryTimingEnabled,
	timedTimer,
	type TimerFn,
} from "./entries";

function block(ms: number): void {
	const until = performance.now() + ms;
	while (performance.now() < until) {}
}

const entry = (label: string) =>
	mainThreadEntryComposition().entries.find((row) => row.label === label);

afterEach(() => {
	setMainThreadEntryTimingEnabled(false);
	resetMainThreadEntryTiming();
});

describe("main-thread entry timing", () => {
	test("is a plain call while off: no label work, nothing counted", () => {
		let labelled = false;
		const result = runMainThreadEntry(
			"http",
			() => {
				labelled = true;
				return "GET /x";
			},
			() => 42,
		);
		expect(result).toBe(42);
		expect(labelled).toBe(false);
		expect(mainThreadEntryComposition().entries).toEqual([]);
	});

	test("charges nested callbacks their own time and keeps the outer one's self time", () => {
		setMainThreadEntryTimingEnabled(true);
		const start = performance.now();
		runMainThreadEntry(
			"ws",
			"ws narrator subscribe",
			() => {
				block(20);
				runMainThreadEntry("event", "narrator:ws_broadcast → push", () => block(30));
			},
			{ narratorId: "narr_a" },
		);
		const outer = entry("ws narrator subscribe");
		const inner = entry("narrator:ws_broadcast → push");
		expect(outer?.count).toBe(1);
		expect(outer?.syncMs).toBeGreaterThanOrEqual(19);
		expect(outer?.syncMs).toBeLessThan(29);
		expect(inner?.syncMs).toBeGreaterThanOrEqual(29);

		const segments = mainThreadSegmentsBetween(start, performance.now());
		const nested = segments.find((segment) => segment.kind === "event");
		// The nested callback inherits the narrator and names its parent.
		expect(nested).toMatchObject({
			narratorId: "narr_a",
			parent: "ws narrator subscribe",
			depth: 1,
		});
		expect(segments.find((segment) => segment.kind === "ws")?.depth).toBe(0);
		const narrator = mainThreadEntryComposition().narrators.find((n) => n.narratorId === "narr_a");
		expect(narrator?.count).toBe(2);
	});

	test("an async entry is counted once settled, under the label it was refined to", async () => {
		setMainThreadEntryTimingEnabled(true);
		let release!: () => void;
		const done = runMainThreadEntry(
			"http",
			httpEntryLabel("GET", "/api/narrators/abc12345xyz/messages"),
			async () => {
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				// After an await: SQLite time still lands on this request.
				noteMainThreadSqlStatement(
					"SELECT * FROM narrator_messages WHERE id = 1",
					performance.now(),
					5,
				);
				describeCurrentMainThreadEntry({
					label: "GET /api/narrators/:id/messages",
					narratorId: "narr_b",
				});
			},
		);
		expect(inFlightMainThreadEntries()).toEqual([
			expect.objectContaining({ kind: "http", label: "GET /api/narrators/:id/messages" }),
		]);
		expect(mainThreadEntryComposition().entries).toEqual([]);
		release();
		await done;
		expect(inFlightMainThreadEntries()).toEqual([]);
		expect(entry("GET /api/narrators/:id/messages")).toMatchObject({ count: 1, sqlMs: 5 });
		expect(mainThreadStatementsBetween(0, performance.now() + 1)).toEqual([
			expect.objectContaining({ label: "GET /api/narrators/:id/messages", narratorId: "narr_b" }),
		]);
	});

	test("a throwing callback is still counted and rethrown", () => {
		setMainThreadEntryTimingEnabled(true);
		expect(() =>
			runMainThreadEntry("timer", "timer boom", () => {
				throw new Error("boom");
			}),
		).toThrow("boom");
		expect(entry("timer boom")?.count).toBe(1);
	});

	test("a chain of unnamed timers is one entry, named after what started it", async () => {
		setMainThreadEntryTimingEnabled(true);
		const timeout = timedTimer(setTimeout as unknown as TimerFn);
		await new Promise<void>((resolve) => {
			const step = (left: number) => () => void (left ? timeout(step(left - 1), 0) : resolve());
			runMainThreadEntry("agent", "agent run", step(3));
		});
		expect(entry("timer in agent run")?.count).toBe(3);
		expect(entry("timer in timer in agent run")).toBeUndefined();
	});

	test("timer callbacks run as entries named after the callback or their scheduler", async () => {
		setMainThreadEntryTimingEnabled(true);
		const timeout = timedTimer(setTimeout as unknown as TimerFn);
		const fired = new Promise<void>((resolve) => {
			runMainThreadEntry(
				"agent",
				"agent run",
				() => {
					timeout(function flushTerminalBuffer() {
						block(5);
					}, 0);
					timeout(() => {
						block(5);
						resolve();
					}, 1);
				},
				{ narratorId: "narr_c" },
			);
		});
		await fired;
		expect(entry("timer flushTerminalBuffer")?.syncMs).toBeGreaterThanOrEqual(4);
		expect(entry("timer in agent run")?.count).toBe(1);
		const narrator = mainThreadEntryComposition().narrators.find((n) => n.narratorId === "narr_c");
		expect(narrator?.count).toBe(3);

		// While off, the callback goes to the original timer untouched.
		setMainThreadEntryTimingEnabled(false);
		const seen: unknown[] = [];
		const callback = () => {};
		timedTimer(((cb: unknown) => seen.push(cb)) as TimerFn)(callback, 0);
		expect(seen).toEqual([callback]);
	});

	test("http labels collapse id-like path segments", () => {
		expect(httpEntryLabel("GET", "/api/narrators/AbCdEf123456/tool-calls/x9y8z7w6v5")).toBe(
			"GET /api/narrators/:id/tool-calls/:id",
		);
		expect(httpEntryLabel("POST", "/api/settings")).toBe("POST /api/settings");
	});
});
