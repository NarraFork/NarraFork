import { type AutoModelInfo, autoModelValue } from "@shared/auto-model";
import type { LibraryModel, LibrarySource, ModelLibrary } from "@shared/model-library";
import { parseModelSelection } from "@shared/model-selection";
import type { ModelOption } from "./constants";

/** Account discovery supplies connection metadata; only the library defines membership.
 * The router may list fewer candidates than there are bindings, including none. */
export function projectModelLibrary(
	discovered: ModelOption[],
	directory:
		| { library?: ModelLibrary; models: AutoModelInfo[]; families?: Record<string, string> }
		| undefined,
	hidden: ReadonlySet<string>,
	readiness: ReadonlyMap<string, boolean>,
	allowed: (prefix: string) => boolean,
) {
	const aliases = new Map<string, string>();
	const models = new Map<string, LibraryModel>();
	const owners = new Map<string, { model: LibraryModel; source: LibrarySource }>();
	const bindings = new Map<string, ModelOption>();
	for (const option of discovered) {
		const selection = parseModelSelection(option.value);
		if (!selection || (selection.kind === "pin" && !allowed(selection.provider))) continue;
		bindings.set(option.value, option);
	}
	for (const model of directory?.library?.models ?? []) {
		models.set(model.id, model);
		for (const alias of model.aliases ?? [])
			aliases.set(autoModelValue(alias), autoModelValue(model.id));
		for (const source of model.sources) {
			const pin = parseModelSelection(source.value);
			if (pin?.kind !== "pin" || !allowed(pin.provider)) continue;
			owners.set(source.value, { model, source });
			if (!bindings.has(source.value)) {
				bindings.set(source.value, {
					value: source.value,
					provider: pin.provider,
					label: model.name,
				});
			}
		}
	}
	const allModels: ModelOption[] = Array.from(bindings.values(), (option) => {
		const owner = owners.get(option.value);
		const family = owner?.model.family ?? directory?.families?.[option.value];
		const unavailable = owner?.source.unavailable || readiness.get(option.provider ?? "") === false;
		return {
			...option,
			...(owner && { libraryId: owner.model.id, label: owner.model.name }),
			...(unavailable && { available: false }),
			...(typeof family === "string" && { family }),
		};
	});
	const visibleModels = allModels.filter((option) => !hidden.has(option.value));
	const visible = new Set(visibleModels.map((option) => option.value));
	const autoOptions: ModelOption[] = [];
	for (const row of directory?.models ?? []) {
		if (hidden.has(row.value)) continue;
		const model = models.get(row.modelId);
		const sources = row.sources
			.filter((candidate) => {
				if (hidden.has(candidate.value) || !allowed(candidate.provider)) return false;
				if (!directory?.library) return true;
				const owner = owners.get(candidate.value);
				return owner && owner.model === model && owner.source.automatic && !owner.source.excluded;
			})
			.map((candidate) =>
				readiness.get(candidate.provider) === false ||
				owners.get(candidate.value)?.source.unavailable
					? { ...candidate, available: false }
					: candidate,
			);
		if (!sources.length) continue;
		const automatic = new Set(sources.map((source) => source.value));
		const manualSources = (
			model?.sources.map((source) => source.value) ??
			row.manualSources ??
			[]
		).filter((value) => visible.has(value) && !automatic.has(value));
		autoOptions.push({
			value: row.value,
			label: model?.name ?? row.name,
			provider: "__auto__",
			autoSources: sources,
			...(model && { libraryId: model.id }),
			...(row.routingRule && { routingRule: row.routingRule }),
			...(manualSources.length && { manualSources }),
			family: model?.family ?? row.family,
		});
	}
	return { allModels, visibleModels, autoOptions, aliases };
}

/** Only collapse bindings with a shared, explicit identity. A manual-only group
 * uses a real binding for its row key; it never creates a selectable auto value. */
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
	const manual = new Map<string, ModelOption>();
	for (const option of entries.values()) {
		if (!option.libraryId || option.autoSources) continue;
		const group = manual.get(option.libraryId);
		if (group) {
			group.manualSources?.push(option.value);
			entries.delete(option.value);
		} else {
			const first = { ...option, manualSources: [option.value] };
			manual.set(option.libraryId, first);
			entries.set(option.value, first);
		}
	}
	return [...entries.values()];
}

/** Concrete bindings for display, metadata lookup, testing and editing. Never treat an
 * auto selection as a connection or use a similar-looking provider in place of its pin. */
export function modelSources(
	option: ModelOption,
	concrete: ReadonlyMap<string, ModelOption>,
): ModelOption[] {
	if (!option.autoSources && !option.manualSources) return [concrete.get(option.value) ?? option];
	const bindings: ModelOption[] = (option.autoSources ?? []).map((source) => {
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
