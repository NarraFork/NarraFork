import type { ModelOption } from "./constants";

/** Only collapse bindings explicitly identified by the router. Similar names, aliases not
 * selected by auto, and provider-only models must remain directly selectable. */
export function groupSelectableModels(
	options: readonly ModelOption[],
	hidden?: ReadonlySet<string>,
): ModelOption[] {
	const entries = new Map<string, ModelOption>();
	const covered = new Set<string>();
	for (const option of options) {
		if (entries.has(option.value) || hidden?.has(option.value)) continue;
		if (!option.autoSources) {
			entries.set(option.value, option);
			continue;
		}
		const sources = hidden?.size
			? option.autoSources.filter((source) => !hidden.has(source.value))
			: option.autoSources;
		if (!sources.length) continue;
		for (const source of sources) covered.add(source.value);
		const manual = hidden?.size
			? option.manualSources?.filter((value) => !hidden.has(value))
			: option.manualSources;
		for (const value of manual ?? []) covered.add(value);
		entries.set(
			option.value,
			sources === option.autoSources && manual === option.manualSources
				? option
				: { ...option, autoSources: sources, ...(manual && { manualSources: manual }) },
		);
	}
	for (const value of covered) entries.delete(value);
	return [...entries.values()];
}

/** Concrete bindings for display, metadata lookup, testing and editing. Never treat an
 * auto selection as a connection or use a similar-looking provider in place of its pin. */
export function modelSources(
	option: ModelOption,
	concrete: ReadonlyMap<string, ModelOption>,
): ModelOption[] {
	if (!option.autoSources) return [concrete.get(option.value) ?? option];
	const bindings: ModelOption[] = option.autoSources.map((source) => {
		const entry = concrete.get(source.value);
		return {
			...(entry ?? { value: source.value, label: option.label, provider: source.provider }),
			available: source.available && entry?.available !== false,
		};
	});
	for (const value of option.manualSources ?? []) {
		const entry = concrete.get(value);
		if (entry) bindings.push(entry);
	}
	return bindings;
}

export function modelSourceStatus(option: ModelOption, readiness: ReadonlyMap<string, boolean>) {
	if (option.catalogMissing) return "missing";
	if (option.available === false || readiness.get(option.provider ?? "") === false)
		return "unavailable";
	if (option.available === true || readiness.get(option.provider ?? "") === true) return "ready";
	return "unknown";
}

export type ModelSourceStatus = ReturnType<typeof modelSourceStatus>;
export function groupStatus(statuses: ModelSourceStatus[]) {
	if (statuses.every((status) => status === "missing")) return "missing";
	const usable = statuses.filter((status) => status === "ready" || status === "unknown");
	if (!usable.length) return "unavailable";
	if (usable.length !== statuses.length) return "partial";
	return usable.includes("ready") ? "ready" : "unknown";
}

export function isModelUnavailable(status: ModelSourceStatus | "partial") {
	return status === "missing" || status === "unavailable";
}
