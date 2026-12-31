// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see licenses/extra/penro-loop.txt. Adapted for NarraFork Live Compact.
/**
 * Penro Loop paper-v1 Unified Expected-Value Context Policy Core (Low-Coupling 3-Layer Module)
 *
 * - Layer 1 (`inventoryContext`): pure objective topology partition, zero thresholds or estimators.
 * - Layer 2 (`PolicyController`): pure expected-value economics + physical safety valve, delegating
 *   all online adaptation and [min, max] bounds to `SessionEstimators`.
 * - Layer 3 (`renderDecisionNotice`, `validateDeletionBoundary`): pure obedient view & multi-span guard.
 */
import {
	DEFAULT_ACTIVE_WORK_HYSTERESIS,
	POLICY_PRIORS,
	policySettings,
	type PenroPolicyOptions,
	type PenroPolicySettings,
	type RentInfo,
} from "./priors";
import { SessionEstimators, type CompactionObservation } from "./estimators";
import { UNLISTED_CLOUD_RATES, type PriceRates } from "./rates";

export { SessionEstimators } from "./estimators";
export * from "./priors";
export * from "./rates";
export type { CompactionObservation } from "./estimators";

/** Policy costs are relative to one cached token. */
function relativeRates(rates: PriceRates): [number, number, number] {
	const [input, cached, output] = rates;
	return [1, cached > 0 ? cached / input : UNLISTED_CLOUD_RATES[1], output / input];
}

/** [Exact Price Accounting] Cache-equivalent cost of 1 compaction turn + suffix KV cache rewrite. */
export function computeFixedCompactionCost(
	rates: PriceRates,
	cacheWriteMultiplier: number,
	inputAfter: number,
	compactOutputTokens: number,
	suffixRewriteTokens: number,
): number {
	const [rIn, rC, rOut] = relativeRates(rates);
	const kOut = rOut / rC;
	const kRewrite = Math.max(0, (rIn * cacheWriteMultiplier - rC) / rC);
	return Math.max(
		1,
		Math.round(Math.max(0, inputAfter) + kOut * compactOutputTokens + kRewrite * suffixRewriteTokens),
	);
}

/** [Exact Price Accounting] Cache-equivalent cost of 1 re-read round trip (plus reloading itemTokens). */
export function computeReworkCost(
	rates: PriceRates,
	cacheWriteMultiplier: number,
	latestTokens: number,
	itemTokens = 0,
): number {
	const [rIn, rC, rOut] = relativeRates(rates);
	const kOut = rOut / rC;
	const kIn = (rIn * cacheWriteMultiplier) / rC;
	const kRewrite = Math.max(0, kIn - 1);
	return Math.max(
		1,
		Math.round(
			Math.max(0, latestTokens) +
				kOut * POLICY_PRIORS.ROUNDTRIP_OUT_TOKENS +
				kRewrite * POLICY_PRIORS.ROUNDTRIP_IN_TOKENS +
				kIn * Math.max(0, itemTokens),
		),
	);
}

export function measuredPreviewFloorBase(
	actualPreviewTokens: number,
	contentPreviewTokens?: number,
): number {
	return contentPreviewTokens !== undefined
		? Math.max(actualPreviewTokens, contentPreviewTokens + POLICY_PRIORS.PREVIEW_METADATA_FLOOR_TOKENS)
		: actualPreviewTokens;
}

/** [Exact Price Accounting] Optimal bash ingress offload threshold with exact carryFactor. */
export function shouldOffloadMeasuredIngress(
	rates: PriceRates,
	cacheWriteMultiplier: number,
	latestTokens: number,
	carryCalls: number,
	totalTokens: number,
	actualPreviewTokens: number,
	qOffload: number,
	readHardCap: number,
	contentPreviewTokens?: number,
): boolean {
	const D = totalTokens - actualPreviewTokens;
	if (D <= 0) return false;
	const floorBase = measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens);
	if (totalTokens < 2 * floorBase) return false;
	const kRt = computeReworkCost(
		rates,
		cacheWriteMultiplier,
		latestTokens,
		Math.min(totalTokens, readHardCap),
	);
	const [rIn, rC] = relativeRates(rates);
	const carryFactor = (rIn * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
	return D * carryFactor > Math.max(0, Math.min(1, qOffload)) * kRt;
}

export function computeBashIngressThreshold(
	rates: PriceRates,
	cacheWriteMultiplier: number,
	latestTokens: number,
	carryCalls: number,
	previewTokens: number,
	qOffload: number = POLICY_PRIORS.INIT_OFFLOAD_ALPHA /
		(POLICY_PRIORS.INIT_OFFLOAD_ALPHA + POLICY_PRIORS.INIT_OFFLOAD_BETA),
	readHardCap: number = POLICY_PRIORS.DEFAULT_READ_HARD_CAP,
): number {
	const [rIn, rC] = relativeRates(rates);
	const kRt = computeReworkCost(
		rates,
		cacheWriteMultiplier,
		latestTokens,
		POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS,
	);
	const carryFactor = (rIn * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
	const rework = Math.max(0, Math.min(1, qOffload)) * kRt;
	const raw = previewTokens + (rework === 0 ? 0 : rework / carryFactor);
	return Math.min(readHardCap, Math.max(2 * previewTokens, Math.round(raw)));
}

// ============================================================================
// LAYER 1: PURE OBJECTIVE INVENTORY (zero thresholds, zero tail cutoffs)
// ============================================================================

export interface PolicyNode {
	id: string;
	kind: "user" | "work" | "summary" | string;
	tokens: number;
	complete: boolean;
	genuineUser?: boolean;
	foldable?: boolean;
}

/** Host notices separate physical ranges without starting a new user turn. */
export function isUserTurnBoundary(node: PolicyNode): boolean {
	return node.kind === "user" && node.genuineUser !== false;
}

export interface PolicyInventory {
	completedNodes: PolicyNode[];
	activeWorkNodes: PolicyNode[];
	summaryNodes: PolicyNode[];
	completedTokens: number;
	activeTotalTokens: number;
	summaryTokens: number;
	summaryCount: number;
	postDoneNonWorkTokens: number;
	postSummarySuffixTokens: number;
}

export function inventoryContext(nodes: readonly PolicyNode[]): PolicyInventory {
	const activeUserIdx = nodes.findLastIndex(isUserTurnBoundary);

	const completedNodes: PolicyNode[] = [];
	const activeWorkNodes: PolicyNode[] = [];
	const summaryNodes: PolicyNode[] = [];
	let firstSummaryIdx = -1;
	let firstCompletedIdx = -1;

	for (let i = 0; i < nodes.length; i++) {
		const n = nodes[i];
		if (!n.complete) continue;
		if (n.kind === "summary") {
			summaryNodes.push(n);
			if (firstSummaryIdx < 0) firstSummaryIdx = i;
		} else if (n.kind === "work") {
			if (activeUserIdx >= 0 && i < activeUserIdx) {
				completedNodes.push(n);
				if (firstCompletedIdx < 0) firstCompletedIdx = i;
			} else {
				activeWorkNodes.push(n);
			}
		}
	}

	let postSummarySuffixTokens = 0;
	if (firstSummaryIdx >= 0) {
		for (let i = firstSummaryIdx + 1; i < nodes.length; i++) {
			if (nodes[i].kind !== "summary") postSummarySuffixTokens += nodes[i].tokens;
		}
	}

	// Kept non-work tokens (prior/active users, receipts, summaries) sitting after completedNodes[0].
	let postDoneNonWorkTokens = 0;
	const startNonWork = firstCompletedIdx >= 0 ? firstCompletedIdx + 1 : Math.max(0, activeUserIdx);
	for (let i = startNonWork; i < nodes.length; i++) {
		if (nodes[i].kind !== "work") postDoneNonWorkTokens += nodes[i].tokens;
	}

	return {
		completedNodes,
		activeWorkNodes,
		summaryNodes,
		completedTokens: completedNodes.reduce((s, n) => s + n.tokens, 0),
		activeTotalTokens: activeWorkNodes.reduce((s, n) => s + n.tokens, 0),
		summaryTokens: summaryNodes.reduce((s, n) => s + n.tokens, 0),
		summaryCount: summaryNodes.length,
		postDoneNonWorkTokens,
		postSummarySuffixTokens,
	};
}

// ============================================================================
// LAYER 2: UNIFIED EXPECTED-VALUE DECISION CORE
// ============================================================================

export function economicOccupancyFloor(usableWindow: number): number {
	return Math.min(Math.floor(0.45 * usableWindow), 96000, 16000 + Math.floor(0.08 * usableWindow));
}

export function minEconomicRelief(usableWindow: number): number {
	return Math.min(
		Math.floor(0.2 * usableWindow),
		Math.max(12000, Math.min(32000, Math.floor(0.04 * usableWindow))),
	);
}

export interface PolicyConfig extends PenroPolicyOptions {
	usableWindow: number;
	rates: PriceRates;
	cacheWriteMultiplier?: number;
	cliff?: number;
	cliffMultiplier?: number;
	readHardCapTokens?: number;
}

export type PolicyMode = "none" | "urgent" | "cliff" | "done" | "active" | "fold";

export interface PolicyDecision {
	shouldNotify: boolean;
	mode: PolicyMode;
	urgent: boolean;
	cliff: boolean;
	piggybackFold: boolean;
	emergencyTailRelaxed: boolean;
	tauSteps: number;
	brakingMargin: number;
	protectedCount: number;
	protectedTokens: number;
	activeOlderTokens: number;
	inventory: PolicyInventory;
	removableTokens: number;
	candidateIds: string[];
	authorizedIds: string[];
	authorizedWorkIds: string[];
	authorizedSummaryIds: string[];
	foldOnlyAuthorized: boolean;
	allowedUpToId: string | undefined;
	protectedTailStartId: string | undefined;
	notice: string;
	urgentHeadroom?: number;
}

export interface DecideOptions {
	quiet?: boolean;
	postCompaction?: boolean;
	allowUrgent?: boolean;
	minimumRelief?: number;
	deferNotice?: boolean;
}

interface DeliveryChanges {
	rentDone?: number;
	rentActive?: number;
	rentSummary?: number;
	rentMixed?: number;
	foldAuthorized?: boolean;
	foldOnlyLatch?: boolean;
	activeSplitUnlocked?: boolean;
	emergencyTailStartId?: string | undefined;
	lastCliffHeadroom?: number;
	lastUrgentHeadroom?: number;
}

interface PendingDelivery {
	generation: number;
	changes: DeliveryChanges;
	checkWindow: (relief: number, removed: number, retained: number) => boolean;
}

export class PolicyController {
	cfg: PolicyConfig;
	est: SessionEstimators;
	settings: PenroPolicySettings;
	rentDone = 0;
	rentActive = 0;
	rentSummary = 0;
	rentMixed = 0;
	justCompacted = false;
	lastUrgentHeadroom: number | undefined;
	lastCliffHeadroom: number | undefined;
	activeSplitUnlocked = false;
	foldAuthorized = false;
	foldOnlyLatch = false;
	emergencyTailStartId: string | undefined;

	constructor(cfg: PolicyConfig) {
		this.cfg = cfg;
		this.settings = policySettings(cfg);
		this.est = new SessionEstimators(this.settings.preset);
	}

	getCarrySteps(): number {
		return this.est.getCarrySteps();
	}
	registerOffload(): number | undefined {
		return this.est.registerOffload();
	}
	registerReread(registeredAt?: number): void {
		this.est.registerReread(registeredAt);
	}

	updateConfig(cfg: PolicyConfig): void {
		const settings = policySettings({ ...cfg, preset: cfg.preset ?? this.settings.preset });
		if (settings.preset !== this.settings.preset) throw Error("Create a new controller to switch presets");
		this.#generation++;
		this.settings = settings;
		if (cfg.usableWindow !== this.cfg.usableWindow) this.lastUrgentHeadroom = undefined;
		if (cfg.cliff !== this.cfg.cliff) this.lastCliffHeadroom = undefined;
		this.cfg = cfg;
	}

	updateRates(rates: PriceRates): void {
		this.cfg = { ...this.cfg, rates };
	}

	getCompactOut(): number {
		return this.est.getCompactOut();
	}
	getActiveRent(): number {
		return this.rentActive;
	}
	getReuseTau(): number {
		return this.est.getTau();
	}
	getOffloadPrior(): number {
		return this.est.getOffloadPrior();
	}
	getSummaryRatio(): number {
		return this.est.getSummaryRatio();
	}

	onUserTurn(): void {
		this.#generation++;
		this.est.onUserTurn();
		this.foldAuthorized = false;
		this.foldOnlyLatch = false;
		this.rentActive = 0;
		this.activeSplitUnlocked = false;
		this.emergencyTailStartId = undefined;
		this.lastCliffHeadroom = undefined;
	}

	onReuseObserved(distanceSteps: number, isArchiveMiss = false): boolean | undefined {
		return this.est.observeReuse(distanceSteps, isArchiveMiss);
	}

	onOffloadOutcome(reread: boolean): void {
		this.est.observeOffload(reread);
	}

	resetStepBaseline(): void {
		this.est.resetStepBaseline();
	}

	onSurfaceDelta(deltaTokens: number): void {
		this.est.onSurfaceDelta(deltaTokens);
	}

	// A deterministic extract retires only the rent carried by the removed work.
	onLocalWorkPruned(pool: "done" | "active", remainingTokens: number, removedTokens: number): void {
		this.#generation++;
		const priorTokens = remainingTokens + Math.max(0, removedTokens);
		const fraction = Math.min(1, Math.max(0, remainingTokens / Math.max(1, priorTokens)));
		if (pool === "done") this.rentDone *= fraction;
		else this.rentActive *= fraction;
	}

	onCompacted(ev: CompactionObservation): void {
		this.#generation++;
		this.justCompacted = true;
		const reset =
			ev.kind === "native" ||
			(ev.kind === "append" && ev.removedTokens === 0 && ev.summaryTokens === 0);
		if (ev.kind !== "native") this.est.observeCompaction(ev);
		else this.est.observeCompaction({ kind: "append", removedTokens: 0, summaryTokens: 0 });
		if (reset || (ev.removedSummaryCount ?? 0) > 0 || ev.kind === "fold" || ev.pool === "fold") {
			this.rentSummary = this.rentMixed = 0;
			this.foldAuthorized = false;
			this.foldOnlyLatch = false;
		}
		if (ev.pool !== "fold" && !(ev.kind === "fold" && !ev.pool)) {
			if (ev.pool === "done") {
				this.rentDone = 0;
			} else {
				this.rentDone = 0;
				this.rentActive = 0;
				this.activeSplitUnlocked = false;
				this.emergencyTailStartId = undefined;
			}
		}
		this.lastUrgentHeadroom = undefined;
		this.lastCliffHeadroom = undefined;
	}

	// Keep proposed grants private. A filtered notice must leave the last
	// delivered authorization and all accrued rent available to the next step.
	#deliveries = new WeakMap<PolicyDecision, PendingDelivery>();
	#generation = 0;

	getNoticeWindowCheck(decision: PolicyDecision): PendingDelivery["checkWindow"] | undefined {
		const pending = this.#deliveries.get(decision);
		if (pending?.generation === this.#generation) return pending.checkWindow;
		return;
	}

	onNoticeDelivered(decision: PolicyDecision): void {
		const pending = this.#deliveries.get(decision);
		if (pending?.generation !== this.#generation) return;
		this.#generation++;
		this.#deliveries.delete(decision);
		Object.assign(this, pending.changes);
	}

	decide(
		nodes: readonly PolicyNode[],
		latestTokens: number,
		{
			quiet = false,
			postCompaction = false,
			allowUrgent = true,
			minimumRelief = 0,
			deferNotice = false,
		}: DecideOptions = {},
	): PolicyDecision {
		const generation = ++this.#generation;
		// Ignoring a notice paces delivery only. A committed edit also pauses rent.
		const freezeRent = this.justCompacted || postCompaction;
		const postCompactionCooldown = freezeRent || quiet;
		this.justCompacted = false;
		const readHardCap = this.cfg.readHardCapTokens ?? POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
		const cw = this.cfg.cacheWriteMultiplier ?? 1;
		this.est.observeStep(latestTokens, readHardCap);

		const inv = inventoryContext(nodes);
		// Preserve the full inventory. The host may rule out completed ranges
		// whose individual checkpoint costs exceed the available savings.
		const foldable = (n: PolicyNode) => n.foldable !== false;
		const completedNodes = inv.completedNodes.filter(foldable);
		const completedTokens = completedNodes.reduce((sum, n) => sum + n.tokens, 0);
		const tau = this.est.getTau();
		const { gMean, gP90, gMax } = this.est.getStepStats();
		const brakingMargin = this.est.getBrakingMargin(this.cfg.usableWindow, readHardCap);

		// --- 1. Emergent Protection via Global Prefix Optimum k* = argmax(tau*D(k) - E_rework(k)) ---
		const [rInRate, rCachedRate, rOutRate] = relativeRates(this.cfg.rates);
		const { preset, lambda } = this.settings;
		const rentCost = this.settings.rentCost ?? this.cfg.rentCost;
		const clamp = preset !== "paper-v1";
		const rCachedL3 = clamp ? Math.min(rCachedRate, 0.1 * rInRate) : rCachedRate;
		const rOutL3 = clamp ? Math.max(rOutRate, 50 * rCachedL3) : rOutRate;
		const l3Rates: PriceRates = [rInRate, rCachedL3, rOutL3];
		const kInReload = (rInRate * cw) / rCachedL3;
		const kRewriteRate = Math.max(0, kInReload - 1);

		const nAct = inv.activeWorkNodes.length;
		let bestK = 0;
		let bestVal = 0;
		let expectedReworkActive = 0;
		let cumD = 0;
		let cumQ = 0;
		let cumReload = 0;
		for (let k = 1; k <= nAct - 1; k++) {
			const node = inv.activeWorkNodes[k - 1];
			// Keep the real step distance and newest-work boundary.
			if (!foldable(node)) continue;
			const stepsAgo = nAct - k; // 1 for immediately preceding step
			const q = Math.exp(-stepsAgo / tau);
			const reloadTok = Math.min(node.tokens, readHardCap);
			cumD += node.tokens;
			cumQ += q;
			cumReload += q * reloadTok;
			const kRtBase = computeReworkCost(l3Rates, cw, Math.max(0, latestTokens - cumD), 0);
			const eRework = Math.min(1, cumQ) * kRtBase + (kInReload + tau) * cumReload;
			const netCumD = cumD * (1 - this.est.getSummaryRatio());
			const val = tau * netCumD - eRework;
			if (val > bestVal) {
				bestVal = val;
				bestK = k;
				expectedReworkActive = eRework;
			}
		}
		const activeOlderNodes = inv.activeWorkNodes.slice(0, bestK).filter(foldable);
		const protectedNodes = inv.activeWorkNodes.slice(bestK);
		const activeOlderTokens = activeOlderNodes.reduce((s, n) => s + n.tokens, 0);
		const protectedTokens = inv.activeTotalTokens - activeOlderTokens;

		// --- 2. Pure Expected-Value Economic Triggers ---
		const netDone = Math.max(0, completedTokens - this.est.expectedSummaryOut(completedTokens));
		const netActiveOnly = Math.max(0, activeOlderTokens - this.est.expectedSummaryOut(activeOlderTokens));
		const doneAndOlderTokens = completedTokens + activeOlderTokens;
		const netDoneAndOlder = Math.max(
			0,
			doneAndOlderTokens - this.est.expectedSummaryOut(doneAndOlderTokens),
		);
		const foldOut = this.est.expectedFoldOut(inv.summaryTokens);
		const netFold = inv.summaryTokens - foldOut;
		const incrementalOut =
			preset !== "paper-v1"
				? this.est.expectedFoldOut(inv.summaryTokens, true)
				: Math.max(0, foldOut - this.est.getCompactOut());
		const mixedNet = preset !== "paper-v1" ? inv.summaryTokens - incrementalOut : netFold;
		const hardHeadroom = this.cfg.usableWindow - latestTokens;
		const hardUrgent =
			allowUrgent &&
			hardHeadroom <= brakingMargin &&
			(this.lastUrgentHeadroom === undefined ||
				hardHeadroom <=
					this.lastUrgentHeadroom - Math.max(POLICY_PRIORS.USER_TURN_PADDING, Math.round(gP90)) ||
				hardHeadroom <= gMax + POLICY_PRIORS.USER_TURN_PADDING);

		const rent = (pool: RentInfo["pool"], savedTokens: number): number => {
			if (freezeRent || savedTokens <= 0) return 0;
			if (!rentCost) return savedTokens;
			const value = rentCost({
				pool,
				inputTokens: latestTokens,
				savedTokens,
				usableWindow: this.cfg.usableWindow,
			});
			if (!Number.isFinite(value) || value < 0) throw Error("Invalid rentCost result");
			return value;
		};
		const doneRent = rent("done", netDone);
		const activeRent = rent("active", netActiveOnly);
		const foldRent = rent("fold", netFold);
		const mixedRent = mixedNet === netFold ? foldRent : rent("fold", mixedNet);

		const delivery: DeliveryChanges = {};
		this.rentDone += doneRent;
		this.rentActive += activeRent;
		if (inv.summaryCount >= 2) {
			this.rentSummary += foldRent;
			this.rentMixed += mixedRent;
		} else {
			delivery.rentSummary = delivery.rentMixed = 0;
			delivery.foldAuthorized = false;
			delivery.foldOnlyLatch = false;
		}

		const compactOut = this.est.getCompactOut();
		const suffixDone =
			POLICY_PRIORS.SUFFIX_TEXT_TOKENS + inv.postDoneNonWorkTokens + inv.activeTotalTokens;
		const suffixActive = POLICY_PRIORS.SUFFIX_TEXT_TOKENS + protectedTokens;
		const cFixDone = computeFixedCompactionCost(l3Rates, cw, latestTokens, compactOut, suffixDone);
		const cFixActiveAll = computeFixedCompactionCost(l3Rates, cw, latestTokens, compactOut, suffixActive);
		const cFixFold =
			lambda *
			computeFixedCompactionCost(
				l3Rates,
				cw,
				latestTokens,
				foldOut,
				POLICY_PRIORS.SUFFIX_TEXT_TOKENS + inv.postSummarySuffixTokens,
			);

		const maxPaybackCalls = Math.max(
			POLICY_PRIORS.MIN_PAYBACK_CALLS,
			Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * tau),
		);
		const activeTotalCost = lambda * (cFixActiveAll + Math.round(expectedReworkActive));
		const doneMissRate = this.est.getDoneMissRate();
		const doneReworkCost = (removed: number): number =>
			doneMissRate > 0
				? Math.round(
						doneMissRate *
							computeReworkCost(
								l3Rates,
								cw,
								Math.max(0, latestTokens - removed),
								POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS,
							),
					)
				: 0;
		const doneTotalCost = lambda * (cFixDone + doneReworkCost(completedTokens));
		const donePaybackCalls = Math.max(
			POLICY_PRIORS.MIN_PAYBACK_CALLS,
			Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * this.est.getDonePaybackTau()),
		);
		const combinedRent = freezeRent || rentCost ? activeRent + doneRent : netDoneAndOlder;
		const paper = preset === "paper-v1";
		const economicReady =
			!postCompactionCooldown && (paper || latestTokens >= economicOccupancyFloor(this.cfg.usableWindow));
		const minRelief = paper ? 0 : minEconomicRelief(this.cfg.usableWindow);
		const activeReady =
			economicReady && activeOlderTokens > 0 && netDoneAndOlder > 0 && netDoneAndOlder >= minRelief;
		const doneDue =
			economicReady &&
			netDone > 0 &&
			netDone >= minRelief &&
			this.rentDone >= doneTotalCost &&
			doneRent * donePaybackCalls >= doneTotalCost;
		const activeDue =
			activeReady &&
			this.rentActive >= this.settings.activeWorkHysteresis * activeTotalCost &&
			combinedRent * maxPaybackCalls >= activeTotalCost;
		const foldDue =
			economicReady &&
			inv.summaryCount >= 2 &&
			netFold > 0 &&
			(netFold >= minRelief || (inv.summaryCount >= 4 && netFold >= 4000)) &&
			this.rentSummary >= cFixFold &&
			foldRent * maxPaybackCalls >= cFixFold;

		const canPiggyback = (deletedWorkTokens: number, workSuffixWithText: number): boolean => {
			if (inv.summaryCount < 2 || mixedNet <= 0) return false;
			const workNodeSuffix = Math.max(0, workSuffixWithText - POLICY_PRIORS.SUFFIX_TEXT_TOKENS);
			const extraRewrite = Math.max(
				0,
				inv.postSummarySuffixTokens - deletedWorkTokens - workNodeSuffix,
			);
			const deltaCost = Math.round((rOutL3 / rCachedL3) * incrementalOut + kRewriteRate * extraRewrite);
			return this.rentMixed >= lambda * Math.max(1, deltaCost);
		};

		// --- 3. Physical Hard-Window Valve vs Economic Pricing-Cliff Valve ---
		const cliff = this.cfg.cliff;
		const cliffMult = this.cfg.cliffMultiplier ?? POLICY_PRIORS.DEFAULT_CLIFF_MULT;
		const cliffHeadroom = cliff !== undefined ? cliff - latestTokens : Infinity;
		const cliffEligible =
			!quiet &&
			cliff !== undefined &&
			cliff < this.cfg.usableWindow &&
			cliffMult > 1 &&
			cliffHeadroom <= brakingMargin &&
			(this.lastCliffHeadroom === undefined ||
				cliffHeadroom <=
					this.lastCliffHeadroom - Math.max(POLICY_PRIORS.USER_TURN_PADDING, Math.round(gP90)));

		let mode: PolicyMode = "none";
		let selected: PolicyNode[] = [];
		let piggybackFold = false;
		let emergencyTailRelaxed = false;

		if (hardUrgent) {
			const neededRelief = Math.max(
				minimumRelief,
				gP90,
				latestTokens - (this.cfg.usableWindow - brakingMargin) + POLICY_PRIORS.USER_TURN_PADDING,
			);
			if (netDone >= neededRelief) {
				mode = "urgent";
				selected = completedNodes;
				delivery.rentDone = 0;
			} else if (netDoneAndOlder >= neededRelief) {
				mode = "urgent";
				selected = [...completedNodes, ...activeOlderNodes];
				delivery.rentDone = 0;
				delivery.rentActive = 0;
			} else if (
				netDoneAndOlder > 0 &&
				inv.summaryCount >= 2 &&
				netDoneAndOlder + mixedNet >= neededRelief
			) {
				// Combine unprotected work + summary fold BEFORE relaxing working-memory protection!
				mode = "urgent";
				selected = [...completedNodes, ...activeOlderNodes];
				piggybackFold = true;
				delivery.rentDone = 0;
				delivery.rentActive = 0;
				delivery.rentSummary = delivery.rentMixed = 0;
			} else {
				let emergencyPool: PolicyNode[] | undefined;
				let emergencyTailStart: string | undefined;
				let emergencyNet = 0;
				if (protectedNodes.length > 1) {
					const pool = [...completedNodes, ...activeOlderNodes];
					let gross = doneAndOlderTokens;
					let peel = 0;
					while (
						peel < protectedNodes.length - 1 &&
						gross - this.est.expectedSummaryOut(gross) < neededRelief
					) {
						const node = protectedNodes[peel++];
						if (!foldable(node)) continue;
						pool.push(node);
						gross += node.tokens;
					}
					const net = Math.max(0, gross - this.est.expectedSummaryOut(gross));
					if (net > 0) {
						emergencyPool = pool;
						emergencyTailStart = protectedNodes[peel]?.id;
						emergencyNet = net;
					}
				}
				// The braking target is best effort, but post-fold relief is a
				// hard floor, including for emergency and mixed fallback choices.
				const extra = inv.summaryCount >= 2 ? Math.max(0, mixedNet) : 0;
				if (
					inv.summaryCount >= 2 &&
					netFold >= neededRelief &&
					netFold > Math.max(emergencyNet, netDoneAndOlder)
				) {
					mode = "fold";
					selected = inv.summaryNodes;
					delivery.rentSummary = delivery.rentMixed = 0;
				} else if (
					emergencyPool &&
					emergencyNet > netDoneAndOlder &&
					emergencyNet + extra >= minimumRelief
				) {
					mode = "urgent";
					emergencyTailRelaxed = true;
					delivery.emergencyTailStartId = emergencyTailStart;
					selected = emergencyPool;
					delivery.rentDone = 0;
					delivery.rentActive = 0;
					if (emergencyNet < neededRelief && inv.summaryCount >= 2 && mixedNet > 0) {
						piggybackFold = true;
						delivery.rentSummary = delivery.rentMixed = 0;
					}
				} else if (netDoneAndOlder > 0 && netDoneAndOlder + extra >= minimumRelief) {
					mode = "urgent";
					selected = [...completedNodes, ...activeOlderNodes];
					delivery.rentDone = 0;
					delivery.rentActive = 0;
					if (netDoneAndOlder < neededRelief && inv.summaryCount >= 2 && mixedNet > 0) {
						piggybackFold = true;
						delivery.rentSummary = delivery.rentMixed = 0;
					}
				} else if (inv.summaryCount >= 2 && netFold > 0 && netFold >= minimumRelief) {
					mode = "fold";
					selected = inv.summaryNodes;
					delivery.rentSummary = delivery.rentMixed = 0;
				}
			}
		}

		const urgent = mode !== "none";
		if (mode === "none" && cliffEligible && cliff !== undefined) {
			const cliffDeltaPerTurn = latestTokens * (cliffMult - 1);
			const tryCliff = (net: number, cost: number): boolean => {
				if (net <= 0) return false;
				const subCliffSaved = Math.max(0, Math.min(net, cliff - (latestTokens - net)));
				return subCliffSaved > 0 && (subCliffSaved / Math.max(1, gMean)) * cliffDeltaPerTurn >= cost;
			};
			if (tryCliff(netDone, lambda * cFixDone)) {
				mode = "cliff";
				selected = completedNodes;
				delivery.rentDone = 0;
			} else if (tryCliff(netDoneAndOlder, activeTotalCost)) {
				mode = "cliff";
				selected = [...completedNodes, ...activeOlderNodes];
				delivery.rentDone = 0;
				delivery.rentActive = 0;
			} else if (inv.summaryCount >= 2 && tryCliff(netFold, cFixFold)) {
				mode = "fold";
				selected = inv.summaryNodes;
				delivery.rentSummary = delivery.rentMixed = 0;
			}
			if (mode !== "none") delivery.lastCliffHeadroom = cliffHeadroom;
		}

		if (mode === "none") {
			if (doneDue) {
				mode = "done";
				selected = completedNodes;
				delivery.rentDone = 0;
				if (canPiggyback(completedTokens, suffixDone)) {
					piggybackFold = true;
					delivery.rentSummary = delivery.rentMixed = 0;
				}
			} else if (
				activeDue ||
				(this.activeSplitUnlocked &&
					activeReady &&
					this.rentActive >= activeTotalCost &&
					combinedRent * maxPaybackCalls >= activeTotalCost)
			) {
				mode = "active";
				selected = [...completedNodes, ...activeOlderNodes];
				delivery.rentDone = 0;
				delivery.rentActive = 0;
				if (canPiggyback(doneAndOlderTokens, suffixActive)) {
					piggybackFold = true;
					delivery.rentSummary = delivery.rentMixed = 0;
				}
			} else if (foldDue) {
				mode = "fold";
				selected = inv.summaryNodes;
				delivery.rentSummary = delivery.rentMixed = 0;
			}
		}

		const removableTokens = selected.reduce((s, n) => s + n.tokens, 0);
		const shouldNotify = mode !== "none" && selected.length > 0 && removableTokens > 0;
		const candidateIds = shouldNotify ? selected.map((n) => n.id) : [];

		// A fresh selection replaces the previous grant. Only an emergency
		// selection may keep a boundary inside the normally protected suffix.
		if (shouldNotify) {
			delivery.foldOnlyLatch = mode === "fold";
			delivery.foldAuthorized = delivery.foldOnlyLatch || piggybackFold;
			delivery.activeSplitUnlocked = !delivery.foldOnlyLatch && selected.length > completedNodes.length;
			if (!emergencyTailRelaxed) delivery.emergencyTailStartId = undefined;
		}

		// Appends can move the optimum past an old emergency boundary. Retire
		// that exception and derive the grant and its public boundary together.
		const activeSplitUnlocked = delivery.activeSplitUnlocked ?? this.activeSplitUnlocked;
		const foldAuthorized = delivery.foldAuthorized ?? this.foldAuthorized;
		const foldOnlyLatch = delivery.foldOnlyLatch ?? this.foldOnlyLatch;
		const emergencyTailStartId = Object.hasOwn(delivery, "emergencyTailStartId")
			? delivery.emergencyTailStartId
			: this.emergencyTailStartId;
		let tailIndex = activeSplitUnlocked ? bestK : 0;
		if (emergencyTailStartId != null) {
			const offset = protectedNodes.findIndex((n) => n.id === emergencyTailStartId);
			if (offset < 0) delivery.emergencyTailStartId = undefined;
			else tailIndex += offset;
		}
		const effectiveTailStartId = inv.activeWorkNodes[tailIndex]?.id;
		const authorizedWorkIds = foldOnlyLatch
			? []
			: [
					...completedNodes,
					...inv.activeWorkNodes.slice(0, tailIndex).filter(foldable),
				].map((n) => n.id);
		const authorizedSummaryIds =
			foldAuthorized && inv.summaryCount >= 2 ? inv.summaryNodes.map((n) => n.id) : [];
		const authorizedIds =
			mode === "fold" || foldOnlyLatch
				? authorizedSummaryIds
				: [...authorizedSummaryIds, ...authorizedWorkIds];
		const allowedUpToId = shouldNotify
			? candidateIds[candidateIds.length - 1]
			: authorizedIds[authorizedIds.length - 1];

		const decision: PolicyDecision = {
			shouldNotify,
			mode: shouldNotify ? mode : "none",
			urgent: shouldNotify && urgent,
			cliff: shouldNotify && delivery.lastCliffHeadroom !== undefined,
			piggybackFold: shouldNotify && piggybackFold,
			emergencyTailRelaxed,
			tauSteps: +tau.toFixed(2),
			brakingMargin,
			protectedCount: nAct - activeOlderNodes.length,
			protectedTokens,
			activeOlderTokens,
			inventory: inv,
			removableTokens: shouldNotify ? removableTokens : 0,
			candidateIds,
			authorizedIds,
			authorizedWorkIds,
			authorizedSummaryIds,
			foldOnlyAuthorized: mode === "fold" || foldOnlyLatch,
			allowedUpToId,
			protectedTailStartId: effectiveTailStartId,
			notice: "",
		};
		decision.notice = renderDecisionNotice(decision);
		if (decision.urgent) {
			delivery.lastUrgentHeadroom = hardHeadroom;
			if (deferNotice) decision.urgentHeadroom = hardHeadroom;
		}
		if (deferNotice) {
			if (shouldNotify) {
				// Re-price a smaller, displayable offer using this step's rates and horizons.
				const checkWindow = (relief: number, removed: number, retained: number): boolean => {
					const output = mode === "fold" ? this.est.expectedFoldOut(removed) : compactOut;
					const fixed = computeFixedCompactionCost(
						l3Rates,
						cw,
						latestTokens,
						output,
						POLICY_PRIORS.SUFFIX_TEXT_TOKENS + retained,
					);
					const earned = (rentValue: number, total: number) =>
						rentValue * Math.min(1, relief / total);
					if (mode === "done") {
						const cost = lambda * (fixed + doneReworkCost(removed));
						return earned(this.rentDone, netDone) >= cost && relief * donePaybackCalls >= cost;
					}
					if (mode === "active") {
						const cost = lambda * (fixed + Math.round(expectedReworkActive));
						const factor = this.activeSplitUnlocked ? 1 : this.settings.activeWorkHysteresis;
						return (
							earned(this.rentActive, netDoneAndOlder) >= factor * cost &&
							relief * maxPaybackCalls >= cost
						);
					}
					return (
						earned(this.rentSummary, netFold) >= lambda * fixed &&
						relief * maxPaybackCalls >= lambda * fixed
					);
				};
				this.#deliveries.set(decision, { generation, changes: delivery, checkWindow });
			}
		} else {
			// Legacy callers also retire obsolete boundaries on a quiet step.
			Object.assign(this, delivery);
		}
		return decision;
	}
}

// ============================================================================
// LAYER 3: PURE OBEDIENT VIEW & MULTI-SPAN CONTIGUOUS GUARD
// ============================================================================

export function renderDecisionNotice(decision: PolicyDecision): string {
	if (!decision.shouldNotify) return "";
	const k = (decision.removableTokens / 1000).toFixed(1);
	if (decision.mode === "fold") {
		return `[Penro Loop] ${decision.inventory.summaryCount} summaries (${k}K) eligible to fold.`;
	}
	const extra = decision.piggybackFold
		? ` (+ piggyback fold ${decision.inventory.summaryCount} summaries)`
		: "";
	return `[Penro Loop] ${decision.mode}: ${decision.candidateIds.length} nodes (${k}K) eligible up to ${decision.allowedUpToId}${extra}.`;
}

function sequenceError(allowed: readonly string[], requested: readonly string[], kind: string): string | null {
	if (requested.length < 2) return null;
	const order = new Map(allowed.map((id, i) => [id, i]));
	const indices = requested.map((id) => order.get(id) as number).sort((a, b) => a - b);
	for (let i = 1; i < indices.length; i++) {
		const prev = indices[i - 1];
		if (indices[i] === prev) return `Duplicate ${kind} group: ${allowed[prev]}`;
		if (indices[i] !== prev + 1)
			return `Invalid non-contiguous fold boundary: ${kind} skips ${allowed[prev + 1]} after ${allowed[prev]}`;
	}
	return null;
}

/** Work and summary IDs each follow surface order, not their numeric suffixes. */
export function deletionBoundaryError(
	decision: PolicyDecision,
	requestedIds: readonly string[],
): string | null {
	if (!requestedIds.length || !decision.authorizedIds.length) return "No authorized fold range";
	const summaries = decision.authorizedSummaryIds;
	const work = decision.mode === "fold" || decision.foldOnlyAuthorized ? [] : decision.authorizedWorkIds;
	const summarySet = new Set(summaries);
	const workSet = new Set(work);
	const reqSum: string[] = [];
	const reqWork: string[] = [];
	for (const id of requestedIds) {
		if (summarySet.has(id)) reqSum.push(id);
		else if (workSet.has(id)) reqWork.push(id);
		else return "Protected fold range";
	}
	return sequenceError(summaries, reqSum, "summary") ?? sequenceError(work, reqWork, "work");
}

export function validateDeletionBoundary(
	decision: PolicyDecision,
	requestedIds: readonly string[],
): boolean {
	return deletionBoundaryError(decision, requestedIds) === null;
}

export { DEFAULT_ACTIVE_WORK_HYSTERESIS };
