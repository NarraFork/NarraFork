import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	backgroundTasks,
	narratorBufferedMessages,
	narratorMessages,
	narrators,
	runtimePublicationOutbox,
} from "../../db/schema";
import * as workerRead from "../../db/worker-read";
import { MAILBOX_LIMITS as L } from "../agent-runtime/limits";
import { createMailboxStore } from "../agent-runtime/mailbox";
import { backgroundOccupancyStore } from "../background-occupancy-store";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
mock.module("../../db", () => ({ db, sqlite, activeDatabaseBackend: "sqlite" }));
const { backgroundTaskService: tasks } = await import("../background-task-service");
const { runtimePublication: publisher, createRuntimePublicationService } =
	await import("../agent-runtime/publication");
publisher.stop(); // Tests explicitly step the production worker; no clock races.
tasks.setBroadcastFnForTests(() => {});
const mailbox = createMailboxStore(db);
const pendingBroadcasts = new Set<Promise<void>>();
const broadcasts = tasks as unknown as Record<
	"broadcastTaskUpsert" | "broadcastListDelta",
	(...args: unknown[]) => Promise<void>
>;
for (const method of ["broadcastTaskUpsert", "broadcastListDelta"] as const) {
	const original = broadcasts[method].bind(tasks);
	broadcasts[method] = (...args) => {
		const work = original(...args);
		pendingBroadcasts.add(work);
		void work.then(
			() => pendingBroadcasts.delete(work),
			() => pendingBroadcasts.delete(work),
		);
		return work;
	};
}
async function drain() {
	await backgroundOccupancyStore.drain();
	while (pendingBroadcasts.size) await Promise.allSettled([...pendingBroadcasts]);
}
const time = "2026-09-09T00:00:00.000Z";
function pending() {
	return db
		.select()
		.from(narratorBufferedMessages)
		.where(
			and(
				eq(narratorBufferedMessages.narratorId, "parent"),
				eq(narratorBufferedMessages.noticeKind, "bash"),
				eq(narratorBufferedMessages.state, "queued"),
			),
		)
		.orderBy(asc(narratorBufferedMessages.arrivalSeq))
		.all();
}
function fill() {
	for (let i = 0; i < L.noticePending; i++)
		mailbox.enqueue({
			kind: "task_notice",
			noticeKind: "bash",
			narratorId: "parent",
			sourceKey: `old-bash-${i}`,
			text: "old",
			projectedByteSize: 3,
		});
}
async function startBash(id: string) {
	return tasks.createBashTask({ id, parentNarratorId: "parent", command: "true", alias: id });
}
beforeEach(async () => {
	await drain();
	cleanDb(sqlite);
	db.insert(narrators).values({ id: "parent", createdAt: time, updatedAt: time }).run();
});
afterAll(async () => {
	publisher.stop();
	await drain();
	mock.restore();
	await fixture.close();
});

test("transferred Bash terminal notice still wakes its idle recipient when Worker metadata fails", async () => {
	const service = createRuntimePublicationService(db);
	service.stop();
	const wake = mock(() => {});
	service.setWake(wake);
	const run = {
		producerKind: "bash" as const,
		taskId: "shell",
		recipientId: "parent",
		logicalRunId: "wake-failure",
	};
	service.store.reserveRunSlots(run);
	service.store.commitIntent({
		...run,
		eventKind: "completed",
		summary: "ready",
		resultRef: "background_task:shell:wake-failure",
	});
	const read = spyOn(workerRead, "readQueryFirst").mockRejectedValueOnce(
		new Error("metadata Worker unavailable"),
	);
	try {
		const result = await service.flushRecipient("parent").catch((error) => error);
		expect(wake).toHaveBeenCalledWith("parent");
		expect(result).toBe(1);
		expect(db.select().from(runtimePublicationOutbox).all()).toHaveLength(0);
		expect(pending()).toHaveLength(1);
		expect(await service.flushRecipient("parent")).toBe(0);
		expect(wake).toHaveBeenCalledTimes(1);
	} finally {
		read.mockRestore();
	}
});

test("a completion committed while the delivery timer reads its page is still delivered", async () => {
	const service = createRuntimePublicationService(db);
	const wake = mock(() => {});
	service.setWake(wake);
	const commit = (logicalRunId: string) => {
		const run = {
			producerKind: "bash" as const,
			taskId: "shell",
			recipientId: "parent",
			logicalRunId,
		};
		service.store.reserveRunSlots(run);
		service.store.commitIntent({
			...run,
			eventKind: "completed",
			summary: logicalRunId,
			resultRef: `background_task:shell:${logicalRunId}`,
		});
		service.schedule();
	};
	const listPending = service.store.listPending;
	let reads = 0;
	let active = 0;
	let peak = 0;
	service.store.listPending = async (options) => {
		peak = Math.max(peak, ++active);
		try {
			const page = await listPending(options);
			// The page is read; what commits from here on is not in it.
			if (++reads === 1) for (let i = 0; i < 5; i++) commit(`during-${i}`);
			return page;
		} finally {
			active--;
		}
	};
	try {
		service.schedule();
		for (let i = 0; i < 200 && pending().length < 5; i++) await Bun.sleep(5);
		expect(pending().map((row) => row.text)).toEqual([0, 1, 2, 3, 4].map((i) => `during-${i}`));
		expect(db.select().from(runtimePublicationOutbox).all()).toHaveLength(0);
		expect(peak).toBe(1);
		expect(wake).toHaveBeenCalledWith("parent");
	} finally {
		service.stop();
		while (active) await Bun.sleep(1);
	}
});

describe("real Bash task producers use publication outbox", () => {
	test("101st Bash completion is terminal while full mailbox retains its intent and immutable source", async () => {
		fill();
		await startBash("last");
		expect(await tasks.markCompleted("last", "complete result")).toBe(true);
		expect((await tasks.getById("last"))?.status).toBe("completed");
		await publisher.flushRecipient("parent");
		expect(pending()).toHaveLength(100);
		const [intent] = db.select().from(runtimePublicationOutbox).all();
		expect(intent.state).toBe("pending");
		expect(intent.resultRef).toBe(
			`background_task:last:${(await tasks.getById("last"))?.logicalRunId}`,
		);
		expect((await tasks.getById("last"))?.output).toBe("complete result");
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
		expect(intent.summary).not.toContain("complete result");
	});

	test("late completion cannot steal the only released slot from earlier intent", async () => {
		fill();
		await startBash("early");
		await tasks.markCompleted("early", "earlier");
		await publisher.flushRecipient("parent");
		mailbox.cancel(pending()[0].deliveryId ?? "", "free one slot");
		await startBash("late");
		await tasks.markCompleted("late", "later");
		await publisher.flushRecipient("parent");
		const fresh = pending().filter((row) => row.metadataJson);
		expect(fresh).toHaveLength(1);
		expect(JSON.parse(fresh[0].metadataJson ?? "{}").taskId).toBe("early");
		expect(
			db
				.select()
				.from(runtimePublicationOutbox)
				.all()
				.map((row) => row.taskId),
		).toEqual(["late"]);
	});

	test("result plus publication rollback as one transaction and retry never reruns source task", async () => {
		await startBash("atomic");
		sqlite.exec(
			"CREATE TRIGGER publication_fault BEFORE UPDATE ON runtime_publication_outbox WHEN NEW.state = 'pending' BEGIN SELECT RAISE(ABORT, 'publication fault'); END;",
		);
		try {
			await expect(tasks.markCompleted("atomic", "output")).rejects.toThrow("publication fault");
		} finally {
			sqlite.exec("DROP TRIGGER publication_fault");
		}
		expect((await tasks.getById("atomic"))?.status).toBe("running");
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
		expect(await tasks.markCompleted("atomic", "output")).toBe(true);
		expect(await tasks.markCompleted("atomic", "MUST NOT REPLACE")).toBe(false);
		await publisher.flushRecipient("parent");
		await publisher.flushRecipient("parent");
		expect(pending()).toHaveLength(1);
		expect((await tasks.getById("atomic"))?.output).toBe("output");
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
	});

	test.each(["failed", "timeout", "cancelled"] as const)(
		"actual %s producer retains distinct event identity",
		async (status) => {
			await startBash(status);
			if (status === "failed") await tasks.markFailed(status, "failure");
			if (status === "timeout") await tasks.markTimedOut(status, "deadline");
			if (status === "cancelled") await tasks.markCancelled(status);
			await publisher.flushRecipient("parent");
			expect(JSON.parse(pending()[0].metadataJson ?? "{}").eventKind).toBe(
				status === "timeout" ? "timed_out" : status,
			);
			expect(await tasks.markCompleted(status, "late success")).toBe(false);
		},
	);

	test("collapsed process scheduling recovers committed intents using a fresh worker without new tasks", async () => {
		await startBash("recovered");
		await tasks.markCompleted("recovered", "durable");
		const restartedWorker = createRuntimePublicationService(db);
		expect(await restartedWorker.flushPage()).toBe(true);
		expect(await restartedWorker.flushPage()).toBe(false);
		expect(pending()).toHaveLength(1);
		expect(db.select().from(backgroundTasks).all()).toHaveLength(1);
		restartedWorker.stop();
	});

	test("Bash points to its normalized output and does not duplicate raw stdout", async () => {
		await startBash("large");
		await tasks.markCompleted("large", "x".repeat(2 * 1024 * 1024));
		const task = await tasks.getById("large");
		expect(Buffer.byteLength(task?.output ?? "")).toBeLessThan(5120);
		expect(task?.output).toContain("toolcall_");
		expect(task?.outputTruncated).toBe(true);
		expect(task?.output).toContain("No observation is needed");
		expect(db.select().from(narratorMessages).all()).toHaveLength(0);
	});

	test("Bash result retention does not reap an outbox or unadopted mailbox source", async () => {
		await startBash("retained");
		await tasks.markCompleted("retained", "result");
		db.update(backgroundTasks)
			.set({ completedAt: time })
			.where(eq(backgroundTasks.id, "retained"))
			.run();
		expect(await tasks.cleanupCompleted(0)).toBe(0);
		await publisher.flushRecipient("parent");
		expect(await tasks.cleanupCompleted(0)).toBe(0);
		db.update(narratorBufferedMessages)
			.set({ state: "materialized", adoptedAt: new Date().toISOString() })
			.run();
		expect(await tasks.cleanupCompleted(0)).toBe(1);
	});

	for (const changed of ["status", "publication"] as const)
		test(`retention rechecks a concurrent ${changed} change after its Worker observation`, async () => {
			await startBash("retained");
			await tasks.markCompleted("retained", "result");
			await publisher.flushRecipient("parent");
			db.update(backgroundTasks)
				.set({ completedAt: time })
				.where(eq(backgroundTasks.id, "retained"))
				.run();
			db.update(narratorBufferedMessages).set({ state: "materialized", adoptedAt: time }).run();
			const original = workerRead.readQuery;
			let injected = false;
			const probe = spyOn(workerRead, "readQuery").mockImplementation((async (query, options) => {
				const rows = await original(query as Parameters<typeof original>[0], options);
				if (!injected && query.toSQL().sql.includes('from "background_tasks"')) {
					expect(rows[0]).toHaveProperty("id", "retained");
					injected = true;
					if (changed === "status")
						db.update(backgroundTasks)
							.set({ status: "running" })
							.where(eq(backgroundTasks.id, "retained"))
							.run();
					else db.update(narratorBufferedMessages).set({ adoptedAt: null }).run();
				}
				return rows;
			}) as typeof workerRead.readQuery);
			try {
				const result = await tasks.cleanupCompleted(0).catch((error) => error);
				expect(injected).toBe(true);
				if (changed === "status")
					expect(result).toMatchObject({ code: "RUNTIME_READ_CONFLICT", statusCode: 409 });
				else expect(result).toBe(0);
				expect(
					db.select().from(backgroundTasks).where(eq(backgroundTasks.id, "retained")).get()?.status,
				).toBe(changed === "status" ? "running" : "completed");
			} finally {
				probe.mockRestore();
			}
		});

	test("quota rejection happens before creating a new task or consuming arrival sequence", async () => {
		// Build the quota fixture through the real reservation primitive in one transaction.
		// Repeating unrelated list broadcasts 1,000 times made setup consume the test deadline.
		const startedAt = new Date().toISOString();
		db.transaction((tx) => {
			for (let i = 0; i < L.publicationRecipientSlots - 1; i++) {
				const id = `reserved-${i}`;
				const run = publisher.newBashRun(id, "parent");
				publisher.reserve(run, tx);
				tx.insert(backgroundTasks)
					.values({
						id,
						parentNarratorId: "parent",
						logicalRunId: run.logicalRunId,
						type: "bash",
						status: "running",
						command: "true",
						startedAt,
						createdAt: startedAt,
						updatedAt: startedAt,
					})
					.run();
			}
		});
		await startBash("reserved-last");
		expect(db.select({ id: backgroundTasks.id }).from(backgroundTasks).all()).toHaveLength(
			L.publicationRecipientSlots,
		);
		expect(
			db.select({ id: runtimePublicationOutbox.id }).from(runtimePublicationOutbox).all(),
		).toHaveLength(L.publicationRecipientSlots);
		expect(
			db
				.select({ inboxSequence: narrators.inboxSequence })
				.from(narrators)
				.where(eq(narrators.id, "parent"))
				.get()?.inboxSequence,
		).toBe(0);
		await expect(startBash("rejected")).rejects.toThrow("publication capacity");
		expect(await tasks.getById("rejected")).toBeNull();
		expect(db.select({ id: backgroundTasks.id }).from(backgroundTasks).all()).toHaveLength(
			L.publicationRecipientSlots,
		);
		expect(
			db.select({ id: runtimePublicationOutbox.id }).from(runtimePublicationOutbox).all(),
		).toHaveLength(L.publicationRecipientSlots);
		expect(
			db
				.select({ inboxSequence: narrators.inboxSequence })
				.from(narrators)
				.where(eq(narrators.id, "parent"))
				.get()?.inboxSequence,
		).toBe(0);
	});
});
