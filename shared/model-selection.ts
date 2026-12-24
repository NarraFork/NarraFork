import { AUTO_MODEL_PREFIX, autoModelValue } from "./auto-model";
import { parseModelId } from "./model-id";
import { FOLLOW_PARENT_MODEL } from "./model-inheritance";

export { FOLLOW_PARENT_MODEL };
export const FOLLOW_DEFAULT_MODEL = "__default__";
export const FOLLOW_SUMMARY_MODEL = "__summary__";
/** Migration tombstone. It must never be interpreted as a provider or a default. */
export const UNAVAILABLE_MODEL_PREFIX = "__unavailable__:";

/** A complete `provider:model` binding. A prefix is free text (settings only forbid a colon and
 * trim it), so inner spaces are legal; surrounding ones, line breaks and controls are not. */
export const MODEL_BINDING_PATTERN =
	/^(?!\s)[^:\p{Cc}\u2028\u2029]+(?<!\s):[^\p{Cc}\u2028\u2029]+$/u;
const PROVIDER_PATTERN = /^(?!\s)[^:\p{Cc}\u2028\u2029]+(?<!\s)$/u;

const references = {
	default: FOLLOW_DEFAULT_MODEL,
	summary: FOLLOW_SUMMARY_MODEL,
	parent: FOLLOW_PARENT_MODEL,
} as const;

/** A follow reference is not its current target; a pin keeps the entire upstream ID. */
export type ModelSelection =
	| { kind: "follow"; target: keyof typeof references }
	| { kind: "auto"; modelId: string }
	| { kind: "pin"; provider: string; model: string }
	| { kind: "legacy"; model: string };

function unavailable(value: string): boolean {
	return (
		value === "__agg__" ||
		value.startsWith("__agg__:") ||
		value === "__unavailable__" ||
		value.startsWith(UNAVAILABLE_MODEL_PREFIX)
	);
}

/**
 * Decode wire values without guessing an account, looking up a catalog, or choosing a fallback.
 * Null means absent or invalid. Only the caller knows whether an empty field means follow-default.
 */
export function parseModelSelection(
	value: string | null | undefined,
	options?: { legacyAutoProvider?: boolean },
): ModelSelection | null {
	const raw = value?.trim();
	if (!raw || raw.startsWith(":") || /[\r\n\0]/.test(raw) || unavailable(raw)) return null;
	const { provider, model } = parseModelId(raw);
	if (!model || model.trimStart() !== model || unavailable(model)) return null;
	if (
		provider &&
		(!PROVIDER_PATTERN.test(provider) ||
			provider === FOLLOW_DEFAULT_MODEL ||
			provider === FOLLOW_SUMMARY_MODEL ||
			provider === FOLLOW_PARENT_MODEL)
	)
		return null;
	// Some historic clients accidentally qualified the two global sentinels with a provider.
	if (model === FOLLOW_DEFAULT_MODEL) return { kind: "follow", target: "default" };
	if (model === FOLLOW_SUMMARY_MODEL) return { kind: "follow", target: "summary" };
	if (model === FOLLOW_PARENT_MODEL) return provider ? null : { kind: "follow", target: "parent" };
	if (!provider) return { kind: "legacy", model };
	if (provider === AUTO_MODEL_PREFIX && !options?.legacyAutoProvider)
		return { kind: "auto", modelId: model.trim() };
	return { kind: "pin", provider, model };
}

export function formatModelSelection(selection: ModelSelection): string {
	switch (selection.kind) {
		case "follow":
			return references[selection.target];
		case "auto":
			return autoModelValue(selection.modelId);
		case "pin":
			return `${selection.provider}:${selection.model}`;
		case "legacy":
			return selection.model;
	}
}
