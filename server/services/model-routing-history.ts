import { activeDatabaseBackend, db, postgresRuntime } from "@server/db";
import { readDbAll } from "@server/db/worker-read";
import { DIAGNOSTICS_MAX_BYTES } from "@server/lib/api-request-tracker";
import { ValidationError } from "@server/lib/errors";
import {
	type ModelRouteSnapshot,
	modelRouteSnapshotSchema,
} from "@server/lib/model-route-snapshot";
import {
	decodeUsageHistoryCursor,
	encodeUsageHistoryCursor,
} from "@server/lib/usage-history-cursor";
import { sql } from "drizzle-orm";
import { z } from "zod/v4";

export interface ModelRoutingHistoryItem extends Partial<ModelRouteSnapshot> {
	recordedAt: string;
	provider: string | null;
	concreteValue: string | null;
	/** Only a successful request bound to an assistant message is evidence of a reply. */
	outcome: "reply" | "failed" | "completed";
}

interface HistoryRow {
	id: string;
	recordedAt: string;
	provider: string | null;
	model: string | null;
	outcome: ModelRoutingHistoryItem["outcome"];
	route: string | null;
}

const timestamp = z.iso.datetime({ offset: true });
function bound(value: string | undefined): string | undefined {
	if (value === undefined) return;
	if (
		value.length > 64 ||
		!timestamp.safeParse(value).success ||
		!Number.isFinite(Date.parse(value))
	) {
		throw new ValidationError("Model routing history requires ISO timestamps with a time zone");
	}
	return new Date(value).toISOString();
}

function snapshot(value: string | null) {
	if (!value) return;
	try {
		return modelRouteSnapshotSchema.safeParse(JSON.parse(value)).data;
	} catch {
		// Missing/legacy diagnostics supply no evidence for a reason or start time.
		return;
	}
}

/** The caller authorizes the current narrator. Read only its recorded main attempts, not its
 * children or forks. created_at is the indexed accounting time, not the (separate) start time.
 * The ledger survives compact/eviction/restart; deleting the narrator cascades to these rows. */
export async function listModelRoutingHistory(
	narratorId: string,
	options: {
		from?: string;
		to?: string;
		cursor?: string;
		limit?: number;
		signal?: AbortSignal;
	} = {},
): Promise<{ items: ModelRoutingHistoryItem[]; nextCursor: string | null }> {
	const { signal } = options;
	signal?.throwIfAborted();
	const from = bound(options.from);
	const to = bound(options.to);
	if (from && to && from >= to) throw new ValidationError("History 'from' must precede 'to'");
	const cursor = decodeUsageHistoryCursor(options.cursor);
	if (options.cursor !== undefined && !cursor) throw new ValidationError("Invalid history cursor");
	const limit = Math.min(options.limit ?? 20, 50);
	if (!Number.isInteger(limit) || limit < 1) throw new ValidationError("Invalid history page size");

	// No error body, token, credential, message content or full diagnostic crosses the DB boundary.
	const postgres = activeDatabaseBackend === "postgres";
	const route = postgres
		? sql`CASE WHEN pg_input_is_valid(r.diagnostics_json, 'jsonb')
			THEN (r.diagnostics_json::jsonb -> 'modelRoute')::text END`
		: sql`CASE WHEN json_valid(r.diagnostics_json) THEN
			CASE WHEN json_type(r.diagnostics_json, '$.modelRoute') = 'object'
			THEN json_extract(r.diagnostics_json, '$.modelRoute') END END`;
	const statement = sql`SELECT r.id, r.created_at AS "recordedAt",
		CASE WHEN octet_length(r.provider) <= 256 THEN r.provider END AS provider,
		CASE WHEN octet_length(r.model) <= 4096 THEN r.model END AS model,
		CASE WHEN octet_length(r.diagnostics_json) <= ${DIAGNOSTICS_MAX_BYTES} THEN ${route} END AS route,
		CASE WHEN r.error_message IS NOT NULL THEN 'failed'
			WHEN m.role = 'assistant' THEN 'reply' ELSE 'completed' END AS outcome
		FROM api_requests r LEFT JOIN narrator_messages m
			ON m.id = r.message_id AND m.narrator_id = r.narrator_id
		WHERE r.narrator_id = ${narratorId} AND r.kind = 'narrator'
		${from ? sql`AND r.created_at >= ${from}` : sql.empty()}
		${to ? sql`AND r.created_at < ${to}` : sql.empty()}
		${cursor ? sql`AND (r.created_at, r.id) < (${cursor.createdAt}, ${cursor.id})` : sql.empty()}
		ORDER BY r.created_at DESC, r.id DESC LIMIT ${limit + 1}`;
	const source = postgres ? postgresRuntime?.client.db : db;
	if (!source) throw new Error("PostgreSQL request history is unavailable");
	const rows = await readDbAll<HistoryRow>(source, statement, {
		executionPolicy: "worker-required",
		diagnosticSource: "narrator.routing-history",
		signal,
		timeoutMs: 3_000,
		maxRows: limit + 1,
	});
	signal?.throwIfAborted();
	const items = rows.slice(0, limit).map(({ provider, model, route, outcome, recordedAt }) => ({
		recordedAt,
		provider,
		concreteValue:
			provider && model
				? model.startsWith(`${provider}:`)
					? model
					: `${provider}:${model}`
				: null,
		outcome,
		...snapshot(route),
	}));
	const last = rows[limit - 1];
	return {
		items,
		nextCursor:
			rows.length > limit
				? encodeUsageHistoryCursor({ createdAt: last.recordedAt, id: last.id })
				: null,
	};
}
