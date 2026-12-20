import type { DiffLineStats } from "@shared/pretext-layout/diff-core";
import type { diffMetadata } from "../agent/tools/struct-sed/diff";

export type DiffRequest =
	| { kind: "file-stats"; previous: string | null; next: string; occurrences?: number }
	| { kind: "struct-sed"; before: string; after: string }
	| {
			kind: "knowledge-diff";
			base: string;
			proposed: string;
			oldLabel?: "base" | "current";
			newLabel?: "draft" | "proposed";
	  }
	| { kind: "knowledge-patch"; base: string; proposed: string }
	| { kind: "knowledge-merge"; base: string; proposed: string; currentMain: string };

export interface DiffResults {
	"file-stats": DiffLineStats | null;
	"struct-sed": ReturnType<typeof diffMetadata>;
	"knowledge-diff": { hunks: Bun.diff.Hunk[]; unified: string };
	"knowledge-patch": string;
	"knowledge-merge": string | false;
}

export type DiffResult = DiffResults[DiffRequest["kind"]];
export type DiffJob = { requestId: string; request: DiffRequest };
export type DiffReply = { requestId: string; kind: DiffRequest["kind"] } & (
	| { ok: true; value: DiffResult }
	| { ok: false; message: string; limit: boolean }
);

export const MAX_REVISION_CHARS = 1_000_000;
export const MAX_TASK_CHARS = 4_000_000;
export const MAX_REPLY_BYTES = 16 * 1024 * 1024;
