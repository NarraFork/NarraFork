/**
 * Every team notice row has its own heading. A source missing from the adapter's table
 * renders under the generic "System" heading, which is how `team_overlap`, `team_lock` and
 * `team_checkin` shipped: this checks the table, the frontend label hook and both locales.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

/** Team sources written as injection rows. */
const TEAM_SOURCES = [
	"team_status",
	"team_upgrade",
	"team_disband",
	"team_return",
	"team_unblocked",
	"team_merge",
	"team_message",
	"team_overlap",
	"team_lock",
	"team_checkin",
];

/** `source: "team_…"` literals in the team services (tests aside). */
function literalTeamSources(): string[] {
	const dir = join(root, "server/services/teams");
	const found = new Set<string>();
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".ts")) continue;
		for (const m of readFileSync(join(dir, name), "utf8").matchAll(/source: "(team_[a-z_]+)"/g)) {
			found.add(m[1] as string);
		}
	}
	return [...found];
}

describe("team notice headings", () => {
	test("every literal team source is in the checked list", () => {
		const literal = literalTeamSources();
		expect(literal.length).toBeGreaterThan(0);
		for (const source of literal) expect(TEAM_SOURCES).toContain(source);
	});

	test("each source has an adapter label, a hook mapping and both locale strings", () => {
		const adapter = read("shared/pretext-layout/segment-adapter.ts");
		const table = adapter.slice(adapter.indexOf("const INJECTION_SOURCE_LABEL_KEYS"));
		const hook = read("frontend/components/narrator/vlist/useVListLabels.ts");
		const en = JSON.parse(read("frontend/locales/en/narrator.json")).sidecar.sources;
		const zh = JSON.parse(read("frontend/locales/zh-CN/narrator.json")).sidecar.sources;
		for (const source of TEAM_SOURCES) {
			const key = new RegExp(`\\n\\t${source}: "(sidecarSource\\w+)"`).exec(table)?.[1];
			expect(key, source).toBeDefined();
			// The adapter's default (EN) string and the hook's translated one.
			expect(adapter).toContain(`\t${key}: "`);
			expect(hook).toContain(`${key}: t("sidecar.sources.${source}")`);
			expect(typeof en[source], source).toBe("string");
			expect(typeof zh[source], source).toBe("string");
		}
	});
});
