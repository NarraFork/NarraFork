import { describe, expect, test } from "bun:test";
import {
	averageRunTimings,
	formatTimings,
	mergeShardTimings,
} from "../../scripts/refresh-test-timings";
import { CI_TEST_TIMINGS_MAX_BYTES } from "../../scripts/run-ci-tests";

const shard = (files: Record<string, number>) => ({ version: 1, files });

describe("mergeShardTimings", () => {
	test("merges the four shards into one sorted baseline with whole milliseconds", () => {
		const merged = mergeShardTimings([
			shard({ "server/b.test.ts": 12.6 }),
			shard({ "frontend/a.test.tsx": 3 }),
			shard({ "tests/c.test.ts": 40 }),
			shard({ "server/a.test.ts": 0.4 }),
		]);
		expect(merged).toEqual({
			version: 1,
			files: {
				"frontend/a.test.tsx": 3,
				"server/a.test.ts": 0,
				"server/b.test.ts": 13,
				"tests/c.test.ts": 40,
			},
		});
		expect(Object.keys(merged.files)).toEqual(Object.keys(merged.files).toSorted());
		expect(formatTimings(merged).endsWith("}\n")).toBe(true);
	});

	test("needs every shard, each with files, and no file in two shards", () => {
		const one = shard({ "a.test.ts": 1 });
		expect(() => mergeShardTimings([one, one, one])).toThrow("from 4 shards, got 3");
		expect(() =>
			mergeShardTimings([one, shard({}), shard({ "b.test.ts": 1 }), shard({ "c.test.ts": 1 })]),
		).toThrow("Shard 2 reported no test files");
		expect(() =>
			mergeShardTimings([
				one,
				shard({ "a.test.ts": 2 }),
				shard({ "b.test.ts": 1 }),
				shard({ "c.test.ts": 1 }),
			]),
		).toThrow("a.test.ts appears in more than one shard");
	});

	test("rejects what the CI runner would reject", () => {
		const ok = [shard({ "b.test.ts": 1 }), shard({ "c.test.ts": 1 }), shard({ "d.test.ts": 1 })];
		expect(() => mergeShardTimings([shard({ "../a.test.ts": 1 }), ...ok])).toThrow(
			"Invalid native test timings entry",
		);
		expect(() => mergeShardTimings([{ version: 2, files: {} }, ...ok])).toThrow(
			"Invalid native test timings",
		);
		const huge: Record<string, number> = {};
		const name = "x".repeat(400);
		for (let i = 0; i < 2000; i++) huge[`${name}/${i}.test.ts`] = i;
		expect(() => mergeShardTimings([shard(huge), ...ok])).toThrow(`exceed the size CI accepts`);
		expect(CI_TEST_TIMINGS_MAX_BYTES).toBeGreaterThan(0);
	});
});

describe("averageRunTimings", () => {
	test("averages each file over the runs that ran it", () => {
		const averaged = averageRunTimings([
			{ version: 1, files: { "b.test.ts": 100, "a.test.ts": 10 } },
			{ version: 1, files: { "b.test.ts": 201, "c.test.ts": 7 } },
			{ version: 1, files: { "b.test.ts": 300 } },
		]);
		expect(averaged).toEqual({
			version: 1,
			files: { "a.test.ts": 10, "b.test.ts": 200, "c.test.ts": 7 },
		});
		expect(Object.keys(averaged.files)).toEqual(["a.test.ts", "b.test.ts", "c.test.ts"]);
	});

	test("needs at least one run", () => {
		expect(() => averageRunTimings([])).toThrow("No CI runs to average");
	});
});
