import { describe, expect, it } from "bun:test";
import type { SerializedDockview } from "dockview-react";
import { isUnknownPanel, removeUnknownPanels } from "./layout-envelope";

const components = new Set(["chat", "file"]);

function group(id: string, views: string[], activeView = views[0]) {
	return { id, views, activeView, tabGroups: [{ id: "tabs", panelIds: views }] };
}
function leaf(id: string, views: string[]) {
	return { type: "leaf", data: group(id, views) };
}
function layout(): SerializedDockview {
	return {
		grid: {
			width: 100,
			height: 100,
			orientation: "HORIZONTAL",
			root: {
				type: "branch",
				data: [leaf("old-grid", ["old"]), leaf("main", ["chat", "old"])],
			},
		},
		panels: {
			old: { id: "old", component: "filemod", params: { panelType: "filemod" } },
			chat: { id: "chat", component: "chat", params: { panelType: "chat" } },
			file: { id: "file", component: "file", params: { panelType: "file", filePath: "a.ts" } },
		},
		activeGroup: "old-grid",
		floatingGroups: [
			{ data: group("old-float", ["old"]) },
			{ data: group("float", ["file", "old"], "old") },
		],
		popoutGroups: [
			{ data: group("old-pop", ["old"]) },
			{
				grid: { root: { type: "branch", data: [leaf("pop", ["file", "old"])] } },
				gridReferenceGroup: "old-grid",
			},
		],
		edgeGroups: {
			left: { group: group("old-edge", ["old"]) },
			right: { group: group("edge", ["file", "old"]) },
		},
	} as unknown as SerializedDockview;
}

describe("unknown panel layout compatibility", () => {
	it("checks legacy and current component names but never file paths", () => {
		expect(isUnknownPanel({ component: "retired" }, components)).toBe(true);
		expect(isUnknownPanel({ contentComponent: "retired" }, components)).toBe(true);
		expect(isUnknownPanel({ params: { panelType: "retired" } }, components)).toBe(true);
		expect(isUnknownPanel({ params: { panelType: "file", filePath: "retired" } }, components)).toBe(
			false,
		);
	});

	it("prunes grid, floating, popout and edge references without mutating input", () => {
		const original = layout();
		const pruned = removeUnknownPanels(original, components);
		if (!pruned) throw new Error("Expected surviving layout");
		expect(Object.keys(pruned.panels)).toEqual(["chat", "file"]);
		expect(pruned.grid.root.data as unknown).toEqual([leaf("main", ["chat"])]);
		expect(pruned.floatingGroups as unknown).toEqual([{ data: group("float", ["file"]) }]);
		expect(pruned.popoutGroups as unknown).toEqual([
			{ grid: { root: { type: "branch", data: [leaf("pop", ["file"])] } } },
		]);
		expect(pruned.edgeGroups as unknown).toEqual({ right: { group: group("edge", ["file"]) } });
		expect(pruned.activeGroup).toBe("main");
		expect(original.panels.old).toBeDefined();
		expect(original.activeGroup).toBe("old-grid");
	});

	it("retains floating-only surviving layouts and defaults only when no panel survives", () => {
		const original = layout();
		original.grid.root.data = [leaf("old-grid", ["old"])] as never;
		delete original.panels.chat;
		const pruned = removeUnknownPanels(original, components);
		if (!pruned) throw new Error("Expected surviving layout");
		expect(pruned.grid.root.data as unknown).toEqual([]);
		expect(pruned.activeGroup).toBe("float");
		delete original.panels.file;
		expect(removeUnknownPanels(original, components)).toBeNull();
	});
});
