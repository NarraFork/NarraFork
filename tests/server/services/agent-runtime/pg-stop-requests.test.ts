/**
 * Requests of stopped sessions (`agent-runtime/stop-requests.ts`) on PostgreSQL: the notice, the
 * request and what takes it back go through the PG runtime queue, and are read on PostgreSQL.
 * The rules themselves are tested on SQLite in `dispatch-receipts.test.ts`.
 *
 * `PG_INTEGRATION=1` means PostgreSQL really has to run, as in the sibling suites.
 */
import { afterAll, expect, mock, test } from "bun:test";
import { asc } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { createPostgresClient } from "../../../../server/db/postgres-client";
import {
	agentMessageTasks,
	narratorBufferedMessages,
	narratorCommunicationNodes,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
} from "../../../../server/db/postgres-schema";
import type { MessageTaskAction } from "../../../../server/services/agent-runtime/mailbox-types";
import { withPostgres } from "../../../db/pg-test-harness";

const poison = (handle: string) =>
	new Proxy(
		{},
		{
			get: (_target, prop) => {
				throw new Error(`SQLite "${handle}" touched on the PostgreSQL path (${String(prop)})`);
			},
		},
	);
type Unsafe = ReturnType<typeof createPostgresClient>["sql"]["unsafe"];
const postgresRuntime = { closed: false, executor: { unsafe: undefined as unknown as Unsafe } };
mock.module("../../../../server/db", () => ({
	db: poison("db"),
	sqlite: poison("sqlite"),
	activeDatabaseBackend: "postgres",
	postgresRuntime,
}));
// Background work and questions are not read from PostgreSQL yet.
mock.module("../../../../server/services/agent-runtime/pending-wake", () => ({
	hasPendingSessionWake: async () => false,
}));

const { createPostgresRuntimeQueue, setPostgresRuntimeQueue } =
	await import("../../../../server/services/agent-runtime/postgres-runtime-queue");

afterAll(() => setPostgresRuntimeQueue(undefined));

test.skipIf(process.env.PG_INTEGRATION !== "1")(
	"a stopped session asks once, and is answered, renewed and taken back on PostgreSQL",
	async () => {
		const outcome = await withPostgres(async ({ port, credentials }) => {
			const url = `postgres://${credentials.user}:${credentials.password}@127.0.0.1:${port}/${credentials.database}`;
			const client = createPostgresClient({ driver: "bun-sql", url, max: 4 });
			try {
				await exercise(client);
				return "verified";
			} catch (error) {
				// The harness reduces a callback failure to one line.
				console.error("stop requests on PostgreSQL failed:", error);
				throw error;
			} finally {
				await client.close();
			}
		});
		expect(outcome).toBe("verified");
	},
	120_000,
);

async function exercise(client: ReturnType<typeof createPostgresClient>) {
	const { db } = client;
	await migrate(db, { migrationsFolder: "drizzle-postgres" });
	const at = new Date().toISOString();
	await db.insert(users).values({ id: "u", username: "u", passwordHash: "x", createdAt: at });
	for (const [id, parent] of [
		["boss", null],
		["child", "boss"],
		["helper", "boss"],
	] as const) {
		await db.insert(narrators).values({
			id,
			title: id,
			type: parent ? "subagent" : "primary",
			variant: parent ? "subagent:general" : "primary",
			ownerUserId: "u",
			aclRootNarratorId: parent,
			parentNarratorId: parent,
			createdAt: at,
			updatedAt: at,
		});
		await db.insert(narratorCommunicationNodes).values({
			narratorId: id,
			parentNarratorId: parent,
			originalParentNarratorId: parent,
			version: 1,
		});
	}
	const queue = createPostgresRuntimeQueue(db);
	await queue.activateLegacyAdmission({ timeoutMs: 60_000 });
	setPostgresRuntimeQueue(queue);
	postgresRuntime.executor.unsafe = client.sql.unsafe.bind(client.sql) as Unsafe;
	const inbox = await import("../../../../server/services/agent-runtime/inbox");
	const { createAgentMessageDelivery } =
		await import("../../../../server/services/agent-message-delivery");
	const { awaitsOwnDispatch, reportUndeliveredDispatches } =
		await import("../../../../server/services/agent-runtime/dispatch-receipts");
	const { listAgentMessageTasks } =
		await import("../../../../server/services/agent-message-task-view");

	let serial = 0;
	const toolCall = async (narratorId: string, toolName: string) => {
		const id = `call-${++serial}`;
		const createdAt = new Date().toISOString();
		await db
			.insert(narratorMessages)
			.values({ id, narratorId, role: "assistant", contentJson: [], createdAt });
		await db.insert(narratorToolCalls).values({
			id: `${id}-tool`,
			narratorId,
			messageId: id,
			toolUseId: `${id}-use`,
			toolName,
			executionAttempt: 1,
			executionIdentityVersion: 1,
			createdAt,
		});
		return id;
	};
	const send = async (from: string, to: string, text: string, messageTask?: MessageTaskAction) => {
		const id = await toolCall(from, "Send");
		const delivery = createAgentMessageDelivery(
			to,
			{ id: from, title: from, label: from, type: "general", isParent: false },
			`${id}-use`,
			text,
			{ toolCallId: `${id}-tool`, attempt: 1 },
		);
		const result = await inbox.enqueueInboxAgent(delivery, text, { messageTask });
		expect(result.status).toBe("accepted");
		return result.delivery.recipientMessageId as string;
	};
	/** The session has read its inbox. */
	const read = (id: string) =>
		client.sql.unsafe(
			"UPDATE narrator_buffered_messages SET state = 'materialized' WHERE narrator_id = $1 AND state = 'queued'",
			[id],
		);
	const stops = async (words: string) => {
		await read("child");
		await reportUndeliveredDispatches("child", "ended", "en", undefined, words);
	};
	const notices = async () =>
		(
			await db
				.select()
				.from(narratorBufferedMessages)
				.orderBy(asc(narratorBufferedMessages.arrivalSeq))
		).filter(
			(row) => row.kind === "task_notice" && row.narratorId === "boss" && row.state === "queued",
		);
	const open = async () =>
		(await db.select().from(agentMessageTasks))
			.filter((task) => task.receiptInboxId === null)
			.map((task) => `${task.senderId}>${task.recipientId}`)
			.sort();

	const dispatched = await send("boss", "child", "write the tests", {
		kind: "assign",
		text: "write the tests",
	});
	await stops("I wait for the change");
	const [request] = await notices();
	expect(request.text).toContain("> I wait for the change");
	expect(request.text).toContain(`Send({ resolve: "${request.recipientMessageId}"`);
	expect(await open()).toEqual(["boss>child", "child>boss"]);
	expect(await awaitsOwnDispatch("boss")).toBe(false);

	// "Not yet", and no debt of the assigner either.
	await read("boss");
	for (let round = 0; round < 3; round++) {
		await send("boss", "child", "not yet");
		await stops("still waiting");
	}
	await reportUndeliveredDispatches("boss", "ended", "en", undefined, "later");
	expect(await notices()).toHaveLength(0);
	expect(await open()).toEqual(["boss>child", "child>boss"]);

	// Handed over with a plain message: work done since renews the one request.
	await send("boss", "child", "the change is in");
	await read("child");
	await toolCall("child", "Bash");
	await stops("All 12 pass");
	const [renewed, ...rest] = await notices();
	expect(rest).toHaveLength(0);
	expect(renewed.text).toContain("> All 12 pass");
	expect(await open()).toEqual(["boss>child", "child>boss"]);

	// Unread, a message of the assigner takes it back; answered, the next stop asks anew.
	await send("boss", "child", "one more change");
	expect(await notices()).toHaveLength(0);
	expect(await open()).toEqual(["boss>child"]);
	await stops("I wait for a fix");
	const [again] = await notices();
	await read("boss");
	await send("boss", "child", "the fix", {
		kind: "resolve",
		sourceMessageId: again.recipientMessageId as string,
	});
	expect(await open()).toEqual(["boss>child"]);

	// A third session's message, then the receipt.
	await stops("I wait for the schema");
	await read("boss");
	await send("helper", "child", "the schema");
	await stops("done with it");
	expect(await notices()).toHaveLength(1);
	expect(
		(await listAgentMessageTasks("boss")).tasks.filter((t) => !t.receiptMessageId),
	).toHaveLength(2);
	await client.sql.unsafe("UPDATE narrators SET status = 'archived' WHERE id = 'child'");
	expect(
		(await listAgentMessageTasks("boss")).tasks.filter((t) => !t.receiptMessageId),
	).toHaveLength(1);
	await client.sql.unsafe("UPDATE narrators SET status = 'idle' WHERE id = 'child'");
	await send("child", "boss", "all pass", { kind: "resolve", sourceMessageId: dispatched });
	expect(await open()).toEqual([]);
	expect(await notices()).toHaveLength(0);
}
