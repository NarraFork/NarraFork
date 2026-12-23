import { autoModelValue } from "@shared/auto-model";
import type { LibraryModel, LibrarySource, ModelLibrary } from "@shared/model-library";
import type { ModelOption } from "../../lib/constants";
import {
	groupSelectableModels,
	isModelUnavailable,
	modelSources,
	type ModelSourceStatus,
	modelSourceStatus,
} from "../../lib/model-groups";
import { modelProviderPrefix, modelSearchText } from "../../lib/model-search";

export interface CatalogSource {
	option: ModelOption;
	binding?: LibrarySource;
	name: string;
	status: ModelSourceStatus;
	hidden: boolean;
	automatic: boolean;
	search: string;
}
export interface CatalogRow {
	id: string;
	name: string;
	model?: LibraryModel;
	suggestion?: LibraryModel;
	sources: CatalogSource[];
	/** Only a real selection from /auto, or a single concrete binding. */
	selection?: ModelOption;
}

interface Input {
	library?: ModelLibrary;
	allModels: readonly ModelOption[];
	autoModels: readonly ModelOption[];
	providerLabels: Record<string, string>;
	readiness: ReadonlyMap<string, boolean>;
	disabledProviders: ReadonlySet<string>;
	hidden: ReadonlySet<string>;
	includeHidden: boolean;
}

export function usableSource(source: CatalogSource) {
	return !source.hidden && !isModelUnavailable(source.status);
}

/** The library, unlike the routing projection, also contains manual-only and delisted entries. */
export function catalogRows({
	library,
	allModels,
	autoModels,
	providerLabels,
	readiness,
	disabledProviders,
	hidden,
	includeHidden,
}: Input): CatalogRow[] {
	const concrete = new Map(allModels.map((option) => [option.value, option]));
	const autos = new Map(autoModels.map((option) => [option.value, option]));
	const candidates = new Map(
		autoModels.flatMap((option) => (option.autoSources ?? []).map((s) => [s.value, s] as const)),
	);
	function source(option: ModelOption, binding?: LibrarySource): CatalogSource {
		const provider = option.provider || modelProviderPrefix(option.value) || option.value;
		const label = Object.hasOwn(providerLabels, provider) ? providerLabels[provider] : provider;
		const candidate = candidates.get(option.value);
		const automatic = binding ? binding.automatic && !binding.excluded : !!candidate;
		const status =
			binding?.unavailable ||
			disabledProviders.has(provider) ||
			(automatic && candidate?.available === false)
				? "unavailable"
				: modelSourceStatus(option, readiness);
		const channel = option.channel;
		return {
			option,
			binding,
			name: channel ? `${label} / ${channel.charAt(0).toUpperCase()}${channel.slice(1)}` : label,
			status,
			hidden: hidden.has(option.value),
			automatic,
			search: modelSearchText(option, { providerLabels }),
		};
	}
	if (!library) {
		const visible = groupSelectableModels([...autoModels, ...allModels], hidden);
		if (includeHidden) visible.push(...allModels.filter((m) => hidden.has(m.value)));
		return visible.map((option) => ({
			id: option.value,
			name: option.label,
			selection: option,
			sources: modelSources(option, concrete).map((s) => source(s)),
		}));
	}
	const byId = new Map(library.models.map((model) => [model.id, model]));
	const rows: CatalogRow[] = [];
	for (const model of library.models) {
		const sources = model.sources
			.filter((binding) => includeHidden || !hidden.has(binding.value))
			.map((binding) => {
				const { value } = binding;
				const option = concrete.get(value) ?? {
					value,
					label: model.name,
					provider: modelProviderPrefix(value) ?? undefined,
				};
				return source(option, binding);
			});
		if (!sources.length) continue;
		const auto = autos.get(autoModelValue(model.id));
		const eligible =
			auto &&
			sources.some(
				(s) => s.automatic && usableSource(s) && candidates.get(s.option.value)?.available,
			);
		rows.push({
			id: model.id,
			name: model.name,
			model,
			sources,
			selection: eligible ? auto : model.sources.length === 1 ? sources[0].option : undefined,
			suggestion:
				model.sources.length === 1 && model.suggestion && model.suggestion !== model.id
					? byId.get(model.suggestion)
					: undefined,
		});
	}
	// Keep discovery order, except place suggestions immediately after their visible target.
	if (!rows.some((row) => row.suggestion)) return rows;
	const positions = new Map(rows.map((row, index) => [row.id, index]));
	function position(row: CatalogRow) {
		const target = row.suggestion && positions.get(row.suggestion.id);
		return target === undefined ? positions.get(row.id)! : target + 0.5;
	}
	return rows.sort((a, b) => position(a) - position(b));
}
