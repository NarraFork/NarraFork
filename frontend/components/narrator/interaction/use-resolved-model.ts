import type { RuntimeModelSummary } from "@shared/model-runtime";
import {
	FOLLOW_PARENT_MODEL,
	isAutoModelOptionValue,
	type ModelOption,
} from "../../../lib/constants";

/**
 * The model reference capability/display resolution should see.
 *
 * A follow-parent subagent stores the `__parent__` sentinel, which no
 * provider-prefix parse can read — every derivation on it (Codex/fast-mode
 * controls, context thresholds, quota lookups) silently degrades. The server
 * reports what the reference actually resolved to (`modelInheritance.model`,
 * itself possibly `__default__`), so that reference is the right input. Without an inheritance
 * report the sentinel passes through unchanged, preserving the previous
 * degraded state rather than guessing.
 */
export function capabilityModelReference(
	narratorModel: string | null | undefined,
	inheritanceModel: string | null | undefined,
	runtimeModel?: { model?: unknown; concreteValue?: unknown } | null,
): string | null | undefined {
	const reference =
		narratorModel === FOLLOW_PARENT_MODEL && inheritanceModel ? inheritanceModel : narratorModel;
	// An `auto:` value is served by whichever source routing picked, which can change between
	// turns. The server reports the concrete `<prefix>:<model>` its last turn used (only while
	// the selection is still the same value), so quota, balance and capability lookups follow
	// the source actually in use rather than the first one in the list.
	const served =
		typeof runtimeModel?.concreteValue === "string"
			? runtimeModel.concreteValue.trim()
			: typeof runtimeModel?.model === "string"
				? runtimeModel.model.trim()
				: "";
	return isAutoModelOptionValue(reference ?? "") && served.includes(":") ? served : reference;
}

export interface UseResolvedModelResult {
	resolvedModel: string;
	resolvedProvider: string;
	resolvedBareModel: string;
	resolvedModelOption: ModelOption | undefined;
}

/** Unobserved automatic routes stay unknown instead of borrowing their first candidate. */
export function runtimeSummaryToResolvedModel(
	summary: RuntimeModelSummary | null | undefined,
): UseResolvedModelResult {
	const resolvedModel = summary?.concreteValue ?? "";
	return {
		resolvedModel,
		resolvedProvider: summary?.resolvedProvider ?? "",
		resolvedBareModel: summary?.resolvedBareModel ?? "",
		resolvedModelOption:
			summary && resolvedModel
				? {
						value: resolvedModel,
						label: summary.selection.label,
						provider: summary.resolvedProvider ?? undefined,
						channel: summary.channel,
						bareModel: summary.capabilities?.bareModel ?? summary.resolvedBareModel ?? undefined,
						channelType: summary.capabilities?.channelType ?? undefined,
						...(Array.isArray(summary.effortLevels) ? { effortLevels: summary.effortLevels } : {}),
					}
				: undefined,
	};
}
