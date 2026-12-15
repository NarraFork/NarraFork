import type { RecallSender, RecallSenderKind } from "../recall-contract";

export interface RecallSenderRow {
	role: string;
	origin?: string | null;
	createdBy?: string | null;
	creatorName?: string | null;
	authorNarratorId?: string | null;
	ownerNarratorId?: string | null;
	authorTitle?: string | null;
	isSegmentCompact?: boolean;
}

/**
 * Whether the message aliased `alias` is a segment-compact marker (some ref is hidden by it).
 * Projections select it so a marker is reported as `system`, as the sender filters treat it.
 */
export function segmentCompactSql(alias = "m"): string {
	return `EXISTS (SELECT 1 FROM narrator_message_refs scr WHERE scr.segment_compact_id = ${alias}.id)`;
}

const SEGMENT_COMPACT_SQL = segmentCompactSql("m");
const HUMAN_SQL = `(m.role = 'user' AND coalesce(m.origin, 'user') = 'user' AND NOT ${SEGMENT_COMPACT_SQL})`;
const AGENT_SQL = "(m.role = 'assistant' OR coalesce(m.origin, '') = 'assistant')";
const SYSTEM_SQL = `(NOT ${HUMAN_SQL} AND NOT ${AGENT_SQL})`;

function nonEmpty(value: string | null | undefined): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Semantic sender projection aligned with server/lib/agent/sender-projection.ts.
 * Ownership and role/origin outrank created_by (which can be the triggering human).
 */
export function projectRecallSender(row: RecallSenderRow): RecallSender {
	if (row.role === "assistant" || row.origin === "assistant") {
		const id = nonEmpty(row.authorNarratorId) ?? nonEmpty(row.ownerNarratorId);
		const name = nonEmpty(row.authorTitle);
		return { kind: "agent", ...(id ? { id } : {}), ...(name ? { name } : {}) };
	}
	if (row.isSegmentCompact) return { kind: "system" };
	if (row.role === "user" && (row.origin == null || row.origin === "user")) {
		const id = nonEmpty(row.createdBy);
		const name = nonEmpty(row.creatorName);
		return { kind: "human", ...(id ? { id } : {}), ...(name ? { name } : {}) };
	}
	return { kind: "system" };
}

/**
 * Build SQL predicate for sender_kinds filter using `?` placeholders (no params needed).
 * Assumes message table alias is `m`.
 */
export function buildSenderKindsSql(kinds: readonly RecallSenderKind[]): string | null {
	if (!kinds.length) return null;
	const unique = [...new Set(kinds)];
	if (unique.length === 3) return null;
	const terms: string[] = [];
	for (const kind of unique) {
		if (kind === "human") terms.push(HUMAN_SQL);
		else if (kind === "agent") terms.push(AGENT_SQL);
		else if (kind === "system") terms.push(SYSTEM_SQL);
	}
	return terms.length ? `(${terms.join(" OR ")})` : null;
}

/**
 * Build SQL predicate and params for sender_ids filter using `?` placeholders.
 * Matches human messages by created_by and agent messages by COALESCE(author_narrator_id, narrator_id).
 */
export function buildSenderIdsSql(
	ids: readonly string[],
	options: {
		hasCreatedBy?: boolean;
		hasAuthorNarratorId?: boolean;
		hasOwnerNarratorId?: boolean;
	} = {},
): { sql: string; params: string[] } | null {
	if (!ids.length) return null;
	const unique = [...new Set(ids)];
	const placeholders = unique.map(() => "?").join(",");
	const hasCreatedBy = options.hasCreatedBy ?? true;
	const hasAuthor = options.hasAuthorNarratorId ?? true;
	const hasOwner = options.hasOwnerNarratorId ?? true;
	const terms: string[] = [];
	const params: string[] = [];
	if (hasCreatedBy) {
		terms.push(`(${HUMAN_SQL} AND m.created_by IN (${placeholders}))`);
		params.push(...unique);
	}
	if (hasAuthor && hasOwner) {
		terms.push(
			`(${AGENT_SQL} AND COALESCE(m.author_narrator_id, m.narrator_id) IN (${placeholders}))`,
		);
		params.push(...unique);
	} else if (hasAuthor) {
		terms.push(`(${AGENT_SQL} AND m.author_narrator_id IN (${placeholders}))`);
		params.push(...unique);
	} else if (hasOwner) {
		terms.push(`(${AGENT_SQL} AND m.narrator_id IN (${placeholders}))`);
		params.push(...unique);
	}
	if (!terms.length) return { sql: "1 = 0", params: [] };
	return { sql: `(${terms.join(" OR ")})`, params };
}
