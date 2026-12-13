import { afterAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	backgroundTasks,
	runtimeAwaitedTerminalConsumptions as consumptions,
	narratorBufferedMessages as mailboxRows,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	runtimePublicationOutbox as outboxRows,
} from "../../db/schema";
import {
	closeRuntimeTestDb,
	getRuntimeTestDb as getTestDb,
} from "../__tests__/agent-runtime-test-database";
import { createMailboxStore } from "./mailbox";
import { createPublicationOutbox, type PublicationRun } from "./publication-outbox";

const { db, sqlite, ready } = getTestDb();
await ready;
const mailbox = createMailboxStore(db);
let publisher = createPublicationOutbox(db);
const time = "2026-10-02T00:00:00.000Z";
const run: PublicationRun = {
	producerKind: "bash",
	taskId: "task",
	logicalRunId: "run",
	recipientId: "parent",
};
function commit(source = run) {
	return publisher.commitIntent({
		...source,
		eventKind: "completed",
		resultRef: "background_task:task:run",
		summary: "result",
	});
}
beforeEach(() => {
	cleanDb(sqlite);
	db.insert(narrators)
		.values([
			{ id: "parent", createdAt: time, updatedAt: time },
			{ id: "other", createdAt: time, updatedAt: time },
		])
		.run();
	publisher = createPublicationOutbox(db);
});
afterAll(async () => await closeRuntimeTestDb(sqlite));

test("Bash consumption before deferred commit is durable across store recreation, reservation retry and mailbox GC", () => {
	publisher.reserveRunSlots(run);
	publisher.consumeAwaitedTerminal(run);
	publisher.consumeAwaitedTerminal(run);
	expect(db.select().from(consumptions).all()).toHaveLength(1);
	expect(db.select().from(outboxRows).all()).toHaveLength(0);
	publisher = createPublicationOutbox(db);
	publisher.reserveRunSlots(run);
	expect(commit()).toEqual({ status: "duplicate", arrivalSeq: null, deliveryId: null });
	expect(publisher.transferNext("parent", "bash").status).toBe("empty");
	db.delete(mailboxRows).run();
	expect(commit().status).toBe("duplicate");
	expect(db.select().from(outboxRows).all()).toHaveLength(0);
});

test("Bash consumption cancels its claimed terminal only, preserving Send, later run and other recipient", () => {
	const later = { ...run, logicalRunId: "later" };
	const other = { ...run, recipientId: "other" };
	publisher.reserveRunSlots(run);
	publisher.reserveRunSlots(later);
	publisher.reserveRunSlots(other);
	commit();
	commit(later);
	commit(other);
	publisher.transferNext("parent", "bash");
	publisher.transferNext("parent", "bash");
	publisher.transferNext("other", "bash");
	mailbox.enqueue({
		kind: "agent_message",
		narratorId: "parent",
		sourceNarratorId: "other",
		sourceToolCallId: "send",
		sourceAttempt: 1,
		sourceKey: "send",
		text: "send",
		projectedByteSize: 4,
	});
	const claims = mailbox.claimBatch("parent", { token: "t", epoch: "e" });
	publisher.consumeAwaitedTerminal(run);
	const rows = db.select().from(mailboxRows).all();
	expect(rows.filter((row) => row.state === "cancelled")).toHaveLength(1);
	const cancelled = rows.find((row) => row.state === "cancelled");
	expect(cancelled?.text).toBe("");
	expect(cancelled?.claimToken).toBeNull();
	expect(cancelled?.byteSize).toBe(0);
	const stale = claims.find((row) => row.id === cancelled?.id);
	if (!stale) throw new Error("terminal should have been claimed");
	let called = false;
	expect(() =>
		mailbox.materialize({ id: stale.id, narratorId: "parent", token: "t", epoch: "e" }, () => {
			called = true;
			throw new Error("must not run");
		}),
	).toThrow("Stale mailbox claim");
	expect(called).toBe(false);
	expect(rows.filter((row) => row.state !== "cancelled")).toHaveLength(3);
	expect(rows.find((row) => row.sourceKey === "send")).toMatchObject({
		kind: "agent_message",
		text: "send",
		state: "claimed",
	});
});

test("Bash receipt identity includes task, run and recipient and suppresses every terminal outcome", () => {
	publisher.reserveRunSlots(run);
	publisher.consumeAwaitedTerminal(run);
	for (const eventKind of ["completed", "failed", "timed_out", "cancelled"] as const) {
		expect(
			publisher.commitIntent({ ...run, eventKind, resultRef: "result", summary: "done" }).status,
		).toBe("duplicate");
	}
	for (const other of [
		{ ...run, taskId: "other-task" },
		{ ...run, logicalRunId: "other-run" },
		{ ...run, recipientId: "other" },
	]) {
		publisher.reserveRunSlots(other);
		expect(commit(other).status).toBe("committed");
	}
});

test("Bash consumption does not alter the producer's durable output", () => {
	db.insert(backgroundTasks)
		.values({
			id: run.taskId,
			parentNarratorId: run.recipientId,
			logicalRunId: run.logicalRunId,
			type: "bash",
			status: "completed",
			command: "true",
			output: "complete producer result",
			startedAt: time,
			completedAt: time,
			createdAt: time,
			updatedAt: time,
		})
		.run();
	publisher.reserveRunSlots(run);
	commit();
	const before = db.select().from(backgroundTasks).where(eq(backgroundTasks.id, run.taskId)).get();
	publisher.consumeAwaitedTerminal(run);
	expect(db.select().from(backgroundTasks).where(eq(backgroundTasks.id, run.taskId)).get()).toEqual(
		before,
	);
});

test("materialized Bash UI history and its receipt survive consumption", () => {
	publisher.reserveRunSlots(run);
	commit();
	publisher.transferNext("parent", "bash");
	const claimed = mailbox.claimBatch("parent", { token: "t", epoch: "e" })[0];
	if (!claimed) throw new Error("missing claim");
	mailbox.materialize(
		{ id: claimed.id, narratorId: "parent", token: "t", epoch: "e" },
		(tx, row) => {
			const messageId = row.recipientMessageId as string;
			tx.insert(narratorMessages)
				.values({
					id: messageId,
					narratorId: "parent",
					role: "user",
					contentJson: [],
					createdAt: time,
				})
				.run();
			tx.insert(narratorMessageRefs)
				.values({ id: "ref", narratorId: "parent", messageId, seq: 0 })
				.run();
			return { messageId, refId: "ref" };
		},
	);
	const before = db.select().from(mailboxRows).all();
	publisher.consumeAwaitedTerminal(run);
	expect(db.select().from(mailboxRows).all()).toEqual(before);
	expect(db.select().from(narratorMessageRefs).all()).toHaveLength(1);
	expect(db.select().from(narratorMessages).all()).toHaveLength(1);
});

test("Bash consumption rolls back atomically and cleanup follows only recipient lifetime", () => {
	publisher.reserveRunSlots(run);
	expect(() =>
		db.transaction((tx) => {
			publisher.consumeAwaitedTerminal(run, tx);
			throw new Error("rollback");
		}),
	).toThrow("rollback");
	expect(db.select().from(consumptions).all()).toHaveLength(0);
	expect(commit().status).toBe("committed");
	publisher.consumeAwaitedTerminal(run);
	publisher.releaseUnusedRunSlots(run);
	expect(db.select().from(consumptions).all()).toHaveLength(1);
	db.delete(narrators).where(eq(narrators.id, "parent")).run();
	expect(db.select().from(consumptions).all()).toHaveLength(0);
	expect(() => publisher.consumeAwaitedTerminal(run)).not.toThrow();
	expect(commit().status).toBe("duplicate");
});
