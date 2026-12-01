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
	isTeamArrival,
	teamArrivalState,
	teamSessionHref,
	teamSessionLocation,
	teamSessionPath,
	teamSessionSearch,
	teamUpgradeLocation,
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

describe("a team visit", () => {
	test("is `?team=open`, or the entry it was replaced into, for that coordinator only", () => {
		expect(isTeamArrival("coord", { team: "open" }, {})).toBe(true);
		// The request consumed: the entry's state remembers it (a reload, Back to it).
		const state = teamArrivalState({ key: "k", __TSR_index: 2 }, "coord");
		expect(state).toEqual({ key: "k", __TSR_index: 2, teamArrival: "coord" });
		expect(isTeamArrival("coord", {}, state)).toBe(true);
		// A separate navigation to the session starts an entry without it; another session's mark
		// is not this one's.
		expect(isTeamArrival("coord", {}, {})).toBe(false);
		expect(isTeamArrival("coord", undefined, undefined)).toBe(false);
		expect(isTeamArrival("other", {}, state)).toBe(false);
	});

	test("the session page reads it and marks the entry when it drops `?team=open`", () => {
		const route = read("routes/narrators/$narratorId.tsx");
		expect(route).toContain("isTeamArrival(narratorId, search, location.state)");
		// Only while the session is still the team's coordinator: once disbanded, the visit is to
		// the session that stays (and before the session is read nothing is registered at all).
		expect(route).toContain("if (arrivedAtTeam && isTeamCoordinator) return;");
		expect(route).toMatch(
			/if \(\s*!narrator \|\|[\s\S]*?\) return;[\s\S]*?if \(arrivedAtTeam && isTeamCoordinator\) return;/,
		);
		expect(route).toMatch(
			/const dropTeamOpenRequest = useCallback\(\(\) => \{[\s\S]*?state: \(previous\) => teamArrivalState\(previous, narratorId\),[\s\S]*?replace: true,/,
		);
	});
});

describe("after an upgrade to a team", () => {
	test("on the session's own page the entry is replaced; from elsewhere it is a push", () => {
		expect(teamUpgradeLocation("coord", "proj", { pathname: "/narrators/coord" })).toEqual({
			...teamSessionLocation("coord", "proj"),
			replace: true,
		});
		// From another host: the team link as it is, whatever that host's URL carried.
		expect(
			teamUpgradeLocation("coord", "proj", {
				pathname: "/workspaces/w1",
				search: { layout: "a" },
				hash: "x",
			}),
		).toEqual({ ...teamSessionLocation("coord", "proj"), replace: false });
		expect(teamUpgradeLocation("coord", "proj", { pathname: "/narrators/other" }).replace).toBe(
			false,
		);
	});

	test("in place, the URL keeps what it pointed at: its search and its message hash", () => {
		expect(
			teamUpgradeLocation("coord", "proj", {
				pathname: "/narrators/coord",
				search: { find: "export", scrollTo: "m1" },
				hash: "msg-m2",
			}),
		).toEqual({
			to: "/narrators/$narratorId",
			params: { narratorId: "coord" },
			search: { find: "export", scrollTo: "m1", team: "open", project: "proj" },
			hash: "msg-m2",
			replace: true,
		});
		// A stale team parameter is the new team's; no project, none kept.
		expect(
			teamUpgradeLocation("coord", null, {
				pathname: "/narrators/coord",
				search: { find: "x", team: "closed", project: "old" },
				hash: "",
			}),
		).toEqual({
			to: "/narrators/$narratorId",
			params: { narratorId: "coord" },
			search: { find: "x", team: "open" },
			replace: true,
		});
	});

	test("the session's upgrade dialog navigates with it, from the current location", () => {
		const panel = read("components/narrator/NarratorPanel.tsx");
		expect(panel).toMatch(
			/onUpgraded=\{\(team\) => \{[\s\S]*?teamUpgradeLocation\(\s*team\.id,\s*team\.projectId,\s*router\.state\.location,?\s*\)/,
		);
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
