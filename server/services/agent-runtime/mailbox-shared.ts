/**
 * agent-runtime/mailbox-shared.ts — the dialect-neutral kernel of the runtime mailbox.
 *
 * Everything here is a pure function over plain values: no database handle, no drizzle
 * table, no SQLite schema import. Both queue adapters consume this module:
 *
 *   - `mailbox.ts` (SQLite, synchronous) re-exports the public helpers so existing
 *     call sites keep their import paths;
 *   - `postgres-runtime-queue.ts` (PostgreSQL, async) imports them DIRECTLY, so the
 *     PostgreSQL production path never runtime-imports the SQLite mailbox module.
 *
 * Adding a database import to this file breaks that second guarantee — keep it clean.
 */
import { generateId } from "../../lib/id";
import { MAILBOX_LIMITS as L } from "./limits";
import type { MailboxClaim, MailboxInput } from "./mailbox-types";
import type { RuntimeMailboxRow } from "./runtime-queue-port";

/** Both immediate and deferred inputs must use the admitted source, never the caller's link. */
export function inboxClaim(row: RuntimeMailboxRow): MailboxClaim {
	const claim = inboxClaimIdentity(row);
	if (row.kind === "user_input" && row.metadataJson) {
		const { canvasOrigin } = JSON.parse(row.metadataJson) as Pick<MailboxClaim, "canvasOrigin">;
		if (canvasOrigin) claim.canvasOrigin = canvasOrigin;
	}
	return claim;
}

/** Release must still work when the payload itself cannot be decoded. */
export function inboxClaimIdentity(row: RuntimeMailboxRow): MailboxClaim {
	if (row.state !== "claimed" || !row.claimToken || !row.claimEpoch)
		throw new Error("Mailbox row has no live claim");
	return { id: row.id, narratorId: row.narratorId, token: row.claimToken, epoch: row.claimEpoch };
}

/** Rolls back any speculative mailbox insert and returns the original receipt to Send. */
export class TaskAlreadyResolved extends Error {
	constructor(readonly receiptMessageId: string) {
		super(`Task already resolved; original receipt: ${receiptMessageId}`);
	}
}

export function assertOpenMessageTask(row: { receiptInboxId: string | null } | undefined): void {
	if (!row) throw new Error("Task not found for this recipient and sender");
	if (row.receiptInboxId) throw new TaskAlreadyResolved(row.receiptInboxId);
}

/**
 * Whether a task notice is passive: the recipient reads it on its next run, but it never
 * starts one. A started or cancelled event is passive, and so is a notice its publisher
 * marked `passive` (a command a server restart settled as failed). The SQL wake predicates
 * in `inbox.ts` and `postgres-runtime-queue.ts` mirror this test.
 */
export function isPassiveTaskNotice(
	metadata: { eventKind?: unknown; passive?: unknown } | null | undefined,
): boolean {
	return (
		metadata?.eventKind === "started" ||
		metadata?.eventKind === "cancelled" ||
		metadata?.passive === true
	);
}

/** Durable cancellation disposition shared by both adapters and the history consumer. */
export const RETIRED_AGENT_NOTICE_REASON = "Agent results stay in the child session";
export const AWAITED_TERMINAL_CONSUMED_REASON = "Terminal result consumed by Await";

/** Only Await's revoked task notice is a benign projection skip; ordinary claim errors
 * (including cancelled user/Send rows) must retain their failure handling. */
export function isAwaitedTerminalConsumption(
	row:
		| {
				state: string;
				kind: string;
				lastError: string | null;
				currentMessageId: string | null;
		  }
		| undefined,
): boolean {
	return (
		row?.state === "cancelled" &&
		row.kind === "task_notice" &&
		row.lastError === AWAITED_TERMINAL_CONSUMED_REASON &&
		row.currentMessageId === null
	);
}

/** Materialized recipient deletion keeps the original delivery receipt, but no current ref. */
export function recipientDeletedReceiptPatch(updatedAt: string) {
	return {
		currentMessageId: null,
		receiptDisposition: "recipient_deleted" as const,
		updatedAt,
	};
}

/**
 * Receiver-side content edit of a materialized delivery. The original delivery keeps its
 * adopted revision; the edited current content needs a fresh adoption fact. `nextRevision`
 * is each caller's form of max(current_revision, content_revision) + 1: a dialect SQL
 * expression in the queue adapters, or {@link nextCurrentRevision} over verified values.
 */
export function semanticEditReceiptPatch<R>(messageId: string, nextRevision: R, updatedAt: string) {
	return {
		currentMessageId: messageId,
		receiptDisposition: "superseded" as const,
		currentRevision: nextRevision,
		currentAdoptedRevision: null,
		currentAdoptedAt: null,
		updatedAt,
	};
}

/** Value form of the adapters' SQL max/greatest(current_revision, content_revision) + 1. */
export function nextCurrentRevision(currentRevision: number, contentRevision: number): number {
	return Math.max(currentRevision, contentRevision) + 1;
}

/** JSON-encode with a hard byte ceiling; oversized metadata is rejected, never truncated. */
export function boundedJson(value: unknown, limit: number): string {
	const json = JSON.stringify(value);
	if (Buffer.byteLength(json) > limit) throw new Error(`Metadata exceeds ${limit} bytes`);
	return json;
}

/** Bound a stored error string to the diagnostic budget (byte-precise, encoding-safe). */
export function boundedError(error: string): string {
	return Buffer.from(error.slice(0, L.errorBytes)).subarray(0, L.errorBytes).toString("utf8");
}

/** Identity pointers are short opaque strings; reject anything else before it reaches SQL. */
export function pointer(value: string): string {
	if (typeof value !== "string" || !value || Buffer.byteLength(value) > 512)
		throw new Error("Invalid identity pointer");
	return value;
}

const SCHEDULED_SOURCE = "scheduled-task:";

export function mailboxInputSourceKey(input: MailboxInput): string | undefined {
	if (input.kind !== "user_input") return input.sourceKey;
	return input.scheduledTaskId
		? `${SCHEDULED_SOURCE}${pointer(input.scheduledTaskId)}`
		: input.requestKey;
}

export function scheduledTaskIdFromMailboxSourceKey(sourceKey: string | null | undefined) {
	const id = sourceKey?.startsWith(SCHEDULED_SOURCE)
		? sourceKey.slice(SCHEDULED_SOURCE.length)
		: "";
	return id.length > 0 && id.length <= 128 ? id : undefined;
}

/**
 * The delivery dedupe identity. Both backends compute the SAME key for the same input —
 * the unique index on (narrator_id, dedupe_key) is the no-duplicate authority on either
 * engine, so a key computed differently per dialect would split the dedupe domain.
 */
export function mailboxDedupeKey(input: MailboxInput): string {
	pointer(input.narratorId);
	if (input.kind === "agent_message") {
		if (input.recipientMessageId !== undefined) pointer(input.recipientMessageId);
		if (!Number.isSafeInteger(input.sourceAttempt) || input.sourceAttempt < 1)
			throw new Error("Exact execution attempt required");
		return JSON.stringify([
			"send",
			pointer(input.sourceNarratorId),
			pointer(input.sourceToolCallId),
			input.sourceAttempt,
			pointer(input.sourceKey),
			pointer(input.narratorId),
		]);
	}
	if (input.kind === "task_notice") {
		if (input.noticeKind !== "agent" && input.noticeKind !== "bash")
			throw new Error("Invalid notice producer identity");
		return pointer(input.sourceKey);
	}
	if (input.kind !== "user_input") throw new Error("Invalid mailbox input kind");
	return JSON.stringify(["user", pointer(input.requestKey ?? generateId())]);
}
