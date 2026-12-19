import {
	type FastModeTier,
	normalizeFastModeOverride,
	resolveFastModeTier,
} from "@shared/fast-mode";
import type { RuntimeModelSummary } from "@shared/model-runtime";

/** Older servers only advertise the concrete channel, which supports the original shortcut. */
export function runtimeFastModeTiers(summary?: RuntimeModelSummary): readonly FastModeTier[] {
	return (
		summary?.fastModeTiers ?? (summary?.capabilities?.channelType === "codex" ? ["priority"] : [])
	);
}

export interface FastModePresentationInput {
	fastModeOverride?: unknown;
	effectiveFastMode?: unknown;
	effectiveFastModeTier?: unknown;
	fastModeSource?: unknown;
}

/** Older details can resolve explicit choices, but never another user's inherited default. */
export function fastModePresentation(input: FastModePresentationInput) {
	const override = normalizeFastModeOverride(input.fastModeOverride);
	const hasEffectiveValue = typeof input.effectiveFastMode === "boolean";
	let tier = resolveFastModeTier(override, false);
	if (hasEffectiveValue) {
		const enabledTier = input.effectiveFastModeTier === "ultrafast" ? "ultrafast" : "priority";
		tier = input.effectiveFastMode ? enabledTier : null;
	}
	return {
		override,
		tier,
		sourceUnavailable:
			override === "inherit" && (input.fastModeSource === "unavailable" || !hasEffectiveValue),
	};
}

export function fastModeDetailLabel(
	input: FastModePresentationInput,
	isSubagent: boolean,
	t: (key: string, options?: Record<string, unknown>) => string,
) {
	const { override, tier, sourceUnavailable } = fastModePresentation(input);
	const state =
		tier === "ultrafast" ? t("fast_mode_ultrafast") : tier ? t("details.on") : t("details.off");
	if (override !== "inherit") return t("details.fastModeIndependent", { state });
	if (sourceUnavailable) return t("fast_mode_source_unavailable");
	return t(isSubagent ? "details.fastModePrimary" : "details.fastModeInherited", { state });
}

/** Details normalize subagent identity to a variant; accept the persisted type for snapshots. */
export function isFastModeSubagent(input: { variant?: unknown; type?: unknown }) {
	return (
		(typeof input.variant === "string" && input.variant.startsWith("subagent:")) ||
		input.type === "subagent"
	);
}
