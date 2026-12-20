import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	agentMessageTasks,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
} from "../../db/schema";
import { MAILBOX_LIMITS as L } from "../agent-runtime/limits";
import { createMailboxStore } from "../agent-runtime/mailbox";
import type {
	EnqueueResult,
	MailboxClaim,
	MailboxInput,
	MailboxRow,
	RuntimeTx,
} from "../agent-runtime/mailbox-types";
import { createPublicationOutbox } from "../agent-runtime/publication-outbox";
import { closeRuntimeTestDb, getRuntimeTestDb as getTestDb } from "./agent-runtime-test-database";

const { db, sqlite, ready } = getTestDb();
await ready;
const store = createMailboxStore(db);
const time = "2026-09-09T00:00:00.000Z";
function input(
	key = "receipt",
	extra: Partial<Extract<MailboxInput, { kind: "agent_message" }>> = {},
): MailboxInput {
	return {
		kind: "agent_message",
		narratorId: "recipient",
		text: "same text",
		projectedByteSize: 40,
		sourceNarratorId: "sender",
		sourceToolCallId: "tool",
		sourceAttempt: 1,
		sourceKey: key,
		...extra,
	};
}
function accepted(result: EnqueueResult): MailboxRow {
	if (result.status !== "accepted" && result.status !== "duplicate") throw new Error(result.status);
	return result.delivery;
}
function claim(row: MailboxRow): MailboxClaim {
	return {
		id: row.id,
		narratorId: row.narratorId,
		token: row.claimToken as string,
		epoch: row.claimEpoch as string,
	};
}
function persist(tx: RuntimeTx, row: MailboxRow) {
	const messageId = row.recipientMessageId as string;
	tx.insert(narratorMessages)
		.values({
			id: messageId,
			narratorId: row.narratorId,
			role: "user",
			contentText: row.text,
			contentJson: [{ type: "text", text: row.text }],
			createdAt: time,
		})
		.run();
	const refId = `ref-${row.id}`;
	tx.insert(narratorMessageRefs)
		.values({ id: refId, narratorId: row.narratorId, messageId, seq: row.arrivalSeq as number })
		.run();
	return { messageId, refId };
}
function materializeOne() {
	const row = store.claimBatch("recipient", { token: "token", epoch: "epoch" })[0] as MailboxRow;
	return store.materialize(claim(row), persist) as MailboxRow;
}
beforeEach(() => {
	cleanDb(sqlite);
	for (const id of ["recipient", "sender", "fork"])
		db.insert(narrators).values({ id, createdAt: time, updatedAt: time }).run();
});
afterAll(async () => await closeRuntimeTestDb(sqlite));

describe("durable mailbox storage against generated migrations", () => {
	test.each(["assignment", "receipt"] as const)(
		"pending %s discard rolls back with its links; adopted history deletion preserves them",
		(kind) => {
			const queued = accepted(store.enqueue(input("discard")));
			const messageId = queued.recipientMessageId as string;
			const task = {
				sourceInboxId: kind === "assignment" ? messageId : "original-task",
				senderId: "sender",
				recipientId: "recipient",
				text: "task",
				createdAt: time,
				receiptInboxId: kind === "receipt" ? messageId : null,
			};
			db.insert(agentMessageTasks).values(task).run();
			const readTask = () => db.select().from(agentMessageTasks).get();
			sqlite.exec(
				`CREATE TEMP TRIGGER reject_discard BEFORE ${kind === "assignment" ? "DELETE" : "UPDATE OF receipt_inbox_id"} ON agent_message_tasks BEGIN SELECT RAISE(ABORT, 'discard fault'); END`,
			);
			try {
				expect(() =>
					store.cancel(queued.deliveryId as string, "discard", undefined, {
						discardPendingAgentMessage: true,
					}),
				).toThrow("discard fault");
				expect(
					db
						.select({ state: narratorBufferedMessages.state })
						.from(narratorBufferedMessages)
						.where(eq(narratorBufferedMessages.id, queued.id))
						.get()?.state,
				).toBe("queued");
				expect(readTask()).toEqual(task);
			} finally {
				sqlite.exec("DROP TRIGGER reject_discard");
			}
			const saved = materializeOne();
			expect(
				store.ackAdopted(
					saved.deliveryId as string,
					"recipient",
					saved.recipientRefId as string,
					1,
				),
			).toBe(true);
			expect(
				store.cancel(saved.deliveryId as string, "discard", undefined, {
					discardPendingAgentMessage: true,
				}),
			).toBe(false);
			db.transaction((tx) => {
				tx.delete(narratorMessageRefs)
					.where(eq(narratorMessageRefs.id, saved.recipientRefId as string))
					.run();
				store.updateRecipientRef(tx, "recipient", saved.recipientRefId as string, {
					kind: "deleted",
				});
			});
			expect(readTask()).toEqual(task);
		},
	);
	test("human reply policy commits with message/ref/claim and rolls back on the last write", () => {
		const chinese = { locale: "zh-CN" as const, replyInUserLanguage: true };
		const english = { locale: "en" as const, replyInUserLanguage: false };
		db.update(narrators).set({ replyContext: chinese }).where(eq(narrators.id, "recipient")).run();
		store.enqueue({
			kind: "user_input",
			narratorId: "recipient",
			text: "B",
			projectedByteSize: 1,
			metadata: { humanReplyContext: english },
		});
		const read = () =>
			db
				.select({ replyContext: narrators.replyContext })
				.from(narrators)
				.where(eq(narrators.id, "recipient"))
				.get()?.replyContext;
		expect(read()).toEqual(chinese);
		const row = store.claimBatch("recipient", { token: "t", epoch: "e" })[0] as MailboxRow;
		sqlite.exec(`CREATE TRIGGER fail_reply_consume BEFORE UPDATE OF state ON narrator_buffered_messages
			WHEN NEW.state = 'materialized' BEGIN SELECT RAISE(ABORT, 'forced claim failure'); END`);
		try {
			expect(() => store.materialize(claim(row), persist)).toThrow("forced claim failure");
		} finally {
			sqlite.exec("DROP TRIGGER fail_reply_consume");
		}
		expect(read()).toEqual(chinese);
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
		expect(store.materialize(claim(row), persist)?.state).toBe("materialized");
		expect(read()).toEqual(english);
		store.enqueue(input("nonhuman", { metadata: { humanReplyContext: chinese } }));
		materializeOne();
		expect(read()).toEqual(english);
	});
	test("atomic head predicate sees the eligible head, never a priority input beyond pending publication", async () => {
		const publisher = createPublicationOutbox(db);
		// Bash notices retain the capacity barrier; retired Agent events intentionally bypass it.
		for (let i = 0; i < L.noticePending; i++)
			store.enqueue({
				kind: "task_notice",
				noticeKind: "bash",
				narratorId: "recipient",
				sourceKey: `old-notice-${i}`,
				text: "older completion",
				projectedByteSize: 16,
			});
		const run = {
			producerKind: "bash" as const,
			taskId: "finished-task",
			logicalRunId: "run",
			recipientId: "recipient",
		};
		publisher.reserveRunSlots(run);
		publisher.commitIntent({
			...run,
			eventKind: "completed",
			summary: "pending",
			resultRef: "task:finished",
		});
		expect(publisher.transferNext("recipient", "bash").status).toBe("full");
		const priority = accepted(
			store.enqueue({
				kind: "user_input",
				narratorId: "recipient",
				text: "new principal input",
				projectedByteSize: 19,
				priority: true,
			}),
		);
		let validatedId: string | undefined;
		const rejected = store.claimEligibleHead(
			"recipient",
			{ token: "process:here:1", epoch: "owner" },
			(head) => {
				validatedId = head.id;
				return head.kind === "user_input";
			},
		);
		expect(rejected).toBeUndefined();
		expect(validatedId).toBeTruthy();
		expect(validatedId).not.toBe(priority.id);
		expect((await store.getByDelivery(priority.deliveryId as string))?.state).toBe("queued");
		const claimed = store.claimEligibleHead(
			"recipient",
			{ token: "process:here:1", epoch: "owner" },
			(head) => {
				validatedId = head.id;
				return head.kind === "task_notice";
			},
		);
		expect(claimed?.id).toBe(validatedId as string);
		expect(claimed?.kind).toBe("task_notice");
		expect(claimed?.noticeKind).toBe("bash");
		expect(claimed?.sourceKey).toBe("old-notice-0");
		expect(claimed?.text).toBe("older completion");
	});
	test("failed display row does not block eligible queued input or permit skipping another kind", async () => {
		const first = accepted(store.enqueue(input("failed-head")));
		for (let i = 0; i < L.claimMaxAttempts; i++) {
			const claimed = store.claimEligibleHead("recipient", {
				token: "token",
				epoch: "owner",
			}) as MailboxRow;
			store.failClaim(claim(claimed), "broken attachment");
		}
		expect((await store.list("recipient"))[0]).toMatchObject({ id: first.id, state: "failed" });
		const next = accepted(
			store.enqueue({
				kind: "user_input",
				narratorId: "recipient",
				text: "next input",
				projectedByteSize: 10,
			}),
		);
		expect(
			store.claimEligibleHead(
				"recipient",
				{ token: "t", epoch: "e" },
				(head) => head.kind === "user_input",
			)?.id,
		).toBe(next.id);
		expect((await store.getByDelivery(first.deliveryId as string))?.state).toBe("failed");
	});
	test("cold recovery restores foreign-process claims but never hot/current or unproven legacy owners", async () => {
		for (const key of ["old", "current", "legacy"]) store.enqueue(input(key));
		const old = store.claimEligibleHead("recipient", {
			token: "process:old-instance:1",
			epoch: "old-owner",
		}) as MailboxRow;
		const current = store.claimEligibleHead("recipient", {
			token: "process:current-instance:1",
			epoch: "current-owner",
		}) as MailboxRow;
		const legacy = store.claimEligibleHead("recipient", {
			token: "old-unprefixed-token",
			epoch: "legacy-owner",
		}) as MailboxRow;
		const cold = createMailboxStore(db);
		expect(cold.recoverForeignProcessClaims("current-instance").recovered).toBe(1);
		expect((await cold.getByDelivery(old.deliveryId as string))?.state).toBe("queued");
		expect((await cold.getByDelivery(current.deliveryId as string))?.state).toBe("claimed");
		expect((await cold.getByDelivery(legacy.deliveryId as string))?.state).toBe("claimed");
		expect(
			createMailboxStore(db).recoverForeignProcessClaims("current-instance", {
				legacyOwnerTerminated: () => false,
			}).recovered,
		).toBe(0);
		expect(
			cold.recoverForeignProcessClaims("current-instance", {
				legacyOwnerTerminated: (row) => row.claimEpoch === "legacy-owner",
			}).recovered,
		).toBe(1);
		const fresh = cold.claimEligibleHead("recipient", {
			token: "process:current-instance:2",
			epoch: "fresh-owner",
		}) as MailboxRow;
		expect(() => cold.materialize(claim(old), persist)).toThrow("Stale");
		expect((await cold.getByDelivery(fresh.deliveryId as string))?.claimEpoch).toBe("fresh-owner");
		expect(() => cold.recoverForeignProcessClaims("current%instance")).toThrow("process identity");
	});
	test("claim recovery pages use claimed state/id index and exact cursor without reading payload", () => {
		for (let i = 0; i < L.pageSize + 1; i++)
			db.insert(narratorBufferedMessages)
				.values({
					id: `recovery-${String(i).padStart(3, "0")}`,
					narratorId: "recipient",
					text: "legacy",
					seq: i,
					bufferedAt: time,
					state: "claimed",
					claimToken: "process:previous:token",
					claimEpoch: "previous-epoch",
				})
				.run();
		const first = store.recoverForeignProcessClaims("here");
		expect(first.recovered).toBe(L.pageSize);
		expect(first.nextAfterId).toBeDefined();
		const second = store.recoverForeignProcessClaims("here", { afterId: first.nextAfterId });
		expect(second).toEqual({ recovered: 1, nextAfterId: undefined });
		const queryPlan = sqlite
			.query(
				"EXPLAIN QUERY PLAN SELECT id, claim_token FROM narrator_buffered_messages WHERE state='claimed' AND id > 'recovery-000' ORDER BY id LIMIT 101",
			)
			.all() as Array<{ detail: string }>;
		expect(queryPlan.some((row) => row.detail.includes("idx_nbm_claim_recovery"))).toBe(true);
	});
	test.each(["queued", "materialized", "cancelled"] as const)(
		"same receipt wins over oversized retry payload and deleted sender (%s)",
		async (state) => {
			const first = accepted(store.enqueue(input()));
			if (state === "materialized") materializeOne();
			if (state === "cancelled") store.cancel(first.deliveryId as string, "cancelled");
			db.delete(narrators).where(eq(narrators.id, "sender")).run();
			const retry = store.enqueue(
				input("receipt", {
					text: "x".repeat(L.agentBodyBytes + 1),
					projectedByteSize: L.agentProjectedBytes + 1,
					metadata: { wrapping: "x".repeat(L.metadataBytes + 1) },
				}),
			);
			expect(retry.status).toBe("duplicate");
			expect(accepted(retry)).toMatchObject({ deliveryId: first.deliveryId, state });
			expect(await store.list("recipient")).toHaveLength(1);
			expect(() => store.enqueue(input("receipt", { sourceAttempt: 0 }))).toThrow("attempt");
			expect(() => store.enqueue(input("", { projectedByteSize: 0 }))).toThrow("identity");
		},
	);
	test("first acceptance requires a source narrator and rejection does not reserve quota or sequence", async () => {
		expect(() => store.enqueue(input("missing", { sourceNarratorId: "missing" }))).toThrow(
			"source narrator does not exist",
		);
		db.delete(narrators).where(eq(narrators.id, "sender")).run();
		expect(() => store.enqueue(input())).toThrow("source narrator does not exist");
		expect(await store.list("recipient")).toHaveLength(0);
		expect(
			db
				.select({ seq: narrators.inboxSequence })
				.from(narrators)
				.where(eq(narrators.id, "recipient"))
				.get()?.seq,
		).toBe(0);
		db.transaction((tx) => {
			tx.insert(narrators).values({ id: "sender", createdAt: time, updatedAt: time }).run();
			expect(store.enqueue(input(), tx).status).toBe("accepted");
		});
	});
	test("exact receipt+attempt dedupe survives materialization and never compares text", async () => {
		const first = accepted(store.enqueue(input()));
		expect(store.enqueue(input()).status).toBe("duplicate");
		expect(accepted(store.enqueue(input("other"))).deliveryId).not.toBe(first.deliveryId);
		expect(store.enqueue(input("receipt", { sourceAttempt: 2 })).status).toBe("accepted");
		const rows = store.claimBatch("recipient", { token: "token", epoch: "epoch" });
		for (const row of rows) store.materialize(claim(row), persist);
		expect(store.enqueue(input()).status).toBe("duplicate");
		expect((await store.getByDelivery(first.deliveryId as string))?.text).toBe("");
		expect(db.select().from(narratorMessages).all()).toHaveLength(3);
	});
	test("acceptance rollback rolls counter and row back", async () => {
		expect(() =>
			db.transaction((tx) => {
				store.enqueue(input(), tx);
				throw new Error("commit failed");
			}),
		).toThrow("commit failed");
		expect(await store.list("recipient")).toHaveLength(0);
		expect(
			db
				.select({ seq: narrators.inboxSequence })
				.from(narrators)
				.where(eq(narrators.id, "recipient"))
				.get()?.seq,
		).toBe(0);
		expect(store.enqueue(input()).status).toBe("accepted");
	});
	test("message success/ref failure and mailbox callback failure are atomic", async () => {
		accepted(store.enqueue(input()));
		const row = store.claimBatch("recipient", { token: "token", epoch: "epoch" })[0] as MailboxRow;
		expect(() =>
			store.materialize(claim(row), (tx, item) => {
				tx.insert(narratorMessages)
					.values({
						id: item.recipientMessageId as string,
						narratorId: item.narratorId,
						role: "user",
						contentJson: [],
						createdAt: time,
					})
					.run();
				throw new Error("ref write failed");
			}),
		).toThrow("ref write failed");
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
		expect((await store.getByDelivery(row.deliveryId as string))?.state).toBe("claimed");
		expect(() =>
			store.materialize(claim(row), (tx, item) => {
				persist(tx, item);
				return { messageId: "wrong", refId: "wrong" };
			}),
		).toThrow("reserved message");
		expect(db.select().from(narratorMessageRefs).all()).toHaveLength(0);
		store.failClaim(claim(row), "retry");
		expect(materializeOne().state).toBe("materialized");
	});
	test("existing persistence onPersist transaction can bind ref and mailbox atomically", async () => {
		store.enqueue(input());
		const row = store.claimBatch("recipient", { token: "token", epoch: "epoch" })[0] as MailboxRow;
		db.transaction((tx) => {
			const binding = persist(tx, row);
			store.materializeInTransaction(tx, claim(row), binding);
		});
		expect((await store.getByDelivery(row.deliveryId as string))?.state).toBe("materialized");
	});
	test("only terminated execution epoch can recover claims; stale owner cannot commit or clear", () => {
		store.enqueue(input());
		const old = store.claimBatch("recipient", {
			token: "old",
			epoch: "old-epoch",
		})[0] as MailboxRow;
		expect(store.recoverClaims("recipient", "other-epoch", { ownerTerminated: true })).toBe(0);
		expect(store.recoverClaims("recipient", "old-epoch", { ownerTerminated: true })).toBe(1);
		const current = store.claimBatch("recipient", {
			token: "new",
			epoch: "new-epoch",
		})[0] as MailboxRow;
		expect(() => store.materialize(claim(old), persist)).toThrow("Stale");
		expect(() => store.failClaim(claim(old), "stale finally")).toThrow("Stale");
		expect(store.recoverClaims("recipient", "old-epoch", { ownerTerminated: true })).toBe(0);
		expect(store.materialize(claim(current), persist)?.state).toBe("materialized");
	});
	test("failed payloads retain quota, explicit cancellation keeps a negative receipt", async () => {
		for (let i = 0; i < L.agentPending; i++) store.enqueue(input(`key-${i}`));
		for (let retry = 0; retry < L.claimMaxAttempts; retry++) {
			const row = store.claimBatch(
				"recipient",
				{ token: "token", epoch: "epoch" },
				{ count: 1 },
			)[0] as MailboxRow;
			store.failClaim(claim(row), "attachment failed");
		}
		expect(await store.list("recipient", { state: "failed" })).toHaveLength(1);
		expect(store.enqueue(input("full")).status).toBe("full");
		const failed = (await store.list("recipient", { state: "failed" }))[0];
		expect(store.cancel(failed?.deliveryId as string, "user abandoned")).toBe(true);
		expect(store.enqueue(input("key-0")).status).toBe("duplicate");
		expect(store.enqueue(input("full")).status).toBe("accepted");
	});
	test("ref delete leaves tombstone and cannot rematerialize old attempt", () => {
		store.enqueue(input());
		const row = materializeOne();
		db.transaction((tx) => {
			tx.delete(narratorMessageRefs)
				.where(eq(narratorMessageRefs.id, row.recipientRefId as string))
				.run();
			store.updateRecipientRef(tx, "recipient", row.recipientRefId as string, { kind: "deleted" });
		});
		const duplicate = accepted(store.enqueue(input()));
		expect(duplicate.receiptDisposition).toBe("recipient_deleted");
		expect(duplicate.currentMessageId).toBeNull();
		expect(store.claimBatch("recipient", { token: "again", epoch: "new" })).toHaveLength(0);
		expect(store.collectTombstones([row.id], () => false)).toBe(0);
		expect(store.collectTombstones([row.id], () => true)).toBe(1);
	});
	test("stable COW ref preserves consumption; semantic edit cannot acknowledge the old revision", async () => {
		store.enqueue(input());
		const row = materializeOne();
		expect(row.adoptedAt).toBeNull();
		expect(
			store.ackAdopted(row.deliveryId as string, "fork", row.recipientRefId as string, 1),
		).toBe(false);
		expect(
			store.ackAdopted(row.deliveryId as string, "recipient", row.recipientRefId as string, 2),
		).toBe(false);
		expect(
			store.ackAdopted(
				row.deliveryId as string,
				"recipient",
				row.recipientRefId as string,
				1,
				time,
			),
		).toBe(true);
		db.transaction((tx) => {
			tx.insert(narratorMessages)
				.values({
					id: "cow",
					narratorId: "recipient",
					role: "user",
					contentText: "same text",
					contentJson: [{ type: "text", text: "same text" }],
					createdAt: time,
				})
				.run();
			tx.update(narratorMessageRefs)
				.set({ messageId: "cow" })
				.where(eq(narratorMessageRefs.id, row.recipientRefId as string))
				.run();
			store.updateRecipientRef(tx, "recipient", row.recipientRefId as string, {
				kind: "cow",
				messageId: "cow",
			});
		});
		expect(await store.getByDelivery(row.deliveryId as string)).toMatchObject({
			currentMessageId: "cow",
			adoptedAt: time,
			receiptDisposition: "active",
		});
		db.transaction((tx) =>
			store.updateRecipientRef(tx, "recipient", row.recipientRefId as string, {
				kind: "semantic_edit",
				messageId: "cow",
			}),
		);
		expect(
			store.ackAdopted(row.deliveryId as string, "recipient", row.recipientRefId as string, 1),
		).toBe(false);
		expect((await store.getByDelivery(row.deliveryId as string))?.adoptedAt).toBe(time);
		expect(
			db
				.select({ consumed: narratorMessageRefs.injectionConsumedAt })
				.from(narratorMessageRefs)
				.where(eq(narratorMessageRefs.id, row.recipientRefId as string))
				.get()?.consumed,
		).toBeNull();
	});
	test.each([false, true])(
		"edited revision has independent durable adoption without rewriting original Send (adopted=%s)",
		async (originalAdopted) => {
			store.enqueue(input());
			const row = materializeOne();
			const deliveryId = row.deliveryId as string;
			const refId = row.recipientRefId as string;
			if (originalAdopted)
				expect(store.ackAdopted(deliveryId, "recipient", refId, 1, time)).toBe(true);
			db.transaction((tx) =>
				store.updateRecipientRef(tx, "recipient", refId, {
					kind: "semantic_edit",
					messageId: row.currentMessageId as string,
				}),
			);
			expect(await store.getByDelivery(deliveryId)).toMatchObject({
				contentRevision: 1,
				currentRevision: 2,
				currentAdoptedRevision: null,
				currentAdoptedAt: null,
				adoptedAt: originalAdopted ? time : null,
			});
			expect(store.ackCurrentRevision(deliveryId, "recipient", refId, 1)).toBe(false);
			expect(store.ackCurrentRevision(deliveryId, "fork", refId, 2)).toBe(false);
			expect(store.ackCurrentRevision(deliveryId, "recipient", "fork-ref", 2)).toBe(false);
			const coldStore = createMailboxStore(db);
			const editedAt = "2026-09-09T00:01:00.000Z";
			expect(coldStore.ackCurrentRevision(deliveryId, "recipient", refId, 2, editedAt)).toBe(true);
			expect(await coldStore.getByDelivery(deliveryId)).toMatchObject({
				contentRevision: 1,
				receiptDisposition: "superseded",
				adoptedRevision: originalAdopted ? 1 : null,
				adoptedAt: originalAdopted ? time : null,
				currentRevision: 2,
				currentAdoptedRevision: 2,
				currentAdoptedAt: editedAt,
			});
			expect(
				db
					.select({ consumed: narratorMessageRefs.injectionConsumedAt })
					.from(narratorMessageRefs)
					.where(eq(narratorMessageRefs.id, refId))
					.get()
					?.consumed?.toISOString(),
			).toBe(editedAt);
			expect(coldStore.ackAdopted(deliveryId, "recipient", refId, 1)).toBe(false);
			db.transaction((tx) =>
				store.updateRecipientRef(tx, "recipient", refId, {
					kind: "semantic_edit",
					messageId: row.currentMessageId as string,
				}),
			);
			expect(coldStore.ackCurrentRevision(deliveryId, "recipient", refId, 2)).toBe(false);
			expect(await coldStore.getByDelivery(deliveryId)).toMatchObject({
				currentRevision: 3,
				currentAdoptedAt: null,
				adoptedAt: originalAdopted ? time : null,
			});
		},
	);
	test("old reserved address resolves after COW via covering lookup and remains a deleted tombstone", async () => {
		store.enqueue(input());
		const row = materializeOne();
		db.transaction((tx) => {
			tx.insert(narratorMessages)
				.values({
					id: "new-address",
					narratorId: "recipient",
					role: "user",
					contentJson: [],
					createdAt: time,
				})
				.run();
			tx.update(narratorMessageRefs)
				.set({ messageId: "new-address" })
				.where(eq(narratorMessageRefs.id, row.recipientRefId as string))
				.run();
			store.updateRecipientRef(tx, "recipient", row.recipientRefId as string, {
				kind: "cow",
				messageId: "new-address",
			});
		});
		expect(
			await store.resolveReservedMessage("recipient", row.recipientMessageId as string),
		).toMatchObject({
			deliveryId: row.deliveryId,
			currentMessageId: "new-address",
			currentRevision: 1,
		});
		expect(
			await store.resolveReservedMessage("fork", row.recipientMessageId as string),
		).toBeUndefined();
		const plan = sqlite
			.query(
				"EXPLAIN QUERY PLAN SELECT delivery_id FROM narrator_buffered_messages WHERE narrator_id = ? AND recipient_message_id = ? LIMIT 1",
			)
			.all("recipient", row.recipientMessageId as string) as Array<{ detail: string }>;
		expect(plan.some((part) => part.detail.includes("idx_nbm_reserved"))).toBe(true);
		db.transaction((tx) => {
			tx.delete(narratorMessageRefs)
				.where(eq(narratorMessageRefs.id, row.recipientRefId as string))
				.run();
			store.updateRecipientRef(tx, "recipient", row.recipientRefId as string, { kind: "deleted" });
		});
		expect(
			await store.resolveReservedMessage("recipient", row.recipientMessageId as string),
		).toMatchObject({ receiptDisposition: "recipient_deleted", currentMessageId: null });
		expect(
			store.ackCurrentRevision(
				row.deliveryId as string,
				"recipient",
				row.recipientRefId as string,
				1,
			),
		).toBe(false);
	});
	test("legal maximum body plus locale/reply prefix gets a single large batch, then notice progresses", () => {
		const text = "x".repeat(L.agentBodyBytes);
		for (const prefix of ["[来自代理] 回复：", "[From agent] Reply:"]) {
			const first = accepted(
				store.enqueue(input(prefix, { text, projectedByteSize: Buffer.byteLength(prefix + text) })),
			);
			store.enqueue({
				kind: "task_notice",
				noticeKind: "bash",
				narratorId: "recipient",
				sourceKey: prefix,
				text: "done",
				projectedByteSize: 20,
			});
			const batch = store.claimBatch("recipient", { token: "t", epoch: "e" });
			expect(batch).toHaveLength(1);
			expect(batch[0]?.deliveryId).toBe(first.deliveryId);
			store.materialize(claim(batch[0] as MailboxRow), persist);
			const next = store.claimBatch("recipient", { token: "t", epoch: "e" });
			expect(next[0]?.kind).toBe("task_notice");
			store.materialize(claim(next[0] as MailboxRow), persist);
		}
	});
	test("legacy user kind defaults and summary listing avoid body hydration", async () => {
		db.insert(narratorBufferedMessages)
			.values({
				id: "old-second",
				narratorId: "recipient",
				text: "z".repeat(1_000_000),
				seq: 9,
				bufferedAt: time,
			})
			.run();
		db.insert(narratorBufferedMessages)
			.values({ id: "old-first", narratorId: "recipient", text: "first", seq: 2, bufferedAt: time })
			.run();
		expect(store.initializeLegacy("recipient")).toBe(true);
		const rows = await store.list("recipient");
		expect(rows.map((row) => row.id)).toEqual(["old-first", "old-second"]);
		expect(rows.every((row) => row.kind === "user_input" && !("text" in row))).toBe(true);
		expect(store.claimBatch("recipient", { token: "t", epoch: "e" })).toHaveLength(1);
	});
	test("large user payload uses references, cancellation never unlinks shared files", async () => {
		const row = accepted(
			store.enqueue({
				kind: "user_input",
				narratorId: "recipient",
				text: "",
				projectedByteSize: 2_000_000,
				requestKey: "large",
				payloadRef: {
					storage: "upload",
					path: "/shared/immutable.txt",
					byteSize: 2_000_000,
					ownership: "shared",
				},
			}),
		);
		expect((await store.list("recipient"))[0]?.byteSize).toBe(2_000_000);
		expect(store.cancel(row.deliveryId as string, "cancel")).toBe(true);
		expect(await store.getByDelivery(row.deliveryId as string)).toMatchObject({
			payloadRefJson: null,
			byteSize: 0,
			state: "cancelled",
		});
		expect(store.collectTombstones([row.id], () => true)).toBe(0);
	});
	test("kind quotas, immutable nonuser order, user edit and principal barriers", async () => {
		for (let i = 0; i < 50; i++) store.enqueue(input(`full-${i}`));
		expect(
			store.enqueue({
				kind: "task_notice",
				noticeKind: "agent",
				narratorId: "recipient",
				sourceKey: "completion",
				text: "done",
				projectedByteSize: 4,
			}).status,
		).toBe("accepted");
		const user = accepted(
			store.enqueue({
				kind: "user_input",
				narratorId: "recipient",
				requestKey: "user",
				text: "hi",
				projectedByteSize: 2,
				priority: true,
			}),
		);
		const agent = (await store.list("recipient", { kind: "agent_message" }))[0];
		expect(
			store.editUser(agent?.deliveryId as string, { text: "forged", projectedByteSize: 6 }),
		).toBe(false);
		expect(
			store.editUser(user.deliveryId as string, { text: "edit", projectedByteSize: 4, seq: -2 }),
		).toBe(true);
		const batch = store.claimBatch("recipient", { token: "t", epoch: "e" });
		expect(batch).toHaveLength(1);
		expect(batch[0]?.kind).toBe("user_input");
		expect(store.editUser(user.deliveryId as string, { text: "late", projectedByteSize: 4 })).toBe(
			false,
		);
		expect(store.cancel(user.deliveryId as string, "late")).toBe(false);
	});
	test("legacy clear never deletes another kind or a materialized receipt", async () => {
		db.insert(narratorBufferedMessages)
			.values({ id: "legacy", narratorId: "recipient", text: "old", seq: 1, bufferedAt: time })
			.run();
		const agent = accepted(store.enqueue(input()));
		store.enqueue({
			kind: "task_notice",
			noticeKind: "bash",
			narratorId: "recipient",
			sourceKey: "notice",
			text: "done",
			projectedByteSize: 4,
		});
		expect(store.cancelUserPage("recipient", "clear user projection")).toEqual([{ id: "legacy" }]);
		expect((await store.getByDelivery(agent.deliveryId as string))?.state).toBe("queued");
		expect((await store.list("recipient", { kind: "task_notice" }))[0]?.state).toBe("queued");
		expect((await store.list("recipient", { kind: "user_input" }))[0]?.state).toBe("cancelled");
	});
	test("claim cancellation is epoch guarded and preserves negative acceptance", () => {
		store.enqueue(input());
		const row = store.claimBatch("recipient", { token: "owner", epoch: "epoch" })[0] as MailboxRow;
		expect(() => store.cancelClaim({ ...claim(row), epoch: "wrong" }, "stale")).toThrow("Stale");
		expect(store.cancelClaim(claim(row), "revert cancelled")).toBe(true);
		expect(() => store.materialize(claim(row), persist)).toThrow("Stale");
		expect(accepted(store.enqueue(input()))).toMatchObject({
			state: "cancelled",
			text: "",
			claimEpoch: null,
		});
	});
	test("semantic edit before original adoption cannot create an adopted fact", async () => {
		store.enqueue(input());
		const row = materializeOne();
		db.transaction((tx) =>
			store.updateRecipientRef(tx, "recipient", row.recipientRefId as string, {
				kind: "semantic_edit",
				messageId: row.currentMessageId as string,
			}),
		);
		expect(
			store.ackAdopted(row.deliveryId as string, "recipient", row.recipientRefId as string, 1),
		).toBe(false);
		expect((await store.getByDelivery(row.deliveryId as string))?.adoptedAt).toBeNull();
	});
	test("edited user input materializes its content revision rather than resetting it", () => {
		const row = accepted(
			store.enqueue({
				kind: "user_input",
				narratorId: "recipient",
				text: "old",
				projectedByteSize: 3,
			}),
		);
		store.editUser(row.deliveryId as string, { text: "new", projectedByteSize: 3 });
		expect(materializeOne().contentRevision).toBe(2);
	});
	test("oversized input, metadata and inaccurate projected sizes fail explicitly", async () => {
		expect(() =>
			store.enqueue(
				input("large", {
					text: "x".repeat(L.agentBodyBytes + 1),
					projectedByteSize: L.agentBodyBytes + 1,
				}),
			),
		).toThrow();
		expect(() =>
			store.enqueue(input("meta", { metadata: { content: "x".repeat(L.metadataBytes) } })),
		).toThrow("Metadata");
		expect(() =>
			store.enqueue(input("projection", { projectedByteSize: L.agentProjectedBytes + 1 })),
		).toThrow("projection");
		expect(() => store.enqueue(input("inaccurate", { projectedByteSize: 1 }))).toThrow("size");
		expect(await store.list("recipient")).toHaveLength(0);
	});
});
