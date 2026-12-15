/**
 * context-update-detail.ts — what a host `context_update` row told the model, for the reader.
 *
 * The row in the transcript only names the parts it replaced ("Context updated: models,
 * senders"); the replacement text itself lives in the prefix snapshot store (`snapshotRef`,
 * written by `narrator-epochs.ts`), so the row stays small. The inspector asks for it here.
 *
 * The row is read on the HTTP thread, so it is measured first and refused past
 * {@link CONTEXT_UPDATE_ROW_MAX_BYTES} (a notice row is a line of text, a small block and a
 * summary bounded at source); the snapshot is read by the prefix store's worker; the text sent
 * back is cut at {@link CONTEXT_UPDATE_DETAIL_MAX_CHARS}.
 */

import {
	CONTEXT_UPDATE_DETAIL_MAX_CHARS,
	type ContextChange,
	type ContextUpdateDetail,
	contextUpdateKeys,
	contextUpdateOf,
	renderContextUpdate,
} from "@shared/prefix-context";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { narratorMessageRefs, narratorMessages } from "../db/schema";
import { NotFoundError } from "../lib/errors";
import { bodyColumns, envelopeStoredBytesSql, fillBody } from "./narrator-body-reads";
import { getPrefixJson } from "./narrator-prefix-snapshots";

/** Stored bytes of a `context_update` row this reader parses on the HTTP thread. */
export const CONTEXT_UPDATE_ROW_MAX_BYTES = 64 * 1024;

type SnapshotPayload = { changes?: ContextChange[]; modelText?: string };

/** The text the model was given, cut for the reader. */
function boundedDetail(keys: string[], text: string): ContextUpdateDetail {
	return text.length > CONTEXT_UPDATE_DETAIL_MAX_CHARS
		? { keys, text: text.slice(0, CONTEXT_UPDATE_DETAIL_MAX_CHARS), truncated: true }
		: { keys, text, truncated: false };
}

/**
 * The detail of the host `context_update` row `messageId` in `narratorId`'s history. Not found
 * when the row is not in that history, is not a host `context_update` row, is larger than a
 * notice row can be, or its snapshot is gone.
 */
export async function readContextUpdateDetail(
	narratorId: string,
	messageId: string,
	signal: AbortSignal,
): Promise<ContextUpdateDetail> {
	signal.throwIfAborted();
	const ref = await db.query.narratorMessageRefs.findFirst({
		where: and(
			eq(narratorMessageRefs.narratorId, narratorId),
			eq(narratorMessageRefs.messageId, messageId),
		),
		columns: { id: true },
	});
	if (!ref) throw new NotFoundError("Message", messageId);
	const hostRow = and(
		eq(narratorMessages.id, messageId),
		inArray(narratorMessages.role, ["sys", "system"]),
	);
	const [size] = await db
		.select({ bytes: envelopeStoredBytesSql() })
		.from(narratorMessages)
		.where(hostRow)
		.limit(1);
	if (!size || size.bytes > CONTEXT_UPDATE_ROW_MAX_BYTES)
		throw new NotFoundError("ContextUpdate", messageId);
	const row = fillBody(
		await db.query.narratorMessages.findFirst({
			where: hostRow,
			...bodyColumns({ id: true, contentJson: true }),
		}),
	);
	signal.throwIfAborted();
	const blocks = Array.isArray(row?.contentJson)
		? (row.contentJson as Array<{ type: string; text?: string | null }>)
		: [];
	const keys = contextUpdateKeys(blocks);
	const update = contextUpdateOf(blocks.find((block) => block?.type === "context_update"));
	if (!keys || !update) throw new NotFoundError("ContextUpdate", messageId);
	if (!update.snapshotRef) return boundedDetail(keys, renderContextUpdate(update.changes));
	let payload: SnapshotPayload;
	try {
		payload = await getPrefixJson<SnapshotPayload>(update.snapshotRef, signal);
	} catch (error) {
		signal.throwIfAborted();
		// A snapshot the collector already took is gone for the reader too; any other failure
		// (the store's worker unavailable) stays what it is.
		if (error instanceof Error && error.message.includes("Prefix snapshot not found"))
			throw new NotFoundError("ContextUpdateSnapshot", messageId);
		throw error;
	}
	signal.throwIfAborted();
	const text =
		typeof payload?.modelText === "string"
			? payload.modelText
			: renderContextUpdate(Array.isArray(payload?.changes) ? payload.changes : []);
	return boundedDetail(keys, text);
}
