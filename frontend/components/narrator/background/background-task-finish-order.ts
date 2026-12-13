/**
 * One ordering for everything the panel shows under "finished".
 *
 * Archived ask-in-passing sessions and finished background tasks are both dead
 * work from the same conversation, so they belong in one list ordered by when
 * they stopped rather than in two sections the reader has to scan separately.
 * Deriving that order is a pure function so it can be tested without the panel,
 * and so the row renderers stay ignorant of each other.
 */

import {
	type AskInPassingSession,
	askInPassingSessionSortTime,
} from "@shared/ask-in-passing-sessions";
import type { BackgroundTaskListItem } from "@shared/background-task-list";

/** What the merge needs to know about a task row. */
export interface FinishedTaskDescriptor {
	id: string;
	/** Doubles as the tie-break between two rows that stopped at the same moment. */
	kind: string;
	finishedAt: string;
}

export type FinishedEntry<Task> =
	| { kind: "task"; task: Task }
	| { kind: "ask-in-passing"; session: AskInPassingSession };

/**
 * When a task stopped: its completion stamp, else its start.
 *
 * A terminal row without `completedAt` is legacy data (or a rejected start), and
 * `startedAt` is the only upper bound on when it ended. `createdAt` is the final
 * fallback so an unordered row still sorts instead of comparing against "".
 */
export function finishedTaskEndedAt(
	task: Pick<BackgroundTaskListItem, "completedAt" | "startedAt" | "createdAt">,
): string {
	return task.completedAt ?? task.startedAt ?? task.createdAt;
}

interface RankedFinishedEntry<Task> {
	at: string;
	sortKind: string;
	entry: FinishedEntry<Task>;
}

/**
 * Tasks and archived sessions interleaved, newest first.
 *
 * Timestamps are compared as strings: every producer writes ISO-8601 UTC, which
 * orders lexicographically, and it avoids parsing (and rejecting) junk dates.
 *
 * Equal timestamps keep the incoming order within each kind (`Array#sort` is
 * stable), because that order is already the server's — tasks arrive `createdAt
 * / id` descending and sessions `updatedAt / id` descending. Re-sorting rows the
 * user has already seen by id would reshuffle the finished list for no gain;
 * only the interleaving of the two kinds is decided here.
 */
export function mergeFinishedEntries<Task extends FinishedTaskDescriptor>(
	tasks: readonly Task[],
	archivedSessions: readonly AskInPassingSession[],
): FinishedEntry<Task>[] {
	const ranked: RankedFinishedEntry<Task>[] = [];
	for (const task of tasks) {
		ranked.push({
			at: task.finishedAt,
			sortKind: task.kind,
			entry: { kind: "task", task },
		});
	}
	for (const session of archivedSessions) {
		ranked.push({
			at: askInPassingSessionSortTime(session),
			sortKind: "ask-in-passing",
			entry: { kind: "ask-in-passing", session },
		});
	}
	ranked.sort((a, b) => {
		if (a.at !== b.at) return a.at < b.at ? 1 : -1;
		// Same instant: a fixed kind order keeps the merge deterministic whoever
		// produced the rows, and stability keeps each kind's own order intact.
		if (a.sortKind !== b.sortKind) return a.sortKind < b.sortKind ? -1 : 1;
		return 0;
	});
	return ranked.map((row) => row.entry);
}
