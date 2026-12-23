import { describe, expect, test } from "bun:test";
import {
	type AggregationForMigration,
	migrateAggregationValue,
	rewriteLegacyPin,
} from "./aggregation-migration";

const aggregations = new Map<string, AggregationForMigration>([
	["same", { id: "same", models: ["a:claude-opus-4-6", "b:claude-opus-4.6"] }],
	["mixed", { id: "mixed", models: ["a:claude-opus-4-6", "b:gpt-5.5"] }],
	["outside", { id: "outside", models: ["a:claude-opus-4-6", "relay:private-x"] }],
	["single", { id: "single", models: ["relay:private-x"] }],
	["bad", { id: "bad", models: ["a:claude-opus-4-6", ""] }],
	["empty", { id: "empty", models: [] }],
	["spaced", { id: "spaced", models: ["My Relay:gpt-5", "团队 / api-v2:gpt-5"] }],
]);
const identities: Record<string, string> = {
	"a:claude-opus-4-6": "claude-opus-4-6",
	"b:claude-opus-4.6": "claude-opus-4-6",
	"b:gpt-5.5": "gpt-5.5",
	"My Relay:gpt-5": "gpt-5",
	"团队 / api-v2:gpt-5": "gpt-5",
};
const migrate = (value: string) =>
	migrateAggregationValue(value, aggregations, (member) => ({ strongModelId: identities[member] }));

describe("aggregation migration", () => {
	test("plain and already migrated values are left alone", () => {
		for (const input of ["codex:gpt-5.5", "auto:gpt-5.5", "__default__", "__unavailable__:mixed"]) {
			expect(migrate(input)).toEqual({ kind: "unchanged" });
		}
	});

	test("pins and single-source choices retain the complete binding without a catalog", () => {
		expect(migrate("__agg__:mixed:b:gpt-5.5")).toEqual({ kind: "pinned", value: "b:gpt-5.5" });
		expect(migrate("__agg__:gone:nug:anthropic:claude")).toEqual({
			kind: "pinned",
			value: "nug:anthropic:claude",
		});
		expect(migrate("__agg__:single")).toEqual({ kind: "pinned", value: "relay:private-x" });
		expect(migrate("__agg__:gone:My Relay:gpt-5")).toEqual({
			kind: "pinned",
			value: "My Relay:gpt-5",
		});
	});

	test("only members strongly identified as one model become auto", () => {
		expect(migrate("__agg__:same")).toEqual({ kind: "auto", value: "auto:claude-opus-4-6" });
		expect(migrate("__agg__:spaced")).toEqual({ kind: "auto", value: "auto:gpt-5" });
		for (const [id, reason] of Object.entries({
			mixed: "mixed",
			outside: "unknown",
			gone: "missing",
			empty: "invalid",
			bad: "invalid",
		} as const)) {
			expect(migrate(`__agg__:${id}`)).toEqual({
				kind: "unavailable",
				reason,
				value: `__unavailable__:${id}`,
			});
		}
	});

	test("malformed, recursive and sentinel pins never fall through to a root or provider", () => {
		for (const suffix of [
			"",
			"same:",
			"same:a",
			"same:auto:m",
			"same:p:",
			"same:__agg__:a:m",
			"same:p:__default__",
			":p:m",
		]) {
			expect(migrate(`__agg__:${suffix}`)).toMatchObject({
				kind: "unavailable",
				reason: "invalid",
			});
		}
	});

	test("prefix recovery rewrites the provider but not the id or a channel", () => {
		const map = new Map([
			["old", "next"],
			["__agg__", "__agg__-2"],
		]);
		expect(rewriteLegacyPin("__agg__:id:__agg__:another:m", map)).toBe(
			"__agg__:id:__agg__:another:m",
		);
		expect(rewriteLegacyPin("__agg__:old:old:old:m", map)).toBe("__agg__:old:next:old:m");
		expect(rewriteLegacyPin("__agg__:id:nug:old:m", map)).toBe("__agg__:id:nug:old:m");
	});
});
