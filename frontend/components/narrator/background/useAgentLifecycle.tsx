import {
	BACKGROUND_TASK_LIST_OUTPUT_PREVIEW_CHARS,
	type BackgroundTaskListItem,
	isBackgroundTaskActiveStatus,
} from "@shared/background-task-list";
import {
	readAgentLaunchReceipt,
	readBackgroundTaskId,
	stripAwaitAgentEnvelope,
} from "@shared/subagent-result-text";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { isWatchTask } from "./background-task-filter";

export interface AgentLifecycle {
	status: string;
	startedAt: string;
	completedAt: string | null;
	output: string | null;
}

// The list already de-duplicates task ids. Neither a provider tool id nor a child
// session, however, necessarily names just one row. Never let page order decide.
type UniqueTasks = Map<string, BackgroundTaskListItem | null>;
function addUnique(index: UniqueTasks, key: string, task: BackgroundTaskListItem) {
	index.set(key, index.has(key) ? null : task);
}

const AgentLifecycleContext = createContext<
	{ bySession: UniqueTasks; byTool: UniqueTasks } | undefined
>(undefined);

/** One parent panel's existing, unfiltered task window, for paint only. */
export function AgentLifecycleProvider({
	tasks,
	partial = false,
	children,
}: {
	tasks: readonly BackgroundTaskListItem[] | undefined;
	partial?: boolean;
	children: ReactNode;
}) {
	const index = useMemo(() => {
		if (!tasks?.length) return undefined;
		const bySession: UniqueTasks = new Map();
		const byTool: UniqueTasks = new Map();
		for (const task of tasks) {
			if (task.type !== "agent" || isWatchTask(task)) continue;
			// Independent sessions use the narrator projection (toolUseId: null).
			// Old unified rows without a child FK use the task id, as on the server.
			addUnique(bySession, task.subagentNarratorId ?? task.id, task);
			// A missing page could hide a repeated provider id. Session ids are durable.
			if (!partial && task.toolUseId) addUnique(byTool, task.toolUseId, task);
		}
		return bySession.size ? { bySession, byTool } : undefined;
	}, [tasks, partial]);
	return <AgentLifecycleContext.Provider value={index}>{children}</AgentLifecycleContext.Provider>;
}

function terminalPreview(output: string | null): string | null {
	if (typeof output !== "string") return null;
	const text = output.slice(0, BACKGROUND_TASK_LIST_OUTPUT_PREVIEW_CHARS).trim();
	if (readAgentLaunchReceipt(text)) return null;
	const body = stripAwaitAgentEnvelope(text);
	return !body || readBackgroundTaskId(body) ? null : body;
}

/** Consume only at the painted card, never in the document or measurement inputs. */
export function useAgentLifecycle(
	toolUseId?: string | null,
	sessionId?: string,
): AgentLifecycle | undefined {
	const index = useContext(AgentLifecycleContext);
	// A known child must never fall through to another child's matching tool id.
	const task = sessionId
		? index?.bySession.get(sessionId)
		: toolUseId
			? index?.byTool.get(toolUseId)
			: undefined;
	return useMemo(() => {
		if (!task || (toolUseId && task.toolUseId && task.toolUseId !== toolUseId)) return undefined;
		const status = task.effectiveStatus || task.status;
		const terminal =
			status === "completed" ||
			status === "failed" ||
			status === "cancelled" ||
			status === "timeout";
		if (!terminal && !isBackgroundTaskActiveStatus(status)) return undefined;
		// A continued child can still carry an earlier run's terminal stamps and error.
		const completedAt =
			terminal &&
			status === task.status &&
			task.completedAt &&
			Date.parse(task.completedAt) >= Date.parse(task.startedAt)
				? task.completedAt
				: null;
		return {
			status,
			startedAt: task.startedAt,
			completedAt,
			output: completedAt ? terminalPreview(task.output) : null,
		};
	}, [task, toolUseId]);
}
