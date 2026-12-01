import { describe, expect, it } from "bun:test";
import type { DockviewApi, IDockviewPanel } from "dockview-react";
import {
	OUTLINE_PAGE_CLOSE_PROTECTED,
	OUTLINE_PAGE_COMPONENTS,
	OUTLINE_PAGE_MAIN_ID,
} from "../outline-dock/outline-page-layout";
import { closeSurfaceTabs, getTabCloseTargets } from "./tab-close";

function fixture() {
	const closed: string[] = [];
	const panels: IDockviewPanel[] = [];
	for (const entries of [
		[
			["chat", "chat"],
			["a", "terminal"],
			["current", "file"],
			["n1", "narrator"],
			["s1", "subagent"],
		],
		[
			["n2", "narrator"],
			["b", "webview"],
			["s2", "subagent"],
		],
	]) {
		const group = { panels: [] as IDockviewPanel[] };
		for (const [id, component] of entries) {
			const panel = {
				id,
				group,
				api: {
					component,
					close: () => {
						closed.push(id);
						panels.splice(panels.indexOf(panel), 1);
						group.panels.splice(group.panels.indexOf(panel), 1);
					},
				},
			} as unknown as IDockviewPanel;
			group.panels.push(panel);
			panels.push(panel);
		}
	}
	const api = { panels, getPanel: (id: string) => panels.find((p) => p.id === id) } as DockviewApi;
	return { api, closed };
}

const ids = (panels: IDockviewPanel[]) => panels.map((p) => p.id);
describe("surface tab closing", () => {
	it("closes left/right by current group order, excluding current and protected chat", () => {
		const { api } = fixture();
		expect(ids(getTabCloseTargets(api, "current", "left"))).toEqual(["a"]);
		expect(ids(getTabCloseTargets(api, "current", "right"))).toEqual(["n1", "s1"]);
		expect(getTabCloseTargets(api, "chat", "left")).toEqual([]);
		expect(getTabCloseTargets(api, "s1", "right")).toEqual([]);
	});
	it("uses live reordered group order rather than surface panel order", () => {
		const { api } = fixture();
		api.getPanel("current")?.group.panels.reverse();
		expect(ids(getTabCloseTargets(api, "current", "left"))).toEqual(["s1", "n1"]);
	});
	it("close all retains chat and all workspace narrators across groups", () => {
		const { api, closed } = fixture();
		closeSurfaceTabs(api, "current", "all");
		expect(closed).toEqual(["a", "current", "s1", "b", "s2"]);
		expect(ids(api.panels)).toEqual(["chat", "n1", "n2"]);
	});
	it("close auxiliary retains subagents too, even when invoked from protected chat", () => {
		const { api, closed } = fixture();
		closeSurfaceTabs(api, "chat", "auxiliary");
		expect(closed).toEqual(["a", "current", "b"]);
		expect(ids(api.panels)).toEqual(["chat", "n1", "s1", "n2", "s2"]);
	});
	it("protects the components a surface names instead of chat (the Outline page)", () => {
		const closed: string[] = [];
		const group = { panels: [] as IDockviewPanel[] };
		for (const [id, component] of [
			[OUTLINE_PAGE_MAIN_ID, OUTLINE_PAGE_COMPONENTS.main],
			["o1", OUTLINE_PAGE_COMPONENTS.outline],
			["n1", OUTLINE_PAGE_COMPONENTS.narrator],
		]) {
			const panel = {
				id,
				group,
				api: {
					component,
					close: () => {
						closed.push(id);
						group.panels.splice(group.panels.indexOf(panel), 1);
					},
				},
			} as unknown as IDockviewPanel;
			group.panels.push(panel);
		}
		const api = {
			get panels() {
				return group.panels;
			},
			getPanel: (id: string) => group.panels.find((p) => p.id === id),
		} as unknown as DockviewApi;
		// The default protects only a session's chat: the page itself would close.
		expect(ids(getTabCloseTargets(api, "o1", "all"))).toEqual([OUTLINE_PAGE_MAIN_ID, "o1"]);
		expect(ids(getTabCloseTargets(api, "o1", "left"))).toEqual([OUTLINE_PAGE_MAIN_ID]);
		for (const action of ["all", "left", "auxiliary"] as const)
			expect(
				ids(getTabCloseTargets(api, "o1", action, OUTLINE_PAGE_CLOSE_PROTECTED)),
			).not.toContain(OUTLINE_PAGE_MAIN_ID);
		expect(
			getTabCloseTargets(api, OUTLINE_PAGE_MAIN_ID, "all", OUTLINE_PAGE_CLOSE_PROTECTED),
		).toEqual([group.panels[1]]);
		closeSurfaceTabs(api, "o1", "all", OUTLINE_PAGE_CLOSE_PROTECTED);
		expect(closed).toEqual(["o1"]);
		expect(ids(group.panels)).toEqual([OUTLINE_PAGE_MAIN_ID, "n1"]);
	});
	it("ignores a tab that disappeared while its menu was open", () => {
		const { api, closed } = fixture();
		closeSurfaceTabs(api, "missing", "all");
		expect(closed).toEqual([]);
	});
});
