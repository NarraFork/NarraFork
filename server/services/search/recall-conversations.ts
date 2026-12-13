import { and, desc, eq, gte, lte, notLike, type SQLWrapper, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { activeDatabaseBackend, db, postgresRuntime } from "../../db";
import { narrators as pgNarrators } from "../../db/postgres-schema";
import { narrators } from "../../db/schema";
import { type ReadQueryOptions, readQuery } from "../../db/worker-read";
import { DbReadError } from "../../lib/db-worker/errors";
import { logger } from "../../lib/logger";
import { RECALL_LIMITS } from "../../lib/recall-contract";
import { type NarratorPrincipal, narratorReadableWhere } from "../narrator-acl";

interface RecallConversationListInput {
	title?: string;
	/** Inclusive UTC ISO boundaries in the same format as persisted narrator creation times. */
	from?: string;
	to?: string;
	cursor?: { createdAt: string; narratorId: string };
	limit: number;
}

type NarratorTable = typeof narrators | typeof pgNarrators;

function literalTitlePattern(title: string): string {
	// SQLite lower() only folds ASCII; PostgreSQL's C collation gives the same behavior.
	const literal = title.replace(/[A-Z]/g, (char) => char.toLowerCase()).replace(/[!%_]/g, "!$&");
	return `%${literal}%`;
}

function conversationPage(
	table: NarratorTable,
	input: RecallConversationListInput,
	principal: NarratorPrincipal,
	postgres: boolean,
) {
	const binary = (column: SQLWrapper) => (postgres ? sql`${column} COLLATE "C"` : column);
	const createdAt = binary(table.createdAt);
	const narratorId = binary(table.id);
	return {
		columns: {
			narratorId: sql<string>`${table.id}`,
			// Normal titles are short, but imported/legacy titles need not obey the UI's cap.
			title: sql<string | null>`substr(${table.title}, 1, 512)`,
			createdAt: sql<string>`${table.createdAt}`,
		},
		where: and(
			eq(table.variant, "primary"),
			eq(table.type, "primary"),
			eq(table.hiddenFromLists, false),
			// Match search scope, including legacy ModelTrace rows before hidden_from_lists backfill.
			notLike(sql`coalesce(${table.traits}, '[]')`, '%"modeltrace"%'),
			narratorReadableWhere(principal, table),
			input.title
				? sql`lower(${binary(table.title)}) LIKE ${literalTitlePattern(input.title)} ESCAPE '!'`
				: undefined,
			input.from ? gte(createdAt, input.from) : undefined,
			input.to ? lte(createdAt, input.to) : undefined,
			input.cursor
				? sql`(${createdAt}, ${narratorId}) < (${input.cursor.createdAt}, ${input.cursor.narratorId})`
				: undefined,
		),
		order: [desc(createdAt), desc(narratorId)] as const,
	};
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
		return readQuery(
			tx
				.select(page.columns)
				.from(pgNarrators)
				.where(page.where)
				.orderBy(...page.order)
				.limit(limit),
			options,
		);
	}
	return pgDb.transaction((tx) => readPageSection(tx));
}

export async function listRecallConversations(
	input: RecallConversationListInput,
	principal: NarratorPrincipal,
	signal: AbortSignal,
): Promise<{ narratorId: string; title: string | null; createdAt: string }[]> {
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
	return rows;
}
