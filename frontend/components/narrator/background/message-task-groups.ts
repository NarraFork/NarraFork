/**
 * Where each message task shows in the background-task panel.
 *
 * A task assigned with `Send` goes to (or comes from) one session. When that
 * session is a subagent whose row is already in the panel, the task belongs on
 * that row: a separate list would repeat the same work a second time. Everything
 * else (the parent, a sibling, a subagent whose row is not loaded) goes into one
 * shared "other" group.
 */

import type { AgentMessageTaskSummary } from "@shared/agent-message-tasks";

export interface MessageTaskGroups {
	/** Keyed by the subagent session ID; each list keeps the server's newest-first order. */
	byAgent: ReadonlyMap<string, readonly AgentMessageTaskSummary[]>;
	other: readonly AgentMessageTaskSummary[];
}

/** Pages are read with a stable cursor, but a refetch can still repeat a row at a seam. */
export function dedupeMessageTasks(
	tasks: readonly AgentMessageTaskSummary[],
): AgentMessageTaskSummary[] {
	const seen = new Set<string>();
	return tasks.filter((task) => {
		if (seen.has(task.sourceMessageId)) return false;
		seen.add(task.sourceMessageId);
		return true;
	});
}

export function groupMessageTasks(
	tasks: readonly AgentMessageTaskSummary[],
	agentSessionIds: ReadonlySet<string>,
): MessageTaskGroups {
	const byAgent = new Map<string, AgentMessageTaskSummary[]>();
	const other: AgentMessageTaskSummary[] = [];
	for (const task of tasks) {
		if (!agentSessionIds.has(task.peerId)) {
			other.push(task);
			continue;
		}
		const list = byAgent.get(task.peerId);
		if (list) list.push(task);
		else byAgent.set(task.peerId, [task]);
	}
	return { byAgent, other };
}

export function countOpenMessageTasks(tasks: readonly AgentMessageTaskSummary[]): number {
	return tasks.reduce((count, task) => count + (task.receiptMessageId === null ? 1 : 0), 0);
}

/** Same rule as the task search: every whitespace-separated term, case-insensitive. */
export function matchesMessageTaskQuery(task: AgentMessageTaskSummary, query: string): boolean {
	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return true;
	const haystack = `${task.text}\n${task.peerId}`.toLowerCase();
	return terms.every((term) => haystack.includes(term));
}

/** One line for a collapsed row: the first non-blank line of the assignment. */
export function messageTaskHeadline(text: string): string {
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed) return trimmed;
	}
	return "";
}
