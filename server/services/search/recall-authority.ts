import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { activeDatabaseBackend, postgresRuntime, sqlite } from "../../db";
import { readNativeRows } from "../../db/worker-read";
import { DbReadError } from "../../lib/db-worker/errors";
import { RECALL_LIMITS } from "../../lib/recall-contract";
import { type NarratorPrincipal, narratorReadableWhere } from "../narrator-acl";

export type RecallAuthority =
	| { principal: NarratorPrincipal }
	| { denied: "identity" | "destination" | "source" };

interface RecallAuthorityScope {
	userId?: string | null;
	scheduledTaskId?: string;
	narratorId: string;
	parentNarratorId?: string;
	sourceNarratorId?: string;
	/** Actual list rows, including the lookahead that controls pagination. Never tool input. */
	pageNarratorIds?: readonly string[];
}

type AuthorityRow = {
	role: string;
	destination: boolean | number;
	source: boolean | number;
};

/**
 * Recall results enter durable conversation history (and a subagent's delivery
 * history). Source ACL alone would allow copying that data to more readers.
 * Judge a subagent on the ACL root exposed to readers, never on its frozen columns.
 */
function privateDestination(narratorId: string) {
	return sql`exists (
		select 1 from narrators carrier
		join narrators root on root.id = case
			when carrier.type = 'subagent' then carrier.acl_root_narrator_id
			when carrier.type = 'primary' then carrier.id end
		where carrier.id = ${narratorId} and root.type = 'primary'
			and root.owner_user_id = u.id and root.visibility = 'private'
			and root.write_audience = 'owner'
			and not exists (
				select 1 from acl_grants g where g.scope_type = 'narrator' and g.scope_id = root.id
					and g.domain_kind is null and g.capability in ('read','write')
					and not (g.principal_type = 'user' and g.principal_id = u.id)
			)
			and not exists (
				select 1 from narrator_public_shares s where s.narrator_id = root.id and s.revoked_at is null
			)
	)`;
}

/** Live, server-owned authority. A task deleted or driven by a different user fails closed. */
export async function resolveRecallAuthority(
	scope: RecallAuthorityScope,
	signal: AbortSignal,
): Promise<RecallAuthority> {
	const { userId, scheduledTaskId, narratorId, parentNarratorId, sourceNarratorId } = scope;
	if (!userId) return { denied: "identity" };
	signal.throwIfAborted();
	const destination = privateDestination(narratorId);
	const parent =
		parentNarratorId && parentNarratorId !== narratorId
			? sql`and ${privateDestination(parentNarratorId)}`
			: sql.empty();
	const sources = [...new Set(sourceNarratorId ? [sourceNarratorId] : scope.pageNarratorIds)];
	if (sources.length > RECALL_LIMITS.maxResults + 1) return { denied: "source" };
	const source = sources.length
		? sql`(
			select count(*) from narrators src
			where src.id in (${sql.join(
				sources.map((id) => sql`${id}`),
				sql`, `,
			)}) and src.deleted_at is null and
			(u.role = 'admin' or ${narratorReadableWhere(
				{ userId, isAdmin: false },
				{
					id: sql`src.id`,
					type: sql`src.type`,
					aclRootNarratorId: sql`src.acl_root_narrator_id`,
					deletedAt: sql`src.deleted_at`,
				},
			)})
		) = ${sources.length}`
		: sql`true`;
	const scheduled = scheduledTaskId
		? sql`and exists (select 1 from scheduled_tasks t where t.id = ${scheduledTaskId} and t.created_by = u.id)`
		: sql.empty();
	const statement = sql`select u.role, (${destination} ${parent}) as destination, ${source} as source
		from users u where u.id = ${userId} ${scheduled} limit 1`;
	let row: Record<string, unknown> | undefined;
	if (activeDatabaseBackend === "postgres") {
		if (!postgresRuntime || postgresRuntime.closed)
			throw new DbReadError("DB_READ_UNAVAILABLE", "Recall database unavailable");
		const query = new PgDialect().sqlToQuery(statement);
		[row] = await postgresRuntime.executor.unsafe(query.sql, query.params);
	} else {
		const query = new SQLiteSyncDialect().sqlToQuery(statement);
		// Binds are server-verified IDs and a bounded row count.
		[row] = await readNativeRows<AuthorityRow>(
			sqlite,
			query.sql,
			query.params as (string | number)[],
			{
				executionPolicy: "worker-required",
				maxRows: 1,
				signal,
			},
		);
	}
	signal.throwIfAborted();
	if (!row) return { denied: "identity" };
	if (row.destination !== true && row.destination !== 1) return { denied: "destination" };
	if (row.source !== true && row.source !== 1) return { denied: "source" };
	return { principal: { userId, isAdmin: row.role === "admin" } };
}
