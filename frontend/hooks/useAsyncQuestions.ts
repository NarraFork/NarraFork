import type { AsyncQuestion } from "@frontend/types/narrator";
import {
	type QueryClient,
	type QueryFilters,
	type QueryKey,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";
import { api } from "../lib/api";

export const asyncQuestionsQueryKey = (narratorId: string) => ["async-questions", narratorId];
export const globalQuestionsQueryKey = ["async-questions", "all"];
export const asyncQuestionDetailKey = (
	narratorId: string,
	questionId: string,
	userId: string,
	generation: number,
) => ["async-question-detail", narratorId, questionId, userId, generation] as const;

/** Invalidation alone reuses a pending first read, even one started before the push.
 * Cancel that snapshot first. Concurrent observers can then share the replacement. */
export async function refreshDecisionReads(
	client: QueryClient,
	queryKey: QueryKey,
	toolCallId?: string,
) {
	// A push identifies a single ledger row. Paged summaries and the legacy wait
	// page have no row metadata and keep their normal invalidation semantics.
	const filters: QueryFilters = {
		queryKey,
		predicate: ({ meta, state }) =>
			!toolCallId ||
			!meta?.toolCallId ||
			meta.toolCallId === toolCallId ||
			// A copied row asks by its own id; the push names the question's original one.
			(state.data as { toolCallId?: string } | null | undefined)?.toolCallId === toolCallId,
	};
	await client.cancelQueries(filters);
	return client.invalidateQueries(filters, { cancelRefetch: false });
}

/** Decisions from either surface must refresh both the inline form and global inbox. */
export function invalidateAsyncQuestionQueries(
	queryClient: QueryClient,
	narratorId: string,
	question?: Pick<AsyncQuestionPush, "id" | "toolCallId">,
) {
	return Promise.all([
		refreshDecisionReads(queryClient, asyncQuestionsQueryKey(narratorId), question?.toolCallId),
		queryClient.invalidateQueries({ queryKey: globalQuestionsQueryKey }),
		refreshDecisionReads(queryClient, ["human-attention"]),
		refreshDecisionReads(queryClient, [
			"async-question-detail",
			narratorId,
			...(question ? [question.id] : []),
		]),
	]);
}

interface AsyncQuestionsPage {
	items: AsyncQuestion[];
	nextCursor: string | null;
	openCount: number;
}

/** Bounded all-state summaries for durable tool cards; full answers load via detail. */
export function useAsyncQuestions(narratorId: string, enabled = true) {
	return useQuery({
		queryKey: asyncQuestionsQueryKey(narratorId),
		queryFn: () => api.getAsyncQuestions(narratorId, { filter: "all", limit: 32 }),
		enabled: !!narratorId && enabled,
		// Pushed question changes invalidate this bounded summary domain immediately.
		staleTime: 10_000,
	});
}

/** Changes that leave the question OPEN, so the inbox keeps (or refreshes) it. */
const UPSERT_CHANGES = new Set<AsyncQuestionChange>(["opened", "awaited", "await_ended"]);

export type AsyncQuestionPush = Pick<AsyncQuestion, "id" | "narratorId"> & Partial<AsyncQuestion>;

export function readAsyncQuestionPush(data: Record<string, unknown>): AsyncQuestionPush | null {
	const nested = data.question as AsyncQuestionPush | undefined;
	if (nested?.id && nested.narratorId) return nested;
	const id =
		typeof data.questionId === "string"
			? data.questionId
			: typeof data.id === "string"
				? data.id
				: null;
	if (!id || typeof data.narratorId !== "string") return null;
	return {
		id,
		narratorId: data.narratorId,
		toolCallId: typeof data.toolCallId === "string" ? data.toolCallId : undefined,
		status: data.status as AsyncQuestion["status"] | undefined,
	};
}

export type AsyncQuestionChange =
	| "opened"
	| "answered"
	| "dismissed"
	| "withdrawn"
	| "awaited"
	| "await_ended"
	| "resolved"
	| "supplemented";

/** Update loaded session cards in place. The paginated inbox owns its ordering and counts. */
export function useApplyAsyncQuestionChange(narratorId?: string) {
	const queryClient = useQueryClient();
	return useCallback(
		(change: AsyncQuestionChange, question: AsyncQuestionPush) => {
			// A parent may receive a child's frame. Its rows never belong to the parent.
			void invalidateAsyncQuestionQueries(queryClient, question.narratorId, question);
			if (!question.questions || (narratorId && narratorId !== question.narratorId)) return;
			queryClient.setQueryData<AsyncQuestionsPage>(
				asyncQuestionsQueryKey(question.narratorId),
				(previous) => {
					// Preserve terminal summaries at their original card. Never insert into an
					// unloaded page: refetch supplies ordering and the authoritative cursor.
					if (!previous) return previous;
					const record = question as AsyncQuestion;
					const exists = previous.items.some((item) => item.id === question.id);
					const next = exists
						? previous.items.map((item) => (item.id === question.id ? record : item))
						: change === "opened" && !previous.nextCursor
							? [record, ...previous.items].slice(0, 32)
							: previous.items;
					return {
						...previous,
						items: next,
						openCount: next.filter((item) => item.status === "open").length,
					};
				},
			);
		},
		[queryClient, narratorId],
	);
}

/** Shared list-stream consumer: reconcile all changes, notify only wait transitions. */
export function useAsyncQuestionListChange() {
	const applyChange = useApplyAsyncQuestionChange();
	return useCallback(
		(data: Record<string, unknown>) => {
			const change = data.change as AsyncQuestionChange;
			const question = readAsyncQuestionPush(data);
			if (!question?.id || !question.narratorId) return null;
			if (
				!UPSERT_CHANGES.has(change) &&
				change !== "answered" &&
				change !== "dismissed" &&
				change !== "withdrawn" &&
				change !== "resolved" &&
				change !== "supplemented"
			)
				return null;
			applyChange(change, question);
			if (change === "opened") return null;
			// A decision is the final wait notification: the server does NOT also emit
			// await_ended for decided questions. Always clear this question's own alert.
			return {
				type: "awaitedQuestion" as const,
				awaited: change === "awaited" && question.status === "open",
				questionId: question.id,
			};
		},
		[applyChange],
	);
}

/** Answer one open question. */
export function useAnswerAsyncQuestion(narratorId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			questionId,
			answers,
			annotations,
		}: {
			questionId: string;
			answers: Record<string, string>;
			annotations?: Record<string, { preview?: string; notes?: string }>;
		}) => api.answerAsyncQuestion(narratorId, questionId, { answers, annotations }),
		// The server also pushes `async_question_changed`, but a mutation that only waits
		// for the socket would leave the form looking unsubmitted if the frame is delayed.
		// Invalidating here is idempotent with the pushed update.
		onSettled: (result, _error, { questionId }) =>
			invalidateAsyncQuestionQueries(
				queryClient,
				narratorId,
				result?.question ?? { id: questionId },
			),
	});
}

/** Dismiss one open question ("decide it yourself"). */
export function useDismissAsyncQuestion(narratorId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ questionId }: { questionId: string }) =>
			api.dismissAsyncQuestion(narratorId, questionId),
		onSettled: (result, _error, { questionId }) =>
			invalidateAsyncQuestionQueries(
				queryClient,
				narratorId,
				result?.question ?? { id: questionId },
			),
	});
}

/** Ignore one open question: close it WITHOUT notifying or waking the narrator. */
export function useIgnoreAsyncQuestion(narratorId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ questionId }: { questionId: string }) =>
			api.ignoreAsyncQuestion(narratorId, questionId),
		onSettled: (result, _error, { questionId }) =>
			invalidateAsyncQuestionQueries(
				queryClient,
				narratorId,
				result?.question ?? { id: questionId },
			),
	});
}
