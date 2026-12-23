import { describe, expect, test } from "bun:test";
import type { RawCatalog } from "@shared/model-catalog/schema/catalog";
import {
	captureModelOptionsArray,
	type ModelOptionInput,
	ModelOptionsCacheMap,
	OPTIONS_BUDGET,
	parseModelOptionsQuery,
} from "./model-options-contract";
import { ModelOptionsIndex } from "./model-options-index";

const catalog: RawCatalog = {
	schemaVersion: 2,
	catalogVersion: "test",
	sourceVersion: "test",
	publishedAt: "2026-01-01",
	models: [{ id: "alpha", name: "Alpha", matches: { aliases: ["alias-alpha"] }, metadata: {} }],
	variants: [],
};
const input = (id: string, provider = "test", label = id): ModelOptionInput => ({
	value: `${provider}:${id}`,
	provider,
	upstreamModelId: id,
	label,
});
function build(rows: ModelOptionInput[], hidden: string[] = []) {
	const index = new ModelOptionsIndex();
	index.begin("r1", catalog, hidden, []);
	for (let offset = 0; offset < rows.length; offset += 32)
		index.append(rows.slice(offset, offset + 32));
	index.publish();
	return index;
}
const query = { q: "", scope: "all" as const, limit: 40 };

describe("bounded model options index", () => {
	test("ten thousand models paginate after search/scope filtering; never full cards", () => {
		const rows = Array.from({ length: 10_000 }, (_, i) =>
			input(`model-${String(i).padStart(5, "0")}`),
		);
		const index = build(rows);
		const first = index.query("r1", { ...query, q: "model-099", limit: 40 });
		expect(first.items).toHaveLength(40);
		expect(first.hasMore).toBe(true);
		expect(first.items.every((row) => row.value.includes("model-099"))).toBe(true);
		const next = index.query("r1", {
			...query,
			q: "model-099",
			cursor: first.nextCursor ?? undefined,
			limit: 100,
		});
		expect(next.items).toHaveLength(60);
		expect(next.hasMore).toBe(false);
		expect(new Set([...first.items, ...next.items].map((row) => row.value)).size).toBe(100);
		expect(Object.keys(first.items[0] ?? {}).sort()).toEqual(["label", "provider", "value"]);
		expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(64 * 1024);
	});
	test("identity index chooses exact over alias, deduplicates each provider, gives only sourceCount", () => {
		const index = build([
			input("alias-alpha", "b"),
			input("alpha", "b"),
			input("alpha", "a"),
			input("alpha", "a"),
		]);
		const page = index.query("r1", { ...query, scope: "auto" });
		expect(page.items).toEqual([
			{ value: "auto:alpha", label: "Alpha", modelId: "alpha", sourceCount: 3 },
		]);
		expect(index.sourceCandidates("r1", "alpha")).toEqual([
			{ value: "b:alpha", provider: "b", modelId: "alpha" },
			{ value: "a:alpha", provider: "a", modelId: "alpha" },
		]);
		const source = index.query("r1", { ...query, sourceModelId: "alpha", limit: 1 }, [
			{ value: "b:alpha", available: false, subscription: true },
			{ value: "a:alpha", available: true, subscription: false },
		]);
		expect(source.items[0]?.value).toBe("a:alpha");
		expect(source.hasMore).toBe(true);
	});
	test("channel-qualified sources on one provider remain distinct automatic candidates", () => {
		const library = { modelId: "stable", name: "Shared", matchedVia: "exact" as const };
		const index = build(
			["kiro", "devin"].map((channel) => ({
				...input(`${channel}:x`, "gateway"),
				library,
			})),
		);
		expect(index.sourceCandidates("r1", "stable").map((source) => source.value)).toEqual([
			"gateway:kiro:x",
			"gateway:devin:x",
		]);
	});
	test("a model-specific order is applied before paging and binds cursors", () => {
		const index = build([input("alpha", "first"), input("alpha", "second")]);
		const q = { ...query, sourceModelId: "alpha", limit: 1 };
		const facts = ["first", "second"].map((provider) => ({
			value: `${provider}:alpha`,
			available: true,
			subscription: false,
		}));
		const page = index.query("r1", q, facts, { mode: "ordered", sources: ["second:alpha"] });
		expect(page.items[0]?.value).toBe("second:alpha");
		expect(() =>
			index.query("r1", { ...q, cursor: page.nextCursor ?? undefined }, facts, {
				mode: "smart",
				factors: [],
			}),
		).toThrow(/cursor expired/);
	});
	test("confirmed automatic bindings on one provider remain independent in the source preview", () => {
		const index = new ModelOptionsIndex();
		const library = { modelId: "local-test", name: "Custom", matchedVia: "exact" as const };
		index.begin("r1", catalog, [], []);
		index.append([
			{ ...input("v1", "a"), library },
			{ ...input("v2", "a"), library },
		]);
		index.publish();
		expect(index.sourceCandidates("r1", "local-test").map((c) => c.value)).toEqual([
			"a:v1",
			"a:v2",
		]);
		expect(index.query("r1", { ...query, scope: "concrete" }).items[0]).not.toHaveProperty(
			"managed",
		);
	});
	test("library identity wins over the catalog, with manual pins separated from auto previews", () => {
		const index = new ModelOptionsIndex();
		const library = { modelId: "stable", name: "Renamed", matchedVia: "exact" as const };
		index.begin("r1", catalog, [], ["nug2"]);
		index.append([
			{ ...input("alpha", "a"), library },
			{ ...input("devin:alpha", "nug2"), library },
			{ ...input("kiro:alpha", "nug2"), library },
			{ ...input("alias-alpha", "b"), library, auto: false },
		]);
		index.publish();
		expect(index.query("r1", { ...query, q: "renamed", scope: "auto" }).items).toEqual([
			{ value: "auto:stable", label: "Renamed", modelId: "stable", sourceCount: 4 },
		]);
		expect(index.sourceCandidates("r1", "alpha")).toEqual([]);
		expect(index.sourceCandidates("r1", "stable")).toEqual([
			{ value: "a:alpha", provider: "a", modelId: "stable" },
		]);
		const q = { ...query, sourceModelId: "stable", limit: 1 };
		const facts = [{ value: "a:alpha", available: true, subscription: false }];
		const first = index.query("r1", q, facts);
		expect(first.items[0]).toMatchObject({ value: "a:alpha", automatic: true });
		const next = index.query(
			"r1",
			{ ...q, limit: 3, cursor: first.nextCursor ?? undefined },
			facts,
		);
		expect(next.items.map((row) => [row.value, row.automatic])).toEqual([
			["nug2:devin:alpha", false],
			["nug2:kiro:alpha", false],
			["b:alias-alpha", false],
		]);
		expect(index.query("r1", { ...q, q: "nug2 kiro" }, facts).items[0]?.value).toBe(
			"nug2:kiro:alpha",
		);
		expect(
			index.query("r1", { ...q, preview: { stickyProvider: "nug2" } }, facts).decision,
		).toEqual({ value: "a:alpha", reason: "only" });
	});
	test("manual-only groups have no auto entry and cannot be confused with retired references", () => {
		const index = build([
			{ ...input("alpha"), auto: false },
			input("old", "__agg__"),
			input("old", "__unavailable__"),
		]);
		expect(index.query("r1", query).items.map((row) => row.value)).toEqual(["test:alpha"]);
		expect(index.sourceCandidates("r1", "alpha")).toEqual([]);
		expect(
			index.query("r1", { ...query, sourceModelId: "alpha", preview: {} }, []).decision,
		).toEqual({ value: null, reason: "unavailable" });
		expect(() => parseModelOptionsQuery({ aggregationId: "group" })).toThrow(
			"Invalid model options query",
		);
	});

	test("hidden and scope filters apply before pagination", () => {
		const index = build([input("alpha"), input("hidden")], ["test:hidden"]);
		expect(index.query("r1", { ...query, scope: "concrete", limit: 1 }).items[0]?.value).toBe(
			"test:alpha",
		);
		expect(index.query("r1", { ...query, q: "hidden" }).items).toEqual([]);
	});
	test("cursor binds generation, search, scope and source", () => {
		const index = build([input("a"), input("b")]);
		const first = index.query("r1", { ...query, limit: 1 });
		for (const changed of [{ q: "b" }, { scope: "auto" as const }, { sourceModelId: "alpha" }])
			expect(() =>
				index.query("r1", { ...query, ...changed, cursor: first.nextCursor ?? undefined }),
			).toThrow("cursor expired");
		index.begin("r2", catalog, [], []);
		index.append([input("c")]);
		index.publish();
		expect(() => index.query("r2", { ...query, cursor: first.nextCursor ?? undefined })).toThrow(
			"cursor expired",
		);
	});
	test("in-progress/discarded next generation does not overwrite current", () => {
		const index = build([input("a")]);
		index.begin("r2", catalog, [], []);
		index.append([input("b")]);
		index.discard();
		expect(index.query("r1", query).items[0]?.value).toBe("test:a");
		expect(() => index.query("r2", query)).toThrow("not ready");
	});
	test("input row/batch bytes/output/source budgets fail, never truncate success", () => {
		const index = new ModelOptionsIndex();
		index.begin("r", catalog, [], []);
		expect(() => index.append(Array.from({ length: 129 }, () => input("a")))).toThrow(
			"exceeds budget",
		);
		index.begin("r", catalog, [], []);
		expect(() => index.append([input("a", "test", "x".repeat(OPTIONS_BUDGET.batchBytes))])).toThrow(
			"exceeds budget",
		);
		const output = build(
			Array.from({ length: 100 }, (_, i) => input(`m${i}`, "test", "x".repeat(1000))),
		);
		expect(() => output.query("r1", { ...query, limit: 100 })).toThrow("page exceeds budget");
		expect(() => build(Array.from({ length: 257 }, (_, i) => input("alpha", `p${i}`)))).toThrow(
			"too many sources",
		);
	});
	test("query limits reject rather than clamp", () => {
		expect(parseModelOptionsQuery({})).toEqual(query);
		for (const invalid of [
			{ q: "x".repeat(101) },
			{ cursor: "x".repeat(2049) },
			{ limit: "101" },
			{ limit: "0" },
			{ scope: "bad" },
			{ sourceModelId: "" },
		])
			expect(() => parseModelOptionsQuery(invalid)).toThrow("Invalid model options query");
	});
	test("capture pins owner array, slices before projection, publication advances generation", () => {
		const map = new ModelOptionsCacheMap<string, string[]>();
		const rows = ["a", "b", "c"];
		map.set("p", rows);
		let projected = 0;
		const capture = captureModelOptionsArray(
			map.get("p"),
			(row) => {
				projected++;
				return input(row);
			},
			map.generation,
		);
		map.set("p", ["new"]);
		expect(capture.readSlice(1, 1).map((row) => row.value)).toEqual(["test:b"]);
		expect(projected).toBe(1);
		expect(map.generation).toBeGreaterThan(capture.generation);
		const revision = map.generation;
		map.set("p", map.get("p") ?? []);
		expect(map.generation).toBeGreaterThan(revision);
		expect(() => capture.readSlice(0, 129)).toThrow("Invalid capture slice");
	});
});
