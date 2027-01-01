// Derived from Penro Loop v1.2.1 (via dsh-live-compact v1.4.3) by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see licenses/extra/penro-loop.txt. Adapted for NarraFork Live Compact.

export const DEFAULT_ACTIVE_WORK_HYSTERESIS = 2;

export const lightModel = { preset: "latest", lambda: 2, fidelityContract: true } as const;

export const fidelityContract = [
	"Preserve the latest request and all binding constraints.",
	"Keep exact names, numbers, units and source references.",
	"Distinguish observations from assumptions and proposals.",
	"Record unresolved questions, failures and next actions.",
	"Check original evidence before correcting a fact.",
].join("\n");

export type PenroPreset = "latest" | "paper-v1" | "experimental";

export function resolvePreset(value: string | undefined = "latest"): PenroPreset {
	if (value === "vnext") return "latest";
	if (value === "latest" || value === "paper-v1" || value === "experimental") return value;
	throw Error("Unknown preset. Choose latest, vnext, experimental or paper-v1.");
}

/**
 * Centralized prior & constant registry (zero inline magic numbers outside this table).
 * Cold-start priors are measured from real conversation and coding logs and adapted online.
 */
export const POLICY_PRIORS = {
	// --- [Empirical Cold-Start Prior & Anti-Oscillation Bounds] ---
	INIT_REUSE_TAU: 10,
	TAU_MIN: 4,
	TAU_MAX: 40,
	TAU_MAX_STEP_DELTA: 8,
	EWMA_TAU_ALPHA: 0.25,
	ARCHIVE_FEEDBACK_DECAY: 0.9,
	ARCHIVE_MISS_BOOST: 1.35,

	INIT_STEP_DELTAS: [480, 915, 1584, 2024],
	DELTA_WINDOW_LEN: 20,

	INIT_OFFLOAD_ALPHA: 1,
	INIT_OFFLOAD_BETA: 9,
	OFFLOAD_MAX_EFFECTIVE_N: 20,
	DEFAULT_PREVIEW_TOKENS: 650,
	PREVIEW_METADATA_FLOOR_TOKENS: 90,
	DEFAULT_RELOAD_SLICE_TOKENS: 1000,
	MIN_PAYBACK_CALLS: 20,
	PAYBACK_TAU_MULT: 3,
	ERROR_INGRESS_FLOOR_TOKENS: 8000,
	OFFLOAD_Q_MAX: 0.85,
	MAX_CARRY_STEPS: 128,

	INIT_COMPACT_OUT: 1000,
	COMPACT_OUT_MIN: 300,
	COMPACT_OUT_MAX: 4500,
	INIT_SUMMARY_RATIO: 0.08,
	SUMMARY_RATIO_MIN: 0.03,
	SUMMARY_RATIO_MAX: 0.35,
	INIT_FOLD_RATIO: 0.4,
	FOLD_RATIO_MIN: 0.15,
	FOLD_RATIO_MAX: 0.7,
	EWMA_RATIO_ALPHA: 0.3,

	// --- [Exact Price Accounting] ---
	ACTIVE_SKI_RENTAL_MULT: DEFAULT_ACTIVE_WORK_HYSTERESIS,
	DEFAULT_CLIFF_MULT: 2,
	ROUNDTRIP_IN_TOKENS: 400,
	ROUNDTRIP_OUT_TOKENS: 350,
	SUFFIX_TEXT_TOKENS: 600,
	USER_TURN_PADDING: 400,

	// --- [Physical Engineering Cap] ---
	DEFAULT_READ_HARD_CAP: 12000,
	MAX_BRAKING_READS: 2,
	MAX_BRAKING_FRACTION: 0.35,
	BRAKING_P90_MULT: 2,
	FOLD_OUTPUT_CAP: 4500,
} as const;

export type RentPool = "done" | "active" | "fold";

export interface RentInfo {
	pool: RentPool;
	inputTokens: number;
	savedTokens: number;
	usableWindow: number;
}

export interface PenroPolicyOptions {
	preset?: string;
	lambda?: number;
	conservatism?: number;
	rentCost?: (info: RentInfo) => number;
	activeWorkHysteresis?: number;
}

export interface PenroPolicySettings {
	preset: PenroPreset;
	lambda: number;
	activeWorkHysteresis: number;
	rentCost?: (info: RentInfo) => number;
}

export function policySettings(
	options: PenroPolicyOptions = {},
	defaultLambda = 1,
): PenroPolicySettings {
	const preset = resolvePreset(options.preset);
	if (preset === "paper-v1")
		return {
			preset,
			lambda: 1,
			activeWorkHysteresis: DEFAULT_ACTIVE_WORK_HYSTERESIS,
			rentCost: undefined,
		};
	const {
		lambda,
		conservatism,
		rentCost,
		activeWorkHysteresis = DEFAULT_ACTIVE_WORK_HYSTERESIS,
	} = options;
	if (!Number.isFinite(activeWorkHysteresis) || activeWorkHysteresis <= 0)
		throw Error("Invalid activeWorkHysteresis: expected a positive finite number");
	if (lambda !== undefined && conservatism !== undefined && lambda !== conservatism)
		throw Error("Conflicting conservatism and lambda");
	const multiplier = conservatism ?? lambda ?? defaultLambda;
	if (!Number.isFinite(multiplier) || multiplier <= 0) throw Error("Invalid conservatism");
	if (rentCost !== undefined && typeof rentCost !== "function") throw Error("Invalid rentCost");
	return { preset, lambda: multiplier, activeWorkHysteresis, rentCost };
}
