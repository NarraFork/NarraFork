/**
 * Reconcile a persisted arrangement against authoritative membership.
 *
 * # The inversion this implements
 *
 * The layout blob used to BE the panel set: whatever `fromJSON` restored was what
 * the workspace contained. That made a lost or truncated layout write indistinguishable
 * from "the user closed those panels", and it is why a narrator could be listed under
 * a workspace in the sidebar while no panel rendered in either presentation mode.
 *
 * Here the member list from the server decides WHAT exists and the layout only decides
 * WHERE things sit:
 *
 *   - a layout entry naming a panel that is not a member is dropped;
 *   - a member the layout does not mention is appended (the caller adds it live);
 *   - a dependent panel (tool / subagent / file / knowledge / GenUI, an outline page
 *     a session opened) survives only while its host narrator is still a member.
 *
 * So a damaged layout costs POSITIONS, never a panel. This module is deliberately free
 * of React and dockview imports so that guarantee can be tested directly.
 */

import { type WorkspacePanel, workspacePanelDomId } from "@shared/workspace-panels";
import type { Direction, SerializedDockview } from "dockview-react";
import { isNarratorToolPanelType } from "../dock/dock-panel-types";
import {
	isUnknownPanel,
	pruneDockviewLayout as pruneWorkspaceLayout,
	sanitizeSessionResourceLayout,
} from "../panels/layout-envelope";
import type { PanelSpec } from "./dockview-layout";
import { PANEL_COMPONENT } from "./panel-types";

const workspaceComponents = new Set(Object.values(PANEL_COMPONENT));

/**
 * Identity of a member, used to match it to a layout entry or a live panel.
 *
 * Identity, not dockview panel id: a layout written under an older convention (or by
 * another client version) stores narrator panels under synthetic `dvp_*` ids, and those
 * must still be recognised as that narrator's cell without a data migration.
 */
export function memberIdentity(panel: WorkspacePanel): string {
	if (panel.kind === "narrator" && panel.narratorId) return `narrator:${panel.narratorId}`;
	return `panel:${panel.id}`;
}

/**
 * Identity of a LIVE dockview panel, from its params and its id.
 *
 * Exported because the membership-sync effect must ask the same question this module
 * asks when reconciling: "is this live panel the same thing as this member?". An
 * earlier version of that effect matched on `panelDomId` instead, which broke every
 * restored layout — a narrator panel persisted under a synthetic `dvp_*` id (what
 * seeded and migrated layouts contain) did not equal `narratorId`, so the effect saw
 * every member as missing AND every restored panel as a non-member: it re-added each
 * one into the active group and closed the originals, collapsing a multi-pane layout
 * into a single pane of tabs. Identity has to be computed in exactly one place.
 */
export function livePanelIdentity(
	params: Record<string, unknown> | undefined,
	panelId: string,
): string | null {
	if (!params) return null;
	return layoutEntryIdentity(params, panelId);
}

/**
 * The same identity, derived from a serialized layout entry's params.
 *
 * `plugin` is deliberately NOT here. In the reconcile path plugin params never
 * reach this function (every plugin panel is a dependent or a surface-owned one —
 * `dependentHostNarratorId` always resolves it), and a non-membership kind that
 * did slip through must answer null so it is dropped rather than matched.
 */
function layoutEntryIdentity(params: Record<string, unknown>, panelId: string): string | null {
	const panelType = params.panelType;
	if (panelType === "narrator") {
		const narratorId = params.narratorId;
		return typeof narratorId === "string" && narratorId ? `narrator:${narratorId}` : null;
	}
	if (panelType === "terminal" || panelType === "webview") {
		// A layout written before membership rows existed has no row id to name, so the
		// only handle is the dockview panel id it was stored under.
		return `panel:${stripPanelIdPrefix(panelId)}`;
	}
	// An outline member is added under its row's dom id like the kinds above; an outline
	// resource (with a host) is a dependent and never reaches here in the reconcile path.
	if (panelType === "outline" && typeof params.hostNarratorId !== "string") {
		return `panel:${stripPanelIdPrefix(panelId)}`;
	}
	return null;
}

/** Undo `workspacePanelDomId`'s prefix so a stored id maps back to its row id. */
function stripPanelIdPrefix(panelId: string): string {
	return panelId.startsWith("wsp_") ? panelId.slice("wsp_".length) : panelId;
}

/**
 * The host narrator a dependent panel belongs to, or null if it is not dependent.
 *
 * Dependent panels are pruned with their host rather than kept: a tool panel whose
 * narrator cell is gone has no context to render in, which is the same rule
 * `pruneOrphanedClusters` already applies to the live layout.
 */
function dependentHostNarratorId(params: Record<string, unknown>): string | null {
	const panelType = params.panelType;
	if (panelType === "narrator-tool") {
		const narratorId = params.narratorId;
		return typeof narratorId === "string" ? narratorId : null;
	}
	if (
		panelType === "subagent" ||
		panelType === "file" ||
		panelType === "knowledge" ||
		panelType === "ui-preview" ||
		panelType === "attention" ||
		panelType === "outline"
	) {
		// A session's outline resource lives and dies with its host; a member has no host.
		const hostNarratorId = params.hostNarratorId;
		return typeof hostNarratorId === "string" ? hostNarratorId : null;
	}
	if (panelType === "plugin") {
		// A workspace plugin panel binds to an owning narrator
		// (`binding.kind === "workspace-narrator"`), which makes it a dependent, not a
		// member. A workspace-wide binding has no owner, so it is kept unconditionally:
		// it belongs to the surface itself.
		const binding = params.binding as { kind?: unknown; ownerNarratorId?: unknown } | undefined;
		if (binding?.kind === "workspace-narrator" && typeof binding.ownerNarratorId === "string") {
			return binding.ownerNarratorId;
		}
		return PLUGIN_PANEL_WITHOUT_OWNER;
	}
	return null;
}

/**
 * Sentinel: a dependent panel with no owning narrator, which must never be pruned.
 *
 * Distinct from `null` (= "this is a member, reconcile it") so a workspace-scoped
 * plugin panel is neither treated as stale membership nor tied to a narrator's lifetime.
 */
const PLUGIN_PANEL_WITHOUT_OWNER = "\u0000no-owner";

export interface WorkspacePanelPlan {
	/**
	 * The layout to hand to `fromJSON`, PRUNED of non-member entries, or null when
	 * nothing usable is left. Null means "build the surface from `appended` alone",
	 * which yields a complete surface with a default arrangement — not an empty one.
	 */
	layout: SerializedDockview | null;
	/** Members the layout did not place; the caller adds these via `addPanel`. */
	appended: WorkspacePanel[];
	/** Panel ids dropped from the layout, for diagnostics. */
	droppedPanelIds: string[];
}

/**
 * Build the render plan for a workspace.
 *
 * `layout` may be anything previously persisted (current envelope, an older raw
 * `SerializedDockview`, or corrupt); anything unusable is treated as absent, which
 * degrades to "every member present, default arrangement".
 */
export function reconcileLayoutWithPanels(input: {
	panels: readonly WorkspacePanel[];
	layout: SerializedDockview | null | undefined;
}): WorkspacePanelPlan {
	const members = [...input.panels].sort((a, b) => a.sortOrder - b.sortOrder);
	const byIdentity = new Map(members.map((panel) => [memberIdentity(panel), panel]));
	const memberNarratorIds = new Set(
		members
			.filter((panel) => panel.kind === "narrator" && panel.narratorId)
			.map((panel) => panel.narratorId as string),
	);

	const rawPanels = readLayoutPanels(input.layout);
	if (!input.layout || !rawPanels) {
		return { layout: null, appended: members, droppedPanelIds: [] };
	}
	// Validate session resources before considering membership. Keep the original keys
	// for diagnostics but never hand imported arbitrary params to Dockview.
	const safeLayout = sanitizeSessionResourceLayout(input.layout);
	if (!safeLayout)
		return { layout: null, appended: members, droppedPanelIds: Object.keys(rawPanels) };

	const placedIdentities = new Set<string>();
	const droppedPanelIds: string[] = [];
	let droppedUnknownPanel = false;
	for (const panelId of Object.keys(rawPanels)) {
		const entry = safeLayout.panels[panelId];
		const record = entry?.params;
		// A tool's wrapper can still be registered after its inner panel has retired.
		if (
			!entry ||
			isUnknownPanel(entry, workspaceComponents) ||
			(record?.panelType === "narrator-tool" && !isNarratorToolPanelType(record.toolType))
		) {
			droppedUnknownPanel = true;
			droppedPanelIds.push(panelId);
			continue;
		}
		if (!record || typeof record !== "object") {
			droppedPanelIds.push(panelId);
			continue;
		}

		const hostNarratorId = dependentHostNarratorId(record);
		if (hostNarratorId !== null) {
			// Owned by the surface rather than a narrator → always kept.
			if (hostNarratorId === PLUGIN_PANEL_WITHOUT_OWNER) continue;
			if (!memberNarratorIds.has(hostNarratorId)) droppedPanelIds.push(panelId);
			continue;
		}

		const identity = layoutEntryIdentity(record, panelId);
		if (!identity || !byIdentity.has(identity)) {
			droppedPanelIds.push(panelId);
			continue;
		}
		placedIdentities.add(identity);
	}

	const appended = members.filter((panel) => !placedIdentities.has(memberIdentity(panel)));

	// Every entry was dropped: restoring the husk would produce an empty surface (the
	// exact symptom being fixed), so discard it and place every member instead.
	if (placedIdentities.size === 0) {
		return { layout: null, appended: members, droppedPanelIds };
	}

	// Prune rather than discard. Throwing the whole layout away because ONE stale
	// entry survived would reset an arrangement the user built by hand — a visible
	// regression every time a narrator is removed elsewhere.
	const layout =
		droppedPanelIds.length === 0
			? safeLayout
			: pruneWorkspaceLayout(safeLayout, new Set(droppedPanelIds), {
					allowEmptyGrid: droppedUnknownPanel,
				});
	return {
		layout,
		appended: layout ? appended : members,
		droppedPanelIds,
	};
}

export { pruneDockviewLayout as pruneWorkspaceLayout } from "../panels/layout-envelope";

/**
 * Extract the `panels` map from a persisted layout, or null when unusable.
 *
 * Accepts both the current envelope's inner layout and a bare `SerializedDockview`,
 * because both shapes exist in stored data.
 *
 * A `grid.root` branch is REQUIRED, not merely nice to have: `fromJSON` rejects a
 * layout without it, and that rejection is what clears the surface. Validating it
 * here means a structurally broken blob is classified as "absent" (members get placed
 * with a default arrangement) instead of reaching dockview and blanking the workspace.
 */
function readLayoutPanels(
	layout: SerializedDockview | null | undefined,
): Record<string, unknown> | null {
	if (!layout || typeof layout !== "object") return null;
	const panels = (layout as { panels?: unknown }).panels;
	if (!panels || typeof panels !== "object") return null;
	const record = panels as Record<string, unknown>;
	if (Object.keys(record).length === 0) return null;
	const root = (layout as { grid?: { root?: unknown } }).grid?.root;
	if (!root || typeof root !== "object") return null;
	if ((root as { type?: unknown }).type !== "branch") return null;
	return record;
}

/** The dockview panel id a member should be added under. */
export function panelDomId(panel: WorkspacePanel): string {
	return workspacePanelDomId(panel);
}

// ── Seed materialisation ─────────────────────────────────────────────────────

/**
 * One step of a seed-envelope materialisation, in spec order.
 *
 * `position` is undefined for the first placed panel (it owns the empty surface);
 * later steps carry the spec's `direction` with the reference resolved to the
 * already-placed member's dom id.
 */
export interface SeedPlacementStep {
	member: WorkspacePanel;
	/** Dom id the panel should be added under (`panelDomId(member)`). */
	domId: string;
	position?: { direction: Direction; referenceDomId: string };
}

export interface SeedMaterialisationPlan {
	steps: SeedPlacementStep[];
	/** Members the seed does not mention; the caller places them at default positions. */
	appended: WorkspacePanel[];
}

/**
 * Turn a seed envelope's specs into an ordered placement plan against membership.
 *
 * The seed is written at workspace creation (a sidebar drag) before any DockviewApi
 * exists, and its whole point is the `placement` — which half of the surface each of
 * the two narrators gets. Resolving `relative.referenceId` needs a map from the
 * seed's temporary `dvp_*` ids to the dom ids members are actually added under,
 * which is built as the plan is walked in spec order.
 *
 * Matching is by identity, not position: a narrator spec names its member by
 * `narratorId`. Non-narrator specs and specs naming a non-member are skipped, and
 * every unmatched member lands in `appended` — the "every member is placed"
 * invariant holds exactly as in the dockview restore path.
 */
export function planSeedMaterialisation(
	specs: readonly PanelSpec[],
	members: readonly WorkspacePanel[],
): SeedMaterialisationPlan {
	const sorted = [...members].sort((a, b) => a.sortOrder - b.sortOrder);
	const placed = new Set<string>();
	const domIdBySpecId = new Map<string, string>();
	const steps: SeedPlacementStep[] = [];

	for (const spec of specs) {
		const member = memberForSpec(spec, sorted);
		if (!member) continue;
		const identity = memberIdentity(member);
		if (placed.has(identity)) continue;
		placed.add(identity);

		const domId = panelDomId(member);
		let position: SeedPlacementStep["position"];
		if (spec.placement.kind === "relative") {
			const referenceDomId = domIdBySpecId.get(spec.placement.referenceId);
			// A dangling reference degrades to a default-position append rather than
			// dropping the panel: position data is expendable, membership is not.
			if (referenceDomId) {
				position = { direction: spec.placement.direction, referenceDomId };
			}
		}
		steps.push({ member, domId, position });
		domIdBySpecId.set(spec.id, domId);
	}

	const appended = sorted.filter((member) => !placed.has(memberIdentity(member)));
	return { steps, appended };
}

/**
 * The member a seed spec refers to, or null when the spec cannot be honoured.
 *
 * Only narrator specs are resolvable: the seed's other kinds (if a future creator
 * emits them) have no row id to match against, and inventing one here is exactly
 * what `panelRowId` exists to prevent.
 */
function memberForSpec(spec: PanelSpec, members: readonly WorkspacePanel[]): WorkspacePanel | null {
	const params = spec.params as { panelType?: unknown; narratorId?: unknown } | undefined;
	if (params?.panelType !== "narrator" || typeof params.narratorId !== "string") return null;
	return (
		members.find(
			(member) => member.kind === "narrator" && member.narratorId === params.narratorId,
		) ?? null
	);
}

// ── Stale-layout refresh decision ────────────────────────────────────────────

export type SurfaceRefreshDecision = "rebuild" | "adopt-baseline" | "ignore";

/**
 * Decide what a mounted surface should do when the workspace query delivers a
 * DIFFERENT layout than the one the surface was built from.
 *
 * With `workspace_changed` events pushing cross-device changes into a refetch,
 * this decision runs on every remote edit, not just on stale-cache mounts:
 *
 *   - "ignore": the incoming tree IS the surface's baseline (our own save echoed
 *     back through the cache), or the read is STALE — its revision is not newer
 *     than the baseline's, so it cannot carry anything we have not seen.
 *   - "adopt-baseline": the user has UNSAVED local edits; the surface keeps them
 *     and the pending persist will make the server agree (last-writer-wins). The
 *     baseline still advances so a later identical refetch is "ignore".
 *   - "rebuild": the server layout is strictly newer and nothing local is
 *     unsaved — rebuild the surface from it.
 *
 * The revision guard is what replaced the old sticky "any local edit since
 * mount" flag: a read that started before our own save can deliver an older
 * tree with a higher-looking tree string, and only the revision tells it apart
 * from a genuinely newer remote layout. A null baseline has no revision to
 * compare against, so a real incoming tree always rebuilds there.
 */
export function decideSurfaceRefresh(input: {
	unsaved: boolean;
	builtTree: string | null;
	builtRevision: number;
	incomingTree: string | null | undefined;
	incomingRevision: number;
}): SurfaceRefreshDecision {
	const incoming = input.incomingTree ?? null;
	if (incoming === input.builtTree) return "ignore";
	if (input.builtTree !== null && input.incomingRevision <= input.builtRevision) return "ignore";
	return input.unsaved ? "adopt-baseline" : "rebuild";
}
