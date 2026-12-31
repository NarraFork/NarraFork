import { readQuery, readQueryFirst } from "@server/db/worker-read";
import type { AgentInboxBlockedReason, PendingAgentMessageSummary } from "@shared/agent-inbox";
import {
	formatCanvasOriginLabel,
	formatOriginLabel,
	type MessageOriginOptions,
} from "@shared/message-origin";
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "../../db";
import {
	agentMessageTasks,
	narratorBufferedMessages as mailbox,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import {
	projectInjectionSenderText,
	projectMessageSenderText,
} from "../../lib/agent/sender-projection";
import type { ToolCallBinding } from "../../lib/agent/types";
import { validatePersistedComposerDocument } from "../../lib/composer-document";
import { withRunDbRetry } from "../../lib/db-resilience";
import { DbReadError } from "../../lib/db-worker/errors";
import { AppError } from "../../lib/errors";
import { hotSafe } from "../../lib/hot-safe";
import { generateId } from "../../lib/id";
import { logger } from "../../lib/logger";
import type { Locale } from "../../lib/prompt-i18n";
import type { AgentMessageDelivery } from "../agent-message-delivery";
import { bufferEditHolds, isBufferConsumptionHeld } from "../buffer-edit-hold";
import { assertCommunicationSendAuthorizedTx } from "../narrator-communication";
import type { MessagePlacementOptions } from "../narrator-persistence";
import { getNarratorMessageRefsPort } from "../narrator-refs/store";
import { ensureReplyContext, syncActiveReplyContext } from "../narrator-reply-context";
import { trackCommunicationWork } from "./async-work";
import { MAILBOX_LIMITS } from "./limits";
import { createMailboxStore, mailboxDedupeKey } from "./mailbox";
import {
	assertOpenMessageTask,
	inboxClaim,
	inboxClaimIdentity,
	isAwaitedTerminalConsumption,
	isPassiveTaskNotice,
} from "./mailbox-shared";
import type { MailboxClaim, MailboxInput, MailboxKind } from "./mailbox-types";
import { getExecutionOwner, tryClaimExecution } from "./ownership";
import {
	flushRuntimePublications,
	isRuntimePublicationUnavailableError,
	setRuntimePublicationWake,
} from "./publication";
import type { RuntimeReadOptions } from "./read-options";
import {
	getRuntimeQueuePort,
	requireRuntimeQueuePort,
	type RuntimeMailboxRow,
} from "./runtime-queue-port";
import { runAtomicWrite } from "./runtime-write";
import {
	openDispatchesBetween,
	withdrawStopRequests,
	withdrawUnreadStopRequests,
} from "./stop-requests";

// Resolve the current DB binding per operation (hot reload and isolated test repositories).
export const inboxProcessTokenPrefix = hotSafe(
	"narrafork.runtime-inbox-process-prefix",
	() => `process:${generateId()}:`,
);
export const inboxProcessId = inboxProcessTokenPrefix.slice("process:".length, -1);
export const runtimeInbox = new Proxy({} as ReturnType<typeof createMailboxStore>, {
	get: (_target, key) => Reflect.get(createMailboxStore(db), key),
});
export interface InboxAgentMetadata {
	delivery: Omit<AgentMessageDelivery, "text">;
	projection: { prefix: string; suffix: string };
	channel: "buffer" | "parent" | "team";
	isBroadcast?: boolean;
	fromMessageId?: string | null;
	/** Initiating user for the producing pass; null/undefined means unattributed. */
	userId?: string | null;
}

export interface InboxExecutionBinding {
	toolCallBinding: ToolCallBinding;
	bindingToolUseId: string;
	bindingNarratorId: string;
}

/** Recover only the exact durable sender attempt, never the child's creation call. */
export async function resolveInboxExecutionBinding(
	row: RuntimeMailboxRow,
): Promise<InboxExecutionBinding | null> {
	if (!row.sourceNarratorId || !row.sourceToolCallId || row.sourceAttempt == null) return null;
	try {
		const source = await readQueryFirst(
			db.query.narratorToolCalls.findMany({
				limit: 1,
				where: and(
					eq(narratorToolCalls.id, row.sourceToolCallId),
					eq(narratorToolCalls.narratorId, row.sourceNarratorId),
					eq(narratorToolCalls.executionAttempt, row.sourceAttempt),
				),
				columns: { messageId: true, toolUseId: true },
			}),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);
		if (!source) return null;
		const { narratorPersistence } = await import("../narrator-persistence");
		const binding = await narratorPersistence.getToolCallBinding(
			row.sourceNarratorId,
			source.messageId,
			source.toolUseId,
			row.sourceToolCallId,
		);
		return {
			toolCallBinding: binding,
			bindingToolUseId: source.toolUseId,
			bindingNarratorId: row.sourceNarratorId,
		};
	} catch (error) {
		if (error instanceof DbReadError) throw error;
		logger.warn("Mailbox execution receipt unavailable; preserving unverified input", {
			mailboxId: row.id,
			error: String(error),
		});
		return null;
	}
}

export function inboxMetadata<T>(row: Pick<RuntimeMailboxRow, "metadataJson">): T {
	return JSON.parse(row.metadataJson ?? "{}") as T;
}
export function assertInboxClaimOwner(claim: MailboxClaim): void {
	if (getExecutionOwner(claim.narratorId)?.epoch !== claim.epoch)
		throw new Error("Stale mailbox execution owner");
}
export { inboxClaim };
export function inboxConsumption(
	row: RuntimeMailboxRow,
): import("../agent-message-delivery").MailboxDeliveryConsumption {
	if (!row.deliveryId) throw new Error("Mailbox delivery identity missing");
	return {
		deliveryId: row.deliveryId,
		recipientNarratorId: row.narratorId,
		recipientMessageId: row.recipientMessageId ?? undefined,
		recipientRefId: row.recipientRefId ?? undefined,
		revision: row.contentRevision,
	};
}
export function inboxDelivery(row: RuntimeMailboxRow): AgentMessageDelivery {
	if (!row.deliveryId || !row.recipientMessageId)
		throw new Error("Mailbox delivery identity missing");
	const metadata = inboxMetadata<InboxAgentMetadata>(row);
	return {
		...metadata.delivery,
		recipientMessageId: row.currentMessageId ?? row.recipientMessageId,
		text: row.text,
		deliveryId: row.deliveryId,
		recipientRefId: row.recipientRefId ?? undefined,
		revision: row.contentRevision,
		...(row.state === "claimed" ? { mailboxClaim: inboxClaim(row) } : {}),
	};
}
export function inboxAgentText(row: RuntimeMailboxRow): string {
	const { projection } = inboxMetadata<InboxAgentMetadata>(row);
	return `${projection.prefix}${row.text}${projection.suffix}`;
}

/**
 * The enqueue verdict over the backend-neutral row. Capacity verdicts
 * ("full"/"publication_pending") are thrown as "Target message queue is full" before
 * returning, matching the long-standing producer contract — callers only see rows.
 */
export type InboxEnqueueResult = {
	status: "accepted" | "duplicate";
	delivery: RuntimeMailboxRow;
};

/**
 * Ordinary Send/TeamStatus acceptance requires the real persisted execution receipt.
 *
 * Backend dispatch: SQLite keeps the original synchronous check-then-enqueue segment
 * (dedupe → receipt → projection → enqueue) exactly as before; PostgreSQL runs the
 * dedupe + execution receipt validation + insert inside ONE named admission operation
 * (`mailbox.admitAgentMessage`), so there is no "check SQLite, then enqueue" split
 * window on the PG path.
 */
export interface InboxAgentOptions {
	channel?: InboxAgentMetadata["channel"];
	createdBy?: string | null;
	userId?: string | null;
	isBroadcast?: boolean;
	fromMessageId?: string | null;
	messageTask?: import("./mailbox-types").MessageTaskAction;
}

export async function enqueueInboxAgent(
	delivery: AgentMessageDelivery,
	modelText: string,
	options: InboxAgentOptions = {},
): Promise<InboxEnqueueResult> {
	const binding = delivery.senderToolCallBinding;
	if (!binding) throw new Error("Agent message requires exact tool execution receipt");
	const port = getRuntimeQueuePort();
	const result = port
		? await enqueueInboxAgentPg(port, delivery, modelText, options)
		: enqueueInboxAgentSqlite(delivery, modelText, options);
	if (result.status === "accepted") {
		notifyAgentInboxChanged(delivery.recipientNarratorId);
		if (options.messageTask) notifyAgentInboxChanged(delivery.sender.id);
		if (options.messageTask?.kind === "resolve") {
			const { sourceMessageId } = options.messageTask;
			void trackCommunicationWork(
				import("../agent-steps").then((steps) =>
					steps.clearStepsAfterReceipt(delivery.sender.id, sourceMessageId),
				),
			);
		}
	}
	return result;
}

/** Lets the recipient's page show (or drop) its queued agent messages. */
export function notifyAgentInboxChanged(narratorId: string): void {
	void import("../../websocket/narrator-ws")
		.then(({ broadcastToNarrator }) =>
			broadcastToNarrator(narratorId, { type: "agent_inbox_changed", narratorId }),
		)
		.catch((error) =>
			logger.warn("Agent inbox change broadcast failed", { narratorId, error: String(error) }),
		);
}

function enqueueInboxAgentSqlite(
	delivery: AgentMessageDelivery,
	modelText: string,
	options: InboxAgentOptions,
): InboxEnqueueResult {
	const binding = delivery.senderToolCallBinding;
	if (!binding) throw new Error("Agent message requires exact tool execution receipt");
	const dedupeKey = mailboxDedupeKey({
		kind: "agent_message",
		narratorId: delivery.recipientNarratorId,
		text: "",
		projectedByteSize: 0,
		sourceNarratorId: delivery.sender.id,
		sourceToolCallId: binding.toolCallId,
		sourceAttempt: binding.attempt,
		sourceKey: "send",
	});
	const result = runAtomicWrite(db, "inbox.enqueueAgent", (tx) => {
		const existing = tx
			.select()
			.from(mailbox)
			.where(
				and(eq(mailbox.narratorId, delivery.recipientNarratorId), eq(mailbox.dedupeKey, dedupeKey)),
			)
			.get();
		if (existing) return { status: "duplicate" as const, delivery: existing };
		const source = tx
			.select({
				id: narratorToolCalls.id,
				narratorId: narratorToolCalls.narratorId,
				attempt: narratorToolCalls.executionAttempt,
				toolUseId: narratorToolCalls.toolUseId,
				identityVersion: narratorToolCalls.executionIdentityVersion,
				originToolCallId: narratorToolCalls.executionOriginToolCallId,
			})
			.from(narratorToolCalls)
			.where(eq(narratorToolCalls.id, binding.toolCallId))
			.get();
		if (
			!source ||
			source.narratorId !== delivery.sender.id ||
			source.attempt !== binding.attempt ||
			source.toolUseId !== delivery.fromToolUseId ||
			source.identityVersion !== 1 ||
			source.originToolCallId !== null
		)
			throw new Error("Agent message execution receipt is stale or missing");
		// Last authority check shares the insert transaction, including parent/TeamStatus paths.
		assertCommunicationSendAuthorizedTx(tx, delivery.sender.id, delivery.recipientNarratorId);
		const task = options.messageTask;
		if (task?.kind === "resolve") {
			assertOpenMessageTask(
				tx
					.select({ receiptInboxId: agentMessageTasks.receiptInboxId })
					.from(agentMessageTasks)
					.where(
						and(
							eq(agentMessageTasks.sourceInboxId, task.sourceMessageId),
							eq(agentMessageTasks.recipientId, delivery.sender.id),
							eq(agentMessageTasks.senderId, delivery.recipientNarratorId),
						),
					)
					.get(),
			);
		}
		const index = modelText.indexOf(delivery.text);
		if (index < 0) throw new Error("Agent model projection must contain its reader-facing body");
		const { text, ...coordinates } = delivery;
		const result = runtimeInbox.enqueue(
			{
				kind: "agent_message",
				narratorId: delivery.recipientNarratorId,
				text,
				projectedByteSize: Math.max(Buffer.byteLength(modelText), Buffer.byteLength(text)) + 4096,
				sourceNarratorId: delivery.sender.id,
				sourceToolCallId: binding.toolCallId,
				sourceAttempt: binding.attempt,
				sourceKey: "send",
				recipientMessageId: delivery.recipientMessageId,
				createdBy: options.createdBy,
				metadata: {
					delivery: coordinates,
					projection: {
						prefix: modelText.slice(0, index),
						suffix: modelText.slice(index + text.length),
					},
					channel: options.channel ?? "buffer",
					isBroadcast: options.isBroadcast,
					fromMessageId: options.fromMessageId,
					userId: options.userId ?? options.createdBy ?? null,
				},
			},
			tx,
		);
		if (!("delivery" in result)) throw new Error("Target message queue is full");
		if (task && result.status === "accepted") {
			const id = result.delivery.recipientMessageId;
			if (!id) throw new Error("Missing reserved recipient message ID");
			if (task.kind === "assign") {
				tx.insert(agentMessageTasks)
					.values({
						sourceInboxId: id,
						senderId: delivery.sender.id,
						recipientId: delivery.recipientNarratorId,
						text: task.text,
						createdAt: result.delivery.bufferedAt,
					})
					.run();
			} else {
				tx.update(agentMessageTasks)
					.set({ receiptInboxId: id })
					.where(eq(agentMessageTasks.sourceInboxId, task.sourceMessageId))
					.run();
			}
		}
		if (result.status === "accepted") {
			const [from, to] = [delivery.sender.id, delivery.recipientNarratorId];
			for (const statement of withdrawUnreadStopRequests(from, to)) tx.run(statement);
			if (task?.kind === "resolve" && !tx.all(openDispatchesBetween(to, from)).length)
				for (const statement of withdrawStopRequests(from, to)) tx.run(statement);
		}
		return result;
	});
	// Retries navigate to the original delivery, including its negative tombstone.
	delivery.recipientMessageId =
		result.delivery.currentMessageId ??
		result.delivery.recipientMessageId ??
		delivery.recipientMessageId;
	delivery.deliveryId = result.delivery.deliveryId ?? undefined;
	delivery.recipientRefId = result.delivery.recipientRefId ?? undefined;
	delivery.revision = result.delivery.contentRevision;
	return result;
}

async function enqueueInboxAgentPg(
	port: NonNullable<ReturnType<typeof getRuntimeQueuePort>>,
	delivery: AgentMessageDelivery,
	modelText: string,
	options: InboxAgentOptions,
): Promise<InboxEnqueueResult> {
	const binding = delivery.senderToolCallBinding;
	if (!binding) throw new Error("Agent message requires exact tool execution receipt");
	// The projection split is a pure local validation; the admission section re-checks
	// dedupe and the execution receipt inside one PG transaction.
	const index = modelText.indexOf(delivery.text);
	if (index < 0) throw new Error("Agent model projection must contain its reader-facing body");
	const { text, ...coordinates } = delivery;
	const input: MailboxInput = {
		kind: "agent_message",
		narratorId: delivery.recipientNarratorId,
		text,
		projectedByteSize: Math.max(Buffer.byteLength(modelText), Buffer.byteLength(text)) + 4096,
		sourceNarratorId: delivery.sender.id,
		sourceToolCallId: binding.toolCallId,
		sourceAttempt: binding.attempt,
		sourceKey: "send",
		recipientMessageId: delivery.recipientMessageId,
		createdBy: options.createdBy,
		metadata: {
			delivery: coordinates,
			projection: {
				prefix: modelText.slice(0, index),
				suffix: modelText.slice(index + text.length),
			},
			channel: options.channel ?? "buffer",
			isBroadcast: options.isBroadcast,
			fromMessageId: options.fromMessageId,
			userId: options.userId ?? options.createdBy ?? null,
		},
	};
	const result = await port.mailbox.admitAgentMessage(input, {
		messageTask: options.messageTask,
		toolCallId: binding.toolCallId,
		attempt: binding.attempt,
		narratorId: delivery.sender.id,
		toolUseId: delivery.fromToolUseId,
	});
	if (!("delivery" in result)) throw new Error("Target message queue is full");
	// Retries navigate to the original delivery, including its negative tombstone.
	delivery.recipientMessageId =
		result.delivery.currentMessageId ??
		result.delivery.recipientMessageId ??
		delivery.recipientMessageId;
	delivery.deliveryId = result.delivery.deliveryId ?? undefined;
	delivery.recipientRefId = result.delivery.recipientRefId ?? undefined;
	delivery.revision = result.delivery.contentRevision;
	return result;
}

export async function listInboxRows(
	narratorId: string,
	kinds?: MailboxKind[],
	includeFailed = false,
	options: RuntimeReadOptions = {},
): Promise<RuntimeMailboxRow[]> {
	const port = getRuntimeQueuePort();
	if (port) return port.mailbox.listPending(narratorId, { kinds, includeFailed, limit: 100 });
	return readQuery(
		db
			.select()
			.from(mailbox)
			.where(
				and(
					eq(mailbox.narratorId, narratorId),
					inArray(mailbox.state, includeFailed ? ["queued", "failed"] : ["queued"]),
					kinds ? inArray(mailbox.kind, kinds) : undefined,
				),
			)
			.orderBy(
				desc(mailbox.priority),
				sql`CASE WHEN ${mailbox.kind} = 'user_input' THEN ${mailbox.seq} ELSE ${mailbox.arrivalSeq} END`,
				asc(mailbox.arrivalSeq),
			)
			.limit(100),
		{ ...options, executionPolicy: "worker-required", maxRows: 100 },
	);
}
export const PENDING_AGENT_MESSAGE_PAGE = 20;
const PENDING_AGENT_MESSAGE_PREVIEW_CHARS = 500;

function summarizePendingAgentMessage(row: {
	id: string;
	bufferedAt: string;
	metadataJson: string | null;
	text: string;
}): PendingAgentMessageSummary {
	let sender: PendingAgentMessageSummary["sender"] = null;
	try {
		const value = inboxMetadata<Partial<InboxAgentMetadata>>(row).delivery?.sender;
		if (value?.id)
			sender = { id: value.id, label: value.label ?? null, title: value.title ?? null };
	} catch {
		// A malformed envelope still lists the row so the user can discard it.
	}
	return {
		id: row.id,
		sender,
		preview: row.text.slice(0, PENDING_AGENT_MESSAGE_PREVIEW_CHARS),
		truncated: row.text.length > PENDING_AGENT_MESSAGE_PREVIEW_CHARS,
		createdAt: row.bufferedAt,
	};
}

/** Queued agent messages for the recipient page: bounded, previews only. */
export async function listPendingAgentMessages(
	narratorId: string,
): Promise<{ messages: PendingAgentMessageSummary[]; hasMore: boolean }> {
	const port = getRuntimeQueuePort();
	const rows = port
		? (
				await port.mailbox.listPending(narratorId, {
					kinds: ["agent_message"],
					limit: PENDING_AGENT_MESSAGE_PAGE + 1,
				})
			).map((row) => ({ ...row, text: row.text ?? "" }))
		: await readQuery(
				db
					.select({
						id: mailbox.id,
						bufferedAt: mailbox.bufferedAt,
						metadataJson: mailbox.metadataJson,
						text: sql<string>`substr(${mailbox.text}, 1, ${PENDING_AGENT_MESSAGE_PREVIEW_CHARS + 1})`,
					})
					.from(mailbox)
					.where(
						and(
							eq(mailbox.narratorId, narratorId),
							eq(mailbox.state, "queued"),
							eq(mailbox.kind, "agent_message"),
						),
					)
					.orderBy(asc(mailbox.arrivalSeq))
					.limit(PENDING_AGENT_MESSAGE_PAGE + 1),
				{ executionPolicy: "worker-required", maxRows: PENDING_AGENT_MESSAGE_PAGE + 1 },
			);
	return {
		messages: rows.slice(0, PENDING_AGENT_MESSAGE_PAGE).map(summarizePendingAgentMessage),
		hasMore: rows.length > PENDING_AGENT_MESSAGE_PAGE,
	};
}

/** Discard one still-queued agent message; a claimed or consumed row is left alone. */
export async function discardPendingAgentMessage(
	narratorId: string,
	messageId: string,
	reason: string,
): Promise<boolean> {
	const port = getRuntimeQueuePort();
	const row = port
		? await port.mailbox.getById(messageId)
		: await readQueryFirst(
				db
					.select({
						narratorId: mailbox.narratorId,
						kind: mailbox.kind,
						state: mailbox.state,
						deliveryId: mailbox.deliveryId,
						contentRevision: mailbox.contentRevision,
					})
					.from(mailbox)
					.where(eq(mailbox.id, messageId))
					.limit(1),
				{ executionPolicy: "worker-required", maxRows: 1 },
			);
	if (
		!row ||
		row.narratorId !== narratorId ||
		row.kind !== "agent_message" ||
		row.state !== "queued" ||
		!row.deliveryId
	)
		return false;
	const expected = { state: "queued" as const, revision: row.contentRevision };
	const options = { discardPendingAgentMessage: true };
	return port
		? port.mailbox.cancel(row.deliveryId, reason, expected, options)
		: runtimeInbox.cancel(row.deliveryId, reason, expected, options);
}

type InboxReadOptions = RuntimeReadOptions;

export async function peekInbox(
	narratorId: string,
	options: InboxReadOptions = {},
): Promise<RuntimeMailboxRow | undefined> {
	options.signal?.throwIfAborted();
	const port = getRuntimeQueuePort();
	const visible = (row: RuntimeMailboxRow | undefined) =>
		row?.kind === "user_input" && isBufferConsumptionHeld(narratorId) ? undefined : row;
	if (port) return visible(await port.mailbox.peekQueued(narratorId));
	runtimeInbox.initializeLegacy(narratorId);
	return visible(
		await readQueryFirst(
			db
				.select()
				.from(mailbox)
				.where(and(eq(mailbox.narratorId, narratorId), eq(mailbox.state, "queued")))
				.orderBy(
					desc(mailbox.priority),
					sql`CASE WHEN ${mailbox.kind} = 'user_input' THEN ${mailbox.seq} ELSE ${mailbox.arrivalSeq} END`,
					asc(mailbox.arrivalSeq),
				)
				.limit(1),
			{ ...options, executionPolicy: "worker-required", maxRows: 1 },
		),
	);
}
export async function hasInboxKind(
	narratorId: string,
	kinds: MailboxKind[],
	options: InboxReadOptions = {},
): Promise<boolean> {
	options.signal?.throwIfAborted();
	if (isBufferConsumptionHeld(narratorId)) {
		kinds = kinds.filter((kind) => kind !== "user_input");
		// Do not advertise work behind the blocked global head to boundary/held-run loops.
		if (!kinds.length || !(await peekInbox(narratorId, options))) return false;
	}
	const port = getRuntimeQueuePort();
	if (port) return port.mailbox.hasQueuedKind(narratorId, kinds);
	return !!(await readQueryFirst(
		db
			.select({ id: mailbox.id })
			.from(mailbox)
			.where(
				and(
					eq(mailbox.narratorId, narratorId),
					eq(mailbox.state, "queued"),
					inArray(mailbox.kind, kinds),
				),
			)
			.limit(1),
		{ ...options, executionPolicy: "worker-required", maxRows: 1 },
	));
}
/** Wake authority is separate from consumption: broadcasts remain visible to live runners. */
export async function hasWakeEligibleInboxInput(
	narratorId: string,
	options: InboxReadOptions = {},
): Promise<boolean> {
	options.signal?.throwIfAborted();
	const port = getRuntimeQueuePort();
	if (isBufferConsumptionHeld(narratorId)) {
		if (port) return port.mailbox.hasWakeEligibleInput(narratorId, true);
		// Broadcasts/notices ahead of a direct report are not a user barrier. Inspect
		// only the bounded, lightweight prefix before the first queued user input.
		const limit = MAILBOX_LIMITS.agentPending + MAILBOX_LIMITS.noticePending + 1;
		const rows = await readQuery(
			db
				.select({
					kind: mailbox.kind,
					direct: sql<boolean>`(${mailbox.kind} = 'agent_message' AND COALESCE(json_extract(${mailbox.metadataJson}, '$.isBroadcast'), 0) != 1)`,
				})
				.from(mailbox)
				.where(and(eq(mailbox.narratorId, narratorId), eq(mailbox.state, "queued")))
				.orderBy(
					desc(mailbox.priority),
					sql`CASE WHEN ${mailbox.kind} = 'user_input' THEN ${mailbox.seq} ELSE ${mailbox.arrivalSeq} END`,
					asc(mailbox.arrivalSeq),
				)
				.limit(limit),
			{ ...options, executionPolicy: "worker-required", maxRows: limit },
		);
		for (const row of rows) {
			if (row.kind === "user_input") return false;
			if (row.direct) return true;
		}
		return false;
	}
	if (port) return port.mailbox.hasWakeEligibleInput(narratorId);
	return !!(await readQueryFirst(
		db
			.select({ id: mailbox.id })
			.from(mailbox)
			.where(
				and(
					eq(mailbox.narratorId, narratorId),
					eq(mailbox.state, "queued"),
					sql`(${mailbox.kind} = 'user_input' OR (${mailbox.kind} = 'agent_message' AND COALESCE(json_extract(${mailbox.metadataJson}, '$.isBroadcast'), 0) != 1))`,
				),
			)
			.limit(1),
		{ ...options, executionPolicy: "worker-required", maxRows: 1 },
	));
}
/** Read-only wake authority; never claims or materializes a receipt before run admission. */
export async function hasWakeEligibleInboxWork(
	narratorId: string,
	options: InboxReadOptions = {},
): Promise<boolean> {
	if (await hasWakeEligibleInboxInput(narratorId, options)) return true;
	options.signal?.throwIfAborted();
	const port = getRuntimeQueuePort();
	if (port) return port.mailbox.hasActionableTaskNotice(narratorId);
	return !!(await readQueryFirst(
		db
			.select({ id: mailbox.id })
			.from(mailbox)
			.where(
				and(
					eq(mailbox.narratorId, narratorId),
					eq(mailbox.state, "queued"),
					eq(mailbox.kind, "task_notice"),
					// Answers use their exact question/tool provenance, never generic notice wake authority.
					sql`json_extract(${mailbox.metadataJson}, '$.eventKind') NOT IN ('started', 'cancelled', 'question_answer')`,
					// A passive notice waits for the recipient's next run (see isPassiveTaskNotice).
					sql`COALESCE(json_extract(${mailbox.metadataJson}, '$.passive'), 0) = 0`,
				),
			)
			.limit(1),
		{ ...options, executionPolicy: "worker-required", maxRows: 1 },
	));
}

type QuestionAnswerWake = {
	messageId: string | null;
	executionPrincipal?: import("../narrator-question-service").QuestionExecutionPrincipal;
};

/** Passive entries cannot wake, but must not hide a later provenance-checked answer. */
async function findQuestionAnswerWake(
	narratorId: string,
	head: RuntimeMailboxRow | undefined,
	options: InboxReadOptions,
): Promise<QuestionAnswerWake | undefined> {
	if (!head) return;
	const metadata = inboxMetadata<{
		questionAnswer?: { executionPrincipal?: QuestionAnswerWake["executionPrincipal"] };
		isBroadcast?: boolean | number;
		eventKind?: string;
		passive?: boolean;
	}>(head);
	const port = getRuntimeQueuePort();
	const needsPrefix =
		metadata.questionAnswer ||
		(head.kind === "agent_message" &&
			(metadata.isBroadcast === true || metadata.isBroadcast === 1)) ||
		(head.kind === "task_notice" && isPassiveTaskNotice(metadata));
	if (!needsPrefix) return;
	const limit = MAILBOX_LIMITS.agentPending + MAILBOX_LIMITS.noticePending + 1;
	const prefix = port
		? await port.mailbox.readWakePrefix(narratorId)
		: await readQuery(
				db
					.select({
						kind: mailbox.kind,
						recipientMessageId: mailbox.recipientMessageId,
						questionAnswerJson: sql<
							string | null
						>`CASE WHEN ${mailbox.kind} = 'task_notice' THEN json_extract(${mailbox.metadataJson}, '$.questionAnswer') ELSE NULL END`,
						questionResolved: exists(
							db
								.select({ id: narratorQuestions.id })
								.from(narratorQuestions)
								.where(
									and(
										eq(narratorQuestions.narratorId, mailbox.narratorId),
										eq(narratorQuestions.answerMessageId, mailbox.recipientMessageId),
										isNotNull(narratorQuestions.resolutionJson),
									),
								),
						).mapWith(Boolean),
						passive:
							sql<boolean>`((${mailbox.kind} = 'agent_message' AND COALESCE(json_extract(${mailbox.metadataJson}, '$.isBroadcast'), 0) = 1) OR (${mailbox.kind} = 'task_notice' AND (json_extract(${mailbox.metadataJson}, '$.eventKind') IN ('started', 'cancelled') OR COALESCE(json_extract(${mailbox.metadataJson}, '$.passive'), 0) = 1)))`.mapWith(
								Boolean,
							),
					})
					.from(mailbox)
					.where(and(eq(mailbox.narratorId, narratorId), eq(mailbox.state, "queued")))
					.orderBy(
						desc(mailbox.priority),
						sql`CASE WHEN ${mailbox.kind} = 'user_input' THEN ${mailbox.seq} ELSE ${mailbox.arrivalSeq} END`,
						asc(mailbox.arrivalSeq),
					)
					.limit(limit),
				{ ...options, executionPolicy: "worker-required", maxRows: limit },
			);
	for (const row of prefix) {
		// This is selection only. The ordinary consumer will still claim the same global head.
		if (row.kind === "user_input") return;
		if (row.questionAnswerJson) {
			// 已结案的通知不能唤醒，也不能挡住后面的待处理答案。
			if ("questionResolved" in row && row.questionResolved) continue;
			const answer = JSON.parse(row.questionAnswerJson) as {
				executionPrincipal?: QuestionAnswerWake["executionPrincipal"];
			} | null;
			if (answer)
				return { messageId: row.recipientMessageId, executionPrincipal: answer.executionPrincipal };
		}
		if (!row.passive) return;
	}
}

/**
 * The eligible-head projection the claim predicate sees, widened to the dialect-neutral
 * row. The SQLite `EligibleMailboxHead` narrows `kind` to an enum union; both adapters'
 * heads are assignable here, so one predicate serves both engines.
 */
export type InboxEligibleHead = Pick<
	RuntimeMailboxRow,
	| "id"
	| "narratorId"
	| "kind"
	| "metadataJson"
	| "projectedByteSize"
	| "arrivalSeq"
	| "seq"
	| "priority"
	| "createdBy"
	| "deliveryId"
>;
/** Queue presence is an asynchronous read on both database backends. */
export async function hasQueuedInboxRow(narratorId: string): Promise<boolean> {
	if (!getRuntimeQueuePort()) runtimeInbox.initializeLegacy(narratorId);
	return hasInboxKind(narratorId, ["user_input", "agent_message", "task_notice"]);
}

/**
 * The predicate is checked against the global head, never used to skip a principal barrier.
 *
 * Honestly async on both engines: SQLite runs its synchronous claim transaction first and
 * the Promise wraps the COMMITTED row (a Promise never enters the `bun:sqlite`
 * transaction); PostgreSQL runs the `FOR UPDATE SKIP LOCKED` claim section.
 */
export async function claimInboxHead(
	narratorId: string,
	accepts: (row: InboxEligibleHead) => boolean,
): Promise<RuntimeMailboxRow | undefined> {
	return bufferEditHolds.exclusive(narratorId, async () => {
		const owner = getExecutionOwner(narratorId);
		if (!owner) throw new Error("Mailbox claim requires shared execution owner");
		const claimOwner = { token: `${inboxProcessTokenPrefix}${generateId()}`, epoch: owner.epoch };
		const eligible = (row: InboxEligibleHead) =>
			!(row.kind === "user_input" && isBufferConsumptionHeld(narratorId)) && accepts(row);
		const port = getRuntimeQueuePort();
		// One atomic claim section, retried as a unit: an attempt that lost the lock claimed
		// nothing, and the run waits on this claim for its next input.
		return withRunDbRetry("claimInboxHead", () =>
			port
				? port.mailbox.claimEligibleHead(narratorId, claimOwner, eligible)
				: runtimeInbox.claimEligibleHead(narratorId, claimOwner, eligible),
		);
	});
}
/**
 * The publication barrier ahead of mailbox work. The facade keeps its synchronous API, but
 * a wired publication service may return the transferred count OR a Promise of it — both
 * shapes are honored here. On the PostgreSQL backend the publication producer is wired in
 * a later phase: its facade fails closed, and because every producer entry point fails
 * closed the same way no pending intent can exist there yet — so on that backend alone the
 * not-wired error is logged and the barrier is a no-op. On SQLite the original propagation
 * semantics are untouched (a real flush failure still aborts the caller).
 */
export async function flushInboxPublicationBarrier(narratorId: string): Promise<void> {
	try {
		const flushed: unknown = flushRuntimePublications(narratorId);
		if (flushed && typeof (flushed as Promise<number>).then === "function") await flushed;
	} catch (error) {
		if (!isRuntimePublicationUnavailableError(error)) throw error;
		logger.warn("Runtime publication barrier unavailable on this backend", {
			narratorId,
			error: String(error),
		});
	}
}
export async function withInboxOwner<T>(narratorId: string, work: () => Promise<T>): Promise<T> {
	const existing = getExecutionOwner(narratorId);
	const owner = existing ?? tryClaimExecution(narratorId, "tool-replay");
	if (!owner) throw new Error("Mailbox recipient is owned by another execution");
	let result!: T;
	let workError: unknown;
	try {
		await flushInboxPublicationBarrier(narratorId);
		try {
			result = await work();
		} catch (error) {
			workError = error;
		}
	} finally {
		if (!existing && owner.isCurrent()) {
			owner.release();
			// Owner-terminated recovery: cancelled/failed/interrupted work must never leave a
			// row `claimed` past its owner's epoch.
			const port = getRuntimeQueuePort();
			if (port)
				await port.mailbox.recoverClaims(narratorId, owner.epoch, { ownerTerminated: true });
			else runtimeInbox.recoverClaims(narratorId, owner.epoch, { ownerTerminated: true });
		}
	}
	let publicationError: unknown;
	try {
		await flushInboxPublicationBarrier(narratorId);
	} catch (error) {
		if (isRuntimePublicationUnavailableError(error)) {
			logger.warn("Publication transfer unavailable after inbox pass", {
				narratorId,
				error: String(error),
			});
		} else publicationError = error;
	}
	if (workError !== undefined) throw workError;
	if (publicationError !== undefined) throw publicationError;
	return result;
}
/**
 * Fail a live claim after a consumer-side error. Cancel/fail/retry never leave the row in
 * `claimed`: the token guard re-reads the row first, so an already materialized/cancelled
 * delivery is left untouched.
 */
export async function releaseInboxClaim(row: RuntimeMailboxRow, error: unknown): Promise<void> {
	const deliveryId = row.deliveryId;
	if (!deliveryId) return;
	const port = getRuntimeQueuePort();
	if (port) {
		const current = await port.mailbox.getByDelivery(deliveryId);
		if (current?.state === "claimed" && current.claimToken === row.claimToken)
			await port.mailbox.failClaim(inboxClaimIdentity(row), String(error));
		return;
	}
	runAtomicWrite(db, "inbox.releaseClaim", (tx) => {
		const current = runtimeInbox.getByDelivery(deliveryId, tx);
		if (
			current?.state === "claimed" &&
			current.id === row.id &&
			current.claimToken === row.claimToken &&
			current.claimEpoch === row.claimEpoch
		)
			runtimeInbox.failClaim(inboxClaimIdentity(row), String(error));
	});
}

/**
 * The post-error committed check behind {@link deliverInboxInjection}. SQLite reads its own
 * store; PostgreSQL goes through the queue's named read (`getStateById`) — a claimed
 * delivery's state never crosses a dialect boundary.
 */
async function readClaimCommittedState(
	claim: MailboxClaim,
): Promise<
	| { state: string; currentMessageId: string | null; kind: string; lastError: string | null }
	| undefined
> {
	const port = getRuntimeQueuePort();
	if (port) return port.mailbox.getStateById(claim.id, claim.narratorId);
	return readQueryFirst(
		db
			.select({
				state: mailbox.state,
				currentMessageId: mailbox.currentMessageId,
				kind: mailbox.kind,
				lastError: mailbox.lastError,
			})
			.from(mailbox)
			.where(and(eq(mailbox.id, claim.id), eq(mailbox.narratorId, claim.narratorId)))
			.limit(1),
		{ executionPolicy: "worker-required", maxRows: 1 },
	);
}

async function inboxInjectionText(
	narratorId: string,
	options: import("../narrator-injection").DeliverInjectionOptions,
): Promise<string> {
	const text = options.content.trim();
	if (options.role !== "user")
		return projectInjectionSenderText(text, options.source, options.body);
	let creator: { username: string } | null = null;
	if (options.createdBy) {
		try {
			const refs = getNarratorMessageRefsPort();
			creator = refs
				? await refs.creator(options.createdBy)
				: ((await readQueryFirst(
						db.query.users.findMany({
							limit: 1,
							where: eq(users.id, options.createdBy),
							columns: { username: true },
						}),
						{ executionPolicy: "worker-required", maxRows: 1 },
					)) ?? null);
		} catch (error) {
			logger.warn("Injection sender name unavailable", { narratorId, error: String(error) });
		}
	}
	return projectMessageSenderText(
		{
			id: options.messageId ?? "",
			narratorId,
			role: "user",
			createdBy: options.createdBy,
			creator,
			origin: "user",
			parentToolUseId: null,
			messageUuid: null,
			contentText: text,
			contentJson: [{ type: "system_injection", source: options.source, body: options.body }],
		},
		text,
	);
}

/** A lost post-commit WS frame must not discard the already materialized model projection. */
export async function deliverInboxInjection(
	narratorId: string,
	options: import("../narrator-injection").DeliverInjectionOptions,
	claim?: MailboxClaim,
): Promise<import("../narrator-injection").DeliverInjectionResult> {
	if (claim) {
		assertInboxClaimOwner(claim);
		// Avoid entering the persistence/retry logger for an already-revoked notice.
		// The post-error guards below still cover revocation after this read.
		if (isAwaitedTerminalConsumption(await readClaimCommittedState(claim)))
			return { messageId: null, turnText: "", started: false, interjected: false };
	}
	// The refs port — not an env probe — decides the branch. A claimed delivery on
	// PostgreSQL materializes through the queue's own section (message + ref + mailbox
	// flip in ONE transaction); the SQLite placement hook never crosses into it.
	if (claim && getNarratorMessageRefsPort()) {
		try {
			return await deliverClaimedInboxInjectionPg(narratorId, options, claim);
		} catch (error) {
			// Same rule as the SQLite half below: a lost post-commit frame must not discard
			// the already materialized projection.
			const committed = await readClaimCommittedState(claim);
			if (
				error instanceof Error &&
				error.message === "Stale mailbox claim" &&
				isAwaitedTerminalConsumption(committed)
			) {
				// Empty string is intentional: injection consumers use `turnText ?? content`.
				// Null would re-inject the revoked notice despite its absent history row.
				return { messageId: null, turnText: "", started: false, interjected: false };
			}
			if (committed?.state !== "materialized" || committed.currentMessageId !== options.messageId)
				throw error;
			logger.warn("Mailbox projection committed; notification delivery failed", {
				narratorId,
				error: String(error),
			});
			return {
				messageId: committed.currentMessageId,
				turnText:
					options.schedule === "onNextTurn" ? await inboxInjectionText(narratorId, options) : null,
				started: false,
				interjected: false,
			};
		}
	}
	const { deliverInjection } = await import("../narrator-injection");
	try {
		return await deliverInjection(narratorId, {
			...options,
			onPersist: claim
				? (tx, messageId, refId) => {
						assertInboxClaimOwner(claim);
						return options.onPersist?.(tx, messageId, refId);
					}
				: options.onPersist,
		});
	} catch (error) {
		const committed = claim ? await readClaimCommittedState(claim) : undefined;
		if (
			error instanceof Error &&
			error.message === "Stale mailbox claim" &&
			isAwaitedTerminalConsumption(committed)
		) {
			return { messageId: null, turnText: "", started: false, interjected: false };
		}
		if (committed?.state !== "materialized" || committed.currentMessageId !== options.messageId)
			throw error;
		logger.warn("Mailbox projection committed; notification delivery failed", {
			narratorId,
			error: String(error),
		});
		return {
			messageId: committed.currentMessageId,
			turnText:
				options.schedule === "onNextTurn" ? await inboxInjectionText(narratorId, options) : null,
			started: false,
			interjected: false,
		};
	}
}

/**
 * Capture the recipient ref identity + seq from INSIDE the queue's materialize section.
 * The seq feeds the post-commit broadcast; a missing ref throws, rolling the whole
 * section back rather than broadcasting a phantom row. The hook is read-only and
 * idempotent, so a whole-section replay (40001/40P01) is safe.
 */
function capturePlacedRef(): {
	hook: (
		tx: import("../narrator-persistence").PgPlacementTx,
		messageId: string,
		refId: string,
	) => Promise<void>;
	captured: { refId?: string; seq?: number };
} {
	const captured: { refId?: string; seq?: number } = {};
	return {
		captured,
		hook: async (tx, _messageId, refId) => {
			const rows = await tx.execute(sql`SELECT seq FROM narrator_message_refs WHERE id = ${refId}`);
			const seq = Number((rows[0] as { seq?: unknown } | undefined)?.seq);
			if (!Number.isSafeInteger(seq))
				throw new Error("Materialized recipient ref has no committed seq");
			captured.refId = refId;
			captured.seq = seq;
		},
	};
}

/**
 * The PostgreSQL half of {@link deliverInboxInjection}: ONE queue `materialize` section
 * persists the message + ref and flips the mailbox row atomically (the phase-3 seam,
 * `createPgPlacedMessageMaterializer`), then the same post-commit side effects the
 * SQLite path gets from `deliverInjection` run here (dual broadcast, interject/wake
 * scheduling). Side effects only ever run after the section has committed.
 *
 * `options.role` defaults to "sys" without re-reading an existing reserved row: on this
 * path the row can only pre-exist when a previous attempt already committed, and that
 * state is served by the committed-check fallback, which never re-persists.
 */
async function deliverClaimedInboxInjectionPg(
	narratorId: string,
	options: import("../narrator-injection").DeliverInjectionOptions,
	claim: MailboxClaim,
): Promise<import("../narrator-injection").DeliverInjectionResult> {
	// The SQLite path's `withNarratorWorkAdmission` wrapper resolves the admission root
	// through a persisted narrator read — a surface PostgreSQL has not migrated yet. The
	// revert gate itself is in-memory (and cannot be armed on PG this phase: every revert
	// write path fails closed), so the equivalent protection here is the in-memory check
	// plus the claim/section concurrency the queue already enforces. When the narrator
	// read track lands on PG, this branch should re-enter the full admission wrapper.
	const { isNarratorRevertAdmissionBlocked } = await import("../narrator-session-state");
	if (isNarratorRevertAdmissionBlocked(narratorId))
		throw new AppError(
			"Narrator history is reserved for a file revert",
			409,
			"NARRATOR_REVERT_IN_PROGRESS",
		);
	return (async () => {
		const content = options.content.trim();
		if (!content) return { messageId: null, turnText: null, started: false, interjected: false };
		if (options.onPersist)
			throw new Error(
				"PostgreSQL claimed injection cannot carry the SQLite onPersist hook; " +
					"the queue materialize section owns the transaction",
			);
		const reservedMessageId = options.messageId;
		if (!reservedMessageId)
			throw new Error("PostgreSQL claimed injection requires the reserved recipient identity");
		const queue = requireRuntimeQueuePort();
		const { buildSystemInjectionBlock } = await import("../narrator-injection");
		const { createPgPlacedMessageMaterializer } = await import("../narrator-persistence");
		const role = options.role ?? "sys";
		const schedule = options.schedule ?? "none";
		// Both persist entry points agree on this shape for a native injection block: the
		// block carries its own modelText, so no sibling text block is prepended and
		// contentText is the trimmed model-facing projection.
		const blocks = [
			buildSystemInjectionBlock(options.source, options.body, content),
			...(options.extraBlocks ?? []),
		];
		const message: import("../narrator-refs/port").RefMessageInput = {
			id: reservedMessageId,
			narratorId,
			parentToolUseId: options.subagent?.parentToolUseId ?? null,
			role,
			contentJson: blocks,
			contentText: content,
			commandText: null,
			createdBy: options.createdBy ?? null,
			origin: role === "user" ? "user" : "system",
			originLabel: options.originSource
				? formatOriginLabel(options.originSource, options.originDetail)
				: null,
			createdAt: new Date().toISOString(),
		};
		const placed = capturePlacedRef();
		await queue.mailbox.materialize(
			claim,
			createPgPlacedMessageMaterializer(message, { onPersist: placed.hook }),
		);
		if (placed.captured.refId === undefined || placed.captured.seq === undefined)
			throw new Error("Mailbox materialize committed without a recipient ref");
		const { dualBroadcastToNarrator } = await import("../../websocket/narrator-dual-broadcast");
		dualBroadcastToNarrator(
			{
				narratorId,
				broadcastTargetId: options.subagent?.parentNarratorId ?? narratorId,
				parentToolUseId: options.subagent?.parentToolUseId,
			},
			{
				type: "message",
				narratorId,
				message: {
					id: reservedMessageId,
					narratorId,
					role,
					contentJson: blocks,
					contentText: content,
					createdAt: message.createdAt,
					seq: placed.captured.seq,
					parentToolUseId: options.subagent?.parentToolUseId ?? null,
					children: [],
				},
			},
		);
		const result = {
			messageId: reservedMessageId,
			turnText: schedule === "onNextTurn" ? await inboxInjectionText(narratorId, options) : null,
			started: false,
			interjected: false,
		};
		// The session module is only reachable for schedules that dispatch through it;
		// importing it for a plain persisted row would drag the whole session graph in.
		if (schedule === "interject" || schedule === "wakeIfIdle") {
			const session = await import("../narrator-session");
			if (schedule === "interject") {
				try {
					result.interjected = session.requestBufferedMessageSoftStop(narratorId);
				} catch (error) {
					logger.warn("Injection delivered but requesting a soft stop failed", {
						narratorId,
						error: String(error),
					});
				}
			} else {
				try {
					result.started = (
						await (options.executionPrincipal
							? session.startInjectionContinuationIfPossible(
									narratorId,
									options.locale,
									undefined,
									options.executionPrincipal,
								)
							: session.startInjectionContinuationIfPossible(narratorId, options.locale))
					).started;
				} catch (error) {
					logger.warn("Injection delivered but waking the narrator failed", {
						narratorId,
						error: String(error),
					});
				}
			}
		}
		return result;
	})();
}

/** The committed result of a PostgreSQL user_input materialize, for broadcast/display. */
export interface MaterializedInboxUserMessage {
	composerDocument: import("@shared/composer-document").ComposerDocument | null;
	id: string;
	narratorId: string;
	parentToolUseId: string | null;
	role: "user";
	// content blocks are dynamic JSON
	contentJson: any[];
	contentText: string;
	commandText: string | null;
	createdBy: string | null;
	origin: string;
	originLabel: string | null;
	createdAt: string;
	seq: number;
	creator: {
		id: string;
		username: string;
		avatarColor: string | null;
		avatarImageId: string | null;
	} | null;
	/** The materialized mailbox receipt row (post-flip). */
	mailbox: RuntimeMailboxRow;
}

/**
 * The PostgreSQL counterpart of `persistUserMessage(..., { mailboxClaim })`: the claimed
 * user_input row, its message + ref and the mailbox flip commit in ONE queue section
 * (`createPgPlacedMessageMaterializer`, the phase-3 seam). Fail-closed on SQLite — the
 * callers keep the synchronous `persistPlacement` path there — and when the queue port
 * is unbound. Creator enrichment is post-commit display data, mirroring
 * `persistUserMessage`: a lookup failure can never turn the committed input into a
 * failed write, and agent-authored reserved deliveries (origin "assistant") stay
 * unattributed.
 */
export async function materializeClaimedInboxUserMessage(input: {
	recoveryGuard?: MessagePlacementOptions["recoveryGuard"];
	claim: MailboxClaim;
	/** The claim row's reserved recipient identity; re-read by claim id when omitted. */
	reservedMessageId?: string | null;
	narratorId: string;
	/** contentText — the effective model-facing text. */
	text: string;
	/** contentJson — the reader-facing blocks exactly as persisted. */
	// content blocks are dynamic JSON
	contentBlocks: any[];
	commandText?: string | null;
	createdBy?: string | null;
	origin?: import("@shared/message-origin").MessageOriginOptions;
	parentToolUseId?: string | null;
	composerDocument?: import("@shared/composer-document").ComposerDocument;
}): Promise<MaterializedInboxUserMessage> {
	const refsPort = getNarratorMessageRefsPort();
	if (!refsPort)
		throw new Error(
			"materializeClaimedInboxUserMessage is the PostgreSQL placement path; " +
				"SQLite keeps persistUserMessage's synchronous persistPlacement transaction",
		);
	const composerDocument = validatePersistedComposerDocument(
		input.composerDocument,
		input.contentBlocks,
	);
	assertInboxClaimOwner(input.claim);
	const queue = requireRuntimeQueuePort();
	const { createPgPlacedMessageMaterializer } = await import("../narrator-persistence");
	const reservedMessageId =
		input.reservedMessageId ??
		(await queue.mailbox.getStateById(input.claim.id, input.claim.narratorId))?.recipientMessageId;
	if (!reservedMessageId) throw new Error("Mailbox claim has no reserved recipient identity");
	const createdAt = new Date().toISOString();
	const message: import("../narrator-refs/port").RefMessageInput = {
		id: reservedMessageId,
		narratorId: input.narratorId,
		parentToolUseId: input.parentToolUseId ?? null,
		role: "user",
		contentJson: input.contentBlocks,
		contentText: input.text,
		composerDocument: composerDocument ?? null,
		commandText: input.commandText ?? null,
		createdBy: input.createdBy ?? null,
		origin: input.origin?.origin ?? "user",
		originLabel: input.origin?.originLabel ?? null,
		createdAt,
	};
	const placed = capturePlacedRef();
	const row = await queue.mailbox.materialize(
		input.claim,
		createPgPlacedMessageMaterializer(message, {
			onPersist: placed.hook,
			recoveryGuard: input.recoveryGuard,
		}),
	);
	if (placed.captured.refId === undefined || placed.captured.seq === undefined)
		throw new Error("Mailbox materialize committed without a recipient ref");
	let creator: MaterializedInboxUserMessage["creator"] = null;
	if (input.createdBy && input.origin?.origin !== "assistant")
		creator = await refsPort.creator(input.createdBy).catch((error) => {
			logger.warn("Committed user message creator lookup failed", {
				narratorId: input.narratorId,
				messageId: reservedMessageId,
				error: String(error),
			});
			return null;
		});
	return {
		id: reservedMessageId,
		narratorId: input.narratorId,
		parentToolUseId: input.parentToolUseId ?? null,
		role: "user",
		contentJson: input.contentBlocks,
		contentText: input.text,
		composerDocument: composerDocument ?? null,
		commandText: input.commandText ?? null,
		createdBy: input.createdBy ?? null,
		origin: input.origin?.origin ?? "user",
		originLabel: input.origin?.originLabel ?? null,
		createdAt,
		seq: placed.captured.seq,
		creator,
		mailbox: row,
	};
}

export interface ClaimedUserInputMessage {
	hasComposerDocument?: boolean;
	id: string;
	narratorId: string;
	parentToolUseId: string | null;
	role: "user";
	// content blocks are dynamic JSON
	contentJson: any[];
	contentText: string;
	commandText: string | null;
	createdBy: string | null;
	origin: string;
	originLabel: string | null;
	createdAt: string;
	seq: number;
	creator: MaterializedInboxUserMessage["creator"];
	mailbox?: RuntimeMailboxRow;
}

/**
 * Persist one already-claimed user_input row through the bound backend.
 * PostgreSQL uses the queue-owned materialize transaction; SQLite keeps the
 * synchronous narrator persistence placement transaction. Callers must not
 * branch into either dialect or pass transaction handles themselves.
 */
export async function persistClaimedUserInput(input: {
	recoveryGuard?: MessagePlacementOptions["recoveryGuard"];
	claim: MailboxClaim;
	reservedMessageId?: string | null;
	narratorId: string;
	text: string;
	// content blocks are dynamic JSON
	contentBlocks: any[];
	commandText?: string | null;
	createdBy?: string | null;
	origin?: MessageOriginOptions;
	parentToolUseId?: string | null;
	composerDocument?: import("@shared/composer-document").ComposerDocument;
}): Promise<ClaimedUserInputMessage> {
	// The claim carries the admitted source even after a restart or a later show.
	// Never infer it from current publication state, body text, or a caller label.
	if (input.claim.canvasOrigin) {
		input = {
			...input,
			origin: { origin: "user", originLabel: formatCanvasOriginLabel(input.claim.canvasOrigin) },
		};
	}
	const toClaimedUserInputMessage = (message: {
		id: string;
		narratorId: string;
		parentToolUseId: string | null;
		role: string;
		composerDocument?: import("@shared/composer-document").ComposerDocument | null;
		contentJson: unknown;
		contentText: string | null;
		commandText: string | null;
		createdBy: string | null;
		origin: string | null;
		originLabel: string | null;
		createdAt: string;
		seq: number;
		creator: MaterializedInboxUserMessage["creator"];
		mailbox?: RuntimeMailboxRow;
	}): ClaimedUserInputMessage => ({
		id: message.id,
		narratorId: message.narratorId,
		parentToolUseId: message.parentToolUseId,
		role: "user",
		contentJson: Array.isArray(message.contentJson) ? message.contentJson : [],
		contentText: message.contentText ?? input.text,
		...(message.composerDocument ? { hasComposerDocument: true } : {}),
		commandText: message.commandText,
		createdBy: message.createdBy,
		origin: message.origin ?? input.origin?.origin ?? "user",
		originLabel: message.originLabel,
		createdAt: message.createdAt,
		seq: message.seq,
		creator: message.creator,
		...(message.mailbox ? { mailbox: message.mailbox } : {}),
	});
	if (getRuntimeQueuePort()) {
		const materialized = await materializeClaimedInboxUserMessage(input);
		syncActiveReplyContext(input.narratorId, await ensureReplyContext(input.narratorId));
		return toClaimedUserInputMessage(materialized);
	}
	const { narratorService } = await import("../narrator-service");
	const persisted = await narratorService.persistUserMessage(
		input.narratorId,
		input.text,
		input.contentBlocks,
		input.commandText,
		input.createdBy,
		input.origin,
		{
			mailboxClaim: input.claim,
			recoveryGuard: input.recoveryGuard,
			composerDocument: input.composerDocument,
			...(input.parentToolUseId === undefined ? {} : { parentToolUseId: input.parentToolUseId }),
		},
	);
	syncActiveReplyContext(input.narratorId, await ensureReplyContext(input.narratorId));
	return toClaimedUserInputMessage(persisted);
}

const startupRecovery = hotSafe("narrafork.runtime-inbox-startup-recovery", () => ({
	done: false,
	running: undefined as Promise<number> | undefined,
}));
/** Called only after the instance lock, before generic/planned recovery can mount execution owners. */
export function recoverInboxClaimsOnColdStartup(): Promise<number> {
	if (startupRecovery.done) return Promise.resolve(0);
	if (startupRecovery.running) return startupRecovery.running;
	const run = (async () => {
		let afterId: string | undefined;
		let recovered = 0;
		do {
			const port = getRuntimeQueuePort();
			const page = port
				? await port.mailbox.recoverForeignProcessClaims(inboxProcessId, {
						afterId,
						limit: 100,
						legacyOwnerTerminated: (claim) => !getExecutionOwner(claim.narratorId),
					})
				: runtimeInbox.recoverForeignProcessClaims(inboxProcessId, {
						afterId,
						limit: 100,
						legacyOwnerTerminated: (claim) => !getExecutionOwner(claim.narratorId),
					});
			recovered += page.recovered;
			afterId = page.nextAfterId;
			if (afterId) await new Promise<void>((resolve) => setImmediate(resolve));
		} while (afterId);
		startupRecovery.done = true;
		if (recovered) logger.info("Recovered foreign-process mailbox claims", { recovered });
		return recovered;
	})().finally(() => {
		if (startupRecovery.running === run) startupRecovery.running = undefined;
	});
	startupRecovery.running = run;
	return run;
}

/**
 * Re-probe recipients that hold a queued actionable task notice after a cold start.
 *
 * A publication transfer commits the notice into the mailbox first and wakes the
 * recipient afterwards as a best-effort side effect. A crash between the two left a
 * durable notice that nothing would ever wake: the claim recovery above only covers
 * `claimed` rows. Each recipient goes through the ordinary `wakeInboxIfEligible`
 * admission, so stopped, archived, busy or owned sessions are left alone exactly as
 * for a live wake. Reads are id-paged and return recipient ids only.
 */
export async function wakeQueuedTaskNoticeRecipientsOnStartup(
	options: { pageSize?: number; wake?: (narratorId: string) => Promise<boolean> } = {},
): Promise<number> {
	const pageSize = options.pageSize ?? 100;
	const wake = options.wake ?? ((narratorId: string) => wakeInboxIfEligible(narratorId));
	const seen = new Set<string>();
	let afterId: string | undefined;
	let woken = 0;
	do {
		const port = getRuntimeQueuePort();
		let recipientIds: string[];
		if (port) {
			const page = await port.mailbox.listQueuedTaskNoticeRecipients({ afterId, limit: pageSize });
			recipientIds = page.recipientIds;
			afterId = page.nextAfterId;
		} else {
			const rows = await readQuery(
				db
					.select({ id: mailbox.id, narratorId: mailbox.narratorId })
					.from(mailbox)
					.where(
						and(
							eq(mailbox.state, "queued"),
							eq(mailbox.kind, "task_notice"),
							afterId ? gt(mailbox.id, afterId) : undefined,
							sql`json_extract(${mailbox.metadataJson}, '$.eventKind') NOT IN ('started', 'cancelled')`,
							sql`COALESCE(json_extract(${mailbox.metadataJson}, '$.passive'), 0) = 0`,
						),
					)
					.orderBy(asc(mailbox.id))
					.limit(pageSize + 1),
				{ executionPolicy: "worker-required", maxRows: pageSize + 1 },
			);
			const page = rows.slice(0, pageSize);
			recipientIds = page.map((row) => row.narratorId);
			afterId = rows.length > pageSize ? page.at(-1)?.id : undefined;
		}
		for (const narratorId of recipientIds) {
			if (wakeControl.stopped) return woken;
			if (seen.has(narratorId)) continue;
			seen.add(narratorId);
			try {
				if (await wake(narratorId)) woken++;
			} catch (error) {
				logger.warn("Startup task-notice wake deferred", { narratorId, error: String(error) });
			}
		}
		if (afterId) await new Promise<void>((resolve) => setImmediate(resolve));
	} while (afterId && !wakeControl.stopped);
	if (woken) logger.info("Woke recipients with queued task notices after startup", { woken });
	return woken;
}

const pendingWakes = hotSafe(
	"narrafork.runtime-inbox-wakes",
	() => new Map<string, Promise<boolean>>(),
);

export type ResumableStopReason = AgentInboxBlockedReason;

/** Whether a session's last turn ended in a way agent traffic alone may not restart. */
export function blockingStopReason(
	lastStopReason: string | null | undefined,
): ResumableStopReason | null {
	return lastStopReason === "error" || lastStopReason === "user_interrupt" ? lastStopReason : null;
}

export interface InboxWakeOptions {
	/** A later explicit Stop can cancel a deferred Send before continuation admission. */
	signal?: AbortSignal;
	/**
	 * A fresh Send to a stopped subagent or an explicit user resume may override these
	 * stop reasons. Replaying a receipt, noticing pending work or probing at startup
	 * must not mint another wake intent.
	 */
	resumeStopped?: readonly ResumableStopReason[];
}

const deferredSendWakes = hotSafe(
	"narrafork.deferred-send-wakes",
	() => new Map<string, AbortController>(),
);

export function cancelDeferredSendWake(narratorId: string): void {
	deferredSendWakes.get(narratorId)?.abort();
	deferredSendWakes.delete(narratorId);
}

export function releaseDeferredSendWake(narratorId: string, signal?: AbortSignal): void {
	if (signal && deferredSendWakes.get(narratorId)?.signal === signal)
		deferredSendWakes.delete(narratorId);
}

export function wakeInboxAfterInterruptedRun(
	narratorId: string,
	terminal: Promise<unknown>,
	locale: Locale,
	options: InboxWakeOptions,
): void {
	cancelDeferredSendWake(narratorId);
	const controller = new AbortController();
	deferredSendWakes.set(narratorId, controller);
	void terminal
		.then(
			async () => {
				if (controller.signal.aborted) return;
				const started = await wakeInboxIfEligible(narratorId, locale, {
					...options,
					signal: controller.signal,
				});
				// A started continuation owns the signal until its loop ends.
				if (!started) releaseDeferredSendWake(narratorId, controller.signal);
			},
			() => releaseDeferredSendWake(narratorId, controller.signal),
		)
		.catch((error) => {
			releaseDeferredSendWake(narratorId, controller.signal);
			logger.warn("Interrupted Send wake deferred", { narratorId, error: String(error) });
		});
}

const wakeControl = hotSafe("narrafork.runtime-inbox-wake-control", () => ({
	stopped: false,
	generation: new Map<string, number>(),
}));

/** Stop admission and re-probes; an already-started continuation keeps its own lifecycle. */
export function stopInboxWakes(): void {
	wakeControl.stopped = true;
}

export function wakeInboxIfEligible(
	narratorId: string,
	locale?: Locale,
	options: InboxWakeOptions = {},
): Promise<boolean> {
	if (wakeControl.stopped || options.signal?.aborted) return Promise.resolve(false);
	const pending = pendingWakes.get(narratorId);
	if (wakeControl.stopped) return pending ?? Promise.resolve(false);
	wakeControl.generation.set(narratorId, (wakeControl.generation.get(narratorId) ?? 0) + 1);
	if (pending) {
		if (!options.resumeStopped?.length) return pending;
		// Retry explicit resume after a coalesced ordinary wake has settled its stop guard.
		return trackCommunicationWork(
			pending.then((started) => started || wakeInboxIfEligible(narratorId, locale, options)),
		);
	}
	const deadlineAt = Date.now() + 30_000;
	const signal = AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()));
	const canProbe = () =>
		!wakeControl.stopped && !signal.aborted && !options.signal?.aborted && Date.now() < deadlineAt;
	const readOptions = (): InboxReadOptions => ({
		signal,
		timeoutMs: Math.max(1, deadlineAt - Date.now()),
	});
	const release = (): void => {
		if (pendingWakes.get(narratorId) !== wake) return;
		pendingWakes.delete(narratorId);
		wakeControl.generation.delete(narratorId);
	};
	const attempt = async (): Promise<boolean> => {
		if (!canProbe()) return false;
		await flushInboxPublicationBarrier(narratorId);
		if (!canProbe()) return false;
		if (isBufferConsumptionHeld(narratorId) && !(await peekInbox(narratorId, readOptions())))
			return false;
		if (getExecutionOwner(narratorId)) return false;
		const { isNarratorRuntimeBusy, compactLocks, isNarratorRevertAdmissionBlocked } =
			await import("../narrator-session-state");
		if (!canProbe()) return false;
		if (
			isNarratorRuntimeBusy(narratorId) ||
			compactLocks.has(narratorId) ||
			isNarratorRevertAdmissionBlocked(narratorId)
		)
			return false;
		// Named backend reads on PostgreSQL; SQLite keeps its own store. The task-notice
		// probe is dialect-specific by construction (json_extract vs jsonb extraction) and
		// lives behind `hasActionableTaskNotice` on the PG side — never a shared fallback.
		const port = getRuntimeQueuePort();
		const row = port
			? await port.mailbox.readRecipientRoute(narratorId)
			: await readQueryFirst(
					db
						.select({
							variant: narrators.variant,
							status: narrators.status,
							lastStopReason: narrators.lastStopReason,
						})
						.from(narrators)
						.where(eq(narrators.id, narratorId))
						.limit(1),
					{ ...readOptions(), executionPolicy: "worker-required", maxRows: 1 },
				);
		if (!canProbe() || !row || row.status === "archived") return false;
		const pendingHead = await peekInbox(narratorId, readOptions());
		if (!canProbe()) return false;
		const hasExplicitUserInput = await hasInboxKind(narratorId, ["user_input"], readOptions());
		if (!canProbe()) return false;
		const stopped =
			"lastStopReason" in row ? blockingStopReason(row.lastStopReason as string | null) : null;
		if (!hasExplicitUserInput && stopped && !options.resumeStopped?.includes(stopped)) return false;
		const answer = !hasExplicitUserInput
			? await findQuestionAnswerWake(narratorId, pendingHead, readOptions())
			: undefined;
		if (!canProbe()) return false;
		if (answer) {
			if (!answer.executionPrincipal || !answer.messageId) return false;
			const { startInjectionContinuationIfPossible } = await import("../narrator-session");
			if (!canProbe()) return false;
			const { started } = await startInjectionContinuationIfPossible(
				narratorId,
				locale,
				false,
				answer.executionPrincipal,
				answer.messageId,
			);
			if (started) return true;
		}
		if (!(await hasWakeEligibleInboxWork(narratorId, readOptions())) || !canProbe()) return false;
		const { startParentInboundContinuationIfPossible, resumeBufferedMessagesIfIdle } =
			await import("../narrator-session");
		if (!canProbe()) return false;
		const first = await peekInbox(narratorId, readOptions());
		if (!canProbe()) return false;
		// A user behind a bounded batch of notices is still explicit work.
		// The user consumer drains those preceding notices without skipping them;
		// delegated reports alone use the notification continuation, also in plan mode.
		const hasUserInput =
			first?.kind === "user_input" ||
			(await hasInboxKind(narratorId, ["user_input"], readOptions()));
		if (!canProbe()) return false;
		if (hasUserInput) return (await resumeBufferedMessagesIfIdle(narratorId, locale)).resumed;
		return (await startParentInboundContinuationIfPossible(narratorId, locale, false, options))
			.started;
	};
	const wake: Promise<boolean> = Promise.resolve()
		.then(async () => {
			while (canProbe()) {
				const observed = wakeControl.generation.get(narratorId);
				let started = false;
				try {
					started = await attempt();
				} catch (error) {
					logger.warn("Mailbox wake deferred", { narratorId, error: String(error) });
				}
				if (started || !canProbe() || wakeControl.generation.get(narratorId) === observed) {
					// Release in this same synchronous decision: a later request must not join
					// a settled empty probe while its Promise finalizer is still queued.
					release();
					return started;
				}
			}
			release();
			return false;
		})
		.finally(release);
	pendingWakes.set(narratorId, trackCommunicationWork(wake));
	return wake;
}

setRuntimePublicationWake(async (narratorId) => {
	await wakeInboxIfEligible(narratorId);
});
