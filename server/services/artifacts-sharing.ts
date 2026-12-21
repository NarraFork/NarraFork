import { createHash, randomBytes } from "node:crypto";
import { db } from "@server/db";
import { artifacts, artifactShares as shares, users } from "@server/db/schema";
import { AppError } from "@server/lib/errors";
import { generateId } from "@server/lib/id";
import type {
	ArtifactContent,
	ArtifactShare,
	CreateArtifactShare,
	CreatedArtifactShare,
} from "@shared/artifacts";
import { and, desc, eq, isNull } from "drizzle-orm";
import { filePresentation } from "./artifacts";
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
	await readDelivery({ artifactId, revision: selected.revision }, signal, true);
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

export type ArtifactReader =
	{ actor: ArtifactPrincipal; artifactId: string } | { shareId: string; authorization?: string };
interface Delivery extends Snapshot {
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
		title: row.fixedTitle ?? row.title,
		description: row.fixedDescription ?? row.description,
		grant: row.grant,
	};
}

type DeliveryResult = { content: ArtifactContent; bytes?: Buffer };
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
	if (download) {
		if (data.kind !== "file") throw unavailable();
		bytes = await readSnapshot(selected, "download", signal);
		if (bytes.length !== data.bytes) throw unavailable();
	}
	if ("actor" in reader) await assertArtifactSession(reader.actor, signal);
	signal.throwIfAborted();
	// No release of buffered content after a concurrent revoke or change of audience.
	const current = resolve(reader);
	if (
		current.grant !== selected.grant ||
		current.title !== selected.title ||
		current.description !== selected.description ||
		current.revision !== selected.revision ||
		current.artifactId !== selected.artifactId
	)
		throw unavailable();
	if (data.kind === "json") return { json: data.bytes };
	const content: ArtifactContent =
		data.kind === "file"
			? { ...data, title, description, mime: filePresentation(data.name).mime }
			: { ...data, title, description };
	return { content, bytes };
}
