/**
 * Live Compact per-narrator state: Penro controller/estimator snapshots, fold records,
 * the last delivered decision and small counters.
 *
 * One JSON file per narrator under `~/.narrafork/live-compact/state/`. The projection is
 * rebuilt from the stored rows on every request, so anything that must survive between
 * requests (rent, reuse horizon, folds, the notice already delivered) lives here.
 * Writes are best-effort: a failed write only loses the next step's adaptation.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getNarraforkHome } from "../../narrafork-home";
import type { PolicyController, PolicyDecision, SessionEstimators } from "./penro";

export interface SerializedController {
	rentDone: number;
	rentActive: number;
	rentSummary: number;
	rentMixed: number;
	justCompacted: boolean;
	lastUrgentHeadroom?: number;
	lastCliffHeadroom?: number;
	activeSplitUnlocked: boolean;
	foldAuthorized: boolean;
	foldOnlyLatch: boolean;
	emergencyTailStartId?: string;
}

export interface SerializedEstimators {
	tau: number;
	baseTau: number;
	deltas: number[];
	offloadAlpha: number;
	offloadBeta: number;
	ewmaCompactOut: number;
	ewmaSummaryRatio: number;
	ewmaFoldRatio: number;
	prevLatest?: number;
	stageCalls: number;
	doneCompactions: number;
	archiveMisses: number;
	missedThisTurn: boolean;
	mixedRatio: number;
	carrySteps: number;
	intervalSteps: number;
	offloadDiscounts: number;
}

/** One node the last decision offered, with the archives of its text for read-back. */
export interface DecisionNodeRecord {
	id: string;
	kind: "work" | "summary";
	tokens: number;
	/** Archive ids of the node's text, in surface order. */
	archiveIds: string[];
	/** Fold ids this summary node stands for (summary nodes only). */
	foldIds?: string[];
	/** Envelope ids of the turns this node covers (work nodes only). */
	envelopeIds?: string[];
	/** Content hash of the node's text, to detect a changed group. */
	hash: string;
	/** Step counter when the node was first offered. */
	step: number;
}

export interface LiveCompactLastDecision {
	key: string;
	mode: string;
	urgent: boolean;
	foldOnly: boolean;
	authorizedIds: string[];
	authorizedWorkIds: string[];
	authorizedSummaryIds: string[];
	allowedUpToId?: string;
	nodes: Record<string, DecisionNodeRecord>;
	notice: string;
}

export interface LiveCompactFoldRecord {
	id: string;
	kind: "work" | "summary";
	/** Node ids this fold consumed. */
	targets: string[];
	/** Fold ids this fold consumed (summary folds only). */
	targetFoldIds?: string[];
	/** Envelope ids this fold replaced (work folds only). */
	envelopeIds?: string[];
	/** Content hash of the folded groups, in target order. */
	hashes: string[];
	/** Archive ids of the folded node texts. */
	archiveIds: string[];
	summary: string;
	summaryTokens: number;
	removedTokens: number;
	removedSummaryTokens?: number;
	removedSummaryCount?: number;
	createdAt: number;
	step: number;
}

export interface LiveCompactCounters {
	l1Folds: number;
	l2Folds: number;
	l3Folds: number;
	reads: number;
	savedTokens: number;
}

export interface LiveCompactState {
	version: 1;
	preset?: string;
	controller?: SerializedController;
	estimators?: SerializedEstimators;
	folds: LiveCompactFoldRecord[];
	lastDecision?: LiveCompactLastDecision;
	/** Envelope id of the last turn the projection saw; absent here next time = history reset. */
	lastEnvelopeId?: string;
	/** Envelope id of the last genuine user input; a new one starts a user turn. */
	lastUserTurnId?: string;
	/** Per-narrator override of the global switch; null/absent = inherit. */
	overrideEnabled?: boolean | null;
	/** Node ids stay stable across folds: envelope id → "r<n>". */
	workIds: Record<string, string>;
	nextWorkId: number;
	nextFoldId: number;
	step: number;
	counters: LiveCompactCounters;
	/** Experimental preset: token of the latest offload trial. */
	pendingOffload?: number;
	/** Experimental preset: archive id → offload trial token, settled when read back. */
	offloadTokens?: Record<string, number>;
}

export function emptyState(): LiveCompactState {
	return {
		version: 1,
		folds: [],
		workIds: {},
		nextWorkId: 1,
		nextFoldId: 1,
		step: 0,
		counters: { l1Folds: 0, l2Folds: 0, l3Folds: 0, reads: 0, savedTokens: 0 },
	};
}

function safeSegment(narratorId: string): string {
	return narratorId.replace(/[^A-Za-z0-9_-]/g, "_");
}

export function liveCompactStateDir(): string {
	return join(getNarraforkHome(), "live-compact", "state");
}

export function liveCompactStatePath(narratorId: string): string {
	return join(liveCompactStateDir(), `${safeSegment(narratorId)}.json`);
}

export function loadLiveCompactState(narratorId: string): LiveCompactState {
	try {
		const raw = JSON.parse(readFileSync(liveCompactStatePath(narratorId), "utf8")) as Partial<LiveCompactState>;
		if (!raw || raw.version !== 1) return emptyState();
		const base = emptyState();
		return {
			...base,
			...raw,
			folds: Array.isArray(raw.folds) ? raw.folds : [],
			workIds: raw.workIds && typeof raw.workIds === "object" ? raw.workIds : {},
			counters: { ...base.counters, ...(raw.counters ?? {}) },
		};
	} catch {
		return emptyState();
	}
}

export function saveLiveCompactState(narratorId: string, state: LiveCompactState): void {
	try {
		mkdirSync(liveCompactStateDir(), { recursive: true, mode: 0o700 });
		writeFileSync(liveCompactStatePath(narratorId), JSON.stringify(state), {
			encoding: "utf8",
			mode: 0o600,
		});
	} catch {}
}

export function snapshotController(controller: PolicyController): {
	controller: SerializedController;
	estimators: SerializedEstimators;
} {
	const est = controller.est as SessionEstimators;
	return {
		controller: {
			rentDone: controller.rentDone,
			rentActive: controller.rentActive,
			rentSummary: controller.rentSummary,
			rentMixed: controller.rentMixed,
			justCompacted: controller.justCompacted,
			...(controller.lastUrgentHeadroom !== undefined
				? { lastUrgentHeadroom: controller.lastUrgentHeadroom }
				: {}),
			...(controller.lastCliffHeadroom !== undefined
				? { lastCliffHeadroom: controller.lastCliffHeadroom }
				: {}),
			activeSplitUnlocked: controller.activeSplitUnlocked,
			foldAuthorized: controller.foldAuthorized,
			foldOnlyLatch: controller.foldOnlyLatch,
			...(controller.emergencyTailStartId !== undefined
				? { emergencyTailStartId: controller.emergencyTailStartId }
				: {}),
		},
		estimators: {
			tau: est.tau,
			baseTau: est.baseTau,
			deltas: [...est.deltas],
			offloadAlpha: est.offloadAlpha,
			offloadBeta: est.offloadBeta,
			ewmaCompactOut: est.ewmaCompactOut,
			ewmaSummaryRatio: est.ewmaSummaryRatio,
			ewmaFoldRatio: est.ewmaFoldRatio,
			...(est.prevLatest !== undefined ? { prevLatest: est.prevLatest } : {}),
			stageCalls: est.stageCalls,
			doneCompactions: est.doneCompactions,
			archiveMisses: est.archiveMisses,
			missedThisTurn: est.missedThisTurn,
			mixedRatio: est.mixedRatio,
			carrySteps: est.carrySteps,
			intervalSteps: est.intervalSteps,
			offloadDiscounts: est.offloadDiscounts,
		},
	};
}

export function restoreController(
	controller: PolicyController,
	snapshot: { controller?: SerializedController; estimators?: SerializedEstimators } | undefined,
): void {
	if (!snapshot?.controller) return;
	const c = snapshot.controller;
	controller.rentDone = c.rentDone ?? 0;
	controller.rentActive = c.rentActive ?? 0;
	controller.rentSummary = c.rentSummary ?? 0;
	controller.rentMixed = c.rentMixed ?? 0;
	controller.justCompacted = !!c.justCompacted;
	controller.lastUrgentHeadroom = c.lastUrgentHeadroom;
	controller.lastCliffHeadroom = c.lastCliffHeadroom;
	controller.activeSplitUnlocked = !!c.activeSplitUnlocked;
	controller.foldAuthorized = !!c.foldAuthorized;
	controller.foldOnlyLatch = !!c.foldOnlyLatch;
	controller.emergencyTailStartId = c.emergencyTailStartId;
	const e = snapshot.estimators;
	if (!e) return;
	const est = controller.est;
	est.tau = e.tau;
	est.baseTau = e.baseTau;
	est.deltas = [...e.deltas];
	est.offloadAlpha = e.offloadAlpha;
	est.offloadBeta = e.offloadBeta;
	est.ewmaCompactOut = e.ewmaCompactOut;
	est.ewmaSummaryRatio = e.ewmaSummaryRatio;
	est.ewmaFoldRatio = e.ewmaFoldRatio;
	est.prevLatest = e.prevLatest;
	est.stageCalls = e.stageCalls;
	est.doneCompactions = e.doneCompactions;
	est.archiveMisses = e.archiveMisses;
	est.missedThisTurn = e.missedThisTurn;
	est.mixedRatio = e.mixedRatio;
	est.carrySteps = e.carrySteps;
	est.intervalSteps = e.intervalSteps;
	est.offloadDiscounts = e.offloadDiscounts;
}

/** The decision-shaped slice the fold boundary guard reads. */
export function decisionFromState(last: LiveCompactLastDecision): PolicyDecision {
	return {
		shouldNotify: true,
		mode: (last.mode as PolicyDecision["mode"]) ?? "none",
		urgent: last.urgent,
		cliff: false,
		piggybackFold: false,
		emergencyTailRelaxed: false,
		tauSteps: 0,
		brakingMargin: 0,
		protectedCount: 0,
		protectedTokens: 0,
		activeOlderTokens: 0,
		inventory: {
			completedNodes: [],
			activeWorkNodes: [],
			summaryNodes: [],
			completedTokens: 0,
			activeTotalTokens: 0,
			summaryTokens: 0,
			summaryCount: 0,
			postDoneNonWorkTokens: 0,
			postSummarySuffixTokens: 0,
		},
		removableTokens: 0,
		candidateIds: last.authorizedIds,
		authorizedIds: last.authorizedIds,
		authorizedWorkIds: last.authorizedWorkIds,
		authorizedSummaryIds: last.authorizedSummaryIds,
		foldOnlyAuthorized: last.foldOnly,
		allowedUpToId: last.allowedUpToId,
		protectedTailStartId: undefined,
		notice: last.notice,
	};
}
