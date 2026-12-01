/**
 * Project and team tabs on the client: they live in the sidebar's one list (`work`), lead to
 * their pages (a team: its coordinator's session with the team column), show their own titles, and join the live window under their own key.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { navRowHref } from "../components/nav/recent-tab-keyboard-nav";
import { loadedSidebarPin, resolvePagePin } from "../components/nav/recent-tab-page-pin";
import { activeTabRemoved, isTabActive } from "../components/nav/recent-tabs-logic";
import { recentTabWindowHref } from "../components/window/panel-window";
import { api } from "../lib/api";
import { clearToken, confirmAuthUser, setToken } from "../lib/api/client";
import { getRecentTabsScope } from "../lib/recent-tabs-owner";
import {
	mergeRecentTabRuntime,
	type RecentTab,
	recentTabHref,
	recentTabLiveNarratorId,
	recentTabNavigation,
	selectProjectRuntimeTabs,
	selectRecentTabsLiveWindow,
} from "./recent-tabs-utils";
import {
	applyRecentTabsDelta,
	clearLoadedTabs,
	type RecentTabsInfiniteData,
	recentTabSection,
	recentTabsOperationSections,
	recentTabsSectionQueryKey,
	setRecentTabPinnedFromPage,
} from "./useRecentTabs";

const team: RecentTab = {
	type: "team",
	id: "coord",
	projectId: "proj",
	title: "Docs crew",
	lastVisitedAt: 1,
};
const project: RecentTab = { type: "project", id: "proj", title: "Repo", lastVisitedAt: 1 };
const session: RecentTab = {
	type: "narrator",
	id: "coord",
	title: "Coordinator",
	lastVisitedAt: 1,
};

const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => {
	const storage = new Map<string, string>();
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
	});
	confirmAuthUser(setToken("test-team-token"), "test-team-user");
});
afterEach(() => {
	clearToken();
	if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor);
	else Reflect.deleteProperty(globalThis, "localStorage");
	mock.restore();
});

describe("sections", () => {
	test("project and team tabs are in the sidebar's list, like sessions", () => {
		expect(recentTabSection(project)).toBe("work");
		expect(recentTabSection(team)).toBe("work");
		expect(recentTabSection(session)).toBe("work");
		expect(
			recentTabsOperationSections([
				{ type: "remove", key: "project:proj" },
				{ type: "remove", key: "team:coord" },
			]),
		).toEqual(["work"]);
	});

	test("a delta's project and team upserts land in the loaded work window", () => {
		const qc = new QueryClient();
		const workKey = recentTabsSectionQueryKey(getRecentTabsScope(), "work");
		qc.setQueryData<RecentTabsInfiniteData>(workKey, {
			pages: [{ items: [session], revision: 1, hasMore: false, nextCursor: undefined }],
			pageParams: [undefined],
		});
		applyRecentTabsDelta(qc, {
			baseRevision: 1,
			revision: 2,
			operations: [
				{
					type: "upsert",
					key: "team:coord",
					tab: { ...team, pinned: true },
					beforeKey: "project:proj",
					afterKey: null,
				},
				{
					type: "upsert",
					key: "project:proj",
					tab: { ...project, pinned: true },
					beforeKey: "narrator:coord",
					afterKey: "team:coord",
				},
			],
		});
		const items = qc.getQueryData<RecentTabsInfiniteData>(workKey)?.pages[0]?.items;
		expect(items?.map((tab) => `${tab.type}:${tab.id}`)).toEqual([
			"team:coord",
			"project:proj",
			"narrator:coord",
		]);
	});

	test("clearing inactive sessions keeps project and team tabs", () => {
		const idle: RecentTab = { type: "narrator", id: "idle", title: "x", lastVisitedAt: 1 };
		expect(clearLoadedTabs([team, project, idle], "inactive_narrators")).toEqual([team, project]);
	});
});

describe("links and labels", () => {
	test("each tab leads to its page; a team to its coordinator's session with the team column", () => {
		expect(recentTabHref(team)).toBe("/narrators/coord?team=open&project=proj");
		expect(recentTabHref(project)).toBe("/projects/proj");
		expect(recentTabHref(session)).toBe("/narrators/coord");
		// The project only names the fallback's way back; a team tab without one still opens.
		expect(recentTabHref({ type: "team", id: "coord" })).toBe("/narrators/coord?team=open");
		expect(recentTabHref({ type: "folder", id: "f" })).toBeNull();
	});

	test("a row's href becomes the router's path and search", () => {
		expect(recentTabNavigation("/narrators/coord?team=open&project=proj")).toEqual({
			to: "/narrators/coord",
			search: { team: "open", project: "proj" },
		});
		expect(recentTabNavigation("/projects/proj")).toEqual({ to: "/projects/proj" });
	});

	test("on the coordinator's session one row is active: its session tab, else its team tab", () => {
		const both = [team, session, project];
		expect(isTabActive(session, "/narrators/coord", both)).toBe(true);
		expect(isTabActive(team, "/narrators/coord", both)).toBe(false);
		// Arrived from the team tab with no session tab (`?team=open` records none).
		expect(isTabActive(team, "/narrators/coord", [team, project])).toBe(true);
		expect(isTabActive(team, "/narrators/other", [team])).toBe(false);
		// The retired team page's URL only redirects; nothing is shown there.
		expect(isTabActive(team, "/projects/proj/teams/coord", [team])).toBe(false);
		expect(isTabActive(project, "/projects/proj", both)).toBe(true);
	});

	test("losing the team tab does not leave the coordinator's session; losing the session tab does", () => {
		expect(activeTabRemoved([team, project], [project], "/narrators/coord")).toBe(false);
		expect(activeTabRemoved([team, session], [team], "/narrators/coord")).toBe(false);
		expect(activeTabRemoved([session], [], "/narrators/coord")).toBe(true);
		expect(activeTabRemoved([project], [], "/projects/proj")).toBe(true);
	});

	test("open in a window and keyboard Enter reach the coordinator's session with the team column", () => {
		expect(recentTabWindowHref(team)).toEndWith("/narrators/coord?team=open&project=proj");
		expect(recentTabWindowHref({ type: "team", id: "coord" })).toEndWith(
			"/narrators/coord?team=open",
		);
		const { document } = parseHTML(
			'<div data-recent-tab-list><div data-tab-sort-id="team:coord" data-tab-href="/narrators/coord?team=open&amp;project=proj"></div></div>',
		);
		const list = document.querySelector("[data-recent-tab-list]");
		expect(navRowHref(list, "team:coord")).toBe("/narrators/coord?team=open&project=proj");
		expect(navRowHref(list, "project:proj")).toBe("/projects/proj");
		expect(navRowHref(list, "team:missing")).toBeNull();
	});
});

describe("live window", () => {
	test("a team tab follows its coordinator and sits beside the coordinator's own tab", () => {
		expect(recentTabLiveNarratorId(team)).toBe("coord");
		expect(recentTabLiveNarratorId(project)).toBeNull();
		const live = selectRecentTabsLiveWindow([session, team, project], "/");
		expect(live.map((tab) => `${tab.type}:${tab.id}`)).toEqual(["narrator:coord", "team:coord"]);
	});

	test("project tabs get runtime details apart from the live window, bounded", () => {
		const projects = Array.from(
			{ length: 25 },
			(_, i): RecentTab => ({
				type: "project",
				id: `p${i}`,
				title: `P${i}`,
				lastVisitedAt: 1,
				pinned: i === 24,
			}),
		);
		const picked = selectProjectRuntimeTabs([session, ...projects], "/projects/p23");
		// The current page's project, then pinned ones, then the rest, at most 20.
		expect(picked.map((tab) => tab.id).slice(0, 3)).toEqual(["p23", "p24", "p0"]);
		expect(picked).toHaveLength(20);
		expect(picked.every((tab) => tab.type === "project")).toBe(true);
		expect(selectProjectRuntimeTabs([session, team], "/")).toEqual([]);
	});

	test("persisted deltas keep enriched team and project fields within the same scope", () => {
		expect(
			mergeRecentTabRuntime(
				{ ...team, pinned: true },
				{
					...team,
					teamSession: true,
					teamOnlooker: true,
					pendingApprovalCount: null,
				},
			),
		).toMatchObject({
			projectId: "proj",
			pinned: true,
			teamSession: true,
			teamOnlooker: true,
			pendingApprovalCount: null,
		});
		expect(
			mergeRecentTabRuntime(
				{ ...project, pinned: true },
				{
					...project,
					projectPath: "/repo",
					activeSessionCount: 2,
					teamCount: 1,
				},
			),
		).toMatchObject({ pinned: true, projectPath: "/repo", activeSessionCount: 2, teamCount: 1 });
	});
});

describe("pin from the page", () => {
	test("a loaded row answers for that exact entity; an unloaded one is unknown", () => {
		expect(loadedSidebarPin([{ ...team, pinned: true }], "team", "coord")).toBe(true);
		expect(loadedSidebarPin([team], "team", "coord")).toBe(false);
		// The coordinator's session tab is not the team tab.
		expect(loadedSidebarPin([{ ...session, pinned: true }], "team", "coord")).toBeUndefined();
		expect(loadedSidebarPin(undefined, "project", "proj")).toBeUndefined();
	});

	test("the loaded row wins; otherwise the server's read; otherwise unknown", () => {
		expect(resolvePagePin(false, { present: true, pinned: true })).toEqual({
			pinned: false,
			known: true,
		});
		expect(resolvePagePin(undefined, { present: true, pinned: true })).toEqual({
			pinned: true,
			known: true,
		});
		expect(resolvePagePin(undefined, { present: false, pinned: false })).toEqual({
			pinned: false,
			known: true,
		});
		expect(resolvePagePin(undefined, undefined)).toEqual({ pinned: false, known: false });
	});

	test("a pin the server refuses rejects, so the page can say so", async () => {
		const refused = Object.assign(new Error("refused"), { status: 409 });
		spyOn(api, "upsertRecentTab").mockRejectedValue(refused);
		await expect(
			setRecentTabPinnedFromPage({ type: "team", id: "coord", title: "Docs crew" }, true),
		).rejects.toBe(refused);
	});

	test("pinning is one upsert carrying `pin`; unpinning is the ordinary unpin", async () => {
		const result = { changed: false, baseRevision: 0, revision: 0, operations: [] };
		const upsert = spyOn(api, "upsertRecentTab").mockResolvedValue(result);
		const pin = spyOn(api, "pinRecentTab").mockResolvedValue(result);
		await setRecentTabPinnedFromPage({ type: "team", id: "coord", title: "Docs crew" }, true);
		expect(upsert).toHaveBeenCalledTimes(1);
		expect(upsert.mock.calls[0]?.[0]).toMatchObject({
			type: "team",
			id: "coord",
			title: "Docs crew",
			pin: true,
		});
		await setRecentTabPinnedFromPage({ type: "project", id: "proj", title: "Repo" }, false);
		expect(pin).toHaveBeenCalledWith("project:proj", false);
	});
});
