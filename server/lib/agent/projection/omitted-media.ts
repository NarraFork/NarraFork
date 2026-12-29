/**
 * Media left out of the model's requests after the upstream refused a body as too large.
 *
 * The decision is a `media_omitted` notice row in the conversation itself
 * (`SideCarBody` kind `mediaOmitted`), written by the host's recovery
 * (`services/request-too-large-recovery.ts`). Every projection reads it back from the rows it
 * was given, so later requests, restarts, forks and reflections all leave out the same media
 * and send the same bytes, and undoing the row (a revert, a compaction) undoes the decision.
 * Stored messages keep their media; only the projection replaces it with a short text.
 */

import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { MediaContentBlock } from "@shared/media-attachments";
import { decodeLegacyContent } from "@shared/narrator-blocks/decode";
import type { CanonicalEnvelope, ImagePart, ToolBlock } from "@shared/narrator-blocks/types";
import { coerceSideCarBody, type SideCarOmittedMedia } from "@shared/sidecar-body";
import { isClearedToolOutput } from "@shared/storage-retention";
import { getMediaPath } from "../../media-uploads";
import { getImagePath } from "../../uploads";
import type { DbMessage } from "../provider";

export const MEDIA_OMITTED_SOURCE = "media_omitted";

/** Ids left out of requests; the value says whether the model ever received the media. */
export type OmittedMedia = ReadonlyMap<string, { undelivered: boolean }>;

/** What the rows' own notices say to leave out. Only host-written `sys` rows count. */
export function omittedMediaOf(rows: readonly DbMessage[]): OmittedMedia {
	const omitted = new Map<string, { undelivered: boolean }>();
	for (const row of rows) {
		if (row.role !== "sys" || !Array.isArray(row.contentJson)) continue;
		for (const block of row.contentJson) {
			if (block?.type !== "system_injection" || block.source !== MEDIA_OMITTED_SOURCE) continue;
			const body = coerceSideCarBody(block.body);
			if (body?.kind !== "mediaOmitted") continue;
			for (const item of body.items) omitted.set(item.id, { undelivered: !!item.undelivered });
		}
	}
	return omitted;
}

type StoredMedia = ImagePart | MediaContentBlock;

/** The upload id of a media part; bytes that live only in memory have none worth recording. */
export function storedMediaId(part: { type: string }): string | undefined {
	if (part.type === "image") return (part as ImagePart).assetId;
	const mediaId = (part as { mediaId?: unknown }).mediaId;
	return typeof mediaId === "string" ? mediaId : undefined;
}

const TOO_LARGE = "the request body was too large for the upstream";

/** The text an input carries in place of its media that is left out. */
export function omittedInputNote(
	parts: readonly { type: string }[],
	omitted: OmittedMedia,
	owner: string | undefined,
): string {
	if (!omitted.size) return "";
	const names = { sent: [] as string[], unsent: [] as string[] };
	for (const part of parts) {
		const entry = omitted.get(storedMediaId(part) ?? "");
		if (!entry) continue;
		names[entry.undelivered ? "unsent" : "sent"].push(
			describeInputMedia(part as StoredMedia, owner),
		);
	}
	return [
		names.sent.length &&
			`[No longer attached, because ${TOO_LARGE}: ${names.sent.join(", ")}. To look at one again, Read its path (images: listed under <attached_files>).]`,
		names.unsent.length &&
			`[Not delivered to you, because ${TOO_LARGE}: ${names.unsent.join(", ")}. To look at one, Read its path (images: listed under <attached_files>), one file at a time; if a single file is refused too, make a smaller copy first.]`,
	]
		.filter(Boolean)
		.join("\n");
}

function describeInputMedia(part: StoredMedia, owner: string | undefined): string {
	if (part.type === "image") return `image ${JSON.stringify(part.name ?? part.assetId)}`;
	const uploader = part.uploadNarratorId ?? owner;
	const path = uploader ? getMediaPath(uploader, part.mediaId) : null;
	return `${part.type} ${JSON.stringify(part.filename)}${path ? ` (path: ${JSON.stringify(path)})` : ""}`;
}

/** The text a tool result carries in place of the media it returned that is left out. */
export function omittedToolResultNote(
	parts: readonly { type: string }[],
	omitted: OmittedMedia,
): string {
	if (!omitted.size) return "";
	let sent = 0;
	let unsent = 0;
	for (const part of parts) {
		const entry = omitted.get(storedMediaId(part) ?? "");
		if (entry?.undelivered) unsent++;
		else if (entry) sent++;
	}
	return [
		sent &&
			`[${sent} image(s) or media file(s) this call returned are no longer attached, because ${TOO_LARGE}. Run the call again if you need them.]`,
		unsent &&
			`[${unsent} image(s) or media file(s) this call returned were not delivered to you, because ${TOO_LARGE}. If you need them, get them one at a time, or make smaller copies first.]`,
	]
		.filter(Boolean)
		.join("\n");
}

/** The text that stands for a generated image that is left out. */
export function omittedGeneratedImageNote(savedPath: string | undefined): string {
	return `[Generated image no longer attached, because ${TOO_LARGE}.${savedPath ? ` It is saved at ${JSON.stringify(savedPath)}; Read it if you need to see it again.` : ""}]`;
}

/** One image or media file a request built from the rows would carry. */
export interface ProjectedMedia extends SideCarOmittedMedia {
	/** Its size in the request, base64 encoded. */
	bytes: number;
}

/** Lengths of the base64 payloads (bare or as data URLs) in a built request history. */
export function encodedPayloadLengths(history: unknown): Set<number> {
	const lengths = new Set<number>();
	const pending = [history];
	while (pending.length) {
		const value = pending.pop();
		if (typeof value === "string")
			lengths.add(value.startsWith("data:") ? value.length - value.indexOf(",") - 1 : value.length);
		else if (value && typeof value === "object" && !ArrayBuffer.isView(value))
			for (const child of Object.values(value)) pending.push(child);
	}
	return lengths;
}

/**
 * The media the next request would send, oldest first. `sent` holds the payload lengths of
 * that request ({@link encodedPayloadLengths}): stored media it does not carry, because it is
 * already left out or the protocol has no place for it, is not listed.
 */
export async function listProjectedMedia(
	rows: readonly DbMessage[],
	narratorId: string,
	sent: ReadonlySet<number>,
): Promise<ProjectedMedia[]> {
	const omitted = omittedMediaOf(rows);
	const envelopes = rows
		.filter((row) => !row.parentToolUseId)
		.map((row) => decodeLegacyContent(row));
	const lastStep = envelopes.findLastIndex((envelope) => envelope.role === "assistant");
	const found = new Map<string, ProjectedMedia>();
	const add = async (
		item: SideCarOmittedMedia,
		path: string | null | undefined,
		inlineLength = 0,
	): Promise<void> => {
		if (omitted.has(item.id)) return;
		const bytes = path ? await encodedSize(path) : inlineLength;
		if (!bytes || !sent.has(bytes)) return;
		const known = found.get(item.id);
		if (known) known.bytes += bytes;
		else found.set(item.id, { ...item, bytes });
	};
	const addPart = async (
		part: { type: string },
		envelope: CanonicalEnvelope,
		name: string | undefined,
		undelivered: boolean,
	): Promise<void> => {
		const id = storedMediaId(part);
		if (!id || (part as ImagePart).data) return;
		const media = part as StoredMedia;
		const owner = media.uploadNarratorId ?? envelope.narratorId ?? narratorId;
		await add(
			{
				id,
				type: media.type,
				...(name ? { name } : {}),
				...(undelivered ? { undelivered: true } : {}),
			},
			media.type === "image" ? getImagePath(owner, id) : getMediaPath(owner, id),
		);
	};
	for (const [index, envelope] of envelopes.entries()) {
		for (const block of envelope.blocks) {
			if (block.kind === "input") {
				for (const part of block.payload.parts) {
					if (part.type !== "image" && part.type !== "audio" && part.type !== "video") continue;
					const name = part.type === "image" ? part.name : part.filename;
					await addPart(part, envelope, name, index > lastStep);
				}
			} else if (block.kind === "tool" && block.payload.executor === "local") {
				if (block.phase !== "done" || block.payload.payloadCleared) continue;
				if (isClearedToolOutput(envelope.toolOutputs?.[block.wireId]?.output)) continue;
				for (const part of block.payload.result?.parts ?? [])
					await addPart(part, envelope, toolMediaName(block), index === lastStep);
			} else if (block.kind === "tool" && block.subtype === "image_generation") {
				if (block.phase !== "done") continue;
				const result = block.providerMeta?.result ?? {};
				const savedPath = typeof result.savedPath === "string" ? result.savedPath : undefined;
				const inline = typeof result.result === "string" ? result.result.length : 0;
				await add(
					{
						id: block.wireId,
						type: "image",
						name: savedPath ? basename(savedPath) : "image_generation",
					},
					inline ? undefined : savedPath,
					inline,
				);
			}
		}
	}
	return [...found.values()];
}

/** `Read: chart.png`, or the tool's name when its input names no file. */
function toolMediaName(block: ToolBlock): string {
	const input = block.payload.input as { file_path?: unknown } | null | undefined;
	return typeof input?.file_path === "string"
		? `${block.subtype}: ${basename(input.file_path)}`
		: block.subtype;
}

async function encodedSize(path: string): Promise<number> {
	try {
		return Math.ceil((await stat(path)).size / 3) * 4;
	} catch {
		return 0;
	}
}

/**
 * The oldest media to leave out next: enough to halve what the request carries, so a session
 * does not hit the same limit again a few images later. What the model has not received yet is
 * only touched once nothing older is left. Always at least one item, so a caller that repeats
 * this ends when the media does.
 */
export function selectMediaToOmit(media: readonly ProjectedMedia[]): ProjectedMedia[] {
	const total = media.reduce((sum, item) => sum + item.bytes, 0);
	const delivered = media.filter((item) => !item.undelivered);
	const selected: ProjectedMedia[] = [];
	let remaining = total;
	for (const item of delivered.length ? delivered : media) {
		if (remaining <= total / 2) break;
		selected.push(item);
		remaining -= item.bytes;
	}
	return selected;
}
