// Includes legacy status values ("done", "error", "interrupted") that may still exist
// in databases not yet migrated to the new status+substatus model.
export const STALE_SESSION_STATUSES = new Set(["idle", "done", "error", "interrupted"]);

export type DatabaseCleanupTarget = "archivedSessions" | "staleSessions" | "toolCallPayloads";
export type SessionCleanupTarget = Extract<
	DatabaseCleanupTarget,
	"archivedSessions" | "staleSessions"
>;

export type DatabaseCleanupBlockedReasonCode =
	| "runningTerminal"
	| "backgroundRunning"
	| "nonArchived"
	| "nonStaleStatus"
	| "recentActivity"
	/** A team coordinator whose team still has live work items (they record its worktrees). */
	| "teamLiveWork";

export interface NarratorCleanupRecord {
	id: string;
	parentNarratorId: string | null;
	type: string;
	variant: string;
	traits: string[] | null;
	title: string | null;
	status: string;
	messageCount: number;
	createdAt: string;
	updatedAt: string;
	lastMessageAt: string | null;
	isBackground: boolean;
	backgroundStatus: string | null;
}

export interface CleanupPlanRoot {
	rootNarratorId: string;
	rootTitle: string | null;
	rootStatus: string;
	rootMessageCount: number;
	lastActivityAt: string;
	deletedNarratorIds: string[];
	descendantNarratorCount: number;
}

export interface CleanupPlanBlockedRoot {
	narratorId: string;
	title: string | null;
	lastActivityAt: string;
	reasonCode: DatabaseCleanupBlockedReasonCode;
	blockingNarratorId: string;
	blockingTitle: string | null;
	blockingStatus: string;
}

type NarratorCleanupTarget = DatabaseCleanupTarget | "scheduledSessions";

export interface BuildNarratorCleanupPlanOptions {
	staleCutoffIso?: string;
	runningTerminalIds?: Set<string>;
	rootNarratorIds?: Set<string>;
	/** Coordinators whose teams have live work: deleting them is refused, so they are kept. */
	liveTeamIds?: Set<string>;
}

export interface NarratorCleanupPlan {
	safeRoots: CleanupPlanRoot[];
	blockedRoots: CleanupPlanBlockedRoot[];
}

/** A plan reduced to what a preview shows: complete counts and ids, capped row samples. */
export interface CleanupPlanSummary {
	sessionCount: number;
	blockedCount: number;
	oldestAt: string | null;
	/** Every session the plan deletes, descendants included, without repeats. */
	narratorIds: string[];
	samples: CleanupPlanRoot[];
	blocked: CleanupPlanBlockedRoot[];
}

export function summarizeCleanupPlan(
	plan: NarratorCleanupPlan,
	sampleLimit: number,
): CleanupPlanSummary {
	let oldestAt: string | null = null;
	for (const { lastActivityAt } of plan.safeRoots) {
		if (lastActivityAt && (!oldestAt || lastActivityAt < oldestAt)) oldestAt = lastActivityAt;
	}
	return {
		sessionCount: plan.safeRoots.length,
		blockedCount: plan.blockedRoots.length,
		oldestAt,
		narratorIds: [...new Set(plan.safeRoots.flatMap((root) => root.deletedNarratorIds))],
		samples: plan.safeRoots.slice(0, sampleLimit),
		blocked: plan.blockedRoots.slice(0, sampleLimit),
	};
}

interface EligibilityContext {
	staleCutoffIso?: string;
	runningTerminalIds: Set<string>;
	liveTeamIds: Set<string>;
}

interface EligibilityResult {
	ok: boolean;
	reasonCode?: DatabaseCleanupBlockedReasonCode;
}

function getEligibilityResult(
	target: NarratorCleanupTarget,
	narrator: NarratorCleanupRecord,
	ctx: EligibilityContext,
): EligibilityResult {
	if (ctx.runningTerminalIds.has(narrator.id)) {
		return { ok: false, reasonCode: "runningTerminal" };
	}
	if (ctx.liveTeamIds.has(narrator.id)) {
		return { ok: false, reasonCode: "teamLiveWork" };
	}
	if (narrator.isBackground && narrator.backgroundStatus === "running") {
		return { ok: false, reasonCode: "backgroundRunning" };
	}
	if (target === "archivedSessions") {
		return narrator.status === "archived" ? { ok: true } : { ok: false, reasonCode: "nonArchived" };
	}
	if (
		!STALE_SESSION_STATUSES.has(narrator.status) &&
		!(target === "scheduledSessions" && narrator.status === "archived")
	) {
		return { ok: false, reasonCode: "nonStaleStatus" };
	}
	if (ctx.staleCutoffIso && getNarratorLastActivityAt(narrator) > ctx.staleCutoffIso) {
		return { ok: false, reasonCode: "recentActivity" };
	}
	return { ok: true };
}

function collectSubtree(
	root: NarratorCleanupRecord,
	childrenMap: Map<string | null, NarratorCleanupRecord[]>,
): NarratorCleanupRecord[] {
	const result: NarratorCleanupRecord[] = [];
	const stack = [root];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) continue;
		result.push(current);
		const children = childrenMap.get(current.id) ?? [];
		for (let i = children.length - 1; i >= 0; i--) {
			stack.push(children[i]);
		}
	}
	return result;
}

function getDepth(
	narratorId: string,
	byId: Map<string, NarratorCleanupRecord>,
	memo: Map<string, number>,
): number {
	const cached = memo.get(narratorId);
	if (cached != null) return cached;
	const narrator = byId.get(narratorId);
	if (!narrator?.parentNarratorId) {
		memo.set(narratorId, 0);
		return 0;
	}
	const depth = getDepth(narrator.parentNarratorId, byId, memo) + 1;
	memo.set(narratorId, depth);
	return depth;
}

function hasSelectedAncestor(
	narratorId: string,
	selectedRootIds: Set<string>,
	byId: Map<string, NarratorCleanupRecord>,
): boolean {
	let current = byId.get(narratorId)?.parentNarratorId ?? null;
	while (current) {
		if (selectedRootIds.has(current)) return true;
		current = byId.get(current)?.parentNarratorId ?? null;
	}
	return false;
}

function isRootCandidate(target: NarratorCleanupTarget, narrator: NarratorCleanupRecord): boolean {
	if (narrator.variant !== "primary") return false;
	// Task cleanup reports running roots as blocked, rather than hiding them.
	if (target === "scheduledSessions") return true;
	if (target === "archivedSessions") {
		return narrator.status === "archived";
	}
	return STALE_SESSION_STATUSES.has(narrator.status);
}

export function getNarratorLastActivityAt(narrator: NarratorCleanupRecord): string {
	return narrator.lastMessageAt ?? narrator.updatedAt ?? narrator.createdAt;
}

export function buildNarratorCleanupPlan(
	target: NarratorCleanupTarget,
	narrators: NarratorCleanupRecord[],
	options: BuildNarratorCleanupPlanOptions = {},
): NarratorCleanupPlan {
	const runningTerminalIds = options.runningTerminalIds ?? new Set<string>();
	const ctx: EligibilityContext = {
		staleCutoffIso: options.staleCutoffIso,
		runningTerminalIds,
		liveTeamIds: options.liveTeamIds ?? new Set<string>(),
	};
	const byId = new Map(narrators.map((n) => [n.id, n]));
	const childrenMap = new Map<string | null, NarratorCleanupRecord[]>();
	for (const narrator of narrators) {
		const siblings = childrenMap.get(narrator.parentNarratorId) ?? [];
		siblings.push(narrator);
		childrenMap.set(narrator.parentNarratorId, siblings);
	}

	const safeRootsRaw: CleanupPlanRoot[] = [];
	const blockedRoots: CleanupPlanBlockedRoot[] = [];

	for (const narrator of narrators) {
		if (!isRootCandidate(target, narrator)) continue;
		if (options.rootNarratorIds && !options.rootNarratorIds.has(narrator.id)) continue;
		const subtree = collectSubtree(narrator, childrenMap);
		const blockingNarrator = subtree.find((item) => !getEligibilityResult(target, item, ctx).ok);
		if (blockingNarrator) {
			const blocking = getEligibilityResult(target, blockingNarrator, ctx);
			blockedRoots.push({
				narratorId: narrator.id,
				title: narrator.title,
				lastActivityAt: getNarratorLastActivityAt(narrator),
				reasonCode: blocking.reasonCode ?? "nonStaleStatus",
				blockingNarratorId: blockingNarrator.id,
				blockingTitle: blockingNarrator.title,
				blockingStatus: blockingNarrator.status,
			});
			continue;
		}
		safeRootsRaw.push({
			rootNarratorId: narrator.id,
			rootTitle: narrator.title,
			rootStatus: narrator.status,
			rootMessageCount: narrator.messageCount,
			lastActivityAt: getNarratorLastActivityAt(narrator),
			deletedNarratorIds: subtree.map((item) => item.id),
			descendantNarratorCount: Math.max(0, subtree.length - 1),
		});
	}

	const depthMemo = new Map<string, number>();
	const orderedSafeRoots = [...safeRootsRaw].sort((a, b) => {
		const depthA = getDepth(a.rootNarratorId, byId, depthMemo);
		const depthB = getDepth(b.rootNarratorId, byId, depthMemo);
		if (depthA !== depthB) return depthA - depthB;
		return a.rootNarratorId.localeCompare(b.rootNarratorId);
	});

	const selectedRootIds = new Set<string>();
	const safeRoots: CleanupPlanRoot[] = [];
	for (const root of orderedSafeRoots) {
		if (hasSelectedAncestor(root.rootNarratorId, selectedRootIds, byId)) continue;
		selectedRootIds.add(root.rootNarratorId);
		safeRoots.push(root);
	}

	const orderedBlockedRoots = blockedRoots.sort((a, b) => {
		if (a.lastActivityAt !== b.lastActivityAt) {
			return a.lastActivityAt.localeCompare(b.lastActivityAt);
		}
		return a.narratorId.localeCompare(b.narratorId);
	});

	return {
		safeRoots,
		blockedRoots: orderedBlockedRoots,
	};
}
