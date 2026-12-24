import { describe, expect, test } from "bun:test";
import type { Profiler } from "node:inspector";
import {
	accumulateSamples,
	frameLabel,
	indexProfile,
	summarizeSamples,
	trimProfile,
} from "./profile-slice";

const frame = (functionName: string, url = "", lineNumber = -1) => ({
	functionName,
	scriptId: "1",
	url,
	lineNumber,
	columnNumber: 0,
});

// root → handleSubscribe → loadToolCalls → get (native)
//      → flushTerminalBuffer
const profile: Profiler.Profile = {
	nodes: [
		{ id: 1, callFrame: frame("(root)"), children: [2, 5] },
		{
			id: 2,
			callFrame: frame("handleSubscribe", "file:///app/server/websocket/narrator-ws.ts", 9),
			children: [3],
		},
		{
			id: 3,
			callFrame: frame("loadToolCalls", "file:///app/server/services/activity.ts", 41),
			children: [4],
		},
		{ id: 4, callFrame: frame("get") },
		{ id: 5, callFrame: frame("flushTerminalBuffer", "/$bunfs/root/narrafork.js", 0) },
	],
	// Epoch microseconds: one sample every 10 ms from t = 1000 ms.
	startTime: 1_000_000,
	endTime: 1_100_000,
	samples: [4, 4, 4, 3, 5, 5, 4, 4, 2, 4],
	timeDeltas: [0, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000],
};

describe("profile slices", () => {
	test("frames name their source file, relative to the repository when possible", () => {
		expect(frameLabel(profile.nodes[1]?.callFrame as never)).toBe(
			"handleSubscribe (server/websocket/narrator-ws.ts:10)",
		);
		expect(frameLabel(profile.nodes[3]?.callFrame as never)).toBe("get");
		expect(frameLabel(profile.nodes[4]?.callFrame as never)).toBe(
			"flushTerminalBuffer (narrafork.js:1)",
		);
	});

	test("summarises only the samples inside the range, innermost frame first", () => {
		const index = indexProfile(profile);
		// 1000..1030 ms: the first four samples.
		const summary = summarizeSamples(profile, index, 1000, 1030, 10);
		expect(summary.samples).toBe(4);
		expect(summary.topStacks[0]).toEqual({
			frames: [
				"get",
				"loadToolCalls (server/services/activity.ts:42)",
				"handleSubscribe (server/websocket/narrator-ws.ts:10)",
			],
			samples: 3,
			ms: 30,
		});
		expect(summary.topFunctions.map((fn) => [fn.name, fn.samples])).toEqual([
			["get", 3],
			["loadToolCalls (server/services/activity.ts:42)", 1],
		]);
	});

	test("counts self and inclusive time per function", () => {
		const self = new Map<string, number>();
		const inclusive = new Map<string, number>();
		expect(accumulateSamples(profile, indexProfile(profile), self, inclusive, 100)).toBe(10);
		expect(self.get("get")).toBe(6);
		expect(inclusive.get("handleSubscribe (server/websocket/narrator-ws.ts:10)")).toBe(8);
		expect(inclusive.get("flushTerminalBuffer (narrafork.js:1)")).toBe(2);
	});

	test("a sample inside the entry wrapper itself still counts as busy time", () => {
		// A timer callback: root → runMainThreadEntry → run → (the callback, or not there yet).
		const timer: Profiler.Profile = {
			nodes: [
				{ id: 1, callFrame: frame("(root)"), children: [2] },
				{
					id: 2,
					callFrame: frame(
						"runMainThreadEntry",
						"file:///app/server/lib/main-thread/entries.ts",
						142,
					),
					children: [3],
				},
				{ id: 3, callFrame: frame("run", "node:async_hooks", 137), children: [4] },
				{ id: 4, callFrame: frame("flush", "file:///app/server/services/activity.ts", 0) },
			],
			startTime: 1_000_000,
			endTime: 1_020_000,
			samples: [3, 4, 4],
			timeDeltas: [0, 10_000, 10_000],
		};
		const index = indexProfile(timer);
		const summary = summarizeSamples(timer, index, 1000, 1020, 10);
		expect(summary.samples).toBe(3);
		expect(trimProfile(timer, index, 1000, 1020).samples?.length).toBe(summary.samples);
		expect(summary.topStacks).toEqual([
			{ frames: ["flush (server/services/activity.ts:1)"], samples: 2, ms: 20 },
			{
				frames: [
					"run (node:async_hooks:138)",
					"runMainThreadEntry (server/lib/main-thread/entries.ts:143)",
				],
				samples: 1,
				ms: 10,
			},
		]);
		const self = new Map<string, number>();
		expect(accumulateSamples(timer, index, self, new Map(), 100)).toBe(3);
		expect(self.get("run (node:async_hooks:138)")).toBe(1);
	});

	test("a trimmed profile keeps the range's samples, their ancestors and the root", () => {
		const index = indexProfile(profile);
		const trimmed = trimProfile(profile, index, 1040, 1050);
		expect(trimmed.samples).toEqual([5, 5]);
		expect(trimmed.timeDeltas).toEqual([0, 10_000]);
		expect(trimmed.startTime).toBe(1_040_000);
		expect(trimmed.nodes.map((node) => node.id)).toEqual([1, 5]);
		expect(trimmed.nodes[0]?.children).toEqual([5]);
		expect(trimmed.nodes[1]?.hitCount).toBe(2);
		expect(trimProfile(profile, index, 5000, 6000).nodes.map((node) => node.id)).toEqual([1]);
	});
});
