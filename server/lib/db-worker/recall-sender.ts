import { NATIVE_MODEL_CONTEXT_BLOCK_TYPES } from "../../../shared/native-injection";
import { bodyBytesSql, bodySql } from "../narrator-bodies";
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

// Older envelopes can put the notice after a sibling text element. Check a bounded
// prefix for the persisted type markers, not words in the displayed text. Legacy PG
// TEXT can include escaped NULs or malformed JSON and must not be cast to JSON.
const LEGACY_HEADER_LIMIT = 4096;
const LEGACY_NOTICES = [
	...NATIVE_MODEL_CONTEXT_BLOCK_TYPES,
	"sidecar",
	"side_car",
	"injection",
	"system-injection",
	"tool_loaded",
	"tool_unloaded",
	"segment_compact",
	"compact",
	"context_update",
	"review_feedback",
];
const LEGACY_INTERNAL = ["tool_use", "tool_result", "reasoning", "thinking", "redacted_thinking"];
const LEGACY_MARKERS = [...LEGACY_NOTICES, ...LEGACY_INTERNAL]
	.map((type) => `('%"type":"${type.replaceAll("_", "!_")}"%', ${LEGACY_INTERNAL.includes(type)})`)
	.join(",");

/**
 * Dialogue for a message `m`, or specifically the matching block `b` on a block index.
 * An agent's incoming message (user role, assistant origin) isn't the assistant's reply.
 * Flat text stores assistant text elements only, not reasoning, tool inputs or results.
 * Old flat-only messages with no provenance or recognizable marker remain ambiguous.
 */
export function recallDialogueTextSql(postgres = false, matchedBlock = false): string {
	const speaker = `(${HUMAN_SQL} OR (m.role = 'assistant' AND coalesce(m.origin, 'assistant') = 'assistant'))`;
	// An unsealed step may already have indexed blocks but no text for a dialogue read.
	const preview = `trim(replace(replace(replace(substr(m.content_text, 1, 512), '\n', ''), '\r', ''), '\t', '')) <> ''`;
	const textBlock = "b.kind IN ('input', 'output')";
	if (matchedBlock) return `(${speaker} AND m.body_format = 2 AND ${textBlock} AND ${preview})`;
	// The CASE below uses this prefix only for legacy envelopes. Block-format
	// messages use their input/output rows, even when the projection is empty.
	const legacyBody = bodySql("m", false);
	const prefix = postgres
		? `substr(${legacyBody}, 1, ${LEGACY_HEADER_LIMIT})`
		: `CAST(substr(CAST(${legacyBody} AS BLOB), 1, ${LEGACY_HEADER_LIMIT}) AS TEXT)`;
	// Only call a legacy step tool/reasoning-only when the whole body fits in the
	// prefix. A large leading tool call may be followed by an ordinary text reply.
	return `(${speaker} AND ${preview}
		AND CASE WHEN m.body_format = 2 THEN EXISTS (
			SELECT 1 FROM narrator_blocks b WHERE b.message_id = m.id AND ${textBlock}
		) ELSE (
			WITH legacy(body) AS MATERIALIZED (SELECT replace(${prefix}, ' ', '')),
			markers(pattern, internal_only) AS (VALUES ${LEGACY_MARKERS})
			SELECT NOT EXISTS (SELECT 1 FROM markers WHERE body LIKE pattern ESCAPE '!'
				AND (NOT internal_only OR (${bodyBytesSql("m", false)} <= ${LEGACY_HEADER_LIMIT}
					AND body NOT LIKE '%"type":"text"%')))
			FROM legacy
		) END)`;
}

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

/** SQL CASE yielding the sender kind of message `m`, in projectRecallSender's precedence. */
export function senderKindCaseSql(): string {
	return `CASE WHEN ${AGENT_SQL} THEN 'agent' WHEN ${HUMAN_SQL} THEN 'human' ELSE 'system' END`;
}

/**
 * Build SQL predicate and params for sender_ids filter using `?` placeholders.
 * Matches human messages by created_by and agent messages by COALESCE(author_narrator_id, narrator_id).
 */
export function buildSenderIdsSql(
	ids: readonly string[],
): { sql: string; params: string[] } | null {
	if (!ids.length) return null;
	const unique = [...new Set(ids)];
	const placeholders = unique.map(() => "?").join(",");
	return {
		sql: `((${HUMAN_SQL} AND m.created_by IN (${placeholders})) OR (${AGENT_SQL} AND COALESCE(m.author_narrator_id, m.narrator_id) IN (${placeholders})))`,
		params: [...unique, ...unique],
	};
}
