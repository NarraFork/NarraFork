import type { ModelLibraryAction, ModelLibraryChange } from "@shared/model-library";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, getAuthSnapshot, subscribeAuth } from "../lib/api/client";
import { modelCatalogApi } from "../lib/api/model-catalog";
import { invalidateModelCatalog } from "./useModelCatalog";
import { runtimeSettingsQueryKey } from "./useRuntimeSettings";

const directoryKey = (generation: number) => ["settings", "auto-models", generation] as const;
type Directory = Awaited<ReturnType<typeof modelCatalogApi.autoModels>>;

/** One directory per identity. The settings and routing invalidators both expire this key. */
export function useAutoModels(enabled: boolean) {
	const { generation } = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	return useQuery({
		queryKey: directoryKey(generation),
		queryFn: ({ signal }) => modelCatalogApi.autoModels({ signal }),
		enabled,
		staleTime: 30_000,
		gcTime: 60_000,
	});
}

export function useModelLibrary(enabled = true) {
	const { t } = useTranslation("narrator");
	const qc = useQueryClient();
	const { generation } = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	const { data } = useAutoModels(enabled);
	const library = data?.library;
	const mutation = useMutation({
		mutationFn: (change: ModelLibraryChange) => {
			if (getAuthSnapshot().generation !== generation)
				throw new DOMException("Session changed", "AbortError");
			return modelCatalogApi.changeLibrary(change);
		},
		onSettled: async (next, error) => {
			if (getAuthSnapshot().generation !== generation) return;
			if (!next && !(error instanceof ApiError && error.status === 409)) return;
			const queryKey = directoryKey(generation);
			await qc.cancelQueries({ queryKey });
			if (getAuthSnapshot().generation !== generation) return;
			if (next) qc.setQueryData<Directory>(queryKey, (old) => old && { ...old, library: next });
			// Only the server projects routing order, parameters and current usage. Don't
			// promote a moved/manual source into an automatic candidate on the client.
			await Promise.all([
				invalidateModelCatalog(qc),
				qc.invalidateQueries({ queryKey: runtimeSettingsQueryKey(generation) }),
				qc.invalidateQueries({ queryKey: ["routing-overrides", generation] }),
			]);
		},
	});
	return {
		library,
		issue: data?.libraryIssue,
		pending: mutation.isPending,
		async change(action: ModelLibraryAction, revision = library?.revision) {
			if (!revision) throw new Error(t("modelLibraryNotReady"));
			return mutation.mutateAsync({ ...action, revision });
		},
	};
}
