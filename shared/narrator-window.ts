/** A bounded slice of a narrator's visible top-level refs. seq is an order, not a count. */
export interface NarratorWindowRow {
	id: string;
	seq: number;
	bodyRevision: number;
	stateRevision: number;
	/** A candidate only; the cached REST row must also pass windowDisplayKey and both revisions. */
	reusable: boolean;
	displayKey?: string;
}

export const NARRATOR_WINDOW_MANIFEST_LIMIT = 500;

export interface NarratorWindowManifest {
	kind: "narrator-window";
	/** Inclusive, fixed by the first read. -1 denotes an empty timeline. */
	throughSeq: number;
	messageVersion: number;
	/** More visible refs within this interval, not beyond its fixed end. */
	hasNext: boolean;
	rows: NarratorWindowRow[];
}

/** Non-body scalar fields that can arrive after the text itself was sealed. */
export const WINDOW_USAGE_FIELDS = [
	"tokensIn",
	"costUsd",
	"outputTokens",
	"cachedInputTokens",
	"cacheCreationInputTokens",
	"cacheCreation5mTokens",
	"cacheCreation1hTokens",
	"reasoningTokens",
	"ttftMs",
	"durationMs",
	"contextPercent",
	"meterUsage",
] as const;

const TURN_COUNTERS = [
	"input_tokens",
	"prompt_tokens",
	"output_tokens",
	"reasoning_tokens",
	"cached_input_tokens",
	"cache_creation_input_tokens",
	"cache_creation_5m_tokens",
	"cache_creation_1h_tokens",
	"context_window",
	"decode_ms",
	"is_estimated",
];

type WindowBlock = {
	id: string;
	kind: string;
	phase: string;
	revision: number;
	attemptId: string | null;
	hasOriginal: boolean;
};

/**
 * Compare the actual REST snapshot to the narrow DB projection, not a hash of the
 * body or a narrator-wide token. Unknown/dynamic metadata forces a normal read.
 * Only numeric counters are admitted from usage, never a nested context snapshot.
 */
export function windowDisplayKey(message: {
	role: string;
	blocks: readonly WindowBlock[];
}): string | undefined {
	const block = message.blocks[0];
	const row = message as Record<string, unknown>;
	if (
		row.bodyFormat !== 2 ||
		message.blocks.length !== 1 ||
		!block ||
		block.phase !== "done" ||
		block.hasOriginal ||
		!Number.isSafeInteger(block.revision) ||
		!(
			(message.role === "assistant" && block.kind === "output") ||
			(message.role === "user" && block.kind === "input")
		) ||
		row.creator ||
		row.createdBy ||
		row.originLabel ||
		row.commandText ||
		row.editedAt ||
		row.editedBy ||
		row.originalContentJson ||
		row.hasComposerDocument ||
		row.commitSha ||
		row.treeHashAfter ||
		row.snapshotCommitSha ||
		(row.costMissingFields != null &&
			(!Array.isArray(row.costMissingFields) || row.costMissingFields.length > 0))
	)
		return;
	const strings = [
		block.id,
		block.attemptId,
		row.createdAt,
		row.turnId,
		row.provider,
		row.model,
		row.meterUnit,
		row.costStatus,
	];
	if (strings.some((s) => s !== null && (typeof s !== "string" || !s || s.length > 128))) return;
	const numbers = WINDOW_USAGE_FIELDS.map((name) => row[name]);
	if (numbers.some((n) => n !== null && !Number.isFinite(n))) return;
	const usage = row.turnUsageJson;
	if (usage !== null) {
		if (!usage || typeof usage !== "object" || Array.isArray(usage)) return;
		for (const [key, value] of Object.entries(usage)) {
			if (!TURN_COUNTERS.includes(key) || !(Number.isFinite(value) || typeof value === "boolean"))
				return;
		}
	}
	return JSON.stringify([message.role, block.revision, ...strings, ...numbers, usage]);
}
