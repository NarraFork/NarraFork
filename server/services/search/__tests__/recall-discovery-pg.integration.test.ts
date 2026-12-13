import { expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { withPostgres } from "../../../../tests/db/pg-test-harness";
import { createPostgresClient } from "../../../db/postgres-client";
import {
	aclGrants,
	narratorMessageRefs,
	narratorMessages,
	narratorPublicShares,
	narrators,
	narratorTurns,
	scheduledTasks,
	users,
} from "../../../db/postgres-schema";

(process.env.PG_INTEGRATION === "1" ? test : test.skip)(
	"real PG applies live Recall ACL before keyset pagination and on evidence authorization",
	async () => {
		const originalDb = { ...(await import("../../../db")) };
		let failure: unknown;
		const result = await withPostgres(async ({ port, credentials }) => {
			const host = `127.0.0.1:${port}`;
			const url = `postgres://${encodeURIComponent(credentials.user)}:${encodeURIComponent(credentials.password)}@${host}/${credentials.database}`;
			const client = createPostgresClient({ driver: "bun-sql", url, max: 1 });
			try {
				await migrate(client.db, { migrationsFolder: "drizzle-postgres" } as Parameters<
					typeof migrate
				>[1]);
				mock.module("../../../db", () => ({
					...originalDb,
					activeDatabaseBackend: "postgres",
					postgresRuntime: {
						client,
						closed: false,
						executor: { unsafe: (sql: string, params: never[]) => client.sql.unsafe(sql, params) },
					},
				}));
				const { listRecallConversations } = await import("../recall-conversations");
				const { resolveRecallAuthority } = await import("../recall-authority");
				const now = "2026-01-02T12:00:00.000Z";
				const signal = AbortSignal.timeout(15_000);
				const principal = { userId: "reader", isAdmin: false };
				await client.db.insert(users).values(
					["reader", "other"].map((id) => ({
						id,
						username: id,
						passwordHash: "test",
						createdAt: now,
					})),
				);
				await client.db.insert(narrators).values([
					{
						id: "carrier",
						ownerUserId: "reader",
						visibility: "private",
						createdAt: now,
						updatedAt: now,
					},
					{
						id: "child",
						type: "subagent",
						aclRootNarratorId: "carrier",
						createdAt: now,
						updatedAt: now,
					},
					{
						id: "hidden-target",
						ownerUserId: "other",
						visibility: "private",
						title: "发布 aBc%_",
						createdAt: now,
						updatedAt: now,
					},
					{
						id: "a-target",
						ownerUserId: "reader",
						visibility: "private",
						title: "发布 ABC%_",
						createdAt: now,
						updatedAt: now,
					},
					{
						id: "b-target",
						ownerUserId: "other",
						visibility: "private",
						title: "发布 abc%_",
						createdAt: now,
						updatedAt: now,
					},
					{
						id: "wildcard-target",
						ownerUserId: "reader",
						title: "发布 ABCxy",
						createdAt: now,
						updatedAt: now,
					},
				]);
				await client.db.insert(scheduledTasks).values({
					id: "task",
					name: "Review",
					cronExpr: "0 0 * * *",
					prompt: "Review",
					createdBy: "reader",
					createdAt: now,
					updatedAt: now,
				});
				await client.db.insert(aclGrants).values({
					id: "share-target",
					scopeType: "narrator",
					scopeId: "b-target",
					principalType: "user",
					principalId: "reader",
					capability: "read",
					createdAt: now,
				});
				const request = { title: "发布 AbC%_", from: now, to: now, limit: 1 };
				const first = await listRecallConversations(request, principal, signal);
				expect(first.map((row) => row.narratorId)).toEqual(["b-target", "a-target"]);
				const cursor = { createdAt: now, narratorId: "b-target" };
				expect(
					(await listRecallConversations({ ...request, cursor }, principal, signal)).map(
						(row) => row.narratorId,
					),
				).toEqual(["a-target"]);
				const scope = {
					narratorId: "child",
					parentNarratorId: "carrier",
					userId: "reader",
					scheduledTaskId: "task",
					sourceNarratorId: "b-target",
				};
				expect(await resolveRecallAuthority(scope, signal)).toEqual({ principal });
				const pageScope = {
					...scope,
					sourceNarratorId: undefined,
					pageNarratorIds: first.map((row) => row.narratorId),
				};
				expect(await resolveRecallAuthority(pageScope, signal)).toEqual({ principal });
				expect(await resolveRecallAuthority({ ...scope, userId: "other" }, signal)).toEqual({
					denied: "identity",
				});
				expect(
					await resolveRecallAuthority({ ...scope, sourceNarratorId: "hidden-target" }, signal),
				).toEqual({ denied: "source" });
				await client.db.insert(narratorPublicShares).values({
					id: "public",
					narratorId: "carrier",
					tokenHash: "test",
					guestName: "Guest",
					createdAt: now,
				});
				expect(await resolveRecallAuthority(scope, signal)).toEqual({ denied: "destination" });
				await client.sql.unsafe(
					"UPDATE narrator_public_shares SET revoked_at = created_at WHERE id = 'public'",
				);
				await client.sql.unsafe("DELETE FROM acl_grants WHERE id = 'share-target'");
				expect(await resolveRecallAuthority(pageScope, signal)).toEqual({ denied: "source" });
				expect(await resolveRecallAuthority(scope, signal)).toEqual({ denied: "source" });
				expect(
					(await listRecallConversations(request, principal, signal)).map((row) => row.narratorId),
				).toEqual(["a-target"]);
				return "verified";
			} catch (error) {
				failure = error;
				throw error;
			} finally {
				mock.module("../../../db", () => originalDb);
				await client.close();
			}
		});
		if (failure) throw failure;
		expect(result).toBe("verified");
	},
	120_000,
);

(process.env.PG_INTEGRATION === "1" ? test : test.skip)(
	"real PG atomically records the trigger and resolves exact scheduled turn provenance",
	async () => {
		const originalDb = { ...(await import("../../../db")) };
		let failure: unknown;
		const result = await withPostgres(async ({ port, credentials }) => {
			const url = `postgres://${encodeURIComponent(credentials.user)}:${encodeURIComponent(credentials.password)}@127.0.0.1:${port}/${credentials.database}`;
			const client = createPostgresClient({ driver: "bun-sql", url, max: 1 });
			try {
				await migrate(client.db, { migrationsFolder: "drizzle-postgres" } as Parameters<
					typeof migrate
				>[1]);
				const disabledSqlite = new Proxy(
					{},
					{
						get: () => {
							throw new Error("PG turn persistence must not touch SQLite");
						},
					},
				);
				mock.module("../../../db", () => ({
					...originalDb,
					db: disabledSqlite,
					sqlite: disabledSqlite,
					activeDatabaseBackend: "postgres",
					postgresRuntime: { client, closed: false },
				}));
				const turns = await import("../../narrator-turns");
				const now = "2026-01-02T12:00:00.000Z";
				await client.db
					.insert(narrators)
					.values(["scheduled", "other"].map((id) => ({ id, createdAt: now, updatedAt: now })));
				const append = async (id: string, seq: number, turnId: string | null = null) => {
					await client.db.insert(narratorMessages).values({
						id,
						narratorId: "scheduled",
						role: "user",
						contentJson: [],
						createdAt: now,
						turnId,
					});
					await client.db.insert(narratorMessageRefs).values({
						id: `ref-${id}`,
						narratorId: "scheduled",
						messageId: id,
						seq,
					});
				};
				const origin = { taskId: "task", logicalRunId: "pg-run", userId: "reader" };
				await append("older-input", 1);
				await append("scheduled-input", 2);
				const turnId = await turns.startTurnForRuntime("scheduled", origin);
				if (!turnId) throw new Error("Expected PostgreSQL turn persistence");
				expect(turns.activeTurnId("scheduled")).toBe(turnId);
				expect(await turns.readScheduledTurnOrigin("scheduled", "scheduled-input")).toEqual(origin);
				expect(await turns.readScheduledTurnOrigin("scheduled", "older-input")).toBeUndefined();
				expect(await turns.readScheduledTurnOrigin("other", "scheduled-input")).toBeUndefined();
				turns.recordTurnStep("scheduled", "example-model", { inputTokens: 3 });
				turns.recordTurnToolCall("scheduled");
				await append("same-turn-output", 3, turnId);
				await turns.endTurnForRuntime("scheduled", turnId, {
					status: "completed",
					stopReason: "end_turn",
				});
				expect(turns.activeTurnId("scheduled")).toBeNull();
				expect(await turns.readScheduledTurnOrigin("scheduled", "same-turn-output")).toEqual(
					origin,
				);
				const [closed] = await client.db
					.select()
					.from(narratorTurns)
					.where(eq(narratorTurns.id, turnId));
				expect(closed).toMatchObject({
					status: "completed",
					triggerMessageId: "scheduled-input",
					stopReason: "end_turn",
					stepCount: 1,
					toolCallCount: 1,
					usageJson: { $scheduledRun: origin, "example-model": { inputTokens: 3 } },
				});

				await append("human-input", 4);
				const ordinary = await turns.startTurnForRuntime("scheduled");
				expect(ordinary).toBeString();
				turns.recordTurnStep("scheduled", "$scheduledRun", { inputTokens: 1 });
				await turns.endTurnForRuntime("scheduled", ordinary, {
					status: "completed",
					stopReason: "end_turn",
				});
				expect(await turns.readScheduledTurnOrigin("scheduled", "human-input")).toBeUndefined();
				expect(await turns.readScheduledTurnOrigin("scheduled", "scheduled-input")).toEqual(origin);

				const { createPostgresRuntimeQueue } = await import(
					"../../agent-runtime/postgres-runtime-queue"
				);
				const { readScheduledInputReceipt } = await import("../../narrator-buffer");
				const queue = createPostgresRuntimeQueue(client.db);
				const queued = await queue.mailbox.admitUserBuffered(
					{
						narratorId: "scheduled",
						kind: "user_input",
						text: "schedule from queue",
						projectedByteSize: 19,
						createdBy: "reader",
						scheduledTaskId: "task",
						metadata: { executionIntent: { scheduledTaskId: "task", literal: true } },
					},
					{ position: "back", frontOrder: "stack" },
				);
				if (queued.status !== "accepted")
					throw new Error("PostgreSQL did not accept scheduled input");
				expect(queued.delivery.sourceKey).toBe("scheduled-task:task");
				const claimant = { token: "worker-rebuilt", epoch: "fresh-epoch" };
				const claimed = await queue.mailbox.claimEligibleHead("scheduled", claimant);
				if (!claimed || claimed.id !== queued.delivery.id)
					throw new Error("No scheduled head to recover");
				const recoveryMessageId = claimed.recipientMessageId!;
				expect(await readScheduledInputReceipt("scheduled", recoveryMessageId)).toBeUndefined();
				await queue.mailbox.materialize(
					{ id: claimed.id, narratorId: "scheduled", ...claimant },
					async (tx) => {
						await tx.insert(narratorMessages).values({
							id: recoveryMessageId,
							narratorId: "scheduled",
							role: "user",
							contentJson: [],
							createdAt: now,
						});
						await tx.insert(narratorMessageRefs).values({
							id: "ref-pg-recovery",
							narratorId: "scheduled",
							messageId: recoveryMessageId,
							seq: 5,
						});
						return { messageId: recoveryMessageId, refId: "ref-pg-recovery" };
					},
				);
				expect(await readScheduledInputReceipt("scheduled", recoveryMessageId)).toEqual({
					scheduledTaskId: "task",
					userId: "reader",
				});
				expect(await readScheduledInputReceipt("other", recoveryMessageId)).toBeUndefined();

				await append("reject-trigger", 6);
				await client.sql.unsafe(
					"ALTER TABLE narrator_messages ADD CHECK (id <> 'reject-trigger' OR turn_id IS NULL)",
				);
				expect(await turns.startTurnForRuntime("scheduled", origin)).toBeNull();
				expect(turns.activeTurnId("scheduled")).toBeNull();
				expect(await client.db.select().from(narratorTurns)).toHaveLength(2);
				expect(await turns.readScheduledTurnOrigin("scheduled", "reject-trigger")).toBeUndefined();
				return "verified";
			} catch (error) {
				failure = error;
				throw error;
			} finally {
				mock.module("../../../db", () => originalDb);
				await client.close();
			}
		});
		if (failure) throw failure;
		expect(result).toBe("verified");
	},
	120_000,
);
