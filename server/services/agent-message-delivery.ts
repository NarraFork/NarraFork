import { readQuery, readQueryFirst } from "@server/db/worker-read";
import { modelTextFromContentBlocks } from "@shared/native-injection";
import type { SideCarBody } from "@shared/sidecar-body";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db as historyReceiptDb } from "../db";
import {
	narratorBufferedMessages,
	narratorMessageRefs,
	narrators,
	narratorToolCalls,
} from "../db/schema";
import { modelInputContainsText } from "../lib/agent/question-model-input";
import type { ToolCallBinding } from "../lib/agent/types";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import type { AgentMessageSender } from "./agent-message-origin";
import { markCommunicationWorkFailed, trackCommunicationWork } from "./agent-runtime/async-work";
import { createMailboxStore } from "./agent-runtime/mailbox";
import type { MailboxClaim, RuntimeStoreDb } from "./agent-runtime/mailbox-types";
import { RuntimeReadConflictError } from "./agent-runtime/read-conflict";
import type { RuntimeReadOptions } from "./agent-runtime/read-options";
import { getRuntimeQueuePort } from "./agent-runtime/runtime-queue-port";
import { bumpMessageVersionsSync } from "./narrator-runtime-counters";

/** An exact delivery, never inferred from model text or a text hash. */
export interface AgentMessageDelivery {
	recipientNarratorId: string;
	recipientMessageId: string;
	deliveryId?: string;
	recipientRefId?: string;
	revision?: number;
	mailboxClaim?: MailboxClaim;
	sender: AgentMessageSender;
	fromToolUseId: string;
	senderToolCallBinding?: ToolCallBinding;
	/** Reader-facing display intent only, never privacy or delivery/receipt authority. */
	showToUser?: boolean;
	/** Reader-facing body, before sender prefixes and reply-request instructions. */
	text: string;
}

export function createAgentMessageDelivery(
	recipientNarratorId: string,
	sender: AgentMessageSender,
	fromToolUseId: string,
	text: string,
	senderToolCallBinding?: ToolCallBinding,
	showToUser?: boolean,
): AgentMessageDelivery {
	return {
		recipientNarratorId,
		recipientMessageId: generateId(),
		sender: { ...sender },
		fromToolUseId,
		text,
		...(typeof showToUser === "boolean" ? { showToUser } : {}),
		...(senderToolCallBinding ? { senderToolCallBinding: { ...senderToolCallBinding } } : {}),
	};
}

/** Only the exact recipient ref may be acknowledged; neither the sender row nor a fork. */
export type AgentMessageConsumption = Pick<
	AgentMessageDelivery,
	| "recipientNarratorId"
	| "recipientMessageId"
	| "fromToolUseId"
	| "senderToolCallBinding"
	| "deliveryId"
	| "recipientRefId"
	| "revision"
> & {
	senderNarratorId: string;
	mailboxOnly?: boolean;
	currentRevisionOnly?: boolean;
	questionAnswer?: true;
};

export interface MailboxDeliveryConsumption {
	deliveryId: string;
	recipientNarratorId: string;
	recipientMessageId?: string;
	recipientRefId?: string;
	revision: number;
}

/** Shared adoption bookkeeping for user_input/task_notice, never a model-input queue. */
export function markMailboxDeliveryConsumed(
	delivery: MailboxDeliveryConsumption,
	consumedAt = new Date(),
): Promise<void> {
	return markAgentMessageConsumed(
		{
			...delivery,
			recipientMessageId: delivery.recipientMessageId ?? "",
			senderNarratorId: "",
			fromToolUseId: "",
			mailboxOnly: true,
		},
		consumedAt,
	);
}
export function consumeMailboxDelivery(delivery: MailboxDeliveryConsumption): Promise<void> {
	return markMailboxDeliveryConsumed(delivery);
}

/** Only the precise question-input boundary may confirm this kind of receipt. */
export function consumeQuestionMailboxDelivery(
	delivery: MailboxDeliveryConsumption & { recipientMessageId: string },
): Promise<void> {
	return markAgentMessageConsumed({
		...delivery,
		senderNarratorId: "",
		fromToolUseId: "",
		mailboxOnly: true,
		questionAnswer: true,
	});
}

const MAX_CONSUMED_CACHE_ENTRIES = 4096;
const MAX_PENDING_CONSUMPTIONS = 4096;
const CONSUMPTION_WRITE_BATCH_SIZE = 16;
const consumedCache = new Set<string>();
const pendingConsumptions = new Map<string, Promise<void>>();
const consumptionQueue: Array<{
	key: string;
	delivery: AgentMessageConsumption;
	consumedAt: Date;
	resolve: () => void;
	reject: (error: unknown) => void;
}> = [];
let drainingConsumptions = false;
let lastQueueOverflowWarningAt = 0;

/**
 * Best effort bookkeeping AFTER adoption into model input. The bounded queue deduplicates
 * concurrent/rebuilt inputs and yields every small write batch. It never queues model input.
 * Failed/missing rows are not cached, so a later history adoption can repair their receipt.
 */
export function markAgentMessageConsumed(
	delivery: AgentMessageConsumption,
	consumedAt = new Date(),
): Promise<void> {
	const key = JSON.stringify([
		delivery.recipientNarratorId,
		delivery.deliveryId ?? delivery.recipientMessageId,
		delivery.revision ?? null,
		delivery.currentRevisionOnly ? "current" : "original",
		delivery.questionAnswer === true,
	]);
	if (consumedCache.has(key)) {
		consumedCache.delete(key);
		consumedCache.add(key);
		return Promise.resolve();
	}
	const pending = pendingConsumptions.get(key);
	if (pending) return pending;
	if (pendingConsumptions.size >= MAX_PENDING_CONSUMPTIONS) {
		if (Date.now() - lastQueueOverflowWarningAt > 60_000) {
			lastQueueOverflowWarningAt = Date.now();
			logger.warn("Agent consumption receipt queue is full; input will not be redelivered", {
				limit: MAX_PENDING_CONSUMPTIONS,
			});
		}
		return Promise.resolve();
	}
	let resolve!: () => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<void>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	pendingConsumptions.set(key, promise);
	consumptionQueue.push({
		key,
		// Retain coordinates only, never the potentially large model/display text.
		delivery: {
			recipientNarratorId: delivery.recipientNarratorId,
			recipientMessageId: delivery.recipientMessageId,
			...(delivery.deliveryId ? { deliveryId: delivery.deliveryId } : {}),
			...(delivery.mailboxOnly ? { mailboxOnly: true } : {}),
			...(delivery.questionAnswer ? { questionAnswer: true } : {}),
			...(delivery.currentRevisionOnly ? { currentRevisionOnly: true } : {}),
			...(delivery.recipientRefId ? { recipientRefId: delivery.recipientRefId } : {}),
			...(delivery.revision != null ? { revision: delivery.revision } : {}),
			senderNarratorId: delivery.senderNarratorId,
			fromToolUseId: delivery.fromToolUseId,
			...(delivery.senderToolCallBinding
				? { senderToolCallBinding: { ...delivery.senderToolCallBinding } }
				: {}),
		},
		consumedAt: new Date(consumedAt),
		resolve,
		reject,
	});
	void trackCommunicationWork(drainConsumptionWrites());
	return promise;
}

async function drainConsumptionWrites(): Promise<void> {
	if (drainingConsumptions) return;
	drainingConsumptions = true;
	try {
		while (consumptionQueue.length) {
			const batch = consumptionQueue.splice(0, CONSUMPTION_WRITE_BATCH_SIZE);
			const startedAt = Date.now();
			for (const entry of batch) {
				try {
					if (await persistAgentMessageConsumption(entry.delivery, entry.consumedAt)) {
						consumedCache.add(entry.key);
						if (consumedCache.size > MAX_CONSUMED_CACHE_ENTRIES) {
							const oldest = consumedCache.values().next().value;
							if (oldest) consumedCache.delete(oldest);
						}
					}
				} catch (error) {
					markCommunicationWorkFailed();
					logger.warn("Agent consumption bookkeeping failed", { error: String(error) });
					if (error instanceof RuntimeReadConflictError) entry.reject(error);
				} finally {
					pendingConsumptions.delete(entry.key);
					entry.resolve();
				}
			}
			if (Date.now() - startedAt > 1000) {
				logger.warn("Slow agent consumption receipt batch", {
					count: batch.length,
					durationMs: Date.now() - startedAt,
				});
			}
			if (consumptionQueue.length) await new Promise((resolve) => setTimeout(resolve, 0));
		}
	} finally {
		drainingConsumptions = false;
	}
}

/** Indexed CAS plus reconnect invalidation; retries are receipts only, never delivery. */
async function persistAgentMessageConsumption(
	delivery: AgentMessageConsumption,
	consumedAt: Date,
): Promise<boolean> {
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const queuePort = getRuntimeQueuePort();
			if (queuePort) return await persistConsumptionPostgres(queuePort, delivery, consumedAt);
			const { db } = await import("../db");
			const candidateRef = await readQueryFirst(
				db
					.select({ id: narratorMessageRefs.id })
					.from(narratorMessageRefs)
					.where(
						and(
							eq(narratorMessageRefs.narratorId, delivery.recipientNarratorId),
							delivery.recipientRefId
								? eq(narratorMessageRefs.id, delivery.recipientRefId)
								: eq(narratorMessageRefs.messageId, delivery.recipientMessageId),
						),
					)
					.limit(1),
				{ executionPolicy: "worker-required", maxRows: 1 },
			);
			if (!candidateRef && !delivery.deliveryId) return false;
			const stableQuery = (tx: RuntimeStoreDb) =>
				tx
					.select({
						deliveryId: narratorBufferedMessages.deliveryId,
						kind: narratorBufferedMessages.kind,
						sourceKey: narratorBufferedMessages.sourceKey,
						narratorId: narratorBufferedMessages.narratorId,
						refId: narratorBufferedMessages.recipientRefId,
						originalMessageId: narratorBufferedMessages.recipientMessageId,
						messageId: narratorBufferedMessages.currentMessageId,
						revision: narratorBufferedMessages.contentRevision,
						currentRevision: narratorBufferedMessages.currentRevision,
						disposition: narratorBufferedMessages.receiptDisposition,
						state: narratorBufferedMessages.state,
						sourceNarratorId: narratorBufferedMessages.sourceNarratorId,
						sourceToolCallId: narratorBufferedMessages.sourceToolCallId,
						sourceAttempt: narratorBufferedMessages.sourceAttempt,
					})
					.from(narratorBufferedMessages)
					.where(
						delivery.deliveryId
							? eq(narratorBufferedMessages.deliveryId, delivery.deliveryId)
							: and(
									eq(narratorBufferedMessages.narratorId, delivery.recipientNarratorId),
									eq(narratorBufferedMessages.recipientRefId, candidateRef?.id ?? ""),
								),
					)
					.limit(1);
			const stable =
				delivery.deliveryId || candidateRef
					? await readQueryFirst(stableQuery(db), {
							executionPolicy: "worker-required",
							maxRows: 1,
						})
					: undefined;
			if (delivery.deliveryId && !stable) return false;
			const isQuestionAnswer =
				stable?.kind === "task_notice" &&
				stable.sourceKey === `question-answer:${stable.originalMessageId}`;
			if (isQuestionAnswer !== (delivery.questionAnswer === true)) return false;
			const writeObservedMailbox = (write: (tx: RuntimeStoreDb) => boolean) =>
				db.transaction((tx) => {
					const current = stableQuery(tx).get();
					if (JSON.stringify(current ?? null) !== JSON.stringify(stable ?? null))
						throw new RuntimeReadConflictError();
					return write(tx);
				});
			if (delivery.currentRevisionOnly) {
				if (
					!stable?.deliveryId ||
					!stable.refId ||
					stable.narratorId !== delivery.recipientNarratorId ||
					stable.refId !== delivery.recipientRefId ||
					stable.currentRevision !== delivery.revision ||
					stable.disposition === "recipient_deleted"
				)
					return false;
				const { deliveryId, refId, currentRevision } = stable;
				return writeObservedMailbox(() =>
					createMailboxStore(db).ackCurrentAdopted(
						deliveryId,
						delivery.recipientNarratorId,
						refId,
						currentRevision,
						consumedAt.toISOString(),
					),
				);
			}
			if (
				stable &&
				(stable.narratorId !== delivery.recipientNarratorId ||
					stable.disposition !== "active" ||
					!stable.refId ||
					!stable.messageId ||
					(delivery.revision != null && stable.revision !== delivery.revision) ||
					(delivery.recipientRefId != null && stable.refId !== delivery.recipientRefId) ||
					(!delivery.mailboxOnly &&
						stable.sourceNarratorId != null &&
						stable.sourceNarratorId !== delivery.senderNarratorId) ||
					(delivery.senderToolCallBinding != null &&
						(stable.sourceToolCallId !== delivery.senderToolCallBinding.toolCallId ||
							stable.sourceAttempt !== delivery.senderToolCallBinding.attempt)))
			)
				return false;
			const exactRef = and(
				eq(narratorMessageRefs.narratorId, delivery.recipientNarratorId),
				stable?.refId
					? eq(narratorMessageRefs.id, stable.refId)
					: eq(narratorMessageRefs.messageId, delivery.recipientMessageId),
			);
			const readReceipt = () =>
				readQueryFirst(
					db
						.select({ consumedAt: narratorMessageRefs.injectionConsumedAt })
						.from(narratorMessageRefs)
						.where(exactRef)
						.limit(1),
					{ executionPolicy: "worker-required", maxRows: 1 },
				);
			const existing = await readReceipt();
			if (!existing) return false;
			if (existing.consumedAt != null) {
				// Upgrade pre-mailbox acknowledgement without changing its timestamp or re-invalidating pages.
				if (stable?.deliveryId && stable.refId) {
					const { deliveryId, refId, revision } = stable;
					const at = existing.consumedAt.toISOString();
					return writeObservedMailbox(() =>
						createMailboxStore(db).ackAdopted(
							deliveryId,
							delivery.recipientNarratorId,
							refId,
							revision,
							at,
						),
					);
				}
				return true;
			}
			if (delivery.mailboxOnly && stable?.kind !== "agent_message") {
				if (!stable?.deliveryId || !stable.refId) return false;
				const { deliveryId, refId, revision } = stable;
				return writeObservedMailbox(() =>
					createMailboxStore(db).ackAdopted(
						deliveryId,
						delivery.recipientNarratorId,
						refId,
						revision,
						consumedAt.toISOString(),
					),
				);
			}
			const senderId = stable?.sourceNarratorId ?? delivery.senderNarratorId;
			const senderBinding =
				delivery.senderToolCallBinding ??
				(stable?.sourceToolCallId && stable.sourceAttempt
					? { toolCallId: stable.sourceToolCallId, attempt: stable.sourceAttempt }
					: undefined);
			const observedSender = senderBinding
				? await readQueryFirst(
						db
							.select({ toolUseId: narratorToolCalls.toolUseId })
							.from(narratorToolCalls)
							.where(
								and(
									eq(narratorToolCalls.id, senderBinding.toolCallId),
									eq(narratorToolCalls.executionAttempt, senderBinding.attempt),
								),
							)
							.limit(1),
						{ executionPolicy: "worker-required", maxRows: 1 },
					)
				: undefined;
			const senderToolUseId = delivery.fromToolUseId || observedSender?.toolUseId;
			const changed = writeObservedMailbox((tx) => {
				const currentReceipt = tx
					.select({ consumedAt: narratorMessageRefs.injectionConsumedAt })
					.from(narratorMessageRefs)
					.where(exactRef)
					.limit(1)
					.get();
				if (
					!currentReceipt ||
					currentReceipt.consumedAt?.getTime() !== existing.consumedAt?.getTime()
				)
					throw new RuntimeReadConflictError();
				if (senderBinding) {
					const senderCall = tx
						.select({ toolUseId: narratorToolCalls.toolUseId })
						.from(narratorToolCalls)
						.where(
							and(
								eq(narratorToolCalls.id, senderBinding.toolCallId),
								eq(narratorToolCalls.executionAttempt, senderBinding.attempt),
							),
						)
						.get();
					if (senderCall?.toolUseId !== observedSender?.toolUseId)
						throw new RuntimeReadConflictError();
				}
				const receipt =
					stable?.deliveryId && stable.refId
						? createMailboxStore(db).ackAdopted(
								stable.deliveryId,
								delivery.recipientNarratorId,
								stable.refId,
								stable.revision,
								consumedAt.toISOString(),
							)
						: tx
								.update(narratorMessageRefs)
								.set({ injectionConsumedAt: consumedAt })
								.where(
									and(
										eq(narratorMessageRefs.narratorId, delivery.recipientNarratorId),
										eq(narratorMessageRefs.messageId, delivery.recipientMessageId),
										eq(narratorMessageRefs.id, candidateRef?.id ?? ""),
										isNull(narratorMessageRefs.injectionConsumedAt),
									),
								)
								.returning({ id: narratorMessageRefs.id })
								.get();
				if (!receipt) return false;
				// A lost WS frame must be repaired by incremental reconnect. Follow the
				// existing message-version invalidation protocol without rewriting Send's
				// output or terminal state. The source subagent's parent renders its card too.
				const sender = tx
					.select({
						type: narrators.type,
						parentNarratorId: narrators.parentNarratorId,
					})
					.from(narrators)
					.where(eq(narrators.id, senderId))
					.get();
				const ids = new Set([senderId]);
				if (sender?.type === "subagent" && sender.parentNarratorId)
					ids.add(sender.parentNarratorId);
				bumpMessageVersionsSync(tx, [...ids]);
				tx.update(narrators)
					.set({
						updatedAt: new Date().toISOString(),
					})
					.where(inArray(narrators.id, [...ids]))
					.run();
				return true;
			});
			if (changed && senderToolUseId) {
				const { broadcastSendDeliveryResolved } = await import("./send-delivery-resolution");
				await broadcastSendDeliveryResolved(
					senderId,
					senderToolUseId,
					[
						{
							id: delivery.recipientNarratorId,
							deliveryMessageId: stable?.messageId ?? delivery.recipientMessageId,
							...(stable
								? {
										deliveryId: stable.deliveryId ?? undefined,
										recipientRefId: stable.refId ?? undefined,
										revision: stable.revision,
									}
								: {}),
							injectionConsumedAt: consumedAt.toISOString(),
						},
					],
					senderBinding,
				);
			}
			return changed || (await readReceipt())?.consumedAt != null;
		} catch (error) {
			if (error instanceof RuntimeReadConflictError) throw error;
			if (attempt === 2) {
				logger.warn("Failed to record adopted agent injection; delivery will not be repeated", {
					...delivery,
					error: String(error),
				});
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
		}
	}
	return false;
}

/**
 * PostgreSQL consumption: ONE named composite operation
 * (`mailbox.recordDeliveryConsumption`) owns every guard and write — the mailbox ack,
 * the recipient ref's consumption timestamp and the sender's message-version
 * invalidation commit atomically, so no PG await ever lands inside a SQLite
 * transaction. Only the post-commit WS broadcast runs here. The legacy refs-only
 * fallback (no delivery identity) has no PG path and is reported missing.
 */
async function persistConsumptionPostgres(
	port: NonNullable<ReturnType<typeof getRuntimeQueuePort>>,
	delivery: AgentMessageConsumption,
	consumedAt: Date,
): Promise<boolean> {
	if (!delivery.deliveryId) {
		logger.warn("Agent consumption without delivery identity is unsupported on PostgreSQL", {
			recipientNarratorId: delivery.recipientNarratorId,
		});
		return false;
	}
	const result = await port.mailbox.recordDeliveryConsumption(
		{
			deliveryId: delivery.deliveryId,
			recipientNarratorId: delivery.recipientNarratorId,
			...(delivery.recipientRefId ? { recipientRefId: delivery.recipientRefId } : {}),
			...(delivery.revision != null ? { revision: delivery.revision } : {}),
			...(delivery.currentRevisionOnly ? { currentRevisionOnly: true } : {}),
			...(delivery.mailboxOnly ? { mailboxOnly: true } : {}),
			...(delivery.senderNarratorId ? { senderNarratorId: delivery.senderNarratorId } : {}),
			...(delivery.senderToolCallBinding
				? {
						senderToolCallId: delivery.senderToolCallBinding.toolCallId,
						sourceAttempt: delivery.senderToolCallBinding.attempt,
					}
				: {}),
		},
		consumedAt.toISOString(),
	);
	if (result.status !== "recorded") return false;
	if (result.senderId && result.senderToolUseId) {
		const { broadcastSendDeliveryResolved } = await import("./send-delivery-resolution");
		await broadcastSendDeliveryResolved(
			result.senderId,
			result.senderToolUseId,
			[
				{
					id: delivery.recipientNarratorId,
					deliveryMessageId: result.recipientMessageId ?? delivery.recipientMessageId,
					deliveryId: delivery.deliveryId,
					...(result.recipientRefId ? { recipientRefId: result.recipientRefId } : {}),
					...(result.revision != null ? { revision: result.revision } : {}),
					injectionConsumedAt: consumedAt.toISOString(),
				},
			],
			delivery.senderToolCallBinding,
		);
	}
	return true;
}
// to exist by the time a request starts. Weak keys cannot retain completed conversations.
const historyConsumptions = new WeakMap<unknown[], AgentMessageConsumption[]>();

// Provenance outlives receipt consumption, but never the builder's history identity.
const lastMailboxModelInputs = new WeakMap<
	unknown[],
	{ text: string; length: number; tail: unknown }
>();

/** Whether this exact built input ends in a structured agent mailbox source row. */
export function isLastModelInputMailbox(history: unknown[], currentContent: string): boolean {
	const input = lastMailboxModelInputs.get(history);
	if (!input || history.length !== input.length || history.at(-1) !== input.tail) return false;
	const current = currentContent.trim();
	// Some adapters retain a sys-only mailbox in history instead of extracting it
	// as current content. Confirm its actual bytes are present in that exact packet.
	return current === input.text || (!current && modelInputContainsText(history, input.text));
}

/** Register candidates only. Loading/compacting/preparing history is NOT consumption. */
export async function trackAgentMessageHistory(
	narratorId: string,
	history: unknown[],
	messages: readonly {
		id: string;
		narratorId?: string;
		parentToolUseId?: string | null;
		role?: string;
		injectionConsumedAt?: Date | string | null;
		contentJson: unknown;
	}[],
	options: RuntimeReadOptions = {},
): Promise<void> {
	const deliveries: AgentMessageConsumption[] = [];
	const modelMessages = messages.filter(
		(message) =>
			!message.parentToolUseId &&
			(message.role === "user" || message.role === "assistant" || message.role === "sys"),
	);
	// The built history carries every row, the trailing input included, so a row in
	// `messages` is in the model input as long as the caller sends this history.
	lastMailboxModelInputs.delete(history);
	const lastSource = modelMessages.at(-1);
	if (
		(lastSource?.role === "user" || lastSource?.role === "sys") &&
		Array.isArray(lastSource.contentJson) &&
		lastSource.contentJson.some(
			(block) => block?.type === "system_injection" && block.body?.kind === "messages",
		)
	) {
		// Unlike consumption candidates, source provenance includes already-adopted rows.
		const expectedInput = modelTextFromContentBlocks(lastSource.contentJson).trim();
		if (expectedInput)
			lastMailboxModelInputs.set(history, {
				text: expectedInput,
				length: history.length,
				tail: history.at(-1),
			});
	}
	for (const message of modelMessages) {
		// Shared fork refs and child subtrees must never acknowledge another recipient.
		if (message.narratorId !== narratorId || message.injectionConsumedAt) continue;
		if (!Array.isArray(message.contentJson)) continue;
		const injectionBlocks = message.contentJson.filter(
			(block) => block?.type === "system_injection" && block.body?.kind === "messages",
		);
		if (!injectionBlocks.length) continue;
		const modelText = modelTextFromContentBlocks(message.contentJson).trim();
		if (!modelText) continue;
		for (const block of injectionBlocks) {
			if (!Array.isArray(block.body.items)) continue;
			for (const item of block.body.items) {
				if (!item || typeof item.fromId !== "string" || typeof item.fromToolUseId !== "string")
					continue;
				if (item.recipientNarratorId != null && item.recipientNarratorId !== narratorId) continue;
				deliveries.push({
					...(typeof item.deliveryId === "string"
						? {
								deliveryId: item.deliveryId,
								revision: Number.isSafeInteger(item.revision) ? item.revision : 1,
							}
						: {}),
					recipientNarratorId: narratorId,
					recipientMessageId: message.id,
					senderNarratorId: item.fromId,
					fromToolUseId: item.fromToolUseId,
					...(typeof item.fromToolCallBinding?.toolCallId === "string" &&
					Number.isSafeInteger(item.fromToolCallBinding?.attempt)
						? { senderToolCallBinding: { ...item.fromToolCallBinding } }
						: {}),
				});
			}
		}
	}
	// Recover generic mailbox identities only for this build's exact source page. No bodies are loaded.
	// This is essential after a crash between materialization and adoption of a task notice/user input.
	const candidates = modelMessages.filter((message) => !message.injectionConsumedAt);
	try {
		const queuePort = getRuntimeQueuePort();
		for (let start = 0; start < candidates.length; start += 100) {
			const page = candidates.slice(start, start + 100);
			const rows = queuePort
				? await queuePort.mailbox.listMaterializedReceipts(
						narratorId,
						page.map((message) => message.id),
					)
				: await readQuery(
						historyReceiptDb
							.select({
								messageId: narratorMessageRefs.messageId,
								refId: narratorMessageRefs.id,
								deliveryId: narratorBufferedMessages.deliveryId,
								revision: narratorBufferedMessages.contentRevision,
								currentRevision: narratorBufferedMessages.currentRevision,
								disposition: narratorBufferedMessages.receiptDisposition,
								kind: narratorBufferedMessages.kind,
							})
							.from(narratorMessageRefs)
							.innerJoin(
								narratorBufferedMessages,
								and(
									eq(narratorBufferedMessages.narratorId, narratorId),
									eq(narratorBufferedMessages.recipientRefId, narratorMessageRefs.id),
								),
							)
							.where(
								and(
									eq(narratorMessageRefs.narratorId, narratorId),
									inArray(
										narratorMessageRefs.messageId,
										page.map((message) => message.id),
									),
									eq(narratorBufferedMessages.state, "materialized"),
									sql`COALESCE(${narratorBufferedMessages.sourceKey}, '') <> ('question-answer:' || COALESCE(${narratorBufferedMessages.recipientMessageId}, ''))`,
									inArray(narratorBufferedMessages.receiptDisposition, ["active", "superseded"]),
								),
							)
							.limit(100),
						{ ...options, executionPolicy: "worker-required", maxRows: 100 },
					);
			for (const row of rows) {
				// Agent-message envelopes above retain their exact sender/attempt and WS receipt protocol.
				if (
					!row.deliveryId ||
					(row.disposition === "active" &&
						(row.kind === "agent_message" ||
							deliveries.some((delivery) => delivery.deliveryId === row.deliveryId)))
				)
					continue;
				const message = page.find((message) => message.id === row.messageId);
				if (!message || !Array.isArray(message.contentJson)) continue;
				const text = modelTextFromContentBlocks(message.contentJson).trim();
				if (!text) continue;
				deliveries.push({
					recipientNarratorId: narratorId,
					recipientMessageId: row.messageId,
					recipientRefId: row.refId,
					deliveryId: row.deliveryId,
					revision: row.disposition === "superseded" ? row.currentRevision : row.revision,
					...(row.disposition === "superseded" ? { currentRevisionOnly: true } : {}),
					senderNarratorId: "",
					fromToolUseId: "",
					mailboxOnly: true,
				});
			}
		}
	} catch (error) {
		logger.warn("Mailbox history adoption candidates unavailable; input is not redelivered", {
			narratorId,
			error: String(error),
		});
		throw error;
	}
	if (deliveries.length) historyConsumptions.set(history, deliveries);
	else historyConsumptions.delete(history);
}

/** Called exclusively by the execution loop after adopting this history as model input. */
export async function consumeAgentMessageHistory(history: unknown[]): Promise<void> {
	const deliveries = historyConsumptions.get(history);
	historyConsumptions.delete(history);
	// Identity comes from the exact structured envelope, never from matching words.
	await Promise.all((deliveries ?? []).map((delivery) => markAgentMessageConsumed(delivery)));
}

export function consumeAgentMessageDelivery(delivery: AgentMessageDelivery): Promise<void> {
	return markAgentMessageConsumed({ ...delivery, senderNarratorId: delivery.sender.id });
}

export function agentMessageDeliveryBody(delivery: AgentMessageDelivery): SideCarBody {
	return {
		kind: "messages",
		items: [
			{
				fromId: delivery.sender.id,
				fromTitle: delivery.sender.title ?? null,
				fromLabel: delivery.sender.label,
				fromType: delivery.sender.type ?? null,
				fromToolUseId: delivery.fromToolUseId,
				...(delivery.deliveryId
					? {
							deliveryId: delivery.deliveryId,
							recipientNarratorId: delivery.recipientNarratorId,
							revision: delivery.revision ?? 1,
						}
					: {}),
				...(delivery.senderToolCallBinding
					? { fromToolCallBinding: { ...delivery.senderToolCallBinding } }
					: {}),
				...(typeof delivery.showToUser === "boolean" ? { showToUser: delivery.showToUser } : {}),
				text: delivery.text,
			},
		],
	};
}
