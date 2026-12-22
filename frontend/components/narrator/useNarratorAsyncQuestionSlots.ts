import { asyncQuestionsQueryKey, refreshDecisionReads } from "@frontend/hooks/useAsyncQuestions";
import { useAttentionAuth } from "@frontend/hooks/useHumanAttention";
import { api } from "@frontend/lib/api";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import type { AsyncQuestion } from "@frontend/types/narrator";
import { QUESTION_TOOL_CALL_BATCH_LIMIT as BATCH_SIZE } from "@shared/question-protocol";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { AsyncQuestionSlot } from "./narrator-panel-types";

/** The row that shows the question: its own, or the copy an edit of a shared message made. */
export const questionRowId = (question: AsyncQuestion) =>
	question.visibleToolCallId ?? question.toolCallId;

/** Cache by occurrence, not the viewport: scrolling one more row into view must not
 * unmount an adjacent editor. Coalesce only the cache misses in the current tick. */
function batchReader(narratorId: string) {
	type Summary = (AsyncQuestion & { canAct?: boolean }) | null;
	type Read = {
		id: string;
		signal: AbortSignal;
		resolve: (question: Summary) => void;
		reject: (error: unknown) => void;
	};
	let pending: Read[] = [];
	async function load(batch: Read[]) {
		const controller = new AbortController();
		const cancel = () => {
			if (batch.every((row) => row.signal.aborted)) controller.abort();
		};
		for (const row of batch) row.signal.addEventListener("abort", cancel);
		try {
			const { items } = await api.getAsyncQuestions(
				narratorId,
				{
					filter: "all",
					limit: BATCH_SIZE,
					toolCallIds: batch.map((row) => row.id),
				},
				controller.signal,
			);
			const byId = new Map(
				items
					.filter((q) => q.narratorId === narratorId && q.toolUseId)
					.map((q) => [questionRowId(q), q]),
			);
			for (const row of batch) row.resolve(byId.get(row.id) ?? null);
		} catch (error) {
			for (const row of batch) row.reject(error);
		} finally {
			for (const row of batch) row.signal.removeEventListener("abort", cancel);
		}
	}
	return (id: string, signal: AbortSignal) => {
		return new Promise<Summary>((resolve, reject) => {
			pending.push({ id, signal, resolve, reject });
			if (pending.length !== 1) return;
			queueMicrotask(() => {
				const batch = pending;
				pending = [];
				const active = batch.filter((item) => {
					if (!item.signal.aborted) return true;
					item.reject(item.signal.reason);
					return false;
				});
				for (let i = 0; i < active.length; i += BATCH_SIZE)
					void load(active.slice(i, i + BATCH_SIZE));
			});
		});
	};
}

/** Only mounted, unfolded private tool rows are observed. Never walk history cursors. */
export function useNarratorAsyncQuestionSlots(
	narratorId: string,
	toolCallIds: readonly string[],
	awaitedIds: readonly string[] = [],
) {
	const { userId, generation } = useAttentionAuth();
	const client = useQueryClient();
	const active = !!userId && !!narratorId && (toolCallIds.length > 0 || awaitedIds.length > 0);
	useEffect(() => {
		if (!active) return;
		// Re-read authority after missed frames. Only the mounted queries refetch.
		const refresh = () => {
			void refreshDecisionReads(client, [...asyncQuestionsQueryKey(narratorId), "inline"]);
			void refreshDecisionReads(client, ["async-question-detail", narratorId]);
		};
		const off = narratorWSManager.onConnectionChange((connected) => {
			if (connected) refresh();
		});
		const listener = narratorWSManager.addListener(
			{ types: ["narrator_access_changed", "workspace_context_changed", "project_access_changed"] },
			(frame) => {
				if (frame.narratorId && frame.narratorId !== narratorId) return;
				// Authorization changes must hide stale controls while rechecking.
				void client.resetQueries({ queryKey: [...asyncQuestionsQueryKey(narratorId), "inline"] });
				void client.resetQueries({ queryKey: ["async-question-detail", narratorId] });
			},
		);
		return () => {
			off();
			narratorWSManager.removeListener(listener);
		};
	}, [active, client, narratorId]);
	const reader = useMemo(() => batchReader(narratorId), [narratorId, userId, generation]);
	const ids = userId && narratorId ? [...new Set(toolCallIds.filter(Boolean))] : [];
	const scope = [...asyncQuestionsQueryKey(narratorId), "inline", userId, generation];
	const summaries = useQueries({
		queries: ids.map((id) => ({
			queryKey: [...scope, id],
			meta: { toolCallId: id },
			queryFn: ({ signal }: { signal: AbortSignal }) => reader(id, signal),
			staleTime: 10_000,
			gcTime: 30_000,
			retry: false,
		})),
		combine: (queries) =>
			queries.map((q) => ({
				// A remounted, invalidated question must not briefly present a stale action.
				question: q.isError || (q.isFetching && !q.isFetchedAfterMount) ? null : q.data,
				retry: q.isError ? q.refetch : undefined,
			})),
	});
	// Old, genuinely waiting calls can host a question whose original Ask isn't
	// mounted. They are the only reason to read even one page of open summaries.
	const waiting = useQuery({
		queryKey: [...scope, "await", "open"],
		queryFn: ({ signal }) =>
			api.getAsyncQuestions(narratorId, { filter: "open", limit: BATCH_SIZE }, signal),
		enabled: !!userId && !!narratorId && awaitedIds.length > 0,
		staleTime: 10_000,
	});
	const idKey = JSON.stringify(ids);
	const waitKey = JSON.stringify(awaitedIds);
	return useMemo(() => {
		const slots = new Map<string, AsyncQuestionSlot>();
		const failures = new Map<string, () => void>();
		if (userId && !waiting.isError && awaitedIds.length) {
			for (const q of waiting.data?.items ?? []) {
				// An empty, pending or failed exact read is not permission to substitute a
				// possibly older wait page for that Ask.
				if (
					q.narratorId === narratorId &&
					q.status === "open" &&
					awaitedIds.includes(q.id) &&
					!ids.includes(q.toolCallId)
				)
					slots.set(q.toolCallId, { question: q, readOnly: q.canAct === false });
			}
		}
		for (const [i, { question, retry }] of summaries.entries()) {
			if (retry) failures.set(ids[i], () => void retry());
			if (question)
				slots.set(questionRowId(question), { question, readOnly: question.canAct !== true });
		}
		return { slots, failures };
	}, [idKey, waitKey, summaries, userId, narratorId, waiting.data, waiting.isError]);
}
