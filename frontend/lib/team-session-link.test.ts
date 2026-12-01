/**
 * Where a team opens: its coordinator's session page with `?team=open` (and the project, for the
 * fallback). Every entry point builds it here, and nothing in the app links to the retired team
 * page any more; its URL only redirects (`routes/projects/$projectId_.teams.$teamId.tsx`).
 *
 * Run: bun test --isolate frontend/lib/team-session-link.test.ts
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
	teamSessionHref,
	teamSessionLocation,
	teamSessionPath,
	teamSessionSearch,
} from "./team-session-link";

const frontend = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(frontend, path), "utf8");

describe("the link to a team", () => {
	test("is the coordinator's session with the team column, the project for the fallback", () => {
		expect(teamSessionLocation("coord", "proj")).toEqual({
			to: "/narrators/$narratorId",
			params: { narratorId: "coord" },
			search: { team: "open", project: "proj" },
		});
		expect(teamSessionSearch(null)).toEqual({ team: "open" });
		expect(teamSessionHref("coord", "proj")).toBe("/narrators/coord?team=open&project=proj");
		expect(teamSessionHref("coord")).toBe("/narrators/coord?team=open");
		expect(teamSessionPath("coord")).toBe("/narrators/coord");
	});
});

describe("the retired team page", () => {
	test("its route only redirects, with replace, and renders nothing", () => {
		const route = read("routes/projects/$projectId_.teams.$teamId.tsx");
		expect(route).toContain("beforeLoad");
		expect(route).toMatch(
			/throw redirect\(\{ \.\.\.teamSessionLocation\(params\.teamId, params\.projectId\), replace: true \}\)/,
		);
		expect(route).not.toContain("component:");
	});

	test("no source navigates or links to it", () => {
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) {
					if (entry.name !== "node_modules") walk(path);
					continue;
				}
				if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.|browser-fixture|\.gen\./.test(entry.name))
					continue;
				const rel = relative(frontend, path);
				if (rel === "routes/projects/$projectId_.teams.$teamId.tsx") continue;
				const source = readFileSync(path, "utf8");
				if (
					source.includes('"/projects/$projectId/teams/$teamId"') ||
					// A hand-built team page path (the API's `/projects/…/teams/…` lives in lib/api).
					(/[`"']\/projects\/\$\{[^}]+\}\/teams\/\$\{/.test(source) && !rel.startsWith("lib/api"))
				)
					offenders.push(rel);
			}
		};
		walk(frontend);
		expect(offenders).toEqual([]);
	});
});
