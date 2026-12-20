import {
	type DiffLineStats,
	MAX_DIFF_INPUT_CHARS,
	normalizeDiffLineEndings,
} from "@shared/pretext-layout/diff-core";
import { runDiffTask } from "../../diff-worker/client";
import { MAX_WHOLE_FILE_STATS_CHARS } from "./file-diff-stats";

// These optional figures can be requested while holding a per-file write slot.
const FILE_STATS_TIMEOUT_MS = 1_000;

/** A missing figure never changes the outcome of the write, even after dispatch. */
export async function requestFileLineStats(
	previous: string | null,
	next: string,
	signal: AbortSignal,
	occurrences?: number,
): Promise<DiffLineStats | null> {
	if (signal.aborted || (occurrences !== undefined && occurrences <= 0)) return null;
	// Don't enqueue or clone a payload the worker would discard. A new file only
	// needs a line count, but we still bound how much can be sent to measure it.
	const limit =
		previous !== null && occurrences === undefined
			? MAX_WHOLE_FILE_STATS_CHARS
			: MAX_DIFF_INPUT_CHARS;
	const length = (previous?.length ?? 0) + next.length;
	if (length > limit) {
		// Diff budgets apply after CRLF normalization. Only borderline inputs can fit.
		if (previous === null || length > limit * 2) return null;
		previous = normalizeDiffLineEndings(previous);
		next = normalizeDiffLineEndings(next);
		if (previous.length + next.length > limit) return null;
	}
	try {
		return await runDiffTask(
			{ kind: "file-stats", previous, next, ...(occurrences !== undefined && { occurrences }) },
			{ signal, timeoutMs: FILE_STATS_TIMEOUT_MS },
		);
	} catch {
		// Busy, cancelled, timed out or unavailable: no inline diff and no synthetic zeroes.
		return null;
	}
}
