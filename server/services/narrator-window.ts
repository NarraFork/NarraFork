import {
	NARRATOR_WINDOW_MANIFEST_LIMIT,
	type NarratorWindowManifest,
	type NarratorWindowRow,
	WINDOW_USAGE_FIELDS,
	windowDisplayKey,
} from "@shared/narrator-window";
import { type SQL, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { activeDatabaseBackend, db, postgresRuntime } from "../db";
import { narratorMessages } from "../db/schema";
import { readQuery } from "../db/worker-read";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { logger } from "../lib/logger";
import { ownTurnPlacementOf, ownTurnSql } from "../lib/runtime-source";
import { RUNTIME_REGISTRATION_MAX_BYTES } from "../lib/validators/runtime-registration";
import { messageVersionOf } from "./narrator-runtime-counters";
import { narratorSurfaceReadOptions } from "./narrator-surface-reads";

interface WindowOptions {
	afterSeq: number;
	throughSeq?: number;
	limit?: number;
	signal?: AbortSignal;
}

export function assertDisplayReadActive(signal?: AbortSignal, deadlineAt?: number): void {
	if (signal?.aborted)
		throw new AppError("History display read was cancelled", 499, "DISPLAY_PAGE_CANCELLED");
	if (deadlineAt !== undefined && deadlineAt <= Date.now())
		throw new AppError(
			"History display read exceeded its total deadline",
			504,
			"DISPLAY_PAGE_DEADLINE",
		);
}

// Preserve NULL, never let an oversized value masquerade as absence. An empty
// string is ineligible for reuse and never leaves the server as a key.
const narrow = (column: SQL, bytes = 128) => sql<string | null>`CASE
	WHEN octet_length(${column}) > ${bytes} THEN '' ELSE ${column} END`;

const metadata = {
	registration: narrow(sql`n.runtime_registration_json`, RUNTIME_REGISTRATION_MAX_BYTES),
	messageVersion: messageVersionOf({ id: sql`n.id` }),
};

// Only the sole, sealed, first native text block is a candidate. The OFFSET
// probe visits at most two entries in idx_blocks_message_ordinal. Checking the
// ledger by canonical message id (not holder) also excludes new and internal
// attempts which need not bump bodyRevision. No JSON body is opened here.
const columns = {
	id: narrow(sql`r.message_id`, 512),
	seq: sql<number>`r.seq`,
	bodyRevision: sql<number>`m.body_revision`,
	stateRevision: sql<number>`m.state_revision`,
	eligible: sql<number>`CASE WHEN r.is_compact = 0 AND m.body_format = 2
		AND m.role IN ('assistant', 'user') AND m.parent_tool_use_id IS NULL
		AND m.created_by IS NULL AND m.origin_label IS NULL AND m.command_text IS NULL
		AND m.edited_at IS NULL AND m.edited_by IS NULL AND m.original_content_json IS NULL
		AND m.composer_document IS NULL AND m.commit_sha IS NULL
		AND m.tree_hash_after IS NULL AND m.snapshot_commit_sha IS NULL
		AND (m.cost_missing_fields IS NULL OR CASE WHEN octet_length(m.cost_missing_fields) = 2
			THEN m.cost_missing_fields = '[]' END)
		AND b.phase = 'done' AND b.kind IN ('input','output') AND b.original_payload IS NULL
		AND NOT EXISTS (SELECT 1 FROM narrator_blocks WHERE message_id = m.id LIMIT 1 OFFSET 1)
		AND NOT EXISTS (SELECT 1 FROM narrator_block_sync_queue WHERE message_id = m.id)
		AND NOT EXISTS (SELECT 1 FROM narrator_tool_calls WHERE message_id = m.id)
		THEN 1 ELSE 0 END`,
	role: narrow(sql`m.role`),
	createdAt: narrow(sql`m.created_at`),
	turnId: narrow(sql`m.turn_id`),
	provider: narrow(sql`m.provider`),
	model: narrow(sql`m.model`),
	meterUnit: narrow(sql`m.meter_unit`),
	costStatus: narrow(sql`m.cost_status`),
	usage: narrow(sql`m.turn_usage_json`, 512),
	...Object.fromEntries(
		WINDOW_USAGE_FIELDS.map((name) => [
			name,
			sql<number | null>`m.${sql.identifier(narratorMessages[name].name)}`,
		]),
	),
	blockId: narrow(sql`b.id`),
	blockKind: narrow(sql`b.kind`),
	blockRevision: sql<number>`b.revision`,
	attemptId: narrow(sql`b.attempt_id`),
};

type Projection = { [K in keyof typeof columns]: (typeof columns)[K]["_"]["type"] };

function manifestRow(row: Projection): NarratorWindowRow {
	const { id, seq, bodyRevision, stateRevision } = row;
	if (!id || id.length > 128)
		throw new AppError("Invalid history window reference", 409, "DISPLAY_PAGE_REFERENCES_CHANGED");
	const result = { id, seq, bodyRevision, stateRevision, reusable: false };
	if (!row.eligible || !row.blockId || !row.role || !row.blockKind || row.usage === "")
		return result;
	let turnUsageJson: unknown = null;
	if (row.usage !== null) {
		try {
			turnUsageJson = JSON.parse(row.usage);
		} catch {
			return result;
		}
	}
	const snapshot = {
		...row,
		role: row.role,
		bodyFormat: 2,
		turnUsageJson,
		blocks: [
			{
				id: row.blockId,
				kind: row.blockKind,
				revision: row.blockRevision,
				phase: "done",
				attemptId: row.attemptId,
				hasOriginal: false,
			},
		],
	};
	const displayKey = windowDisplayKey(snapshot);
	return displayKey ? { ...result, reusable: true, displayKey } : result;
}

type PgWindowTransaction = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];

function readPostgresWindow<T extends Record<string, SQL>>(
	pgDb: BunSQLDatabase,
	fields: T,
	source: SQL,
	options: ReturnType<typeof narratorSurfaceReadOptions> & {
		maxRows: number;
		diagnosticSource: string;
	},
) {
	async function readWindowSection(tx: PgWindowTransaction) {
		const remaining = narratorSurfaceReadOptions(options).timeoutMs;
		await tx.execute(sql`SELECT set_config('statement_timeout', ${`${remaining}ms`}, true)`);
		assertDisplayReadActive(options.signal, options.deadlineAt);
		return readQuery(tx.select(fields).from(source).limit(options.maxRows), options);
	}
	return pgDb.transaction((tx) => readWindowSection(tx), { accessMode: "read only" });
}

/** Match the ascending document page: already materialized holder refs, not a
 * walk or eager backfill of the lazy ancestor. No client-supplied message IDs. */
export async function getPretextWindowManifest(
	narratorId: string,
	opts: WindowOptions,
): Promise<NarratorWindowManifest> {
	const started = Date.now();
	const budget = { signal: opts.signal, deadlineAt: started + 10_000 };
	const limit = Math.min(
		opts.limit ?? NARRATOR_WINDOW_MANIFEST_LIMIT,
		NARRATOR_WINDOW_MANIFEST_LIMIT,
	);
	const validSeq = (value: number) => Number.isSafeInteger(value) && value >= -1;
	if (
		!validSeq(opts.afterSeq) ||
		(opts.throughSeq != null && !validSeq(opts.throughSeq)) ||
		!Number.isSafeInteger(limit) ||
		limit < 1
	)
		throw new ValidationError("Invalid history window cursor or limit");

	async function read<T extends Record<string, SQL>>(fields: T, source: SQL, maxRows: number) {
		assertDisplayReadActive(budget.signal, budget.deadlineAt);
		const options = {
			...narratorSurfaceReadOptions(budget),
			maxRows,
			diagnosticSource: "narrator.history-window",
		};
		if (activeDatabaseBackend === "postgres") {
			if (!postgresRuntime || postgresRuntime.closed)
				throw new AppError(
					"History window reader unavailable",
					503,
					"DISPLAY_PAGE_READER_UNAVAILABLE",
				);
			return readPostgresWindow(postgresRuntime.client.db, fields, source, options);
		}
		return readQuery(db.select(fields).from(source).limit(maxRows), options);
	}

	try {
		const narrator = sql`narrators n WHERE n.id = ${narratorId}`;
		const [meta] = await read(metadata, narrator, 1);
		if (!meta) throw new NotFoundError("Narrator", narratorId);
		const placementOf = (registration: string | null) =>
			ownTurnPlacementOf({
				runtimeRegistrationJson: registration === null ? null : JSON.parse(registration),
			});
		const placement = placementOf(meta.registration);
		// Keep the correlated EXISTS used by getPretextDocumentPage. The ordered
		// refs index must drive both seeks, not the global parent-tool index.
		const visible = sql`FROM narrator_message_refs r WHERE r.narrator_id = ${narratorId}
			AND r.segment_compact_id IS NULL AND EXISTS (
				SELECT 1 FROM narrator_messages WHERE id = r.message_id AND ${ownTurnSql(placement)})`;
		const visibleTail = async (): Promise<number> => {
			const [tail] = await read(
				{ seq: sql<number>`r.seq` },
				sql`(SELECT r.seq ${visible} ORDER BY r.seq DESC LIMIT 1) r`,
				1,
			);
			return tail?.seq ?? -1;
		};
		const throughSeq = opts.throughSeq ?? (await visibleTail());
		// Limit BEFORE joining the envelope and its first block. The revision
		// pair, metadata and eligibility therefore share one statement snapshot.
		const source = sql`(
			SELECT r.seq, r.message_id, r.is_compact ${visible}
			AND r.seq > ${opts.afterSeq} AND r.seq <= ${throughSeq}
			ORDER BY r.seq ASC LIMIT ${limit + 1}
		) r JOIN narrator_messages m ON m.id = r.message_id
		LEFT JOIN narrator_blocks b ON b.message_id = m.id AND b.ordinal = 0
		ORDER BY r.seq ASC`;
		const rows: Projection[] =
			throughSeq <= opts.afterSeq ? [] : await read(columns, source, limit + 1);
		const [current] = await read(metadata, narrator, 1);
		assertDisplayReadActive(budget.signal, budget.deadlineAt);
		if (
			!current ||
			(current.registration !== meta.registration &&
				JSON.stringify(placementOf(current.registration)) !== JSON.stringify(placement))
		)
			throw new AppError(
				"History window placement changed",
				409,
				"DISPLAY_PAGE_REFERENCES_CHANGED",
			);
		// A seq-only cursor cannot continue halfway through an ambiguous group.
		if (rows.length > limit && rows[limit].seq === rows[limit - 1].seq)
			throw new AppError("Ambiguous history window cursor", 409, "DISPLAY_PAGE_REFERENCES_CHANGED");
		// The initial version is a lower bound, not a cross-page lock. Never
		// acknowledge writes that raced this read, nor chase a moving live tail.
		return {
			kind: "narrator-window",
			throughSeq,
			messageVersion: meta.messageVersion,
			hasNext: rows.length > limit,
			rows: rows.slice(0, limit).map(manifestRow),
		};
	} finally {
		const elapsedMs = Date.now() - started;
		if (elapsedMs >= 250)
			logger.warn("Slow narrator history window", { narratorId, limit, elapsedMs });
	}
}
