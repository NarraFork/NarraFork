import { expect, test } from "bun:test";
import type { ContextUsageSnapshot } from "@shared/context-usage";
import {
	boundedContextSnapshot,
	parseContextSnapshot,
	validInputCharacters,
} from "../context-usage-snapshot";

const snapshot: ContextUsageSnapshot = {
	requestId: "r1",
	startedAt: "2026-01-01T00:00:00.000Z",
	source: "usage",
	percentage: 50,
	contextWindow: 1_000_000,
	occupiedTokens: 500_000,
	inputCharacters: { totalChars: 1_000_000, systemChars: 20_000, toolsChars: 80_000 },
	composition: null,
};

test("counter validation does not enumerate or copy foreign fields", () => {
	const counts = { totalChars: 100, systemChars: 10, toolsChars: 20 };
	Object.defineProperty(counts, "rawBody", {
		enumerable: true,
		get: () => {
			throw new Error("must not copy input body");
		},
	});
	expect(validInputCharacters(counts)).toEqual({
		totalChars: 100,
		systemChars: 10,
		toolsChars: 20,
	});
});

test("snapshot bounds apply after allowlisting, never after copying a giant foreign body", () => {
	const value = { ...snapshot };
	Object.defineProperty(value, "rawDump", {
		enumerable: true,
		get: () => {
			throw new Error("must not serialize unknown dump");
		},
	});
	expect(boundedContextSnapshot(value)).toEqual(snapshot);
	const counts = { ...snapshot.inputCharacters };
	Object.defineProperty(counts, "rawBody", {
		enumerable: true,
		get: () => {
			throw new Error("must not serialize unknown counter body");
		},
	});
	expect(
		boundedContextSnapshot({
			...snapshot,
			inputCharacters: counts as NonNullable<ContextUsageSnapshot["inputCharacters"]>,
		}),
	).toEqual(snapshot);
});

test("native media survives counter validation and a persisted snapshot without its segments", () => {
	const counts = { totalChars: 100, systemChars: 0, toolsChars: 0, hasMedia: true };
	const inputCharacters = validInputCharacters({
		...counts,
		compositionSegments: [{ category: "user", chars: 100 }],
	});
	expect(inputCharacters?.hasMedia).toBe(true);
	const bounded = boundedContextSnapshot({ ...snapshot, inputCharacters });
	expect(parseContextSnapshot(JSON.stringify(bounded))).toEqual({
		...snapshot,
		inputCharacters: counts,
	});
	expect(
		parseContextSnapshot(
			JSON.stringify({ ...snapshot, inputCharacters: { ...counts, hasMedia: "true" } }),
		)?.inputCharacters,
	).toEqual({ totalChars: 100, systemChars: 0, toolsChars: 0 });
});

test("tool detail is bounded, allowlisted, and optional even if invalid", () => {
	const counts = { totalChars: 10, systemChars: 0, toolsChars: 10 };
	const base = { category: "toolDefinition" as const, chars: 10 };
	const row = { name: "Read", chars: 6, input: "private", toolUseId: "private" };
	const read = (tools: { name: string; chars: number }[]) =>
		validInputCharacters({
			...counts,
			compositionSegments: [{ ...base, tools }],
		})?.compositionSegments;
	expect(read([row])).toEqual([{ ...base, tools: [{ name: "Read", chars: 6 }] }]);
	for (const tools of [
		[row, row],
		[{ ...row, chars: -1 }],
		[{ ...row, name: "raw text" }],
		[{ ...row, name: "a".repeat(65) }],
	]) {
		expect(read(tools)).toEqual([base]);
	}
	const segments = Array.from({ length: 2048 }, () => ({
		category: "toolResult" as const,
		chars: 1,
		tools: [{ name: "a".repeat(64), chars: 1 }],
	}));
	const bounded = validInputCharacters({
		totalChars: 2048,
		systemChars: 0,
		toolsChars: 0,
		compositionSegments: segments,
	});
	expect(bounded?.compositionSegments).toHaveLength(segments.length);
	expect(bounded?.compositionSegments?.[0]?.tools).toEqual(segments[0].tools);
	expect(bounded?.compositionSegments?.at(-1)?.tools).toBeUndefined();
	expect(JSON.stringify(bounded).length).toBeLessThan(224 * 1024);
});

test("transient final classification is numeric, conserved and excluded from snapshots", () => {
	const counts = {
		totalChars: 100,
		systemChars: 10,
		toolsChars: 20,
		compositionSegments: [
			{ category: "system" as const, chars: 10 },
			{ category: "toolDefinition" as const, chars: 20 },
			{ category: "user" as const, chars: 70 },
		],
	};
	expect(validInputCharacters(counts)?.compositionSegments).toEqual(counts.compositionSegments);
	expect(boundedContextSnapshot({ ...snapshot, inputCharacters: counts })?.inputCharacters).toEqual(
		{ totalChars: 100, systemChars: 10, toolsChars: 20 },
	);
	for (const segments of [
		[{ category: "user" as const, chars: 100 }],
		[{ category: "system" as const, chars: 101 }],
		Array.from({ length: 2049 }, () => ({ category: "user" as const, chars: 0 })),
	]) {
		expect(
			validInputCharacters({ ...counts, compositionSegments: segments })?.compositionSegments,
		).toBeNull();
	}
	expect(
		validInputCharacters({ ...counts, compositionSegments: null })?.compositionSegments,
	).toBeNull();
});
