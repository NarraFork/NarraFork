/**
 * Pure placement decision for opening a resource (tool) panel in a focus dock
 * cluster. Extracted from `NarratorDockContext.openToolPanel` so the "first tool
 * splits right at ~1/3, subsequent tools stack as tabs" rule can be unit-tested
 * without a live DockviewApi.
 */

import type { DockviewApi } from "dockview-react";

/** Prefer an existing group away from the browser; otherwise split beside it. */
export function resolveFileBrowserPosition(api: DockviewApi, sourcePanelId?: string) {
	const source = sourcePanelId ? api.getPanel(sourcePanelId) : undefined;
	if (!source) return undefined;
	const candidates = api.panels.filter((panel) => panel.group.id !== source.group.id);
	const target = candidates.find((panel) => panel.params?.panelType === "file") ?? candidates[0];
	return target
		? { referenceGroup: target.group }
		: { referencePanel: source.id, direction: "right" as const };
}

/**
 * Tool panels whose content is a horizontal strip (a timeline): stacked as a tab in
 * the ~1/3-wide right column they would be unreadably narrow, so they open as their
 * own group ABOVE chat instead, where the reader looks first.
 */
export const WIDE_TOOL_PANEL_TYPES: ReadonlySet<string> = new Set(["timeline"]);

/** Initial height of a wide panel split above chat. */
export const WIDE_TOOL_PANEL_HEIGHT = 380;

/** Share of the surface a wide panel may take when the surface is short. */
export const WIDE_TOOL_PANEL_MAX_SHARE = 0.55;

export interface ToolPlacementInputs {
	/** Whether a secondary (tool) group already exists in the surface. */
	hasSecondaryGroup: boolean;
	/** Whether the chat (protagonist) panel is present. */
	hasChatPanel: boolean;
	/** Current surface width in px (0 when unknown). */
	surfaceWidth: number;
}

export type ToolPlacement =
	| { mode: "within-secondary" }
	| { mode: "split-right"; initialWidth: number | undefined }
	| { mode: "split-above"; initialHeight: number | undefined }
	| { mode: "standalone" };

/**
 * Decide where a newly-opened tool panel should go:
 *   - a secondary group already exists → stack as a tab within it;
 *   - otherwise, if chat is present → split a new group to chat's right, sized
 *     to ~1/3 of the surface so main:secondary ≈ 2:1;
 *   - otherwise (no chat, defensive) → add standalone.
 */
export function resolveToolPlacement(
	inputs: ToolPlacementInputs & { wide?: boolean; surfaceHeight?: number },
): ToolPlacement {
	if (inputs.wide && inputs.hasChatPanel) {
		const height = inputs.surfaceHeight ?? 0;
		return {
			mode: "split-above",
			initialHeight:
				height > 0
					? Math.min(WIDE_TOOL_PANEL_HEIGHT, Math.round(height * WIDE_TOOL_PANEL_MAX_SHARE))
					: undefined,
		};
	}
	if (inputs.hasSecondaryGroup) return { mode: "within-secondary" };
	if (inputs.hasChatPanel) {
		return {
			mode: "split-right",
			initialWidth: inputs.surfaceWidth > 0 ? Math.round(inputs.surfaceWidth / 3) : undefined,
		};
	}
	return { mode: "standalone" };
}

/** Smallest height a fitted wide panel shrinks to (keeps the toolbar and one lane). */
export const WIDE_TOOL_PANEL_MIN_HEIGHT = 140;

/**
 * Height a wide panel's group should take to show `contentHeight` of content under a
 * `chromeHeight` header, without passing the surface share used when opening it.
 */
export function fitWidePanelHeight(
	contentHeight: number,
	chromeHeight: number,
	surfaceHeight: number,
): number {
	const wanted = Math.ceil(contentHeight + chromeHeight);
	const cap =
		surfaceHeight > 0
			? Math.round(surfaceHeight * WIDE_TOOL_PANEL_MAX_SHARE)
			: WIDE_TOOL_PANEL_HEIGHT;
	return Math.max(
		WIDE_TOOL_PANEL_MIN_HEIGHT,
		Math.min(wanted, Math.max(cap, WIDE_TOOL_PANEL_MIN_HEIGHT)),
	);
}

// ── Team panels (a coordinator's session) ──

/** Share of the surface 「等你处理」 may take above the work list. */
export const TEAM_ATTENTION_MAX_SHARE = 0.4;
/** Smallest height 「等你处理」 is fitted to (its title line and one short line). */
export const TEAM_ATTENTION_MIN_HEIGHT = 96;
/** Narrowest surface where a work item opens in its own column beside the list. */
export const TEAM_ITEM_SPLIT_MIN_SURFACE = 1100;
/** Width of a work item's own column: about the old drawer's 640 px, never under 360 px. */
export const TEAM_ITEM_MIN_WIDTH = 360;
export const TEAM_ITEM_MAX_WIDTH = 640;

export type TeamPanelPlacementKind = "team-attention" | "team-work" | "team-activity" | "team-item";

export interface TeamPanelPlacementInputs {
	kind: TeamPanelPlacementKind;
	/** The panels of the surface: id, kind and group (live or from a layout). */
	panels: readonly { id: string; panelType: string | undefined; groupId: string }[];
	/** Current surface size in px (0 when unknown). */
	surfaceWidth: number;
	surfaceHeight: number;
}

export type TeamPanelPlacement =
	/** A tab in the group of `referencePanelId`. */
	| { mode: "within"; referencePanelId: string }
	/** A new group beside the group of `referencePanelId`. */
	| {
			mode: "split";
			referencePanelId: string;
			direction: "above" | "below" | "right";
			initialWidth?: number;
			initialHeight?: number;
	  }
	/** No team panel to join: the ordinary tool panel rule (`resolveToolPlacement`). */
	| { mode: "general" };

/**
 * Where a team panel opens, so the default column of a coordinator's session (「等你处理」 on top,
 * 「工作 | 动态」 below as tabs) also comes out of opening the panels one by one, in any order:
 *   - 工作 / 动态: a tab beside the other one; else below 「等你处理」; else a tab beside an open
 *     work item; else the ordinary rule (a column right of the chat, ~1/3 wide).
 *   - 等你处理: above the work list (or the activity, or a work item), at most
 *     {@link TEAM_ATTENTION_MAX_SHARE} of the height (the panel then fits it to its content);
 *     else the ordinary rule.
 *   - 工作项: a tab beside another open work item; else, when the surface is wide enough, its own
 *     column right of the chat, which in the default layout is between the chat and the team
 *     column (as the old drawer: the list stays in view; splitting the narrow team column itself
 *     would leave neither readable); else a tab beside the list or the activity; else the
 *     ordinary rule.
 */
export function resolveTeamPanelPlacement(inputs: TeamPanelPlacementInputs): TeamPanelPlacement {
	const first = (...kinds: TeamPanelPlacementKind[]) => {
		for (const kind of kinds) {
			const panel = inputs.panels.find((candidate) => candidate.panelType === kind);
			if (panel) return panel;
		}
		return undefined;
	};
	const height = inputs.surfaceHeight;
	switch (inputs.kind) {
		case "team-work":
		case "team-activity": {
			const mate = first(inputs.kind === "team-work" ? "team-activity" : "team-work");
			if (mate) return { mode: "within", referencePanelId: mate.id };
			const attention = first("team-attention");
			if (attention)
				return {
					mode: "split",
					referencePanelId: attention.id,
					direction: "below",
					initialHeight:
						height > 0 ? Math.round(height * (1 - TEAM_ATTENTION_MAX_SHARE)) : undefined,
				};
			const item = first("team-item");
			if (item) return { mode: "within", referencePanelId: item.id };
			return { mode: "general" };
		}
		case "team-attention": {
			const below = first("team-work", "team-activity", "team-item");
			if (!below) return { mode: "general" };
			return {
				mode: "split",
				referencePanelId: below.id,
				direction: "above",
				initialHeight: height > 0 ? Math.round(height * TEAM_ATTENTION_MAX_SHARE) : undefined,
			};
		}
		case "team-item": {
			const item = first("team-item");
			if (item) return { mode: "within", referencePanelId: item.id };
			const list = first("team-work", "team-activity");
			const column = list ?? first("team-attention");
			if (!column) return { mode: "general" };
			const chat = inputs.panels.find((panel) => panel.panelType === "chat");
			if (chat && inputs.surfaceWidth >= TEAM_ITEM_SPLIT_MIN_SURFACE)
				return {
					mode: "split",
					referencePanelId: chat.id,
					direction: "right",
					initialWidth: Math.min(
						TEAM_ITEM_MAX_WIDTH,
						Math.max(TEAM_ITEM_MIN_WIDTH, Math.round(inputs.surfaceWidth * 0.32)),
					),
				};
			// Too narrow for another column: a tab (the attention group is too short for one).
			return list ? { mode: "within", referencePanelId: list.id } : { mode: "general" };
		}
	}
}

/**
 * Height 「等你处理」's group is fitted to: its content under the `chromeHeight` header (tab strip
 * and panel header), at least {@link TEAM_ATTENTION_MIN_HEIGHT}, at most
 * {@link TEAM_ATTENTION_MAX_SHARE} of the surface.
 */
export function fitTeamAttentionHeight(
	contentHeight: number,
	chromeHeight: number,
	surfaceHeight: number,
): number {
	const wanted = Math.ceil(contentHeight + chromeHeight);
	const cap =
		surfaceHeight > 0
			? Math.round(surfaceHeight * TEAM_ATTENTION_MAX_SHARE)
			: Number.POSITIVE_INFINITY;
	return Math.max(
		TEAM_ATTENTION_MIN_HEIGHT,
		Math.min(wanted, Math.max(cap, TEAM_ATTENTION_MIN_HEIGHT)),
	);
}
