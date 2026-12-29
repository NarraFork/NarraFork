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
