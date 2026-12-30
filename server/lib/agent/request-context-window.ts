import { type ContextUsageSnapshot, withContextWindow } from "@shared/context-usage";
import { withoutModelMetadataSnapshot } from "../model-catalog";
import {
	getAnthropicProviderConfig,
	getModelContextWindow,
	resolveModelProtocol,
} from "../settings";
import { getAnthropicEffectiveContextWindow } from "./anthropic-provider";

/** The window a request to this source is measured against, as its adapter works it out. */
export function requestContextWindow(model: string, provider: string): number | null {
	const protocol = resolveModelProtocol(provider, model) ?? "anthropic-messages";
	const anthropic =
		protocol === "anthropic-messages" ? getAnthropicProviderConfig(provider) : undefined;
	return anthropic
		? getAnthropicEffectiveContextWindow(model, anthropic)
		: getModelContextWindow(model, provider);
}

/** Compaction concerns the next request. Leave the running attempt's metadata and API row frozen. */
export function usageInCurrentWindow(
	snapshot: ContextUsageSnapshot | null | undefined,
	model: string | undefined,
	provider: string | undefined,
): ContextUsageSnapshot | undefined {
	if (!snapshot || !model || !provider) return snapshot ?? undefined;
	const window = withoutModelMetadataSnapshot(() => requestContextWindow(model, provider));
	return withContextWindow(snapshot, window);
}
