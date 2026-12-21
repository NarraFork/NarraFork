import { api } from "@frontend/lib/api";
import { getAuthSnapshot } from "@frontend/lib/api/client";
import type { ArtifactQuery } from "@shared/artifacts";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

const scope = () => ["artifacts", getAuthSnapshot().generation] as const;

export function useArtifacts(filters: ArtifactQuery) {
	return useInfiniteQuery({
		queryKey: [...scope(), "list", filters],
		queryFn: ({ signal, pageParam }) =>
			api.listArtifacts({ ...filters, limit: 30, cursor: pageParam }, signal),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor,
		staleTime: 0,
	});
}

export function useArtifactShares(id: string) {
	return useQuery({
		queryKey: [...scope(), "shares", id],
		queryFn: ({ signal }) => api.listArtifactShares(id, signal),
		gcTime: 0,
	});
}

/** A response from an earlier login must not navigate, populate a composer or expose a share URL. */
export function useArtifactMutation<T, V = void>(
	fn: (input: V) => Promise<T>,
	showErrorInline = true,
) {
	const client = useQueryClient();
	const key = scope();
	const checkSession = () => {
		if (key[1] !== getAuthSnapshot().generation)
			throw new DOMException("Session changed", "AbortError");
	};
	return useMutation({
		mutationKey: key,
		mutationFn: async (input: V) => {
			checkSession();
			const result = await fn(input);
			checkSession();
			return result;
		},
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: key });
		},
		gcTime: 0,
		meta: { suppressErrorToast: showErrorInline },
	});
}
