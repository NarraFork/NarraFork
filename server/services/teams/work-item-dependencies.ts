/**
 * Dependencies between the work items of one team (D, Q2): a light reminder, never a gate. An
 * item lists the items of its team whose merge it waits for; it may start at any time.
 *
 * - The coordinator sets an item's whole set at once (`Team` `dependsOn` on `work.create` and
 *   `work.update`), only while the item is queued: at most {@link TEAM_WORK_DEPENDENCIES_MAX},
 *   every target an item of the same team (any state, any base), never the item itself, never a
 *   cycle. Recorded as `work.dependencies_changed`.
 * - A dependency is pending until it finishes (`dependencyPending`): a merged one is done, and a
 *   cancelled one never merges, so nothing waits for it. `work.list`'s `blockedBy` lists the
 *   pending ones, for information only.
 * - When an item merges (`markMerged`, the only writer of `merged`), each dependent that is not
 *   finished and no longer waits for anything is a candidate (same transaction); after it, each
 *   gets one `work.unblocked` event (not again until its dependencies change), and the
 *   coordinator gets one note for the merge listing them, the ones not started yet apart from the
 *   ones already in progress (woken when idle). Nothing starts automatically:
 *   nothing in a team does.
 *
 * Every statement is a primary-key or index range with a LIMIT: `(item_id, depends_on_item_id)`
 * and `(depends_on_item_id, item_id)`. Portable SQL only (no JSON functions). SQLite only, like
 * the rest of the team surface.
 */

import {
	dependencyPending,
	TEAM_UNBLOCKED_NOTE_SOURCE,
	TEAM_WORK_DEPENDENCIES_MAX,
	TEAM_WORK_DEPENDENTS_LIMIT,
	TEAM_WORK_ITEM_FINISHED_STATES,
	type TeamWorkDependencyRef,
} from "@shared/project-teams";
import { and, asc, desc, eq, inArray, notInArray } from "drizzle-orm";
import { db } from "../../db";
import {
	projectTeams,
	teamWorkEvents,
	teamWorkItemDependencies,
	teamWorkItems,
} from "../../db/schema";
import { AppError, ValidationError } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { baseBranchOf, itemMergeRef } from "./team-work-start";
import type { StackedItem } from "./work-item-base";
import { recordWorkEvent, type WorkActor } from "./work-items";

type Executor = Pick<typeof db, "select" | "insert" | "delete">;

/** Most items the cycle check walks before it refuses the set as too large to check. */
export const DEPENDENCY_WALK_MAX = 500;
/** Most dependents of one merged item looked at for a reminder. */
const UNBLOCK_SCAN_MAX = 200;

// ── Reading ─────────────────────────────────────────────────────────────────

/**
 * The dependencies of each listed item (one query, at most {@link TEAM_WORK_DEPENDENCIES_MAX}
 * per item), oldest dependency target first. Items without any are absent from the map.
 */
export function readDependencies(
	itemIds: readonly string[],
	executor: Pick<typeof db, "select"> = db,
): Map<string, TeamWorkDependencyRef[]> {
	const byItem = new Map<string, TeamWorkDependencyRef[]>();
	const ids = [...new Set(itemIds)];
	if (ids.length === 0) return byItem;
	const rows = executor
		.select({
			itemId: teamWorkItemDependencies.itemId,
			id: teamWorkItems.id,
			title: teamWorkItems.title,
			state: teamWorkItems.state,
		})
		.from(teamWorkItemDependencies)
		.innerJoin(teamWorkItems, eq(teamWorkItems.id, teamWorkItemDependencies.dependsOnItemId))
		.where(inArray(teamWorkItemDependencies.itemId, ids))
		.orderBy(
			asc(teamWorkItemDependencies.itemId),
			asc(teamWorkItems.createdAt),
			asc(teamWorkItems.id),
		)
		.limit(ids.length * TEAM_WORK_DEPENDENCIES_MAX)
		.all();
	for (const { itemId, ...ref } of rows) {
		const list = byItem.get(itemId) ?? [];
		list.push(ref);
		byItem.set(itemId, list);
	}
	return byItem;
}

/** The items of a team that depend on `itemId`, oldest first, at most `limit` (+ `more`). */
export function readDependents(
	teamId: string,
	itemId: string,
	limit = TEAM_WORK_DEPENDENTS_LIMIT,
): { items: TeamWorkDependencyRef[]; more: boolean } {
	const rows = db
		.select({ id: teamWorkItems.id, title: teamWorkItems.title, state: teamWorkItems.state })
		.from(teamWorkItemDependencies)
		.innerJoin(teamWorkItems, eq(teamWorkItems.id, teamWorkItemDependencies.itemId))
		.where(
			and(
				eq(teamWorkItemDependencies.dependsOnItemId, itemId),
				eq(teamWorkItemDependencies.teamId, teamId),
			),
		)
		.orderBy(asc(teamWorkItems.createdAt), asc(teamWorkItems.id))
		.limit(limit + 1)
		.all();
	return { items: rows.slice(0, limit), more: rows.length > limit };
}

// ── Setting ─────────────────────────────────────────────────────────────────

/** Trimmed, de-duplicated ids in the order given; refuses more than the cap. */
export function normalizeDependencyIds(ids: readonly string[]): string[] {
	const out = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
	if (out.length > TEAM_WORK_DEPENDENCIES_MAX)
		throw new ValidationError(
			`A work item depends on at most ${TEAM_WORK_DEPENDENCIES_MAX} items (${out.length} were given)`,
		);
	return out;
}

/**
 * Check a new set of dependencies for `itemId` (null: an item about to be created, which nothing
 * can depend on yet): every target an item of `teamId` (in any state, made from any base), not
 * the item itself, and no cycle through the existing edges. Synchronous, so it can run inside the
 * write transaction as well as before any side effect.
 */
export function checkDependencies(
	executor: Pick<typeof db, "select">,
	teamId: string,
	itemId: string | null,
	ids: readonly string[],
): TeamWorkDependencyRef[] {
	if (ids.length === 0) return [];
	if (itemId !== null && ids.includes(itemId))
		throw new AppError(
			`Work item ${itemId} cannot depend on itself`,
			409,
			"TEAM_WORK_ITEM_DEPENDENCY_CYCLE",
			undefined,
			{ cycle: [itemId, itemId] },
		);
	const rows = executor
		.select({ id: teamWorkItems.id, title: teamWorkItems.title, state: teamWorkItems.state })
		.from(teamWorkItems)
		.where(and(eq(teamWorkItems.teamId, teamId), inArray(teamWorkItems.id, [...ids])))
		.limit(ids.length)
		.all();
	const byId = new Map(rows.map((row) => [row.id, row]));
	const missing = ids.filter((id) => !byId.has(id));
	// Another team's item is not found either: its existence is not this coordinator's to learn.
	if (missing.length > 0)
		throw new AppError(
			`Not work items of this team: ${missing.join(", ")}. Dependencies are item ids from work.list, of this team only.`,
			404,
			"TEAM_WORK_ITEM_DEPENDENCY_NOT_FOUND",
			undefined,
			{ missing },
		);
	if (itemId !== null) assertNoCycle(executor, itemId, ids);
	return ids.map((id) => byId.get(id) as TeamWorkDependencyRef);
}

/**
 * A cycle appears when `itemId` is reachable from one of the new targets along existing edges
 * (target depends on … depends on `itemId`). Breadth first, one indexed `IN` read per level, at
 * most {@link DEPENDENCY_WALK_MAX} items visited.
 */
function assertNoCycle(
	executor: Pick<typeof db, "select">,
	itemId: string,
	ids: readonly string[],
): void {
	const parent = new Map<string, string | null>(ids.map((id) => [id, null]));
	let frontier = [...ids];
	while (frontier.length > 0) {
		const edges = executor
			.select({
				from: teamWorkItemDependencies.itemId,
				to: teamWorkItemDependencies.dependsOnItemId,
			})
			.from(teamWorkItemDependencies)
			.where(inArray(teamWorkItemDependencies.itemId, frontier))
			.orderBy(asc(teamWorkItemDependencies.itemId), asc(teamWorkItemDependencies.dependsOnItemId))
			.limit(frontier.length * TEAM_WORK_DEPENDENCIES_MAX)
			.all();
		const next: string[] = [];
		for (const edge of edges) {
			if (edge.to === itemId) {
				// itemId → … → edge.from → itemId, read back along the parents.
				const path = [edge.from];
				for (let at = parent.get(edge.from); at; at = parent.get(at)) path.push(at);
				const cycle = [itemId, ...path.reverse(), itemId];
				throw new AppError(
					`These dependencies would make a cycle: ${cycle.join(" → ")}`,
					409,
					"TEAM_WORK_ITEM_DEPENDENCY_CYCLE",
					undefined,
					{ cycle },
				);
			}
			if (parent.has(edge.to)) continue;
			parent.set(edge.to, edge.from);
			next.push(edge.to);
		}
		if (parent.size > DEPENDENCY_WALK_MAX)
			throw new AppError(
				`The items these dependencies lead to are more than ${DEPENDENCY_WALK_MAX}; the set cannot be checked for cycles. Depend on fewer, closer items.`,
				409,
				"TEAM_WORK_ITEM_DEPENDENCY_GRAPH_TOO_LARGE",
			);
		frontier = next;
	}
}

/**
 * Replace the dependencies of `itemId` with `refs` (already checked, in the transaction), and
 * record `work.dependencies_changed` when the set changed. Returns whether it changed.
 */
export function writeDependencies(
	tx: Executor,
	input: {
		teamId: string;
		itemId: string;
		refs: readonly TeamWorkDependencyRef[];
		actor: WorkActor;
		at: string;
		/** P3a: the id this write adds for a stacking (not the coordinator's own choice). */
		autoAdded?: string;
		/**
		 * P3a: the coordinator gave this set itself. Recorded even when it equals the stored one,
		 * so an edge a stacking added and the set keeps becomes the coordinator's own (no longer
		 * `autoAdded` on the latest change, `stackingDependencyOf`).
		 */
		explicit?: boolean;
	},
): boolean {
	const before = tx
		.select({ id: teamWorkItemDependencies.dependsOnItemId })
		.from(teamWorkItemDependencies)
		.where(eq(teamWorkItemDependencies.itemId, input.itemId))
		.limit(TEAM_WORK_DEPENDENCIES_MAX + 1)
		.all()
		.map((row) => row.id);
	const next = input.refs.map((ref) => ref.id);
	const added = next.filter((id) => !before.includes(id));
	const removed = before.filter((id) => !next.includes(id));
	const unchanged = added.length === 0 && removed.length === 0;
	if (unchanged && !input.explicit) return false;
	if (removed.length > 0)
		tx.delete(teamWorkItemDependencies)
			.where(
				and(
					eq(teamWorkItemDependencies.itemId, input.itemId),
					inArray(teamWorkItemDependencies.dependsOnItemId, removed),
				),
			)
			.run();
	if (added.length > 0)
		tx.insert(teamWorkItemDependencies)
			.values(
				added.map((id) => ({
					itemId: input.itemId,
					dependsOnItemId: id,
					teamId: input.teamId,
					createdAt: input.at,
				})),
			)
			.run();
	recordWorkEvent(tx, {
		teamId: input.teamId,
		workItemId: input.itemId,
		kind: "work.dependencies_changed",
		actor: input.actor,
		detail: {
			dependsOn: next,
			added,
			removed,
			...(input.autoAdded && added.includes(input.autoAdded) ? { autoAdded: input.autoAdded } : {}),
			// The same set given again: provenance only, no change (`recordUnblocked` skips it).
			...(unchanged ? { claimOnly: true } : {}),
		},
		at: input.at,
	});
	return !unchanged;
}

// ── Reminding ──────────────────────────────────────────────────────────────

/** A dependent that no longer waits for any dependency since an item merged. */
export interface UnblockedItem {
	id: string;
	teamId: string;
	title: string;
	createdBy: string | null;
	dependsOn: string[];
	/** It has a worker or left `queued` already (started before its dependencies landed). */
	started: boolean;
	/** The base branch it was made from (its `base_ref`, else the team's), null when unknown. */
	base: string | null;
}

/** A dependent to remind, read in the merge transaction and recorded after it. */
export type UnblockCandidate = Omit<UnblockedItem, "started"> & {
	mergedItem: string;
	/** The base branch the merged item was made from, null when unknown. */
	mergedBase: string | null;
};

/** An item's base branch: its own `base_ref`, else the team's (null when neither is known). */
const effectiveBase = (baseRef: string | null, teamBase: string | null): string | null =>
	baseRef ?? teamBase;

/**
 * Whether two bases name different branches (`origin/main` and `main` are the same branch);
 * unknown on either side counts as the same.
 */
export function differentBase(a: string | null, b: string | null): boolean {
	return a !== null && b !== null && baseBranchOf(a).branch !== baseBranchOf(b).branch;
}

/**
 * Inside the transaction that marked `mergedItemId` merged: its dependents that are not finished
 * (queued or already started) and no longer wait for any dependency. {@link confirmUnblocks}
 * records them after the transaction.
 */
export function unblockCandidates(tx: Executor, mergedItemId: string): UnblockCandidate[] {
	const dependents = tx
		.select({
			id: teamWorkItems.id,
			teamId: teamWorkItems.teamId,
			title: teamWorkItems.title,
			createdBy: teamWorkItems.createdBy,
			baseRef: teamWorkItems.baseRef,
		})
		.from(teamWorkItemDependencies)
		.innerJoin(teamWorkItems, eq(teamWorkItems.id, teamWorkItemDependencies.itemId))
		// Filtered before the LIMIT: finished dependents never crowd out a live one.
		.where(
			and(
				eq(teamWorkItemDependencies.dependsOnItemId, mergedItemId),
				notInArray(teamWorkItems.state, [...TEAM_WORK_ITEM_FINISHED_STATES]),
			),
		)
		.orderBy(asc(teamWorkItems.createdAt), asc(teamWorkItems.id))
		.limit(UNBLOCK_SCAN_MAX + 1)
		.all();
	if (dependents.length > UNBLOCK_SCAN_MAX) {
		// The newest ones past the cap are not reminded by this merge.
		logger.warn("Team unblock scan hit its cap; later dependents are not reminded", {
			workItemId: mergedItemId,
			cap: UNBLOCK_SCAN_MAX,
		});
		dependents.length = UNBLOCK_SCAN_MAX;
	}
	if (dependents.length === 0) return [];
	// The merged item's base, and the team's for rows without one (the same team for all).
	const merged = tx
		.select({ baseRef: teamWorkItems.baseRef, teamBase: projectTeams.baseBranch })
		.from(teamWorkItems)
		.leftJoin(projectTeams, eq(projectTeams.narratorId, teamWorkItems.teamId))
		.where(eq(teamWorkItems.id, mergedItemId))
		.limit(1)
		.get();
	const teamBase = merged?.teamBase ?? null;
	const mergedBase = effectiveBase(merged?.baseRef ?? null, teamBase);
	const all = readDependencies(
		dependents.map((row) => row.id),
		tx,
	);
	const candidates: UnblockCandidate[] = [];
	for (const row of dependents) {
		const dependsOn = all.get(row.id) ?? [];
		if (dependsOn.some((dependency) => dependencyPending(dependency.state))) continue;
		const { baseRef, ...rest } = row;
		candidates.push({
			...rest,
			base: effectiveBase(baseRef, teamBase),
			dependsOn: dependsOn.map((dependency) => dependency.id),
			mergedItem: mergedItemId,
			mergedBase,
		});
	}
	return candidates;
}

/** P3a: whether a dependent's base is the merged item's own branch (`team/x`, `refs/heads/team/x`). */
function stackedOn(base: string | null, branch: string | null): boolean {
	return !!base && !!branch && (base === branch || base === `refs/heads/${branch}`);
}

/**
 * After the merge transaction: each candidate gets one `work.unblocked` event, recorded in its
 * own short transaction that re-reads it (not finished, no `work.unblocked` since its
 * dependencies last changed), so two merges at once record it once and a dependent is reminded
 * again only after its dependencies change. A candidate whose transaction fails is logged and
 * left out; the others still count. Returns the recorded ones, with whether each already started.
 */
export function confirmUnblocks(candidates: readonly UnblockCandidate[]): UnblockedItem[] {
	const confirmed: UnblockedItem[] = [];
	for (const candidate of candidates) {
		const at = new Date().toISOString();
		let started: boolean | null;
		try {
			started = recordUnblocked(candidate, at);
		} catch (error) {
			logger.warn("Team unblock was not recorded", {
				workItemId: candidate.id,
				mergedItem: candidate.mergedItem,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		if (started !== null) {
			const { mergedItem: _merged, mergedBase: _mergedBase, ...item } = candidate;
			confirmed.push({ ...item, started });
		}
	}
	return confirmed;
}

/** One candidate's `work.unblocked`: whether it had started, or null when not recorded. */
/** Events read to find the latest real dependency change or reminder of one item. */
const UNBLOCK_LATEST_SCAN = 20;

function recordUnblocked(candidate: UnblockCandidate, at: string): boolean | null {
	return db.transaction((tx) => {
		const row = tx
			.select({ state: teamWorkItems.state, worker: teamWorkItems.workerNarratorId })
			.from(teamWorkItems)
			.where(eq(teamWorkItems.id, candidate.id))
			.limit(1)
			.get();
		if (!row || TEAM_WORK_ITEM_FINISHED_STATES.includes(row.state)) return null;
		// The latest of the two, past the ones that only claimed an unchanged set (P3a).
		const latest = tx
			.select({ kind: teamWorkEvents.kind, detail: teamWorkEvents.detailJson })
			.from(teamWorkEvents)
			.where(
				and(
					eq(teamWorkEvents.workItemId, candidate.id),
					inArray(teamWorkEvents.kind, ["work.unblocked", "work.dependencies_changed"]),
				),
			)
			.orderBy(desc(teamWorkEvents.createdAt), desc(teamWorkEvents.id))
			.limit(UNBLOCK_LATEST_SCAN)
			.all()
			.find((event) => event.detail?.claimOnly !== true);
		if (latest?.kind === "work.unblocked") return null;
		recordWorkEvent(tx, {
			teamId: candidate.teamId,
			workItemId: candidate.id,
			kind: "work.unblocked",
			actor: { kind: "system", id: null },
			detail: { mergedItem: candidate.mergedItem, dependsOn: candidate.dependsOn },
			at,
		});
		return row.state !== "queued" || row.worker !== null;
	});
}

/** How a coordinator hears about the dependents a merge freed (one `sys` row, woken when idle). */
export type UnblockDelivery = (input: {
	teamId: string;
	mergedItemId: string;
	itemIds: string[];
	text: string;
	userId: string | null;
}) => Promise<boolean>;

let unblockDeliveryOverride: UnblockDelivery | null = null;

/** Replace the note's delivery (tests). Null restores production. */
export function setUnblockDeliveryForTests(next: UnblockDelivery | null): void {
	unblockDeliveryOverride = next;
}

async function coordinatorLocale(teamId: string): Promise<"en" | "zh-CN"> {
	try {
		const { activeNarrators } = await import("../narrator-session-state");
		return activeNarrators.get(teamId)?.locale === "zh-CN" ? "zh-CN" : "en";
	} catch {
		return "en";
	}
}

const defaultUnblockDelivery: UnblockDelivery = async ({ teamId, text, userId }) => {
	const { deliverInjection } = await import("../narrator-injection");
	const written = await deliverInjection(teamId, {
		content: text,
		source: TEAM_UNBLOCKED_NOTE_SOURCE,
		body: { kind: "prose", text },
		schedule: "wakeIfIdle",
		createdBy: userId,
		executionPrincipal: { version: 1, userId },
	});
	return written.messageId !== null;
};

/**
 * Tell the coordinator, in one note for the merge, which dependents no longer wait for anything
 * (`items`, from {@link confirmUnblocks}; all of one team), and (P3a) which live items were made
 * from the merged item's branch (`stacked`, whatever else they wait for: move their base).
 * Delivered after the merge transaction, as the person who created the first of them; a failed
 * delivery is logged (the `work.unblocked` events stand). Returns whether a note was delivered.
 */
export async function deliverUnblockedNotes(merge: {
	teamId: string;
	mergedItem: { id: string; title: string; base: string | null; branch?: string | null };
	items: readonly UnblockedItem[];
	stacked?: readonly StackedItem[];
}): Promise<boolean> {
	const listed = new Set(merge.items.map((item) => item.id));
	// An item both freed and stacked is listed once, among the freed ones, with the move.
	const stacked = (merge.stacked ?? []).filter((item) => !listed.has(item.id));
	if (merge.items.length === 0 && stacked.length === 0) return false;
	const deliver = unblockDeliveryOverride ?? defaultUnblockDelivery;
	try {
		const { unblockedNote } = await import("../../lib/prompts/team-lead");
		const locale = await coordinatorLocale(merge.teamId);
		return await deliver({
			teamId: merge.teamId,
			mergedItemId: merge.mergedItem.id,
			itemIds: [...merge.items, ...stacked].map((item) => item.id),
			text: unblockedNote(locale, {
				merged: merge.mergedItem,
				items: merge.items.map(({ id, title, started, base }) => ({
					id,
					title,
					started,
					base,
					// What this item's worker merges: the ref the item is compared with, not the
					// merged item's (`main` and `origin/main` count as one base above).
					mergeFrom: base ? itemMergeRef(id, base) : null,
					otherBase: differentBase(base, merge.mergedItem.base),
					stacked: stackedOn(base, merge.mergedItem.branch ?? null),
				})),
				stacked: stacked.map(({ id, title, started }) => ({ id, title, started })),
			}),
			userId: [...merge.items, ...stacked].find((item) => item.createdBy)?.createdBy ?? null,
		});
	} catch (error) {
		logger.warn("Team unblock note was not delivered", {
			workItemId: merge.mergedItem.id,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

/**
 * For `work.cancel`'s next action: the unfinished items that depend on `itemId` (queued or
 * started; the state is filtered in the query, so finished dependents never crowd them out), at
 * most {@link TEAM_WORK_DEPENDENCIES_MAX}, and which of those wait for no dependency any more
 * (the cancelled one included). No reminder is sent for a cancel: only merges send one.
 */
export function unfinishedDependentsOf(
	teamId: string,
	itemId: string,
): { queued: TeamWorkDependencyRef[]; waitingForNothing: TeamWorkDependencyRef[] } {
	const rows = db
		.select({ id: teamWorkItems.id, title: teamWorkItems.title, state: teamWorkItems.state })
		.from(teamWorkItemDependencies)
		.innerJoin(teamWorkItems, eq(teamWorkItems.id, teamWorkItemDependencies.itemId))
		.where(
			and(
				eq(teamWorkItemDependencies.dependsOnItemId, itemId),
				eq(teamWorkItemDependencies.teamId, teamId),
				notInArray(teamWorkItems.state, [...TEAM_WORK_ITEM_FINISHED_STATES]),
			),
		)
		.orderBy(asc(teamWorkItems.createdAt), asc(teamWorkItems.id))
		.limit(TEAM_WORK_DEPENDENCIES_MAX)
		.all();
	const all = readDependencies(rows.map((row) => row.id));
	return {
		queued: rows.filter((row) => row.state === "queued"),
		waitingForNothing: rows.filter(
			(row) => !(all.get(row.id) ?? []).some((dependency) => dependencyPending(dependency.state)),
		),
	};
}
