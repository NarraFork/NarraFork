/**
 * Live Compact status for one narrator: effective switch, counters and the Penro
 * controller snapshot. Shared by the `LiveCompact` tool (`stats` / `config` actions) and
 * the narrator HTTP route behind the composer status pill.
 */
import { settings } from "../../settings";
import { loadLiveCompactState, saveLiveCompactState, type LiveCompactCounters } from "./state";

export interface LiveCompactStats {
	/** Effective for this narrator: the per-session override over the global switch. */
	enabled: boolean;
	globalEnabled: boolean;
	/** Per-session override: true / false, or null when it inherits the global switch. */
	overrideEnabled: boolean | null;
	preset: string;
	step: number;
	folds: number;
	counters: LiveCompactCounters;
	tau: number | null;
	offloadPrior: number | null;
	rent: { done: number; active: number; summary: number } | null;
	lastDecision: { mode: string; urgent: boolean; authorizedCount: number } | null;
}

export function liveCompactGlobalEnabled(): boolean {
	return settings.agent?.liveCompact?.enabled === true;
}

/**
 * Whether Live Compact runs for this narrator (and the LiveCompact tool is declared).
 * Without a narrator id only the global switch counts.
 */
export function liveCompactEnabledFor(narratorId?: string): boolean {
	const raw = settings.agent?.liveCompact;
	if (!raw) return false;
	if (!narratorId) return raw.enabled === true;
	const state = loadLiveCompactState(narratorId);
	if (state.overrideEnabled === false) return false;
	if (state.overrideEnabled === true) return true;
	return raw.enabled === true;
}

export function liveCompactStats(narratorId: string): LiveCompactStats {
	const state = loadLiveCompactState(narratorId);
	const globalEnabled = liveCompactGlobalEnabled();
	const overrideEnabled = state.overrideEnabled ?? null;
	const est = state.estimators;
	const last = state.lastDecision;
	return {
		enabled: liveCompactEnabledFor(narratorId),
		globalEnabled,
		overrideEnabled,
		preset: state.preset ?? settings.agent?.liveCompact?.preset ?? "latest",
		step: state.step,
		folds: state.folds.length,
		counters: { ...state.counters },
		tau: est ? est.tau : null,
		offloadPrior: est ? est.offloadAlpha / (est.offloadAlpha + est.offloadBeta) : null,
		rent: state.controller
			? {
					done: state.controller.rentDone,
					active: state.controller.rentActive,
					summary: state.controller.rentSummary,
				}
			: null,
		lastDecision: last
			? {
					mode: last.mode,
					urgent: last.urgent,
					authorizedCount: last.authorizedIds.length,
				}
			: null,
	};
}

/** Set the per-session override (`null` inherits the global switch again). */
export function setLiveCompactOverride(
	narratorId: string,
	value: boolean | null,
): LiveCompactStats {
	const state = loadLiveCompactState(narratorId);
	state.overrideEnabled = value;
	saveLiveCompactState(narratorId, state);
	return liveCompactStats(narratorId);
}
