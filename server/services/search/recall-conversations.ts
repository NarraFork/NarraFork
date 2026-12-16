import { and, desc, eq, gte, lte, notLike, type SQLWrapper, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { activeDatabaseBackend, db, postgresRuntime } from "../../db";
import {
	narratorMessageRefs as pgNarratorMessageRefs,
	narrators as pgNarrators,
} from "../../db/postgres-schema";
import { narratorMessageRefs, narrators } from "../../db/schema";
import { type ReadQueryOptions, readQuery } from "../../db/worker-read";
import { DbReadError } from "../../lib/db-worker/errors";
import { logger } from "../../lib/logger";
import {
	RECALL_LIMITS,
	type RecallConversationScope,
	type RecallConversationSort,
} from "../../lib/recall-contract";
import { type NarratorPrincipal, narratorReadableWhere } from "../narrator-acl";

export type RecallConversationCursor =
	| { createdAt: string; narratorId: string }
	| { activityAt: string; narratorId: string };

export interface RecallConversationListInput {
	title?: string;
	scope?: RecallConversationScope;
	sort?: RecallConversationSort;
	projectId?: string | null;
	parentNarratorId?: string;
	/** Inclusive UTC ISO boundaries in the same format as persisted timestamps. */
	from?: string;
	to?: string;
	cursor?: RecallConversationCursor;
	limit: number;
}

export interface RecallConversationListRow {
	narratorId: string;
	title: string | null;
	createdAt: string;
	lastMessageAt: string | null;
	activityAt: string;
	messageCount: number;
	status: string;
	type: string;
	subagentType: string | null;
}

type NarratorTable = typeof narrators | typeof pgNarrators;

function literalTitlePattern(title: string): string {
	// SQLite lower() only folds ASCII; PostgreSQL's C collation gives the same behavior.
	const literal = title.replace(/[A-Z]/g, (char) => char.toLowerCase()).replace(/[!%_]/g, "!$&");
	return `%${literal}%`;
}

/**
 * Page query over `narrators` alone. `recent_activity` orders by `updated_at`, which every
 * finished turn bumps and `idx_narrators_variant_updated` serves; message metadata is read
 * afterwards for the page's ids only (`pageMessageStats`), never per candidate row.
 */
function conversationPage(
	table: NarratorTable,
	input: RecallConversationListInput,
	principal: NarratorPrincipal,
	postgres: boolean,
) {
	const binary = (column: SQLWrapper) => (postgres ? sql`${column} COLLATE "C"` : column);
	const createdAt = binary(table.createdAt);
	const narratorId = binary(table.id);
	const sortMode: RecallConversationSort =
		input.sort ?? (input.cursor && "activityAt" in input.cursor ? "recent_activity" : "created");
	const sortExpr = sortMode === "recent_activity" ? binary(table.updatedAt) : createdAt;
	const cursorTime = input.cursor
		? "activityAt" in input.cursor
			? input.cursor.activityAt
			: input.cursor.createdAt
		: null;
	const scope = input.scope ?? "all";
	const projectExpr = sql<
		string | null
	>`coalesce("narrators"."context_project_id", (SELECT npl.project_id FROM narrator_project_links npl WHERE npl.narrator_id = "narrators"."id" AND npl.role = 'primary' LIMIT 1))`;
	return {
		columns: {
			narratorId: sql<string>`${table.id}`,
			// Normal titles are short, but imported/legacy titles need not obey the UI's cap.
			title: sql<string | null>`substr(${table.title}, 1, 512)`,
			createdAt: sql<string>`${table.createdAt}`,
			activityAt: sql<string>`${table.updatedAt}`,
			status: sql<string>`${table.status}`,
			type: sql<string>`${table.type}`,
			subagentType: sql<string | null>`${table.subagentType}`,
		},
		where: and(
			scope === "subagents"
				? and(
						eq(table.type, "subagent"),
						input.parentNarratorId
							? eq(table.parentNarratorId, input.parentNarratorId)
							: sql`1 = 0`,
					)
				: and(eq(table.variant, "primary"), eq(table.type, "primary")),
			scope === "project"
				? input.projectId
					? eq(projectExpr, input.projectId)
					: sql`1 = 0`
				: undefined,
			scope === "subagents" ? undefined : eq(table.hiddenFromLists, false),
			// Match search scope, including legacy ModelTrace rows before hidden_from_lists backfill.
			notLike(sql`coalesce(${table.traits}, '[]')`, '%"modeltrace"%'),
			narratorReadableWhere(principal, table),
			input.title
				? sql`lower(${binary(table.title)}) LIKE ${literalTitlePattern(input.title)} ESCAPE '!'`
				: undefined,
			// from/to always bound the creation time, whichever order the page uses.
			input.from ? gte(createdAt, input.from) : undefined,
			input.to ? lte(createdAt, input.to) : undefined,
			input.cursor && cursorTime
				? sql`(${sortExpr}, ${narratorId}) < (${cursorTime}, ${input.cursor.narratorId})`
				: undefined,
		),
		order: [desc(sortExpr), desc(narratorId)] as const,
	};
}

type PageRow = Omit<RecallConversationListRow, "lastMessageAt" | "messageCount">;

/**
 * Exact ref count and newest message time for one page's ids: one grouped count over the
 * refs index plus one newest-seq probe per narrator, bounded by the page size.
 */
function pageMessageStats(ids: string[]) {
	// Qualified by hand: the subquery's own refs alias must not capture the outer column.
	const narratorId = sql<string>`"narrator_message_refs"."narrator_id"`;
	return {
		columns: {
			narratorId,
			messageCount: sql<number>`count(*)`,
			lastMessageAt: sql<
				string | null
			>`(SELECT lm.created_at FROM narrator_message_refs lr JOIN narrator_messages lm ON lm.id = lr.message_id WHERE lr.narrator_id = ${narratorId} ORDER BY lr.seq DESC LIMIT 1)`,
		},
		where: sql`${narratorId} IN (${sql.join(
			ids.map((id) => sql`${id}`),
			sql`, `,
		)})`,
		groupBy: narratorId,
	};
}

function withMessageStats(
	rows: PageRow[],
	stats: { narratorId: string; messageCount: number | string; lastMessageAt: string | null }[],
): RecallConversationListRow[] {
	const byId = new Map(stats.map((row) => [row.narratorId, row]));
	return rows.map((row) => {
		const stat = byId.get(row.narratorId);
		return {
			...row,
			lastMessageAt: stat?.lastMessageAt ?? null,
			messageCount: Number(stat?.messageCount ?? 0),
		};
	});
}

type PgTransaction = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];

function listPostgresPage(
	pgDb: BunSQLDatabase,
	input: RecallConversationListInput,
	principal: NarratorPrincipal,
	limit: number,
	options: ReadQueryOptions & { signal: AbortSignal },
) {
	const page = conversationPage(pgNarrators, input, principal, true);
	const { signal } = options;
	async function readPageSection(tx: PgTransaction) {
		signal.throwIfAborted();
		// Scope the statement deadline to this PG transaction, not the pooled connection.
		await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
		signal.throwIfAborted();
		const rows = await readQuery(
			tx
				.select(page.columns)
				.from(pgNarrators)
				.where(page.where)
				.orderBy(...page.order)
				.limit(limit),
			options,
		);
		if (!rows.length) return [];
		signal.throwIfAborted();
		const stats = pageMessageStats(rows.map((row) => row.narratorId));
		return withMessageStats(
			rows,
			await readQuery(
				tx
					.select(stats.columns)
					.from(pgNarratorMessageRefs)
					.where(stats.where)
					.groupBy(stats.groupBy),
				options,
			),
		);
	}
	return pgDb.transaction((tx) => readPageSection(tx));
}

export async function listRecallConversations(
	input: RecallConversationListInput,
	principal: NarratorPrincipal,
	signal: AbortSignal,
): Promise<RecallConversationListRow[]> {
	signal.throwIfAborted();
	if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > RECALL_LIMITS.maxResults) {
		throw new RangeError("Invalid Recall conversation page size");
	}
	const limit = input.limit + 1;
	const options = {
		signal,
		maxRows: limit,
		timeoutMs: 5000,
		executionPolicy: "worker-required" as const,
		diagnosticSource: "recall.list-conversations",
	};
	// Re-evaluate visibility in SQL on every page, before applying LIMIT. Archived sessions
	// are intentionally included: this action is for looking back, not an active session picker.
	if (activeDatabaseBackend === "postgres") {
		if (!postgresRuntime || postgresRuntime.closed) {
			throw new DbReadError("DB_READ_UNAVAILABLE", "Recall database unavailable");
		}
		const started = performance.now();
		try {
			const rows = await listPostgresPage(
				postgresRuntime.client.db,
				input,
				principal,
				limit,
				options,
			);
			signal.throwIfAborted();
			return rows;
		} finally {
			const durationMs = performance.now() - started;
			if (durationMs > 1000) logger.warn("Slow Recall conversation listing", { durationMs });
		}
	}
	const page = conversationPage(narrators, input, principal, false);
	const rows = await readQuery(
		db
			.select(page.columns)
			.from(narrators)
			.where(page.where)
			.orderBy(...page.order)
			.limit(limit),
		options,
	);
	signal.throwIfAborted();
	if (!rows.length) return [];
	const stats = pageMessageStats(rows.map((row) => row.narratorId));
	const statRows = await readQuery(
		db.select(stats.columns).from(narratorMessageRefs).where(stats.where).groupBy(stats.groupBy),
		{ ...options, diagnosticSource: "recall.list-conversations.messages" },
	);
	signal.throwIfAborted();
	return withMessageStats(rows, statRows);
}
