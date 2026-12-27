import { createHash, randomBytes } from "node:crypto";
import { db } from "@server/db";
import { artifacts, artifactShares as shares, users } from "@server/db/schema";
import { AppError } from "@server/lib/errors";
import { hotSafe } from "@server/lib/hot-safe";
import { generateId } from "@server/lib/id";
import {
	ARTIFACT_THUMBNAIL_BYTES,
	type ArtifactContent,
	type ArtifactFormat,
	type ArtifactShare,
	type ArtifactStream,
	type CreateArtifactShare,
	type CreatedArtifactShare,
	isArtifactThumbnailMime,
} from "@shared/artifacts";
import { and, desc, eq, isNull } from "drizzle-orm";
import { filePresentation } from "./artifacts";
import { isLargeArtifactFile, largeFilePath } from "./artifacts-files";
import {
	accessArtifact,
	type ArtifactPrincipal,
	assertArtifactSession,
	readDelivery,
	readSnapshot,
	releaseSnapshot,
	type Snapshot,
	unavailable,
} from "./artifacts-store";
import type { NarratorPrincipal } from "./narrator-acl";
import { PublicShareRateLimiter } from "./public-narrator-share-rate-limit";

// Separate IP and verified-link stores; neither can consume a transcript's rate budget.
export const artifactShareRateLimiter = new PublicShareRateLimiter();
const MAX_GRANTS = 64;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
export function listArtifactShares(actor: NarratorPrincipal, artifactId: string): ArtifactShare[] {
	accessArtifact(actor, artifactId, true);
	return db
		.select({
			id: shares.id,
			recipientId: shares.recipientId,
			recipientName: users.username,
			revision: shares.revision,
			createdAt: shares.createdAt,
		})
		.from(shares)
		.leftJoin(users, eq(users.id, shares.recipientId))
		.where(eq(shares.artifactId, artifactId))
		.orderBy(desc(shares.createdAt))
		.limit(MAX_GRANTS)
		.all()
		.map(({ revision, ...rest }) => ({ ...rest, version: revision ? "fixed" : "latest" }));
}
export async function createArtifactShare(
	actor: ArtifactPrincipal,
	artifactId: string,
	input: CreateArtifactShare,
	requestSignal?: AbortSignal,
): Promise<CreatedArtifactShare> {
	const selected = accessArtifact(actor, artifactId, true);
	const timeout = AbortSignal.timeout(15_000);
	const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
	// Validate the exact snapshot being offered. A concurrent publication must not be
	// substituted for the version that passed the private-kit check.
	await readDelivery(
		{ artifactId, revision: selected.revision, budgetKey: `user:${actor.userId}` },
		signal,
		true,
	);
	await assertArtifactSession(actor, signal);
	signal.throwIfAborted();
	return db.transaction(() => {
		const row = accessArtifact(actor, artifactId, true);
		if (row.revision !== selected.revision)
			throw new AppError(
				"Artifact changed; review the new version before sharing",
				409,
				"ARTIFACT_CHANGED",
			);
		const active = listArtifactShares(actor, artifactId);
		if (active.length >= MAX_GRANTS)
			throw new AppError("Revoke a share before adding another", 409, "ARTIFACT_SHARE_LIMIT");
		const { version, recipientId } = input;
		const fixed = version === "fixed";
		let recipientName: string | null = null;
		if (recipientId !== undefined) {
			if (recipientId === actor.userId || active.some((item) => item.recipientId === recipientId))
				throw new AppError("Already shared with this user", 409, "ARTIFACT_ALREADY_SHARED");
			const recipient = db
				.select({ username: users.username })
				.from(users)
				.where(eq(users.id, recipientId))
				.limit(1)
				.get();
			if (!recipient) throw new AppError("Recipient not found", 404, "ARTIFACT_RECIPIENT");
			recipientName = recipient.username;
		}
		const token = recipientId === undefined ? randomBytes(32).toString("base64url") : undefined;
		const id = generateId();
		const createdAt = new Date().toISOString();
		db.insert(shares)
			.values({
				id,
				artifactId,
				recipientId,
				tokenHash: token ? hash(token) : null,
				createdAt,
				createdBy: actor.userId,
				revision: fixed ? row.revision : null,
				title: fixed ? row.title : null,
				description: fixed ? row.description : null,
			})
			.run();
		return {
			id,
			version,
			recipientId: recipientId ?? null,
			recipientName,
			createdAt,
			...(token ? { token } : {}),
		};
	});
}
export function revokeArtifactShare(actor: NarratorPrincipal, artifactId: string, shareId: string) {
	accessArtifact(actor, artifactId, true);
	const deleted = db
		.delete(shares)
		.where(and(eq(shares.id, shareId), eq(shares.artifactId, artifactId)))
		.returning({ revision: shares.revision })
		.get();
	if (!deleted) throw unavailable();
	if (deleted.revision) releaseSnapshot({ artifactId, revision: deleted.revision });
}

type PrivateReader = { actor: ArtifactPrincipal; artifactId: string };
export type ArtifactReader = PrivateReader | { shareId: string; authorization?: string };
interface Delivery extends Snapshot {
	format: ArtifactFormat;
	title: string;
	description: string;
	grant: string | null;
}
function resolve(reader: ArtifactReader): Delivery {
	if ("actor" in reader) {
		const row = accessArtifact(reader.actor, reader.artifactId);
		return {
			artifactId: row.id,
			revision: row.fixed ?? row.revision,
			budgetKey: `user:${reader.actor.userId}`,
			format: row.format,
			title: row.title,
			description: row.description,
			grant: row.shareId,
		};
	}
	const match = /^Share ([A-Za-z0-9_-]{43})$/.exec(reader.authorization ?? "");
	if (!match || !/^[\w-]{21}$/.test(reader.shareId)) throw unavailable();
	const row = db
		.select({
			id: artifacts.id,
			format: artifacts.format,
			title: artifacts.title,
			description: artifacts.description,
			revision: artifacts.revision,
			grant: shares.id,
			fixed: shares.revision,
			fixedTitle: shares.title,
			fixedDescription: shares.description,
		})
		.from(shares)
		.innerJoin(artifacts, eq(artifacts.id, shares.artifactId))
		.where(
			and(
				eq(shares.id, reader.shareId),
				isNull(shares.recipientId),
				eq(shares.tokenHash, hash(match[1]!)),
			),
		)
		.limit(1)
		.get();
	if (!row) throw unavailable();
	return {
		artifactId: row.id,
		revision: row.fixed ?? row.revision,
		budgetKey: `share:${row.grant}`,
		format: row.format,
		title: row.fixedTitle ?? row.title,
		description: row.fixedDescription ?? row.description,
		grant: row.grant,
	};
}

/** No buffered content may leave after a concurrent revocation, change of audience or publication. */
function revalidate(reader: ArtifactReader, selected: Delivery, signal: AbortSignal) {
	signal.throwIfAborted();
	const current = resolve(reader);
	if (
		current.grant !== selected.grant ||
		current.format !== selected.format ||
		current.title !== selected.title ||
		current.description !== selected.description ||
		current.revision !== selected.revision ||
		current.artifactId !== selected.artifactId
	)
		throw unavailable();
}

/** Reject mislabeled active content without decoding untrusted images on the server. */
function matchesImageHeader(mime: string, bytes: Buffer) {
	const header = bytes.toString("latin1", 0, 16);
	switch (mime) {
		case "image/png":
			return header.startsWith("\x89PNG\r\n\x1a\n");
		case "image/jpeg":
			return header.startsWith("\xff\xd8\xff");
		case "image/gif":
			return header.startsWith("GIF87a") || header.startsWith("GIF89a");
		case "image/webp":
			return header.startsWith("RIFF") && header.startsWith("WEBPVP8", 8);
		case "image/avif":
			return header.startsWith("ftypavif", 4) || header.startsWith("ftypavis", 4);
		case "image/bmp":
			return header.startsWith("BM") && bytes.length >= 26;
		case "image/x-icon":
			return header.startsWith("\0\0\x01\0");
		default:
			return false;
	}
}

export async function readArtifactThumbnail(
	reader: PrivateReader,
	revision: string,
	requestSignal: AbortSignal,
) {
	const selected = resolve(reader);
	// The URL may only pin the revision this reader already sees, never select another snapshot.
	if (selected.format !== "image" || revision !== selected.revision) throw unavailable();
	const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)]);
	const data = await readDelivery(selected, signal, selected.grant !== null, undefined, true);
	if (data.kind !== "file" || data.bytes === 0) throw unavailable();
	const { mime } = filePresentation(data.name);
	if (!isArtifactThumbnailMime(mime)) throw unavailable();
	if (data.bytes > ARTIFACT_THUMBNAIL_BYTES)
		throw new AppError("Image exceeds the 512 KiB thumbnail limit", 413, "ARTIFACT_TOO_LARGE");
	const bytes = await readSnapshot(selected, "download", signal, { offset: 0, length: data.bytes });
	if (bytes.length !== data.bytes || !matchesImageHeader(mime, bytes)) throw unavailable();
	await assertArtifactSession(reader.actor, signal);
	revalidate(reader, selected, signal);
	return { mime, bytes };
}

type DeliveryResult = {
	content: ArtifactContent;
	/** A path instead of bytes for a file that is only ever streamed. */
	bytes?: Buffer;
	path?: string;
};
type WireResult = DeliveryResult | { json: Uint8Array<ArrayBuffer> };
export function readArtifact(
	reader: ArtifactReader,
	download: boolean,
	requestSignal: AbortSignal,
): Promise<DeliveryResult>;
export function readArtifact(
	reader: ArtifactReader,
	download: boolean,
	requestSignal: AbortSignal,
	wire: true,
): Promise<WireResult>;
export async function readArtifact(
	reader: ArtifactReader,
	download: boolean,
	requestSignal: AbortSignal,
	wire = false,
): Promise<WireResult> {
	const selected = resolve(reader);
	// Charge only verified public links, once, before snapshot I/O. Rechecks never consume tokens.
	if (!("actor" in reader)) artifactShareRateLimiter.consume("read", reader.shareId);
	const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)]);
	const { title, description } = selected;
	// Recheck the policy on every delivery, including old grants and future latest revisions.
	const data = await readDelivery(
		selected,
		signal,
		selected.grant !== null,
		wire && !download ? { title, description } : undefined,
	);
	let bytes: Buffer | undefined;
	let path: string | undefined;
	if (download) {
		if (data.kind !== "file") throw unavailable();
		if (isLargeArtifactFile(data.bytes)) path = await largeFilePath(selected, data.bytes);
		else {
			bytes = await readSnapshot(selected, "download", signal);
			if (bytes.length !== data.bytes) throw unavailable();
		}
	}
	if ("actor" in reader) await assertArtifactSession(reader.actor, signal);
	revalidate(reader, selected, signal);
	if (data.kind === "json") return { json: data.bytes };
	const content: ArtifactContent =
		data.kind === "file"
			? { ...data, title, description, mime: filePresentation(data.name).mime }
			: { ...data, title, description };
	return { content, bytes, path };
}

/**
 * A media element or a browser download cannot send an Authorization header. A ticket names one
 * large file for one reader, and every use goes through the reader's current access again:
 * signing out, revoking the share or publishing a new version ends it at once.
 */
type StreamTicket = {
	reader: ArtifactReader;
	owner: string;
	selected: Delivery;
	name: string;
	bytes: number;
	expires: number;
};
const streams = hotSafe("artifact.streams", () => new Map<string, StreamTicket>());
const STREAM_TTL_MS = 12 * 60 * 60_000;
const MAX_STREAMS = 1024;
const MAX_STREAMS_PER_OWNER = 32;
export async function openArtifactStream(
	reader: ArtifactReader,
	requestSignal: AbortSignal,
): Promise<ArtifactStream> {
	const selected = resolve(reader);
	if (!("actor" in reader)) artifactShareRateLimiter.consume("read", reader.shareId);
	const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(15_000)]);
	const data = await readDelivery(selected, signal, selected.grant !== null, undefined, true);
	// Smaller files are read whole through the ordinary download.
	if (data.kind !== "file" || !isLargeArtifactFile(data.bytes)) throw unavailable();
	await largeFilePath(selected, data.bytes);
	if ("actor" in reader) await assertArtifactSession(reader.actor, signal);
	revalidate(reader, selected, signal);
	const now = Date.now();
	const owner = selected.budgetKey!;
	const mine: string[] = [];
	for (const [key, entry] of streams) {
		if (entry.expires <= now) streams.delete(key);
		else if (entry.owner === owner) mine.push(key);
	}
	// Insertion order is age: the preview opened longest ago gives way.
	if (mine.length >= MAX_STREAMS_PER_OWNER) streams.delete(mine[0]!);
	else if (streams.size >= MAX_STREAMS) streams.delete(streams.keys().next().value!);
	const ticket = randomBytes(32).toString("base64url");
	const expires = now + STREAM_TTL_MS;
	streams.set(ticket, { reader, owner, selected, name: data.name, bytes: data.bytes, expires });
	return { ticket, expiresAt: new Date(expires).toISOString() };
}
export async function readArtifactStream(ticket: string, signal: AbortSignal) {
	const entry = streams.get(ticket);
	if (!entry || entry.expires <= Date.now()) throw unavailable();
	const { reader, selected, name, bytes } = entry;
	try {
		if ("actor" in reader) await assertArtifactSession(reader.actor, signal);
		signal.throwIfAborted();
		// A new title must not stop a video that is playing; new content or access must.
		const current = resolve(reader);
		if (
			current.artifactId !== selected.artifactId ||
			current.revision !== selected.revision ||
			current.grant !== selected.grant
		)
			throw unavailable();
	} catch (error) {
		if (!signal.aborted) streams.delete(ticket);
		throw error;
	}
	const { mime } = filePresentation(name);
	return { path: await largeFilePath(selected, bytes), name, mime, bytes };
}
