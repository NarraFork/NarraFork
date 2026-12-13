/**
 * Where a coordinator's team panels open (`resolveTeamPanelPlacement`), and the default column
 * the dock lays out from them: 「等你处理」 above 「工作 | 动态」, whatever was open before.
 */
import { describe, expect, test } from "bun:test";
import type { SerializedDockview } from "dockview-react";
import { removeTeamPanels, stripIdentityFromLayout } from "./layout-envelope";
import {
	fitTeamAttentionHeight,
	resolveTeamPanelPlacement,
	TEAM_ATTENTION_MAX_SHARE,
	TEAM_ATTENTION_MIN_HEIGHT,
	TEAM_ITEM_MAX_WIDTH,
	TEAM_ITEM_MIN_WIDTH,
	TEAM_ITEM_SPLIT_MIN_SURFACE,
	type TeamPanelPlacementKind,
} from "./tool-placement";

const chat = { id: "ndock-chat", panelType: "chat", groupId: "g-chat" };
const work = { id: "ndock-team-work", panelType: "team-work", groupId: "g-col" };
const activity = { id: "ndock-team-activity", panelType: "team-activity", groupId: "g-col" };
const attention = { id: "ndock-team-attention", panelType: "team-attention", groupId: "g-top" };
const item = { id: "ndock-team-item-w1", panelType: "team-item", groupId: "g-item" };
const terminal = { id: "ndock-terminal", panelType: "terminal", groupId: "g-tools" };

function place(
	kind: TeamPanelPlacementKind,
	panels: (typeof chat)[],
	surface = { surfaceWidth: 1500, surfaceHeight: 900 },
) {
	return resolveTeamPanelPlacement({ kind, panels, ...surface });
}

describe("resolveTeamPanelPlacement", () => {
	test("工作 and 动态 are tabs of one group", () => {
		expect(place("team-activity", [chat, work])).toEqual({
			mode: "within",
			referencePanelId: work.id,
		});
		expect(place("team-work", [chat, activity])).toEqual({
			mode: "within",
			referencePanelId: activity.id,
		});
	});

	test("with only 等你处理 open, the list goes below it with the rest of the height", () => {
		expect(place("team-work", [chat, attention])).toEqual({
			mode: "split",
			referencePanelId: attention.id,
			direction: "below",
			initialHeight: Math.round(900 * (1 - TEAM_ATTENTION_MAX_SHARE)),
		});
	});

	test("等你处理 goes above the list (or the activity, or a work item), at most 40%", () => {
		for (const [panels, reference] of [
			[[chat, work, activity], work.id],
			[[chat, activity], activity.id],
			[[chat, item], item.id],
		] as const)
			expect(place("team-attention", [...panels])).toEqual({
				mode: "split",
				referencePanelId: reference,
				direction: "above",
				initialHeight: Math.round(900 * TEAM_ATTENTION_MAX_SHARE),
			});
	});

	test("no team panel yet: the ordinary tool rule, beside other tools too", () => {
		for (const kind of ["team-work", "team-activity", "team-attention", "team-item"] as const) {
			expect(place(kind, [chat])).toEqual({ mode: "general" });
			expect(place(kind, [chat, terminal])).toEqual({ mode: "general" });
		}
	});

	test("a work item opens its own column between the chat and the list on a wide surface", () => {
		const placement = place("team-item", [chat, work, activity, attention]);
		expect(placement).toEqual({
			mode: "split",
			referencePanelId: chat.id,
			direction: "right",
			initialWidth: Math.round(1500 * 0.32),
		});
		// Clamped: never under 360 nor over 640 px.
		expect(
			place("team-item", [chat, work], { surfaceWidth: 2600, surfaceHeight: 900 }),
		).toMatchObject({ initialWidth: TEAM_ITEM_MAX_WIDTH });
		expect(
			place("team-item", [chat, work], {
				surfaceWidth: TEAM_ITEM_SPLIT_MIN_SURFACE,
				surfaceHeight: 900,
			}),
		).toMatchObject({ initialWidth: Math.max(TEAM_ITEM_MIN_WIDTH, Math.round(1100 * 0.32)) });
	});

	test("a second work item joins the first; a narrow surface takes a tab beside the list", () => {
		expect(place("team-item", [chat, work, item])).toEqual({
			mode: "within",
			referencePanelId: item.id,
		});
		expect(place("team-item", [chat, work], { surfaceWidth: 900, surfaceHeight: 700 })).toEqual({
			mode: "within",
			referencePanelId: work.id,
		});
		// Only 等你处理 open and narrow: never a tab in that short group.
		expect(
			place("team-item", [chat, attention], { surfaceWidth: 900, surfaceHeight: 700 }),
		).toEqual({ mode: "general" });
		// No chat to sit beside (a stale layout): a tab beside the list, however wide.
		expect(place("team-item", [work])).toEqual({ mode: "within", referencePanelId: work.id });
	});

	test("the default column comes out of opening 工作, 动态, 等你处理 in turn", () => {
		const open: (typeof chat)[] = [chat];
		const add = (kind: TeamPanelPlacementKind, id: string) => {
			const placement = place(kind, open);
			const groupId =
				placement.mode === "within"
					? (open.find((panel) => panel.id === placement.referencePanelId)?.groupId ?? "")
					: `${kind}-group`;
			open.push({ id, panelType: kind, groupId });
			return placement;
		};
		expect(add("team-work", work.id)).toEqual({ mode: "general" });
		expect(add("team-activity", activity.id)).toMatchObject({ mode: "within" });
		expect(add("team-attention", attention.id)).toMatchObject({
			mode: "split",
			direction: "above",
			referencePanelId: work.id,
		});
		expect(open.find((panel) => panel.id === activity.id)?.groupId).toBe("team-work-group");
	});
});

describe("fitTeamAttentionHeight", () => {
	test("the content's height, at least the floor, at most 40% of the surface", () => {
		expect(fitTeamAttentionHeight(120, 70, 1000)).toBe(190);
		expect(fitTeamAttentionHeight(900, 70, 1000)).toBe(400);
		expect(fitTeamAttentionHeight(0, 10, 1000)).toBe(TEAM_ATTENTION_MIN_HEIGHT);
		// A tiny surface never pushes it under the floor; an unknown one does not cap it.
		expect(fitTeamAttentionHeight(300, 70, 100)).toBe(TEAM_ATTENTION_MIN_HEIGHT);
		expect(fitTeamAttentionHeight(300, 70, 0)).toBe(370);
	});
});

function group(id: string, views: string[], activeView = views[0]) {
	return { id, views, activeView };
}
function teamLayout(): SerializedDockview {
	return {
		grid: {
			width: 1500,
			height: 900,
			orientation: "HORIZONTAL",
			root: {
				type: "branch",
				data: [
					{ type: "leaf", data: group("g-chat", ["ndock-chat"]) },
					{
						type: "branch",
						data: [
							{ type: "leaf", data: group("g-top", ["ndock-team-attention"]) },
							{
								type: "leaf",
								data: group("g-col", ["ndock-team-work", "ndock-terminal", "ndock-team-activity"]),
							},
						],
					},
					{ type: "leaf", data: group("g-item", ["ndock-team-item-w1"]) },
				],
			},
		},
		panels: {
			"ndock-chat": { id: "ndock-chat", contentComponent: "chat", params: { panelType: "chat" } },
			"ndock-team-attention": {
				id: "ndock-team-attention",
				contentComponent: "team-attention",
				params: { panelType: "team-attention", fitHeight: true },
			},
			"ndock-team-work": {
				id: "ndock-team-work",
				contentComponent: "team-work",
				params: { panelType: "team-work" },
			},
			"ndock-team-activity": {
				id: "ndock-team-activity",
				contentComponent: "team-activity",
				params: { panelType: "team-activity" },
			},
			"ndock-terminal": {
				id: "ndock-terminal",
				contentComponent: "terminal",
				params: { panelType: "terminal" },
			},
			"ndock-team-item-w1": {
				id: "ndock-team-item-w1",
				contentComponent: "team-item",
				title: "Fix CSV export timezone",
				params: { panelType: "team-item", itemId: "w1", revising: true, revisingRequestId: "h1" },
			},
		},
		activeGroup: "g-item",
	} as unknown as SerializedDockview;
}

describe("team panels in a saved layout", () => {
	test("removeTeamPanels keeps every other panel where it was", () => {
		const pruned = removeTeamPanels(teamLayout());
		expect(Object.keys(pruned?.panels ?? {}).sort()).toEqual(["ndock-chat", "ndock-terminal"]);
		const root = pruned?.grid.root as { data: { type: string; data: unknown }[] };
		// The column keeps the terminal; the attention group and the item column are gone.
		expect(JSON.stringify(root)).not.toContain("ndock-team-");
		expect(JSON.stringify(root)).toContain('"views":["ndock-terminal"]');
		expect(pruned?.activeGroup).not.toBe("g-item");
	});

	test("a layout without team panels is returned as is", () => {
		const layout = teamLayout();
		for (const id of Object.keys(layout.panels)) if (id.includes("team")) delete layout.panels[id];
		expect(removeTeamPanels(layout)).toBe(layout);
	});

	test("a work item's 要求修改 request and title are not persisted; its item id is", () => {
		const stripped = stripIdentityFromLayout(teamLayout());
		expect(stripped.panels["ndock-team-item-w1"]?.title).toBeUndefined();
		expect(stripped.panels["ndock-team-item-w1"]?.params).toEqual({
			panelType: "team-item",
			itemId: "w1",
		});
	});
});
