import type { CanvasRef } from "./canvas";
import type { GenUiKitBundle } from "./gen-ui-kit";

/** Up to here a file is stored in the database, and read into memory as a whole. */
export const ARTIFACT_FILE_BYTES = 16 * 1024 * 1024;
/** Up to here it is stored on disk instead, and only ever streamed. */
export const ARTIFACT_LARGE_FILE_BYTES = 500 * 1024 * 1024;
export const ARTIFACT_THUMBNAIL_BYTES = 512 * 1024;
/** Only passive raster image formats are eligible for inline previews. */
export function isArtifactThumbnailMime(mime: string): boolean {
	return /^image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon)$/.test(mime);
}
/** What a preview may open by itself. Never HTML or SVG, which would run on the app's origin. */
export function isInlineArtifactMime(mime: string): boolean {
	return (
		// PDFs open in the browser's own viewer process, as in the file viewer and shared files.
		mime === "application/pdf" ||
		isArtifactThumbnailMime(mime) ||
		/^(?:video\/(?:mp4|webm|ogg)|audio\/(?:mpeg|wav|ogg|mp4|webm))$/.test(mime)
	);
}
export const ARTIFACT_CONTENT_BYTES = 25 * 1024 * 1024;
export const ARTIFACT_CHUNK_BYTES = 192 * 1024;
export const ARTIFACT_MAX_PARTS = 256;
export const ARTIFACT_MAX_BYTES = {
	content: ARTIFACT_CONTENT_BYTES,
	download: ARTIFACT_FILE_BYTES,
	sources: 4 * 1024 * 1024,
} as const;
export const ARTIFACT_USAGES = ["temporary", "long_term"] as const;
export type ArtifactUsage = (typeof ARTIFACT_USAGES)[number];
export const ARTIFACT_FORMATS = [
	"canvas",
	"image",
	"video",
	"audio",
	"document",
	"spreadsheet",
	"archive",
	"other",
] as const;
export type ArtifactFormat = (typeof ARTIFACT_FORMATS)[number];
export type ArtifactVersion = "fixed" | "latest";

export interface Artifact {
	id: string;
	/** The revision visible to this reader, including fixed grants. */
	revision: string;
	title: string;
	description: string;
	usage: ArtifactUsage;
	format: ArtifactFormat;
	createdAt: string;
	updatedAt: string;
	creatorId: string;
	creatorName: string | null;
	/** Source hints are never populated by a share grant alone. */
	projectId: string | null;
	projectName: string | null;
	narratorId: string | null;
	narratorTitle: string | null;
	canvas: CanvasRef | null;
	canManage: boolean;
	shared: boolean;
	received: ArtifactVersion | null;
}

export interface ArtifactQuery {
	q?: string;
	usage?: ArtifactUsage;
	format?: ArtifactFormat;
	projectId?: string;
	narratorId?: string;
	creatorId?: string;
	updatedAfter?: string;
	updatedBefore?: string;
	sharing?: "sent" | "received";
	limit?: number;
	cursor?: string;
}
export interface ArtifactPage {
	items: Artifact[];
	nextCursor: string | null;
}
export interface ArtifactPatch {
	title?: string;
	description?: string;
	usage?: ArtifactUsage;
}
export interface AddFileArtifact extends ArtifactPatch {
	narratorId: string;
	path: string;
}
export interface ArtifactShare {
	id: string;
	version: ArtifactVersion;
	recipientId: string | null;
	recipientName: string | null;
	createdAt: string;
}
export interface CreateArtifactShare {
	version: ArtifactVersion;
	/** Only omission creates a public link. */
	recipientId?: string;
}
/** A bearer-free address for one large file, for media elements and browser downloads. */
export interface ArtifactStream {
	ticket: string;
	expiresAt: string;
}
export interface CreatedArtifactShare extends ArtifactShare {
	/** Returned once. Keep in the URL fragment and use Authorization: Share <token>. */
	token?: string;
}
/** No narrator, tool, private workspace or other resource identifiers cross this boundary. */
export type ArtifactContent = { title: string; description: string } & (
	| { kind: "markup"; source: string; kit?: GenUiKitBundle }
	| { kind: "app"; js: string; css: string; kit?: GenUiKitBundle }
	| { kind: "file"; name: string; mime: string; bytes: number }
);
