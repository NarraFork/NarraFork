import type { PgExecutor } from "../../db/pg-fts";
import type { RecallMessageInput, RecallMessagePage } from "../recall-contract";
import { DbReadError } from "./errors";
import {
	forkAncestryQuery,
	guardRecallEffectiveRefsQuery,
	recallEffectiveRefsQueries,
	unwrapRecallEffectiveRefsRows,
} from "./recall-effective-refs";
import type { RecallPgMessageSource } from "./recall-pg-projection";
import { runRecallPgProjection } from "./recall-pg-projection-client";
import { segmentCompactSql } from "./recall-sender";

const SOURCE_BYTES = 40 * 1024 * 1024;
const METADATA_BYTES = 128 * 1024;
const RESULT_BYTES = 512 * 1024;
/** Tool inputs only feed summaries: past this running total they are dropped, not fetched. */
const TOOL_INPUT_BYTES = 2 * 1024 * 1024;

/** No JSON casts: PostgreSQL TEXT may contain valid JSON with escaped U+0000. */
export function readRecallMessagePg(
	pg: PgExecutor,
	input: RecallMessageInput,
	signal?: AbortSignal,
	deadlineAt = Date.now() + 30_000,
): Promise<RecallMessagePage | null> {
	return runRecallPgProjection<RecallMessagePage>(
		async (taskSignal, taskDeadline) => {
			const verify = () => {
				if (taskSignal.aborted) throw new DbReadError("DB_READ_ABORTED", "Recall read cancelled");
				if (Date.now() >= taskDeadline)
					throw new DbReadError("DB_READ_TASK_TIMEOUT", "Recall read deadline expired");
			};
			const lineage = recallEffectiveRefsQueries(input.narratorId, true);
			let step = lineage.next();
			while (!step.done) {
				verify();
				const rows = await pg.unsafe(step.value.sql, step.value.params);
				verify();
				step = lineage.next(rows as Record<string, unknown>[]);
			}
			const refs = step.value;
			let index = 0;
			const metadata = ["m.id", "n.id", "n.title", "m.role", "m.origin", "m.created_at"]
				.map((column) => `coalesce(octet_length(${column}),0)::bigint`)
				.join(" + ");
			const source = `WITH recall_body AS MATERIALIZED (
			SELECT m.id AS "messageId",n.id AS "narratorId",n.title AS "narratorTitle",m.role,m.origin,
			m.created_by AS "senderCreatedBy", su.username AS "senderCreatorName",
			m.author_narrator_id AS "senderAuthorNarratorId", m.narrator_id AS "senderOwnerNarratorId",
			san.title AS "senderAuthorTitle", ${segmentCompactSql("m")} AS "senderSegmentCompact",
			m.created_at AS "createdAt",r.seq,m.body_revision AS "bodyRevision",m.content_json AS "contentJson",
			octet_length(m.content_json)::bigint AS bytes, ${metadata} AS metadata_bytes
			FROM effective_recall_refs r JOIN narrator_messages m ON m.id=r.message_id
			JOIN narrators n ON n.id=?
			LEFT JOIN users su ON su.id = m.created_by
			LEFT JOIN narrators san ON san.id = COALESCE(m.author_narrator_id, m.narrator_id)
			WHERE r.message_id=? LIMIT 1
		), admitted AS MATERIALIZED (
			SELECT * FROM recall_body WHERE bytes <= ${SOURCE_BYTES} AND metadata_bytes <= ${METADATA_BYTES}
		) SELECT admitted.*,recall_body.bytes,recall_body.metadata_bytes
		FROM recall_body LEFT JOIN admitted ON admitted."messageId"=recall_body."messageId"`;
			const guarded = guardRecallEffectiveRefsQuery(refs, source, [
				input.narratorId,
				input.messageId,
			]);
			const rows = await pg.unsafe(
				guarded.sql.replace(/\?/g, () => `$${++index}`),
				guarded.params,
			);
			verify();
			const row = unwrapRecallEffectiveRefsRows(rows)[0];
			if (!row) return null;
			if (
				!Number.isSafeInteger(Number(row.bytes)) ||
				Number(row.bytes) > SOURCE_BYTES ||
				!Number.isSafeInteger(Number(row.metadata_bytes)) ||
				Number(row.metadata_bytes) > METADATA_BYTES
			)
				throw new DbReadError(
					"DB_READ_BUDGET",
					"Recall body or metadata exceeds its source budget",
				);
			let lineageIds = refs.lineageIds.length ? [...refs.lineageIds] : [input.narratorId];
			if (refs.ownOnly) {
				const fq = forkAncestryQuery(input.narratorId, true);
				const fRows = await pg.unsafe(fq.sql, fq.params);
				verify();
				if (Array.isArray(fRows)) {
					const extra = fRows
						.map((item) => String((item as Record<string, unknown>).id ?? ""))
						.filter((id) => id.length > 0 && !lineageIds.includes(id));
					if (extra.length) lineageIds = [...lineageIds, ...extra];
				}
			}
			const lineagePlaceholders = lineageIds.map((_, i) => `$${i + 1}`).join(",");
			const messageParam = `$${lineageIds.length + 1}`;
			const tools = await pg.unsafe(
				`WITH tool_source AS MATERIALIZED (
			SELECT tool_use_id AS "toolUseId", tool_name AS "toolName", status, created_at, id,
			coalesce(octet_length(input_json::text), 0)::bigint AS input_bytes
			FROM narrator_tool_calls WHERE narrator_id IN (${lineagePlaceholders}) AND message_id=${messageParam} AND NOT is_internal ORDER BY created_at,id LIMIT 10001
		), totals AS (
			SELECT count(*) AS count,coalesce(sum((octet_length("toolUseId")::bigint + 2*octet_length("toolName")::bigint + octet_length(status))*6+128),0) AS bytes FROM tool_source
		), budgeted AS (
			SELECT tool_source.*, sum(CASE WHEN input_bytes <= 65536 THEN input_bytes ELSE 0 END) OVER (ORDER BY created_at,id ROWS UNBOUNDED PRECEDING) AS input_running
			FROM tool_source,totals WHERE totals.count<=10000 AND totals.bytes<=${RESULT_BYTES}
		), admitted AS (
			SELECT b."toolUseId", b."toolName", b.status, b.created_at, b.id,
			CASE WHEN b.input_bytes <= 65536 AND b.input_running <= ${TOOL_INPUT_BYTES} THEN tc.input_json::text END AS "inputJson"
			FROM budgeted b JOIN narrator_tool_calls tc ON tc.id = b.id
		) SELECT admitted."toolUseId",admitted."toolName",admitted.status,admitted."inputJson",totals.count,totals.bytes FROM totals LEFT JOIN admitted ON true ORDER BY admitted.created_at,admitted.id`,
				[...lineageIds, input.messageId],
			);
			verify();
			if (tools.some((tool) => Number(tool.count) > 10000 || Number(tool.bytes) > RESULT_BYTES))
				throw new DbReadError("DB_READ_BUDGET", "Recall message tool metadata exceeds budget");
			return {
				kind: "message",
				input,
				row: {
					...row,
					toolCalls: tools
						.filter((tool) => tool.toolUseId !== null)
						.map((tool) => ({
							toolUseId: tool.toolUseId,
							toolName: tool.toolName,
							status: tool.status,
							inputJson: (tool.inputJson as string | null | undefined) ?? null,
						})),
				} as unknown as RecallPgMessageSource,
			};
		},
		signal,
		deadlineAt,
	);
}
