import { useAllModels } from "../../../hooks/useModels";
import type { ModelAggregation, ModelOption } from "../../../lib/constants";
import { useModelMenuProviderBadges } from "./use-model-menu-provider-badges";
import { useModelMenuRefreshProps } from "./use-model-menu-refresh-props";

export interface ModelMenuCatalogFallback {
	allModels: ModelOption[];
	aggregations: ModelAggregation[];
	providerLabels: Record<string, string>;
	refreshProps?: Partial<ReturnType<typeof useModelMenuRefreshProps>>;
}

/**
 * Feeds {@link ModelMenuItems} the full catalog (source browser, `auto:` sources,
 * provider badges) while the menu is open. Closed menus read nothing: the trigger
 * keeps using the runtime model summary, and the fallback rows stand in until the
 * catalog has loaded once.
 */
export function useModelMenuCatalog(opened: boolean, fallback?: ModelMenuCatalogFallback) {
	const catalog = useAllModels(opened);
	const loaded = catalog.settingsData != null;
	const refreshProps = useModelMenuRefreshProps(catalog.nugProviderIdByPrefix);
	const { providerBadges, providerBalances } = useModelMenuProviderBadges(
		catalog.settingsData,
		opened,
	);
	const useFallback = !loaded && fallback != null;
	return {
		loaded,
		allModels: useFallback ? fallback.allModels : catalog.visibleWithDefault,
		aggregations: useFallback ? fallback.aggregations : catalog.aggregations,
		providerLabels: useFallback ? fallback.providerLabels : catalog.providerLabels,
		refreshProps: useFallback && fallback.refreshProps ? fallback.refreshProps : refreshProps,
		providerBadges,
		providerBalances,
		defaultModelValue: catalog.defaultModelValue,
		summaryModelValue: catalog.summaryModelValue,
	};
}
