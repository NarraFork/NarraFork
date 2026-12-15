import { REMOTE_BUILD } from "@frontend/lib/build-target";
import type { AgentMessageTaskSummary } from "@shared/agent-message-tasks";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { api } from "../../../lib/api";
import { narratorWSManager } from "../../../lib/narrator-ws-manager";
import { dedupeMessageTasks } from "./message-task-groups";

export interface AgentMessageTasksState {
	/** Loaded pages, newest first, one entry per source message. */
	tasks: AgentMessageTaskSummary[];
	isError: boolean;
	hasNextPage: boolean;
	isFetchingNextPage: boolean;
	fetchNextPage: () => void;
}

/**
 * Message tasks this session sent or received, read page by page.
 *
 * A receipt is not process completion, so these stay a separate read from the
 * background-task list; the panel places them on the matching subagent rows.
 */
export function useAgentMessageTasks(narratorId: string, enabled: boolean): AgentMessageTasksState {
	const client = useQueryClient();
	const active = enabled && !REMOTE_BUILD;
	const query = useInfiniteQuery({
		queryKey: ["agent-message-tasks", narratorId],
		queryFn: ({ pageParam, signal }) => api.listAgentMessageTasks(narratorId, pageParam, signal),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.nextCursor,
		enabled: active,
		refetchOnMount: "always",
		gcTime: 30_000,
	});
	useEffect(() => {
		if (!active) return;
		const queryKey = ["agent-message-tasks", narratorId];
		let timer: ReturnType<typeof setTimeout> | undefined;
		let disposed = false;
		// The enclosing background panel already holds a scoped list subscription.
		// Coalesce mailbox bursts; an infinite query refetches its loaded pages in order.
		const changed = () => {
			if (timer !== undefined) return;
			timer = setTimeout(async () => {
				timer = undefined;
				await client.cancelQueries({ queryKey });
				if (!disposed) void client.invalidateQueries({ queryKey });
			}, 100);
		};
		const handle = narratorWSManager.addListener(
			{ narratorIds: [narratorId], types: ["agent_inbox_changed"] },
			changed,
		);
		const offConnection = narratorWSManager.onConnectionChange((connected) => {
			if (connected) changed();
		});
		const offRecovery = narratorWSManager.onControlPlaneRecovery(changed);
		return () => {
			disposed = true;
			clearTimeout(timer);
			narratorWSManager.removeListener(handle);
			offConnection();
			offRecovery();
		};
	}, [active, client, narratorId]);

	const tasks = useMemo(
		() => dedupeMessageTasks(query.data?.pages.flatMap((page) => page.tasks) ?? []),
		[query.data],
	);
	const { fetchNextPage: fetchNext } = query;
	const fetchNextPage = useCallback(() => {
		void fetchNext();
	}, [fetchNext]);
	return {
		tasks,
		isError: query.isError,
		hasNextPage: query.hasNextPage,
		isFetchingNextPage: query.isFetchingNextPage,
		fetchNextPage,
	};
}
