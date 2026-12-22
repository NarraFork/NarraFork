import { db } from "@server/db";
import { artifacts } from "@server/db/schema";
import { readQuery } from "@server/db/worker-read";
import { and, eq, isNull, lte, sql } from "drizzle-orm";
import { hasActiveArtifactHandoff } from "./artifacts-handoff";
import type { StoredArtifact } from "./artifacts-store";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PAGE = 16;
const LEGACY_PROBE = 32;
type Candidate = Pick<
	StoredArtifact,
	"id" | "updatedAt" | "revision" | "resourceKey" | "format" | "rootId"
>;
let cursor: Pick<Candidate, "updatedAt" | "id"> | undefined;

// Project rather than filter these probes before LIMIT: even a page full of shares
// must advance the (usage, updated_at, id) cursor without scanning for a victim.
const unpinned = sql<boolean>`not exists (select 1 from artifact_shares s where s.artifact_id = artifacts.id)
	and not exists (select 1 from narrator_questions q where q.status = 'open' and q.canvas_id = artifacts.id)
	and not exists (select 1 from narrator_questions q where q.status = 'open' and q.canvas_id is null
		and q.canvas_tool_call_id = artifacts.tool_call_id)`;

/** Only pre-ID requests can still reference a previous show of the same directory.
 * Probe a bounded prefix of their partial index. Overflow means unknown, not clear. */
function legacyRoots(tx: Pick<typeof db, "all">) {
	const rows = tx.all<{ rootId: string | null }>(sql`
		select case when n.type = 'subagent' then n.acl_root_narrator_id else n.id end as rootId
		from narrator_questions q INDEXED BY idx_narrator_questions_legacy_canvas
		left join narrators n on n.id = q.narrator_id
		where q.status = 'open' and q.canvas_id is null and q.canvas_tool_call_id is not null
		order by q.canvas_tool_call_id limit ${LEGACY_PROBE + 1}`);
	return rows.length > LEGACY_PROBE ? null : new Set(rows.map((row) => row.rootId));
}

// A history revert can reopen a legacy question during its asynchronous receipt
// lookup. Fence only that uncommon path, covering this connection and other writers.
function writeFence(tx: Pick<typeof db, "select">) {
	return tx
		.select({ version: sql<string>`total_changes() || ':' || data_version` })
		.from(sql`pragma_data_version`)
		.limit(1)
		.get()!.version;
}

function expired(cutoff: string) {
	return and(eq(artifacts.usage, "temporary"), lte(artifacts.updatedAt, cutoff));
}

function remove(tx: Pick<typeof db, "delete">, row: Candidate, cutoff: string) {
	if (hasActiveArtifactHandoff(row.id)) return 0;
	// No suspension between the in-memory check and DELETE. Leave the immutable
	// chunks to the existing orphan sweep, not an unbounded synchronous cascade.
	return tx
		.delete(artifacts)
		.where(
			and(
				eq(artifacts.id, row.id),
				eq(artifacts.updatedAt, row.updatedAt),
				eq(artifacts.revision, row.revision),
				eq(artifacts.resourceKey, row.resourceKey),
				eq(artifacts.format, row.format),
				row.rootId === null ? isNull(artifacts.rootId) : eq(artifacts.rootId, row.rootId),
				expired(cutoff),
				unpinned,
			),
		)
		.returning({ id: artifacts.id })
		.get()
		? 1
		: 0;
}

/** One page per existing store sweep, wrapping to revisit released pins. */
export async function sweepExpiredArtifacts(): Promise<number> {
	const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
	const page = await readQuery(
		db
			.select({
				id: artifacts.id,
				updatedAt: artifacts.updatedAt,
				revision: artifacts.revision,
				resourceKey: artifacts.resourceKey,
				format: artifacts.format,
				rootId: artifacts.rootId,
				unpinned,
			})
			.from(artifacts)
			.where(
				and(
					expired(cutoff),
					cursor &&
						sql`(${artifacts.updatedAt}, ${artifacts.id}) > (${cursor.updatedAt}, ${cursor.id})`,
				),
			)
			.orderBy(artifacts.updatedAt, artifacts.id)
			.limit(PAGE),
		{
			executionPolicy: "worker-required",
			maxRows: PAGE,
			timeoutMs: 5000,
			diagnosticSource: "artifacts.retention",
		},
	);
	cursor = page[PAGE - 1];
	const candidates = page.filter((row) => row.unpinned);
	if (!candidates.length) return 0;

	const deferred: (Candidate & { rootId: string })[] = [];
	let removed = db.transaction((tx) => {
		const roots = legacyRoots(tx);
		let count = 0;
		for (const row of candidates) {
			if (row.format === "canvas" && row.rootId && (!roots || roots.has(row.rootId))) {
				deferred.push({ ...row, rootId: row.rootId });
			} else count += remove(tx, row, cutoff);
		}
		return count;
	});
	if (deferred.length) {
		const { legacyRequest } = await import("./gen-ui/input-request");
		const signal = AbortSignal.timeout(5000);
		for (const row of deferred) {
			const before = writeFence(db);
			if (await legacyRequest(row, signal)) continue;
			removed += db.transaction((tx) => (writeFence(tx) === before ? remove(tx, row, cutoff) : 0));
		}
	}
	return removed;
}
