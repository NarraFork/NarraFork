import { readDbAll } from "@server/db/worker-read";
import { isPostgresSource, type SqlReadSource } from "@server/db/worker-read-adapter";
import { DbReadError } from "@server/lib/db-worker/errors";
import { sql } from "drizzle-orm";
import type {
	OutlineAttentionRead,
	OutlineLinkQuery,
	OutlineQuestionLink,
	OutlineQuestionRoute,
	OutlineQuestionRouteQuery,
} from "./port";

export function checkAttentionRead(read?: OutlineAttentionRead) {
	read?.signal?.throwIfAborted();
	if (read && Date.now() >= read.deadlineAt)
		throw new DbReadError("DB_READ_TASK_TIMEOUT", "Outline decision read timed out");
}

export function attentionReadOptions(read: OutlineAttentionRead, maxRows: number) {
	checkAttentionRead(read);
	return {
		...read,
		maxRows,
		timeoutMs: Math.max(1, read.deadlineAt - Date.now()),
		executionPolicy: "worker-required" as const,
		diagnosticSource: "outline-attention",
	};
}

/** Resolve the live root before applying a session keyset: the cursor names the group,
 * not the question. Walk only upward from the recipient's open routes (no sibling scans),
 * by primary key, stopping at the first non-question or the page's top-level question. */
export async function readQuestionRoutes(
	db: SqlReadSource,
	by: OutlineQuestionRouteQuery,
	read: OutlineAttentionRead,
): Promise<OutlineQuestionRoute[]> {
	const collate = isPostgresSource(db) ? sql`collate "C"` : sql``;
	const after = "narratorId" in by && by.after;
	const scope =
		"narratorId" in by
			? sql`q.asker_narrator_id = ${by.narratorId}`
			: "blockIds" in by
				? sql`q.block_id in (${placeholders(by.blockIds)})`
				: sql`(q.space_id, b.page_id) = (select space_id, page_id from outline_blocks
			where id = ${by.groupBlockId} and not deleted)`;
	const match =
		"groupBlockId" in by
			? sql`and id = ${by.groupBlockId}`
			: after
				? sql`and (created_at, 'outline:q:' || id ${collate}) > (${after.createdAt}, ${after.id})`
				: sql``;
	return readDbAll<OutlineQuestionRoute>(
		db,
		sql`with recursive path as (
			select q.block_id, q.created_at, q.asker_narrator_id, q.space_id, b.page_id,
				b.id, b.parent_id, b.ask_json is not null as question, 0 as depth
			from outline_questions q join outline_blocks b on b.id = q.block_id and b.space_id = q.space_id
			where q.state = 'open' and q.to_user_id = ${by.userId} and ${scope}
				and not b.deleted and b.ask_json is not null
				${after ? sql`and q.created_at >= ${after.createdAt}` : sql``}
			union all
			select p.block_id, p.created_at, p.asker_narrator_id, p.space_id, p.page_id,
				b.id, b.parent_id, b.ask_json is not null, p.depth + 1
			from path p join outline_blocks b on b.id = p.parent_id
				and b.space_id = p.space_id and b.page_id = p.page_id
			where p.question and p.depth <= ${by.nestDepth} and not b.deleted
		)
		select id as "groupBlockId", space_id as "spaceId", page_id as "pageId", block_id as "blockId",
			asker_narrator_id as "askerNarratorId", created_at as "createdAt"
		from path where (not question or (parent_id is null and depth <= ${by.nestDepth})) ${match}
		order by created_at, id ${collate}, block_id ${collate} limit ${by.limit}`,
		attentionReadOptions(read, by.limit),
	);
}

const placeholders = (ids: string[]) =>
	sql.join(
		ids.map((id) => sql`${id}`),
		sql`, `,
	);

/** Both stores use the same indexed projections. Group widths are tested BEFORE filtering
 * non-questions, exactly as in readQuestionsUnder. One overflow marker is enough to reject
 * a group; do not send thousands of unrelated siblings back to the server. */
export async function readQuestionLinks(
	db: SqlReadSource,
	by: OutlineLinkQuery,
	read: OutlineAttentionRead,
): Promise<OutlineQuestionLink[]> {
	const columns = sql`b.id, b.parent_id as "parentId", b.page_id as "pageId", b.space_id as "spaceId",
		q.state = 'open' as "open", q.to_user_id as "toUserId", q.asker_narrator_id as "askerNarratorId",
		q.created_at as "createdAt"`;
	const join = sql`left join outline_questions q on q.block_id = b.id and q.space_id = b.space_id`;
	if ("ids" in by) {
		if (!by.ids.length) return [];
		return readDbAll<OutlineQuestionLink>(
			db,
			sql`
			select ${columns}, b.ask_json is not null as "isQuestion"
			from outline_blocks b ${join}
			where b.id in (${placeholders(by.ids)}) and not b.deleted limit ${by.ids.length}`,
			attentionReadOptions(read, by.ids.length),
		);
	}
	const out: OutlineQuestionLink[] = [];
	// 16 branches of <= 50 parents fit both the SQL and bind-byte budgets of selectRows.
	for (let start = 0; start < by.branches.length; start += 16) {
		const batch = by.branches.slice(start, start + 16);
		const parts = batch.map(
			({ groupId, spaceId, parents, remaining }) => sql`
			select * from (
				select ${columns}, ${groupId} as "groupId", b.question as "isQuestion",
					b.ordinal > ${by.scan} as "overflow"
				from (
					select id, parent_id, page_id, space_id, ask_json is not null as question,
						row_number() over () as ordinal
					from outline_blocks where space_id = ${spaceId} and parent_id in (${placeholders(parents)})
						and not deleted limit ${by.scan + 1}
				) b ${join}
				where b.question or b.ordinal > ${by.scan}
				limit ${remaining + 1}
			) layer`,
		);
		const max = batch.reduce((n, branch) => n + branch.remaining + 1, 0);
		out.push(
			...(await readDbAll<OutlineQuestionLink>(
				db,
				sql.join(parts, sql` union all `),
				attentionReadOptions(read, max),
			)),
		);
	}
	return out;
}
