import { api } from "@frontend/lib/api";
import { getAuthSnapshot } from "@frontend/lib/api/client";
import type { ArtifactQuery } from "@shared/artifacts";
import {
	useInfiniteQuery,
	useIsMutating,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";

const scope = ({ generation, userId } = getAuthSnapshot()) =>
	["artifacts", generation, userId] as const;

export function useArtifactDialogBusy() {
	return useIsMutating({ mutationKey: [...scope(), "dialog"] }) > 0;
}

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
	origin: "dialog" | "row" = "dialog",
) {
	const client = useQueryClient();
	const session = getAuthSnapshot();
	const key = scope(session);
	const checkSession = () => {
		if (session !== getAuthSnapshot()) throw new DOMException("Session changed", "AbortError");
	};
	return useMutation({
		mutationKey: [...key, origin],
		mutationFn: async (input: V) => {
			checkSession();
			const result = await fn(input);
			checkSession();
			return result;
		},
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: origin === "row" ? [...key, "list"] : key });
		},
		gcTime: 0,
		meta: { suppressErrorToast: origin === "dialog" },
	});
}
