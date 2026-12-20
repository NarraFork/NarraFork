import { replacementLineStats, wholeFileLineStats } from "../agent/tools/file-diff-stats";
import { diffMetadata } from "../agent/tools/struct-sed/diff";
import { formatUnifiedPatch } from "../unified-patch";
import { type DiffRequest, type DiffResult, MAX_REVISION_CHARS } from "./protocol";

export class DiffLimitError extends Error {}

// Display and merge must use the same context: changing it changes which edits conflict.
function entryHunks(base: string, proposed: string) {
	const hunks = Bun.diff.hunks(base, proposed, { context: 4, maxEditLength: 100_000 });
	if (!hunks) {
		throw new DiffLimitError(
			"Knowledge diff exceeds 100,000 added and removed lines. Split the changes into smaller revisions.",
		);
	}
	return hunks;
}

/** Worker-only computation. Never import this module from a service or tool. */
export function computeDiff(request: DiffRequest): DiffResult {
	switch (request.kind) {
		case "file-stats":
			if (request.occurrences === undefined)
				return wholeFileLineStats(request.previous, request.next);
			if (request.previous === null)
				throw new Error("Replacement statistics require original text");
			return replacementLineStats(request.previous, request.next, request.occurrences);
		case "struct-sed":
			return diffMetadata(request.before, request.after);
		case "knowledge-diff":
		case "knowledge-patch": {
			const hunks = entryHunks(request.base, request.proposed);
			// Submissions only need the text. Don't clone thousands of unused hunk rows.
			if (request.kind === "knowledge-patch") {
				return formatUnifiedPatch(hunks, "entry", "entry", "base", "proposed");
			}
			return {
				hunks,
				unified: formatUnifiedPatch(
					hunks,
					"entry",
					"entry",
					request.oldLabel ?? "base",
					request.newLabel ?? "proposed",
				),
			};
		}
		case "knowledge-merge": {
			const { base, proposed, currentMain } = request;
			if (base === currentMain) return proposed;
			if (base === proposed) return currentMain;
			const hunks = entryHunks(base, proposed);
			try {
				const merged = Bun.diff.applyPatch(currentMain, hunks);
				if (merged.length > MAX_REVISION_CHARS) {
					throw new DiffLimitError(
						"Merged revision exceeds 1,000,000 characters. Shorten the draft before merging.",
					);
				}
				return merged;
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "ERR_PATCH_DOES_NOT_APPLY"
				) {
					return false;
				}
				throw error;
			}
		}
	}
}
