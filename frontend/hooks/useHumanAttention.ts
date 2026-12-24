import type { HumanAttentionItem, HumanAttentionPage } from "@shared/human-attention";
import {
	HUMAN_ATTENTION_CHANGED_WS_TYPE,
	HUMAN_ATTENTION_DEFAULT_PAGE_SIZE,
} from "@shared/human-attention";
import {
	type QueryClient,
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { ApiError, getAuthSnapshot, subscribeAuth } from "../lib/api/client";
import { narratorWSManager } from "../lib/narrator-ws-manager";
import {
	asyncQuestionsQueryKey,
	globalQuestionsQueryKey,
	refreshDecisionReads,
} from "./useAsyncQuestions";

export const humanAttentionQueryKey = ["human-attention"] as const;
export const humanAttentionListKey = [...humanAttentionQueryKey, "list"] as const;
export const humanAttentionDetailKey = (id: string) => [...humanAttentionQueryKey, "detail", id];

export function isAttentionGone(error: unknown) {
	return error instanceof ApiError && (error.status === 404 || error.status === 409);
}

/** One listener per QueryClient, not per composer/drawer/dashboard mount. No tab subscriptions. */
const listeners = new WeakMap<QueryClient, { users: number; dispose: () => void }>();
const changeTypes = [
	HUMAN_ATTENTION_CHANGED_WS_TYPE,
	"narrator_access_changed",
	"workspace_context_changed",
	"project_access_changed",
	"narrator_deleted",
	"narrators_deleted",
	"project_deleted",
];

function retainListener(client: QueryClient) {
	let entry = listeners.get(client);
	if (!entry) {
		let queued = false;
		let disposed = false;
		const invalidate = () => {
			if (queued || disposed) return;
			queued = true;
			queueMicrotask(() => {
				queued = false;
				if (!disposed) void refreshDecisionReads(client, humanAttentionQueryKey);
			});
		};
		const handle = narratorWSManager.addListener({ types: changeTypes }, invalidate);
		const offConnection = narratorWSManager.onConnectionChange((connected) => {
			// Also close the first-HTTP-load → first-WebSocket-connect race window.
			if (connected) invalidate();
		});
		entry = {
			users: 0,
			dispose: () => {
				disposed = true;
				narratorWSManager.removeListener(handle);
				offConnection();
			},
		};
		listeners.set(client, entry);
	}
	entry.users++;
	return () => {
		if (--entry.users === 0) {
			entry.dispose();
			listeners.delete(client);
		}
	};
}

/** Invalidation alone keeps the last successful pages visible during a failed account switch. */
export function useAttentionAuth() {
	return useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
}

/** A session owns its cursor: filtering a page of the global inbox would miss older questions. */
export function useHumanAttention(session?: {
	narratorId: string;
	enabled: boolean;
	scope?: string;
}) {
	const client = useQueryClient();
	const auth = useAttentionAuth();
	useEffect(() => retainListener(client), [client]);
	return useInfiniteQuery({
		queryKey: [
			...humanAttentionListKey,
			session?.narratorId ?? null,
			auth.userId,
			auth.generation,
			...(session?.scope ? [session.scope] : []),
		],
		enabled: !!auth.userId && (session?.enabled ?? true),
		queryFn: ({ pageParam, signal }) =>
			api.getHumanAttention(
				{
					...(session && { narratorId: session.narratorId }),
					cursor: pageParam ?? undefined,
					limit: HUMAN_ATTENTION_DEFAULT_PAGE_SIZE,
				},
				signal,
			),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		staleTime: 30_000,
		// No event says that a slow source recovered. Only a list that lacks one reads again.
		refetchInterval: ({ state }) => (isAttentionIncomplete(state.data?.pages) ? 30_000 : false),
		retry: false,
	});
}

/** A source was left out of a page, and its cursor does not lead back to it: only a new read does. */
export function isAttentionIncomplete(pages: readonly HumanAttentionPage[] = []) {
	return pages.some((page) => page.incomplete);
}

export function useHumanAttentionDetail(id: string) {
	const client = useQueryClient();
	const auth = useAttentionAuth();
	const query = useQuery({
		queryKey: [...humanAttentionDetailKey(id), auth.userId, auth.generation],
		queryFn: ({ signal }) => api.getHumanAttentionDetail(id, signal),
		staleTime: 0,
		gcTime: 30_000,
		retry: false,
	});
	useEffect(() => {
		// Never invalidate this failed detail again: that would create a 404 refetch loop.
		if (isAttentionGone(query.error)) {
			void client.invalidateQueries({ queryKey: humanAttentionListKey });
		}
	}, [client, query.error]);
	return query;
}

export function loadedHumanAttentionItems(pages: readonly HumanAttentionPage[] = []) {
	const byId = new Map<string, HumanAttentionItem>();
	for (const page of pages) for (const item of page.items) byId.set(item.id, item);
	return [...byId.values()].sort((a, b) => Number(b.blocking) - Number(a.blocking));
}

/** Success AND failure reconcile the authority; never optimistically remove a decision. */
export function invalidateHumanAttentionDecision(client: QueryClient, item: HumanAttentionItem) {
	const ids = new Set([item.narratorId, item.parentNarratorId, item.rootNarratorId]);
	return Promise.all([
		client.invalidateQueries({ queryKey: humanAttentionQueryKey }),
		client.invalidateQueries({ queryKey: globalQuestionsQueryKey }),
		item.source === "question" &&
			refreshDecisionReads(client, ["async-question-detail", item.narratorId, item.requestId]),
		...[...ids]
			.filter((id): id is string => !!id)
			.flatMap((id) => [
				refreshDecisionReads(client, asyncQuestionsQueryKey(id), item.toolCallId),
				client.invalidateQueries({ queryKey: ["permissions", id] }),
				client.invalidateQueries({ queryKey: ["narrators", id] }),
			]),
	]);
}
