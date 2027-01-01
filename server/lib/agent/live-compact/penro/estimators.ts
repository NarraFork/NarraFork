// Derived from Penro Loop v1.2.1 (via dsh-live-compact v1.4.3) by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see licenses/extra/penro-loop.txt. Adapted for NarraFork Live Compact.
/**
 * Bounded cold-start & online-adaptive estimators for Penro Loop paper-v1.
 *
 * Isolates all empirical cold-start priors, online smoothing, Winsorization and strict
 * [min, max] anti-oscillation clamps away from the economic decision logic.
 */
import { POLICY_PRIORS, resolvePreset } from "./priors";

function clamp(v: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, v));
}

export interface CompactionObservation {
	kind: "append" | "fold" | "delete" | "native" | string;
	removedTokens: number;
	summaryTokens: number;
	compactionOutputTokens?: number;
	pool?: "done" | "active" | "fold" | string;
	removedSummaryTokens?: number;
	removedSummaryCount?: number;
}

export interface StepStats {
	gMean: number;
	gP90: number;
	gMax: number;
}

/**
 * Self-contained online estimator bank with strict [min, max] bounds and Winsorization.
 * Zero knowledge of policy rules or deletion guards.
 */
export class SessionEstimators {
	tau: number = POLICY_PRIORS.INIT_REUSE_TAU;
	baseTau: number = POLICY_PRIORS.INIT_REUSE_TAU;
	deltas: number[] = [...POLICY_PRIORS.INIT_STEP_DELTAS];
	offloadAlpha: number = POLICY_PRIORS.INIT_OFFLOAD_ALPHA;
	offloadBeta: number = POLICY_PRIORS.INIT_OFFLOAD_BETA;
	ewmaCompactOut: number = POLICY_PRIORS.INIT_COMPACT_OUT;
	ewmaSummaryRatio: number = POLICY_PRIORS.INIT_SUMMARY_RATIO;
	ewmaFoldRatio: number = POLICY_PRIORS.INIT_FOLD_RATIO;
	prevLatest: number | undefined;
	stageCalls = 0;
	doneCompactions = 0;
	archiveMisses = 0;

	paper: boolean;
	experimental: boolean;
	missedThisTurn = false;
	mixedRatio: number = POLICY_PRIORS.INIT_FOLD_RATIO;
	carrySteps = 10;
	intervalSteps = 0;
	offloadDiscounts = 0;

	constructor(preset?: string) {
		const resolved = resolvePreset(preset);
		this.paper = resolved === "paper-v1";
		this.experimental = resolved === "experimental";
	}

	getCarrySteps(): number {
		return Math.round(this.experimental ? this.carrySteps : this.tau);
	}

	// Each offload contributes one trial. A late success changes its outcome in place.
	registerOffload(): number | undefined {
		if (!this.experimental) return undefined;
		this.observeOffload(false);
		return this.offloadDiscounts;
	}

	registerReread(registeredAt = this.offloadDiscounts): void {
		if (!this.experimental) return;
		// Transfer only the original trial's remaining weight after intervening discounts.
		const cap = POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N;
		if (!Number.isFinite(registeredAt) || registeredAt > this.offloadDiscounts) return;
		const weight = Math.min(this.offloadBeta, ((cap - 1) / cap) ** (this.offloadDiscounts - registeredAt));
		this.offloadBeta -= weight;
		this.offloadAlpha += weight;
	}

	getTau(): number {
		return this.tau;
	}
	getDonePaybackTau(): number {
		return this.baseTau;
	}
	getCompactOut(): number {
		return this.ewmaCompactOut;
	}
	getSummaryRatio(): number {
		return this.ewmaSummaryRatio;
	}
	getFoldRatio(): number {
		return this.ewmaFoldRatio;
	}
	getDoneMissRate(): number {
		if (this.experimental) return Math.min(3.0, this.archiveMisses / Math.max(1, this.doneCompactions));
		return this.archiveMisses === 0
			? 0
			: Math.min(3.0, this.archiveMisses / Math.min(4, Math.max(1, this.doneCompactions)));
	}

	getOffloadPrior(): number {
		const total = this.offloadAlpha + this.offloadBeta;
		const raw = this.offloadAlpha / total;
		const uncertaintyFloor = 1 / (Math.min(POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N, total) + 2);
		return clamp(Math.max(raw, uncertaintyFloor), uncertaintyFloor, POLICY_PRIORS.OFFLOAD_Q_MAX);
	}

	onUserTurn(): void {
		if (this.experimental) {
			if (!this.missedThisTurn) {
				this.tau = this.baseTau + (this.tau - this.baseTau) * POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY;
			}
			this.decayFeedback();
		}
		this.stageCalls = 0;
		this.missedThisTurn = false;
	}

	decayFeedback(): void {
		// Half-life of about seven turns or completed-work compactions.
		this.archiveMisses *= POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY;
		this.doneCompactions *= POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY;
	}

	resetStepBaseline(): void {
		this.prevLatest = undefined;
	}

	onSurfaceDelta(deltaTokens: number): void {
		if (this.prevLatest !== undefined) this.prevLatest = Math.max(0, this.prevLatest + deltaTokens);
	}

	observeStep(latestTokens: number, readHardCap: number): void {
		this.intervalSteps++;
		this.stageCalls += 1;
		if (this.prevLatest !== undefined) {
			const delta = latestTokens - this.prevLatest;
			if (delta > 0) {
				// Winsorize single-step outlier at readHardCap.
				this.deltas.push(Math.min(readHardCap, delta));
				if (this.deltas.length > POLICY_PRIORS.DELTA_WINDOW_LEN) this.deltas.shift();
			}
		}
		this.prevLatest = latestTokens;
	}

	/** Online adaptation of reuse horizon tau with Winsorization, rate damping and [TAU_MIN, TAU_MAX] clamp. */
	observeReuse(distanceSteps: number, isArchiveMiss = false): boolean | undefined {
		if (isArchiveMiss) {
			if (this.experimental && this.missedThisTurn) return false;
			this.missedThisTurn = true;
			this.archiveMisses++;
		}
		if (distanceSteps <= 0) return;
		const stageBounded =
			!isArchiveMiss && this.stageCalls > 0 ? Math.min(distanceSteps, this.stageCalls) : distanceSteps;
		// Winsorize single-sample outlier before mapping to tau.
		const winsorized = Math.min(POLICY_PRIORS.TAU_MAX, stageBounded);
		const mapped = winsorized / Math.LN2;
		const target = isArchiveMiss ? this.tau * POLICY_PRIORS.ARCHIVE_MISS_BOOST : mapped;
		const rawNext = POLICY_PRIORS.EWMA_TAU_ALPHA * target + (1 - POLICY_PRIORS.EWMA_TAU_ALPHA) * this.tau;
		const dampedDelta = clamp(
			rawNext - this.tau,
			-POLICY_PRIORS.TAU_MAX_STEP_DELTA,
			POLICY_PRIORS.TAU_MAX_STEP_DELTA,
		);
		this.tau = clamp(this.tau + dampedDelta, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX);
		if (!isArchiveMiss) {
			const rawBase =
				POLICY_PRIORS.EWMA_TAU_ALPHA * mapped + (1 - POLICY_PRIORS.EWMA_TAU_ALPHA) * this.baseTau;
			const baseDelta = clamp(
				rawBase - this.baseTau,
				-POLICY_PRIORS.TAU_MAX_STEP_DELTA,
				POLICY_PRIORS.TAU_MAX_STEP_DELTA,
			);
			this.baseTau = clamp(this.baseTau + baseDelta, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX);
		}
		return;
	}

	/** Beta-Binomial update with strict effective sample cap <= OFFLOAD_MAX_EFFECTIVE_N (20). */
	observeOffload(reread: boolean): void {
		const total = this.offloadAlpha + this.offloadBeta;
		if (total + 1 > POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N) {
			const scale = (POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N - 1) / total;
			if (this.experimental) this.offloadDiscounts++;
			this.offloadAlpha *= scale;
			this.offloadBeta *= scale;
		}
		if (reread) this.offloadAlpha += 1;
		else this.offloadBeta += 1;
	}

	/** Updates compaction output & ratios; ignores pure-delete (summaryTokens=0) so ratios never collapse to 0. */
	observeCompaction(obs: CompactionObservation): void {
		if (this.experimental && this.intervalSteps > 0) {
			this.carrySteps =
				0.7 * this.carrySteps + 0.3 * Math.min(POLICY_PRIORS.MAX_CARRY_STEPS, this.intervalSteps);
			this.intervalSteps = 0;
		}
		if (
			(obs.removedTokens !== 0 || obs.summaryTokens !== 0) &&
			(obs.pool === "done" || (obs.kind === "append" && !obs.pool))
		) {
			if (this.experimental) this.decayFeedback();
			this.doneCompactions++;
		}
		const outTok = obs.compactionOutputTokens ?? obs.summaryTokens;
		if (obs.kind !== "delete" && outTok > 0 && !(!this.paper && obs.kind === "fold")) {
			const clampedOut = clamp(outTok, POLICY_PRIORS.COMPACT_OUT_MIN, POLICY_PRIORS.COMPACT_OUT_MAX);
			this.ewmaCompactOut = clamp(
				POLICY_PRIORS.EWMA_RATIO_ALPHA * clampedOut +
					(1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) * this.ewmaCompactOut,
				POLICY_PRIORS.COMPACT_OUT_MIN,
				POLICY_PRIORS.COMPACT_OUT_MAX,
			);
		}
		if (obs.kind !== "delete" && obs.removedTokens > 0 && obs.summaryTokens > 0) {
			const ratio = obs.summaryTokens / obs.removedTokens;
			if (obs.kind === "fold") {
				// Attribute only output beyond the raw-work prediction to a piggyback fold.
				const mixed = obs.pool === "active" || obs.pool === "done";
				const summaries =
					obs.removedSummaryTokens ?? (mixed ? obs.removedTokens / 2 : obs.removedTokens);
				if (!this.paper && summaries > 0 && summaries < obs.removedTokens) {
					const incremental = obs.summaryTokens - this.expectedSummaryOut(obs.removedTokens - summaries);
					const alpha = POLICY_PRIORS.EWMA_RATIO_ALPHA;
					this.mixedRatio += alpha * (clamp(incremental / summaries, 0, 2) - this.mixedRatio);
					return;
				}
				const upper = !this.paper ? 2 : POLICY_PRIORS.FOLD_RATIO_MAX;
				const clamped = clamp(ratio, POLICY_PRIORS.FOLD_RATIO_MIN, upper);
				this.ewmaFoldRatio = clamp(
					POLICY_PRIORS.EWMA_RATIO_ALPHA * clamped +
						(1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) * this.ewmaFoldRatio,
					POLICY_PRIORS.FOLD_RATIO_MIN,
					upper,
				);
			} else {
				const clamped = clamp(ratio, POLICY_PRIORS.SUMMARY_RATIO_MIN, POLICY_PRIORS.SUMMARY_RATIO_MAX);
				this.ewmaSummaryRatio = clamp(
					POLICY_PRIORS.EWMA_RATIO_ALPHA * clamped +
						(1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) * this.ewmaSummaryRatio,
					POLICY_PRIORS.SUMMARY_RATIO_MIN,
					POLICY_PRIORS.SUMMARY_RATIO_MAX,
				);
			}
		}
	}

	getStepStats(): StepStats {
		const sorted = [...this.deltas].sort((a, b) => a - b);
		const n = sorted.length;
		return {
			gMean: sorted.reduce((s, v) => s + v, 0) / n,
			gP90: sorted[Math.min(n - 1, Math.floor(0.9 * n))],
			gMax: sorted[n - 1],
		};
	}

	/** Strictly bounded braking margin: [min(readHardCap, 0.35*W), min(2*readHardCap, 0.35*W)]. */
	getBrakingMargin(usableWindow: number, readHardCap: number): number {
		const { gP90, gMax } = this.getStepStats();
		const winCap = Math.max(1, Math.round(POLICY_PRIORS.MAX_BRAKING_FRACTION * usableWindow));
		const upperCap = Math.min(winCap, POLICY_PRIORS.MAX_BRAKING_READS * readHardCap);
		const lowerFloor = Math.min(upperCap, readHardCap);
		const raw =
			Math.max(Math.round(POLICY_PRIORS.BRAKING_P90_MULT * gP90), gMax) + POLICY_PRIORS.USER_TURN_PADDING;
		return clamp(raw, lowerFloor, upperCap);
	}

	expectedSummaryOut(removedTokens: number): number {
		return Math.min(POLICY_PRIORS.COMPACT_OUT_MAX, Math.round(removedTokens * this.ewmaSummaryRatio));
	}

	expectedFoldOut(summaryTokens: number, mixed = false): number {
		const ratio = mixed && !this.paper ? this.mixedRatio : this.ewmaFoldRatio;
		return Math.min(POLICY_PRIORS.FOLD_OUTPUT_CAP, Math.round(summaryTokens * ratio));
	}
}
