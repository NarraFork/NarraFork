import { db } from "@server/db";
import {
	artifactChunks as chunks,
	artifacts,
	artifactShares as shares,
	narrators,
	narratorToolCalls,
	narratorToolOutputs,
	projects,
	users,
} from "@server/db/schema";
import { readQuery } from "@server/db/worker-read";
import { resolveLiveSession } from "@server/lib/auth";
import { AppError } from "@server/lib/errors";
import { generateId } from "@server/lib/id";
import { logger } from "@server/lib/logger";
import {
	type Artifact,
	ARTIFACT_CHUNK_BYTES as CHUNK_BYTES,
	ARTIFACT_MAX_BYTES as maxBytes,
	ARTIFACT_MAX_PARTS as MAX_PARTS,
	type ArtifactPage,
	type ArtifactQuery,
} from "@shared/artifacts";
import { type CanvasRef, isCanvasRef } from "@shared/canvas";
import { GEN_UI_ENTRY, readGenUiFileReference } from "@shared/gen-ui-files";
import { and, desc, eq, exists, gte, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { aliasedTable as alias } from "drizzle-orm/alias";
import { artifactReads } from "./artifacts-admission";
import { artifactCodec } from "./artifacts-codec";
import {
	adoptStagedFile,
	isLargeArtifactFile,
	readLargeFile,
	removeLargeFile,
	type StagedFile,
	sweepLargeFiles,
} from "./artifacts-files";
import { KIT_STORAGE_ID } from "./artifacts-payload";
import { canvasResourceKey, markupResourceKey } from "./gen-ui/canvas-identity";
import { visibleCanvasCall } from "./gen-ui/receipt";
import type { NarratorPrincipal } from "./narrator-acl";
import { communicationAuthorityText } from "./narrator-communication/predicates";
import { narratorProjectIdColumn } from "./narrator-project";
import { bindPlaceholders, narratorWritableText, projectReadableText } from "./read/acl-sql";

export type StoredArtifact = typeof artifacts.$inferSelect;
export type Snapshot = { artifactId: string; revision: string; budgetKey?: string };
export const unavailable = () => new AppError("Artifact unavailable", 404, "ARTIFACT_UNAVAILABLE");
export { busy } from "./artifacts-admission";
const root = alias(narrators, "artifact_root");
const rootOf = sql<string>`case when ${narrators.type} = 'subagent' then ${narrators.aclRootNarratorId} else ${narrators.id} end`;

export type ArtifactPrincipal = NarratorPrincipal & { sid?: string };
/** A verified HTTP session can expire or be revoked while a worker is processing a snapshot. */
export async function assertArtifactSession(actor: ArtifactPrincipal, signal?: AbortSignal) {
	if (actor.sid && (await resolveLiveSession(actor.sid, { signal }))?.sub !== actor.userId)
		throw new AppError("Sign in to open artifacts", 401, "ARTIFACT_AUTH");
}

/** Resolve the actor again for tools, which carry a user id, not a trusted role. */
export function principalFor(userId: string): NarratorPrincipal {
	const row = db
		.select({ role: users.role })
		.from(users)
		.where(eq(users.id, userId))
		.limit(1)
		.get();
	if (!row) throw unavailable();
	return { userId, isAdmin: row.role === "admin" };
}

/** Same WRITE boundary as live previews. A project membership or public transcript alone is insufficient. */
function writer(actor: NarratorPrincipal) {
	return actor.isAdmin
		? sql`1 = 1`
		: bindPlaceholders(narratorWritableText("narrators"), actor.userId);
}
export function sourceFor(narratorId: string, actor: NarratorPrincipal, purpose?: "handoff") {
	const row = db
		.select({
			rootId: root.id,
			ownerUserId: root.ownerUserId,
			revision: narrators.workspaceRevision,
		})
		.from(narrators)
		.innerJoin(root, eq(root.id, rootOf))
		.where(
			and(
				eq(narrators.id, narratorId),
				isNull(narrators.deletedAt),
				isNull(root.deletedAt),
				writer(actor),
				purpose === "handoff"
					? sql`${narrators.status} <> 'archived' and ${sql.raw(communicationAuthorityText("narrators"))}`
					: undefined,
			),
		)
		.limit(1)
		.get();
	if (!row) throw unavailable();
	return row;
}

const anyShare = sql<boolean>`exists (select 1 from artifact_shares s where s.artifact_id = ${artifacts.id})`;
const currentTitle = sql<string>`coalesce(${shares.title},${artifacts.title})`;
const currentDescription = sql<string>`coalesce(${shares.description},${artifacts.description})`;
const currentUpdated = sql<string>`case when ${shares.revision} is not null then ${shares.createdAt} else ${artifacts.updatedAt} end`;

/** What an agent may find on its own: its session family, and its project's sessions. */
type SessionScope = { rootId: string; ownerUserId: string | null; projectId: string | null };

/** Grants only select content, never source metadata. Apply even the hidden-field filters before LIMIT. */
function visible(
	actor: NarratorPrincipal,
	query: ArtifactQuery = {},
	id?: string,
	scope?: SessionScope,
) {
	const live = and(
		isNotNull(narrators.id),
		isNotNull(root.id),
		isNull(narrators.deletedAt),
		isNull(root.deletedAt),
		eq(root.id, rootOf),
	)!;
	// A still-present root (even a tombstone) is authoritative, including a NULL owner.
	// Only a physically detached artifact may use the owner frozen at purge time.
	const ownerUserId = sql<
		string | null
	>`case when ${artifacts.rootId} is null then ${artifacts.ownerUserId} else ${root.ownerUserId} end`;
	const owner = actor.isAdmin ? sql`1 = 1` : sql`coalesce(${ownerUserId} = ${actor.userId}, false)`;
	const writable = and(live, writer(actor))!;
	const received = isNotNull(shares.id);
	const canManage = and(owner, or(sql`not (${live})`, writable))!;
	const project = actor.isAdmin
		? sql`1 = 1`
		: bindPlaceholders(projectReadableText("projects"), actor.userId);
	const cursor = query.cursor;
	if (cursor && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z:[\w-]{21}$/.test(cursor))
		throw new AppError("Invalid artifact cursor", 400, "ARTIFACT_CURSOR");
	const sent = exists(
		db
			.select({ id: shares.id })
			.from(shares)
			.where(and(eq(shares.artifactId, artifacts.id), eq(shares.createdBy, actor.userId))),
	);
	return db
		.select({
			id: artifacts.id,
			title: currentTitle,
			description: currentDescription,
			usage: artifacts.usage,
			format: artifacts.format,
			createdAt: artifacts.createdAt,
			updatedAt: currentUpdated,
			creatorId: artifacts.creatorId,
			creatorName: users.username,
			projectId: projects.id,
			projectName: projects.name,
			narratorId: narrators.id,
			narratorTitle: narrators.title,
			toolCallId: artifacts.toolCallId,
			toolUseId: artifacts.toolUseId,
			writable: sql<boolean>`${writable}`,
			canManage: sql<boolean>`${canManage}`,
			shared: anyShare,
			shareId: shares.id,
			fixed: shares.revision,
			revision: artifacts.revision,
			rootId: artifacts.rootId,
			ownerUserId,
			resourceKey: artifacts.resourceKey,
		})
		.from(artifacts)
		.leftJoin(narrators, eq(artifacts.narratorId, narrators.id))
		.leftJoin(root, eq(artifacts.rootId, root.id))
		.leftJoin(
			shares,
			and(
				eq(shares.artifactId, artifacts.id),
				eq(shares.recipientId, actor.userId),
				// Direct write access wins over a redundant delivery grant, including fixed grants.
				sql`not coalesce((${canManage}) or (${writable}), false)`,
			),
		)
		.leftJoin(users, eq(artifacts.creatorId, users.id))
		.leftJoin(projects, and(eq(projects.id, narratorProjectIdColumn), project))
		.where(
			and(
				or(writable, canManage, received),
				id ? eq(artifacts.id, id) : undefined,
				// The searching session may be readable by more people than the acting user, so
				// another session's titles only reach a session of the same owner.
				scope &&
					and(
						writable,
						or(
							eq(artifacts.rootId, scope.rootId),
							scope.projectId
								? and(
										eq(narratorProjectIdColumn, scope.projectId),
										scope.ownerUserId === null
											? isNull(root.ownerUserId)
											: eq(root.ownerUserId, scope.ownerUserId),
									)
								: undefined,
						),
					),
				query.q
					? sql`lower(${currentTitle}) like lower(${`%${query.q.replace(/[!%_]/g, "!$&")}%`}) escape '!'`
					: undefined,
				query.usage ? eq(artifacts.usage, query.usage) : undefined,
				query.format ? eq(artifacts.format, query.format) : undefined,
				query.projectId ? and(writable, eq(projects.id, query.projectId)) : undefined,
				query.narratorId ? and(writable, eq(narrators.id, query.narratorId)) : undefined,
				query.creatorId ? eq(artifacts.creatorId, query.creatorId) : undefined,
				query.sharing === "received"
					? received
					: query.sharing === "sent"
						? and(canManage, sent)
						: undefined,
				query.updatedAfter ? gte(currentUpdated, query.updatedAfter) : undefined,
				query.updatedBefore ? lte(currentUpdated, query.updatedBefore) : undefined,
				cursor
					? or(
							lt(currentUpdated, cursor.slice(0, 24)),
							and(eq(currentUpdated, cursor.slice(0, 24)), lt(artifacts.id, cursor.slice(25))),
						)
					: undefined,
			),
		);
}

type Row = Awaited<ReturnType<typeof visible>>[number];
export function projectArtifact(row: Row): Artifact {
	const source = row.writable && !row.shareId;
	const narratorId = source ? row.narratorId : null;
	const {
		id,
		title,
		description,
		usage,
		format,
		createdAt,
		updatedAt,
		creatorId,
		creatorName,
		toolUseId,
		toolCallId,
	} = row;
	return {
		id,
		revision: row.fixed ?? row.revision,
		title,
		description,
		usage,
		format,
		createdAt,
		updatedAt,
		creatorId,
		creatorName,
		projectId: source ? row.projectId : null,
		projectName: source ? row.projectName : null,
		narratorId,
		narratorTitle: source ? row.narratorTitle : null,
		canvas:
			format === "canvas" && narratorId && toolUseId && toolCallId
				? { canvasId: id, narratorId, toolUseId, toolCallId }
				: null,
		canManage: Boolean(row.canManage),
		shared: Boolean(row.shared),
		received: row.shareId ? (row.fixed ? "fixed" : "latest") : null,
	};
}
export function accessArtifact(actor: NarratorPrincipal, id: string, manage = false) {
	const row = visible(principalFor(actor.userId), {}, id).limit(1).get();
	if (!row || (manage && !row.canManage)) throw unavailable();
	return row;
}

/** Resolve only a still-visible original call. Never load a retired tool's output, search
 * an old directory, or convert a delivery grant into workspace visibility. */
export function resolveArtifactCanvas(actor: NarratorPrincipal, id: string): CanvasRef {
	const row = accessArtifact(actor, id);
	const { canvas } = projectArtifact(row);
	if (!isCanvasRef(canvas) || !row.rootId) throw unavailable();
	const call = db
		.select({ output: narratorToolOutputs.outputJson })
		.from(narratorToolCalls)
		.innerJoin(narratorToolOutputs, eq(narratorToolOutputs.toolCallId, narratorToolCalls.id))
		.where(
			and(
				eq(narratorToolCalls.id, canvas.toolCallId),
				eq(narratorToolCalls.narratorId, canvas.narratorId),
				eq(narratorToolCalls.toolUseId, canvas.toolUseId),
				visibleCanvasCall,
				sql`octet_length(${narratorToolOutputs.outputJson}) <= 65536`,
			),
		)
		.limit(1)
		.get();
	const meta = (
		call?.output as {
			_metadata?: {
				genUiInline?: { version?: unknown; canvasId?: unknown; previewOnly?: boolean };
				genUiShow?: { version?: unknown; previewOnly?: boolean };
				genUiForm?: unknown;
				genUi?: unknown;
			};
		} | null
	)?._metadata;
	if (
		!meta ||
		meta.genUiForm !== undefined ||
		meta.genUiInline?.previewOnly ||
		meta.genUiShow?.previewOnly
	)
		throw unavailable();
	if (meta.genUiInline?.version === 1) {
		if (
			(meta.genUiInline.canvasId !== undefined && meta.genUiInline.canvasId !== id) ||
			markupResourceKey(row.rootId, canvas.narratorId, canvas.toolCallId) !== row.resourceKey
		)
			throw unavailable();
	} else {
		const ref = readGenUiFileReference(meta.genUi);
		if (
			meta.genUiShow?.version !== 1 ||
			!ref ||
			ref.entry !== GEN_UI_ENTRY ||
			(ref.canvasId !== undefined && ref.canvasId !== id) ||
			ref.toolUseId !== canvas.toolUseId ||
			ref.toolCallId !== canvas.toolCallId ||
			canvasResourceKey(row.rootId, ref) !== row.resourceKey
		)
			throw unavailable();
	}
	return canvas;
}
export async function listArtifacts(
	actor: ArtifactPrincipal,
	query: ArtifactQuery,
	signal?: AbortSignal,
): Promise<ArtifactPage> {
	const page = await readPage(principalFor(actor.userId), query, signal);
	await assertArtifactSession(actor, signal);
	return page;
}
async function readPage(
	principal: NarratorPrincipal,
	query: ArtifactQuery,
	signal?: AbortSignal,
	scope?: SessionScope,
): Promise<ArtifactPage> {
	const limit = Math.min(100, Math.max(1, query.limit ?? 30));
	const rows = await readQuery(
		visible(principal, query, undefined, scope)
			.orderBy(desc(currentUpdated), desc(artifacts.id))
			.limit(limit + 1),
		{
			signal,
			executionPolicy: "worker-required",
			timeoutMs: 5000,
			maxRows: limit + 1,
			diagnosticSource: "artifacts.list",
		},
	);
	if (principalFor(principal.userId).isAdmin !== principal.isAdmin) throw unavailable();
	scheduleSweep();
	const last = rows[limit - 1];
	return {
		items: rows.slice(0, limit).map(projectArtifact),
		nextCursor: rows.length > limit && last ? `${last.updatedAt}:${last.id}` : null,
	};
}
/** Details only. Contents still need a handoff from the user. */
export async function searchSessionArtifacts({
	userId,
	narratorId,
	signal,
	...query
}: Pick<ArtifactQuery, "q" | "format" | "limit"> & {
	userId: string;
	narratorId: string;
	signal?: AbortSignal;
}): Promise<ArtifactPage> {
	const actor = principalFor(userId);
	const { rootId, ownerUserId } = sourceFor(narratorId, actor);
	const session = db
		.select({ projectId: narratorProjectIdColumn })
		.from(narrators)
		.where(eq(narrators.id, narratorId))
		.limit(1)
		.get();
	return readPage(actor, query, signal, {
		rootId,
		ownerUserId,
		projectId: session?.projectId ?? null,
	});
}

export async function readDelivery(
	snapshot: Snapshot,
	signal: AbortSignal,
	shared = false,
	response?: { title: string; description: string },
	metadataOnly = false,
) {
	return artifactReads.run(
		snapshot.budgetKey ?? `artifact:${snapshot.artifactId}`,
		signal,
		async () => {
			const bytes = await readChunks(
				snapshot,
				"content",
				signal,
				metadataOnly ? { offset: 0, length: 4096 } : undefined,
			);
			if (metadataOnly && bytes.length === 4096) throw unavailable();
			let kit: Uint8Array | undefined;
			if (!metadataOnly) {
				const current = db
					.select({ hash: artifacts.kitHash })
					.from(artifacts)
					.where(
						and(eq(artifacts.id, snapshot.artifactId), eq(artifacts.revision, snapshot.revision)),
					)
					.limit(1)
					.get();
				if (current?.hash) {
					if (shared)
						throw new AppError(
							"This canvas includes a private project component kit. Publish a standalone version before sharing.",
							409,
							"ARTIFACT_PRIVATE_KIT",
						);
					kit = await readChunks(
						{ artifactId: KIT_STORAGE_ID, revision: current.hash },
						"content",
						signal,
					);
				}
			}
			return (
				await artifactCodec(
					{ op: "decode", bytes, kit, shared, response },
					signal,
					snapshot.budgetKey,
				)
			).data;
		},
	);
}
const kinds = ["content", "download", "sources"] as const;
type Kind = (typeof kinds)[number];
export type Publication = {
	content: object;
	download?: Uint8Array;
	sources?: object;
	/** Bytes too big for chunks, already on disk; staging takes the file over. */
	file?: StagedFile;
};
const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
function chunkKey(snapshot: Snapshot, kind: Kind) {
	return and(
		eq(chunks.artifactId, snapshot.artifactId),
		eq(chunks.revision, snapshot.revision),
		eq(chunks.kind, kind),
	);
}

// Recheck both pins in the DELETE itself, including after any asynchronous read or yield.
const unpinned = sql<boolean>`not exists (select 1 from artifacts a
	where a.id = ${chunks.artifactId} and a.revision = ${chunks.revision})
	and not exists (select 1 from artifact_shares s
	where s.artifact_id = ${chunks.artifactId} and s.revision = ${chunks.revision})
	and (${chunks.artifactId} <> ${KIT_STORAGE_ID} or not exists (
		select 1 from artifacts a where a.kit_hash = ${chunks.revision}))`;
function isPinned({ artifactId, revision }: Snapshot) {
	return Boolean(
		db
			.select({ id: artifacts.id })
			.from(artifacts)
			.where(and(eq(artifacts.id, artifactId), eq(artifacts.revision, revision)))
			.limit(1)
			.get() ??
		db
			.select({ id: shares.id })
			.from(shares)
			.where(and(eq(shares.artifactId, artifactId), eq(shares.revision, revision)))
			.limit(1)
			.get(),
	);
}
/** A revision nothing points at can never be pinned again: every publication makes a new one. */
async function releaseLargeFile(snapshot: Snapshot) {
	if (snapshot.artifactId !== KIT_STORAGE_ID && !isPinned(snapshot))
		await removeLargeFile(snapshot);
}
let releasing = 0;
export function releaseSnapshot(snapshot: Snapshot) {
	// The incremental sweep also covers interrupted, sparse or overloaded immediate releases.
	if (releasing >= 2) return;
	releasing++;
	void (async () => {
		try {
			for (const kind of kinds) {
				for (let part = 0; part < MAX_PARTS; part += 4) {
					const count = db
						.delete(chunks)
						.where(
							and(
								chunkKey(snapshot, kind),
								gte(chunks.part, part),
								lt(chunks.part, part + 4),
								unpinned,
							),
						)
						.returning({ part: chunks.part })
						.all().length;
					if (count) await yieldTurn();
					if (count < 4) break;
				}
			}
			await releaseLargeFile(snapshot);
		} catch (error) {
			logger.warn("Could not reclaim artifact revision", { ...snapshot, error });
		} finally {
			releasing--;
		}
	})();
}

type ChunkCursor = Snapshot & { kind: Kind; part: number };
const SWEEP_PAGE = 64;
/** Recover interrupted staging, partial releases and cascaded grants. Seek ONE bounded
 * primary-key page before filtering, never scan past pinned rows looking for a victim.
 * A five-minute grace period exceeds the 30s publication deadline. */
export async function reclaimArtifactOrphans(
	after?: ChunkCursor,
): Promise<ChunkCursor | undefined> {
	const stale = lt(chunks.createdAt, new Date(Date.now() - 5 * 60_000).toISOString());
	const keys = await readQuery(
		db
			.select({
				artifactId: chunks.artifactId,
				revision: chunks.revision,
				kind: chunks.kind,
				part: chunks.part,
				orphan: sql<boolean>`${stale} and ${unpinned}`,
			})
			.from(chunks)
			.where(
				after &&
					sql`(${chunks.artifactId},${chunks.revision},${chunks.kind},${chunks.part}) > (${after.artifactId},${after.revision},${after.kind},${after.part})`,
			)
			.orderBy(chunks.artifactId, chunks.revision, chunks.kind, chunks.part)
			.limit(SWEEP_PAGE),
		{
			executionPolicy: "worker-required",
			maxRows: SWEEP_PAGE,
			timeoutMs: 5000,
			diagnosticSource: "artifacts.orphans",
		},
	);
	for (const key of keys) {
		if (
			!key.orphan ||
			(key.artifactId === KIT_STORAGE_ID && Array.from(pendingKits.values()).includes(key.revision))
		)
			continue;
		db.delete(chunks)
			.where(and(chunkKey(key, key.kind), eq(chunks.part, key.part), stale, unpinned))
			.run();
		if (key.kind === "content" && key.part === 0) await releaseLargeFile(key);
		await yieldTurn();
	}
	return keys[SWEEP_PAGE - 1];
}
let sweepCursor: ChunkCursor | undefined;
let sweepAfter = 0;
function scheduleSweep() {
	if (Date.now() < sweepAfter) return;
	sweepAfter = Infinity;
	void Promise.all([
		reclaimArtifactOrphans(sweepCursor)
			.then((next) => {
				sweepCursor = next;
			})
			.catch((error) => logger.warn("Could not reclaim orphan artifact chunks", { error })),
		sweepLargeFiles(isPinned).catch((error) =>
			logger.warn("Could not reclaim orphan artifact files", { error }),
		),
		import("./artifacts-retention")
			.then(({ sweepExpiredArtifacts }) => sweepExpiredArtifacts())
			.catch((error) => logger.warn("Could not expire temporary artifacts", { error })),
	]).finally(() => {
		sweepAfter = Date.now() + 1000;
	});
}

async function writeChunks(
	snapshot: Snapshot,
	kind: Kind,
	encoded: Uint8Array,
	signal: AbortSignal,
) {
	const { artifactId, revision } = snapshot;
	const createdAt = new Date().toISOString();
	const bytes = Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
	if (bytes.length > maxBytes[kind])
		throw new AppError("Artifact exceeds snapshot limit", 413, "ARTIFACT_TOO_LARGE");
	for (let part = 0; part === 0 || part * CHUNK_BYTES < bytes.length; part++) {
		signal.throwIfAborted();
		const data = bytes.subarray(part * CHUNK_BYTES, (part + 1) * CHUNK_BYTES).toString("base64");
		const insert = db.insert(chunks).values({ artifactId, revision, kind, part, data, createdAt });
		if (artifactId === KIT_STORAGE_ID) insert.onConflictDoNothing().run();
		else insert.run();
		if (bytes.length > CHUNK_BYTES) await yieldTurn();
	}
}

/** At most one entry per active publication. The orphan sweeper must not reclaim
 * an old, previously unreferenced kit while a new publication reuses it. */
const pendingKits = new Map<string, string>();
export function finishStaging(revision: string) {
	pendingKits.delete(revision);
}

/** The publication admission slot is held until the caller's pointer transaction commits. */
export async function stageSnapshot(
	artifactId: string,
	body: Publication,
	signal: AbortSignal,
	budgetKey: string,
) {
	const revision = generateId();
	const snapshot = { artifactId, revision };
	let kitHash: string | null = null;
	try {
		if (body.file) await adoptStagedFile(body.file, snapshot);
		for (const kind of kinds) {
			if (body[kind] === undefined) continue;
			if (kind === "download") {
				await writeChunks(snapshot, kind, body.download!, signal);
				continue;
			}
			const { bytes, kit } = await artifactCodec(
				{ op: "encode", kind, value: body[kind]! },
				signal,
				budgetKey,
			);
			if (kit) {
				kitHash = kit.digest;
				pendingKits.set(revision, kitHash);
				const key = { artifactId: KIT_STORAGE_ID, revision: kitHash };
				// Only seek the small part keys. Missing parts from an aborted stage are repaired.
				const parts = db
					.select({ part: chunks.part })
					.from(chunks)
					.where(chunkKey(key, "content"))
					.orderBy(chunks.part)
					.limit(MAX_PARTS)
					.all();
				if (
					parts.length !== Math.ceil(kit.bytes.length / CHUNK_BYTES) ||
					parts.some((row, i) => row.part !== i)
				)
					await writeChunks(key, "content", kit.bytes, signal);
			}
			await writeChunks(snapshot, kind, bytes, signal);
		}
		signal.throwIfAborted();
		return { revision, kitHash };
	} catch (error) {
		finishStaging(revision);
		releaseSnapshot(snapshot);
		throw error;
	} finally {
		scheduleSweep();
	}
}

/** The downloadable bytes of a file delivery, wherever this size is stored. */
export function readFileRange(
	snapshot: Snapshot,
	bytes: number,
	signal: AbortSignal,
	range: { offset: number; length: number },
) {
	return isLargeArtifactFile(bytes)
		? readLargeFile(snapshot, bytes, range)
		: readSnapshot(snapshot, "download", signal, range);
}
export function readSnapshot(
	snapshot: Snapshot,
	kind: Kind,
	signal: AbortSignal,
	range?: { offset: number; length: number },
) {
	return artifactReads.run(snapshot.budgetKey ?? `artifact:${snapshot.artifactId}`, signal, () =>
		readChunks(snapshot, kind, signal, range),
	);
}

async function readChunks(
	snapshot: Snapshot,
	kind: Kind,
	signal: AbortSignal,
	range?: { offset: number; length: number },
): Promise<Buffer> {
	const first = range ? Math.floor(range.offset / CHUNK_BYTES) : 0;
	const stop = range ? Math.ceil((range.offset + range.length) / CHUNK_BYTES) : MAX_PARTS;
	if (range && range.length === 0) return Buffer.alloc(0);
	const parts: Buffer[] = [];
	let size = 0;
	for (let start = first; start < stop; start += 4) {
		const rows = await readQuery(
			db
				.select({ part: chunks.part, data: chunks.data })
				.from(chunks)
				.where(and(chunkKey(snapshot, kind), gte(chunks.part, start)))
				.orderBy(chunks.part)
				.limit(Math.min(4, stop - start)),
			{
				signal,
				executionPolicy: "worker-required",
				timeoutMs: 5000,
				maxRows: 4,
				diagnosticSource: "artifacts.snapshot",
			},
		);
		for (const row of rows) {
			if (row.part !== first + parts.length || row.data.length > (CHUNK_BYTES * 4) / 3)
				throw unavailable();
			const part = Buffer.from(row.data, "base64");
			size += part.length;
			if (size > maxBytes[kind]) throw unavailable();
			parts.push(part);
		}
		if (rows.length < 4) break;
	}
	if (!parts.length) throw unavailable();
	const bytes = Buffer.concat(parts, size);
	if (!range) return bytes;
	const start = range.offset % CHUNK_BYTES;
	return bytes.subarray(start, start + range.length);
}
