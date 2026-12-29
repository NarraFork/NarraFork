import { ANTIGRAVITY_PROVIDER } from "@shared/antigravity";
import { FOLLOW_PARENT_MODEL } from "@shared/model-selection";
import { pluginProviderRegistry } from "../../services/plugin-provider-registry";
import { cachedAgyModels } from "../agent/agy/agy-models";
import { isAgyEnabled } from "../agent/agy/agy-settings";
import { codexAccountScope, isCodexPrefix } from "../codex-groups";
import { getCodexManager } from "../codex-manager";
import { canonicalCatalogModelId } from "../model-catalog";
import { configuredModelSelection } from "./provider";
import type { NarraForkSettings } from "./types";

/** true/false are proven cached configuration facts; null is unknown, never execution routing. */
export function runtimeModelReadiness(source: NarraForkSettings, value: string): boolean | null {
	if (value === FOLLOW_PARENT_MODEL) return null;
	const selection = configuredModelSelection(value, source);
	if (!selection) return false;
	if (selection.kind === "auto") return canonicalCatalogModelId(selection.modelId) ? null : false;
	// Bare model aliases need the execution resolver. Do not infer a provider on this read path.
	if (selection.kind === "legacy") return null;
	const prefix = selection.provider;
	if (source.agent.disabledProviders?.includes(prefix)) return false;
	if (isCodexPrefix(source, prefix))
		return getCodexManager().hasConfiguredCredentials(codexAccountScope(source, prefix));
	if (prefix === "tokendance") return !source.tokendance?.disabled && !!source.tokendance?.apiKey;
	if (prefix === "CommandCode" || prefix === "commandcode" || prefix === "command-code")
		return source.commandCode?.disabled ? false : source.commandCode?.apiKey ? true : null;
	if (prefix === ANTIGRAVITY_PROVIDER && isAgyEnabled(source.antigravity))
		return cachedAgyModels(source.antigravity).length > 0 || null;
	for (const providers of [
		source.customApiProviders,
		source.nugProviders,
		source.openaiProviders,
		source.anthropicProviders,
		source.geminiProviders,
	]) {
		const provider = providers?.find((entry) => entry.prefix === prefix || entry.id === prefix);
		if (provider) return !provider.disabled && !!provider.apiKey;
	}
	// Plugins own their readiness; factory existence alone cannot prove its credentials valid.
	try {
		return pluginProviderRegistry.hasAdapterFactory(prefix) ? null : false;
	} catch {
		return false; // Prefix is not registered. No plugin factory or routing is invoked.
	}
}
