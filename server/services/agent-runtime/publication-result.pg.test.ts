import { expect, test } from "bun:test";
import { desc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { withPostgres } from "../../../tests/db/pg-test-harness";
import { createPostgresClient } from "../../db/postgres-client";
import {
	backgroundTasks,
	narratorBufferedMessages as mailbox,
	narratorMessages as messages,
	narrators,
	runtimePublicationOutbox as outbox,
	narratorMessageRefs as refs,
	narratorToolCalls as toolCalls,
} from "../../db/postgres-schema";
import { pgToolOutputJson } from "../tool-call-output";
import { createPostgresRuntimePublication } from "./postgres-runtime-publication";
import { createPostgresRuntimeQueue } from "./postgres-runtime-queue";

const PG_ENABLED = process.env.PG_INTEGRATION === "1";
(PG_ENABLED ? test : test.skip)(
	"real PG journal: actor/task share one reserved run and Await reads only exact terminal/bounded deferred results",
	async () => {
		let callbackError: unknown;
		const result = await withPostgres(async ({ port, credentials }) => {
			const url = `postgres://${encodeURIComponent(credentials.user)}:${encodeURIComponent(credentials.password)}@127.0.0.1:${port}/nf_harness`;
			const client = createPostgresClient({ driver: "bun-sql", url });
			try {
				const db = client.db;
				await migrate(db, { migrationsFolder: "drizzle-postgres" } as Parameters<
					typeof migrate
				>[1]);
				const queue = createPostgresRuntimeQueue(db);
				const engine = createPostgresRuntimePublication(
					db,
					queue,
					{ legacyReaders: new Map() },
					{ summarize: (text) => text.slice(0, 600), snapshotBytes: 64 * 1024 },
				);
				const now = new Date().toISOString();
				await db.insert(narrators).values([
					{ id: "parent", createdAt: now, updatedAt: now },
					{
						id: "actor",
						type: "subagent",
						variant: "subagent:general",
						parentNarratorId: "parent",
						status: "idle",
						createdAt: now,
						updatedAt: now,
					},
				]);
				async function message(
					id: string,
					text: string,
					role: "assistant" | "system" = "assistant",
				) {
					const top = await db
						.select({ seq: refs.seq })
						.from(refs)
						.where(eq(refs.narratorId, "actor"))
						.orderBy(desc(refs.seq))
						.limit(1);
					await db.insert(messages).values({
						id,
						narratorId: "actor",
						role,
						contentText: text,
						contentJson: [{ type: "text", text }],
						createdAt: now,
					});
					await db.insert(refs).values({
						id: `ref:${id}`,
						narratorId: "actor",
						messageId: id,
						seq: (top[0]?.seq ?? -1) + 1,
					});
				}
				const start = async () =>
					(
						await engine.startRun({
							narratorId: "actor",
							binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
						})
					).publication!;
				const taskRow = () => ({
					id: "actor",
					parentNarratorId: "parent",
					type: "agent" as const,
					status: "running" as const,
					subagentNarratorId: "actor",
					startedAt: now,
					createdAt: now,
					updatedAt: now,
				});
				await message("old-history", "OLD HISTORY RESULT");
				await message("old-compact", "OLD COMPACT SUMMARY", "system");
				const first = await start();
				expect(await engine.readRunPublicationState(first)).toEqual({ state: "reserved" });
				expect(
					await engine.readRunPublicationState({
						producerKind: "agent",
						taskId: "actor",
						logicalRunId: "never-registered",
						recipientId: "parent",
					}),
				).toEqual({ state: "none" });
				expect(await engine.readAgentTerminalResult(first)).toBeNull();
				expect(
					await engine.readAgentTerminalResult(first, { settledRunId: first.logicalRunId }),
				).toBeNull();
				await message("first-output", "FIRST RUN OUTPUT");
				const before = await db.select().from(outbox);
				const adopted = (
					await engine.startRun({
						narratorId: "actor",
						taskRow: taskRow(),
						binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
					})
				).publication!;
				expect(adopted).toEqual(first);
				expect((await db.select().from(backgroundTasks))[0]?.logicalRunId).toBe(first.logicalRunId);
				expect(await db.select().from(outbox)).toEqual(before);
				expect(await engine.readAgentTerminalResult(first)).toBeNull();
				expect(
					await engine.readAgentTerminalResult(first, { settledRunId: first.logicalRunId }),
				).toEqual({ output: "FIRST RUN OUTPUT", sourceResultRef: "message:first-output" });
				await db.update(narrators).set({ status: "working" }).where(eq(narrators.id, "actor"));
				expect(
					await engine.readAgentTerminalResult(first, { settledRunId: first.logicalRunId }),
				).toBeNull();
				await db.update(narrators).set({ status: "idle" }).where(eq(narrators.id, "actor"));
				await expect(
					engine.startRun({
						narratorId: "actor",
						resumeRunId: "explicit-stale",
						taskRow: { ...taskRow(), id: "unused" },
						binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
					}),
				).rejects.toThrow("Stale logical run recovery");
				const second = await start();
				expect(second.logicalRunId).not.toBe(first.logicalRunId);
				expect((await db.select().from(backgroundTasks))[0]?.logicalRunId).toBe(
					second.logicalRunId,
				);
				expect(
					await engine.readAgentTerminalResult(first, { settledRunId: first.logicalRunId }),
				).toBeNull();
				await engine.commitAgentTerminal({
					run: first,
					eventKind: "completed",
					text: "FIRST FINAL",
					summary: "done",
				});
				expect(await engine.readRunPublicationState(first)).toEqual({
					state: "settled",
					eventKind: "completed",
				});
				// An active parent projection is settled by the composite, while the already
				// published same-kind terminal remains a duplicate.
				await db.insert(messages).values({
					id: "parent-tool-message",
					narratorId: "parent",
					role: "assistant",
					contentJson: [],
					createdAt: now,
				});
				await db.insert(toolCalls).values({
					id: "parent-tool-call",
					narratorId: "parent",
					messageId: "parent-tool-message",
					toolUseId: "test-tool-use",
					toolName: "Agent",
					inputJson: {},
					status: "running",
					executionAttempt: 1,
					createdAt: now,
				});
				const repeated = await engine.commitAgentTerminal({
					run: first,
					eventKind: "completed",
					text: "FIRST FINAL",
					summary: "done",
					toolConclusion: {
						toolCallId: "parent-tool-call",
						messageId: "parent-tool-message",
						toolUseId: "test-tool-use",
						attempt: 1,
						output: "RECOVERED PARENT RESULT",
						status: "success",
					},
				});
				expect(repeated.status).toBe("duplicate");
				expect(
					(
						await db
							.select({ status: toolCalls.status, outputJson: pgToolOutputJson })
							.from(toolCalls)
					)[0],
				).toMatchObject({
					status: "success",
					outputJson: "RECOVERED PARENT RESULT",
				});
				const terminalConclusion = {
					toolCallId: "parent-tool-call",
					messageId: "parent-tool-message",
					toolUseId: "test-tool-use",
					attempt: 1,
					output: "MUST NOT REPLACE TERMINAL RESULT",
					status: "success" as const,
					onlyIfActive: true,
				};
				await engine.commitAgentTerminal({
					run: first,
					eventKind: "completed",
					text: "FIRST FINAL",
					summary: "done",
					toolConclusion: terminalConclusion,
				});
				expect(
					(await db.select({ outputJson: pgToolOutputJson }).from(toolCalls))[0]?.outputJson,
				).toBe("RECOVERED PARENT RESULT");
				await db.delete(toolCalls);
				const missingParent = await engine.commitAgentTerminal({
					run: first,
					eventKind: "completed",
					text: "FIRST FINAL",
					summary: "done",
					toolConclusion: terminalConclusion,
				});
				expect(missingParent.status).toBe("duplicate");
				expect(await engine.readAgentTerminalResult(first)).toEqual({
					output: "FIRST FINAL",
					sourceResultRef: "message:first-output",
				});
				await queue.outbox.transferNext("parent", "agent");
				const delivery = (await db.select().from(mailbox))[0];
				if (!delivery?.deliveryId) throw new Error("missing delivery");
				await queue.mailbox.cancel(delivery.deliveryId, "user cancelled notice");
				expect(await engine.readAgentTerminalResult(first)).toEqual({
					output: "FIRST FINAL",
					sourceResultRef: "message:first-output",
				});
				await queue.outbox.consumeAwaitedTerminal(first);
				await db.delete(mailbox);
				expect(await engine.readRunPublicationState(first)).toEqual({ state: "settled" });
				expect(await engine.readAgentTerminalResult(first)).toEqual({
					output: "FIRST FINAL",
					sourceResultRef: "message:first-output",
				});
				expect(await engine.readAgentTerminalResult(second)).toBeNull();
				expect(
					await engine.readAgentTerminalResult(second, { settledRunId: second.logicalRunId }),
				).toBeNull();
				await message("second-output", `SECOND RUN ${"x".repeat(300_000)}`);
				expect(await engine.readAgentTerminalResult(second)).toBeNull();
				expect(
					(await engine.readAgentTerminalResult(second, { settledRunId: second.logicalRunId }))
						?.output,
				).toHaveLength(12_000);
				expect(
					await engine.readAgentTerminalResult(second, { settledRunId: first.logicalRunId }),
				).toBeNull();
				await db
					.update(messages)
					.set({
						originalContentJson: [{ type: "text", text: "ORIGINAL SECOND OUTPUT" }],
						contentText: "EDITED",
					})
					.where(eq(messages.id, "second-output"));
				expect(
					await engine.readAgentTerminalResult(second, { settledRunId: second.logicalRunId }),
				).toEqual({ output: "ORIGINAL SECOND OUTPUT", sourceResultRef: "message:second-output" });
				await engine.commitAgentTerminal({
					run: second,
					eventKind: "completed",
					text: "SECOND FINAL",
					summary: "done",
				});
				expect(await engine.readAgentTerminalResult(second)).toEqual({
					output: "SECOND FINAL",
					sourceResultRef: "message:second-output",
				});
				await db.delete(backgroundTasks).where(eq(backgroundTasks.id, "actor"));
				const third = (
					await engine.startRun({
						narratorId: "actor",
						taskRow: taskRow(),
						binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
					})
				).publication!;
				expect(third.logicalRunId).not.toBe(second.logicalRunId);
				expect(await engine.readAgentTerminalResult(third)).toBeNull();
				expect(
					await engine.readAgentTerminalResult(third, { settledRunId: third.logicalRunId }),
				).toBeNull();
				await engine.commitAgentTerminal({
					run: third,
					eventKind: "failed",
					text: "EARLY FAILURE",
					summary: "failed",
				});
				expect(await engine.readRunPublicationState(third)).toEqual({
					state: "settled",
					eventKind: "failed",
				});
				expect(await engine.readAgentTerminalResult(third)).toEqual({ output: "EARLY FAILURE" });
				await queue.outbox.consumeAwaitedTerminal(third);
				await db.delete(backgroundTasks).where(eq(backgroundTasks.id, "actor"));
				const fourth = (
					await engine.startRun({
						narratorId: "actor",
						taskRow: taskRow(),
						binding: { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } },
					})
				).publication!;
				expect(fourth.logicalRunId).not.toBe(third.logicalRunId);
				expect(await engine.readAgentTerminalResult(fourth)).toBeNull();
				expect(await engine.readAgentTerminalResult(third)).toEqual({ output: "EARLY FAILURE" });
				// Foreground-only deferred outcome: no task row can serve as a fallback source.
				await db.delete(backgroundTasks).where(eq(backgroundTasks.id, "actor"));
				await message("foreground-deferred-source", `FG OUTPUT ${"x".repeat(40_000)}`);
				const read = await engine.readAgentTerminalResult(fourth, {
					settledRunId: fourth.logicalRunId,
				});
				expect(read?.sourceResultRef).toBe("message:foreground-deferred-source");
				expect(read?.output).toContain("Output truncated.");
				await start(); // Read→consume race: actor has already moved to another run.
				await message("future-fg-source", "FUTURE FG OUTPUT");
				await queue.outbox.consumeAwaitedTerminal(fourth, {
					sourceResultRef: read?.sourceResultRef,
				});
				expect((await engine.readAgentTerminalResult(fourth))?.sourceResultRef).toBe(
					"message:foreground-deferred-source",
				);
				await engine.commitAgentTerminal({
					run: fourth,
					eventKind: "completed",
					text: `FG OUTPUT ${"x".repeat(40_000)}`,
					summary: "done",
				});
				const stored = (
					await db
						.select()
						.from(messages)
						.where(eq(messages.id, `publication-result:${fourth.logicalRunId}`))
				)[0];
				const body = stored?.contentJson as
					| Array<{ publicationResult?: { sourceResultRef?: string } }>
					| undefined;
				expect(body?.[0]?.publicationResult?.sourceResultRef).toBe(
					"message:foreground-deferred-source",
				);
				expect((await engine.readAgentTerminalResult(fourth))?.output).toContain(
					"Output truncated.",
				);
				// Foreground snapshot + consumption is one section: no notice, idempotent immutable result.
				const foreground = await start();
				await message("immediate-source", "IMMEDIATE FOREGROUND SOURCE");
				const input = {
					run: foreground,
					eventKind: "completed" as const,
					text: "IMMEDIATE FOREGROUND",
					summary: "done",
					delivery: "foreground" as const,
				};
				expect(await engine.commitAgentTerminal(input)).toMatchObject({
					status: "committed",
					deliveryId: null,
				});
				expect(await engine.commitAgentTerminal({ ...input, text: "DRIFT" })).toMatchObject({
					status: "duplicate",
				});
				expect(await engine.readAgentTerminalResult(foreground)).toEqual({
					output: "IMMEDIATE FOREGROUND",
					sourceResultRef: "message:immediate-source",
				});
				expect(
					await db.select().from(outbox).where(eq(outbox.logicalRunId, foreground.logicalRunId)),
				).toHaveLength(0);
				const noAssistant = await start();
				await engine.commitAgentTerminal({
					...input,
					run: noAssistant,
					eventKind: "failed",
					text: "FAILED WITHOUT ASSISTANT",
				});
				expect(await engine.readAgentTerminalResult(noAssistant)).toEqual({
					output: "FAILED WITHOUT ASSISTANT",
				});
				const atomicFailure = await start();
				await client.sql.unsafe(
					"CREATE FUNCTION reject_fg_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'foreground receipt failure'; END $$; CREATE TRIGGER reject_fg_receipt BEFORE INSERT ON runtime_awaited_terminal_consumptions FOR EACH ROW EXECUTE FUNCTION reject_fg_receipt()",
				);
				try {
					const failure = await engine.commitAgentTerminal({ ...input, run: atomicFailure }).then(
						() => null,
						(error: unknown) => error,
					);
					expect(failure).toBeInstanceOf(Error);
					expect((failure as Error & { cause?: Error }).cause?.message).toContain(
						"foreground receipt failure",
					);
					expect(
						await db
							.select()
							.from(messages)
							.where(eq(messages.id, `publication-result:${atomicFailure.logicalRunId}`)),
					).toHaveLength(0);
					expect(await engine.readAgentTerminalResult(atomicFailure)).toBeNull();
				} finally {
					await client.sql.unsafe(
						"DROP TRIGGER reject_fg_receipt ON runtime_awaited_terminal_consumptions; DROP FUNCTION reject_fg_receipt()",
					);
					await queue.outbox.releaseUnusedRunSlots(atomicFailure);
				}
				// A new background registration owns its mirror and startup terminal atomically.
				await db.insert(narrators).values({
					id: "startup-actor",
					type: "subagent",
					variant: "subagent:general",
					parentNarratorId: "parent",
					traits: ["keep"],
					backgroundResult: "previous",
					backgroundCompletedAt: now,
					createdAt: now,
					updatedAt: now,
				});
				const startupDestination = {
					narratorId: "parent",
					toolUseId: "startup-tool",
					viaTask: true as const,
				};
				const startupInput = {
					narratorId: "startup-actor",
					binding: { deliverTo: startupDestination },
					taskRow: {
						...taskRow(),
						id: "startup-actor",
						subagentNarratorId: "startup-actor",
						toolUseId: "startup-tool",
					},
				};
				const [beforeStartup] = await db
					.select()
					.from(narrators)
					.where(eq(narrators.id, "startup-actor"));
				await client.sql.unsafe(
					"CREATE FUNCTION reject_start_task() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = 'startup-actor' THEN RAISE EXCEPTION 'startup task failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER reject_start_task BEFORE INSERT ON background_tasks FOR EACH ROW EXECUTE FUNCTION reject_start_task()",
				);
				try {
					const error = await engine.startRun(startupInput).catch((error) => error);
					expect(error).toBeInstanceOf(Error);
					expect(
						(await db.select().from(narrators).where(eq(narrators.id, "startup-actor")))[0],
					).toEqual(beforeStartup);
					expect(
						await db.select().from(outbox).where(eq(outbox.taskId, "startup-actor")),
					).toHaveLength(0);
				} finally {
					await client.sql.unsafe(
						"DROP TRIGGER reject_start_task ON background_tasks; DROP FUNCTION reject_start_task()",
					);
				}
				const startup = (await engine.startRun(startupInput)).publication!;
				expect(
					(await db.select().from(narrators).where(eq(narrators.id, "startup-actor")))[0],
				).toMatchObject({
					logicalRunId: startup.logicalRunId,
					isBackground: true,
					backgroundStatus: "running",
					backgroundResult: null,
					backgroundCompletedAt: null,
					traits: ["keep", "background"],
				});
				const startupTerminal = {
					run: startup,
					eventKind: "failed" as const,
					delivery: "foreground" as const,
					text: "startup failed",
					summary: "startup failed",
					startupFailure: { deliverTo: startupDestination, assertOwner: () => {} },
				};
				await expect(
					engine.commitAgentTerminal({
						...startupTerminal,
						startupFailure: {
							...startupTerminal.startupFailure,
							deliverTo: { ...startupDestination, toolUseId: "later-tool" },
						},
					}),
				).rejects.toThrow("Stale agent startup failure");
				expect(
					(
						await db.select().from(backgroundTasks).where(eq(backgroundTasks.id, "startup-actor"))
					)[0]?.status,
				).toBe("running");
				await engine.commitAgentTerminal(startupTerminal);
				expect(
					(
						await db.select().from(backgroundTasks).where(eq(backgroundTasks.id, "startup-actor"))
					)[0]?.status,
				).toBe("failed");
				expect(
					(await db.select().from(narrators).where(eq(narrators.id, "startup-actor")))[0]
						?.backgroundStatus,
				).toBe("failed");
				expect(
					await db.select().from(outbox).where(eq(outbox.taskId, "startup-actor")),
				).toHaveLength(0);
				await db.insert(narrators).values({
					id: "held-startup-actor",
					type: "subagent",
					variant: "subagent:general",
					parentNarratorId: "parent",
					createdAt: now,
					updatedAt: now,
				});
				const heldStartup = (
					await engine.startRun({
						...startupInput,
						narratorId: "held-startup-actor",
						taskRow: {
							...startupInput.taskRow,
							id: "held-startup-actor",
							subagentNarratorId: "held-startup-actor",
						},
					})
				).publication!;
				await db
					.update(narrators)
					.set({ substatus: JSON.stringify(["taken_over"]) })
					.where(eq(narrators.id, "held-startup-actor"));
				await engine.commitAgentTerminal({
					...startupTerminal,
					run: heldStartup,
					delivery: "background",
					startupFailure: { ...startupTerminal.startupFailure, retainHeldResult: true },
				});
				expect(
					(await db.select().from(narrators).where(eq(narrators.id, "held-startup-actor")))[0],
				).toMatchObject({
					status: "idle",
					backgroundStatus: "failed",
					backgroundResult: "startup failed",
				});
				expect(
					(await db.select().from(narrators).where(eq(narrators.id, "held-startup-actor")))[0]
						?.substatus,
				).toContain("taken_over");
				expect(
					(
						await db
							.select()
							.from(backgroundTasks)
							.where(eq(backgroundTasks.id, "held-startup-actor"))
					)[0]?.status,
				).toBe("running");
				expect(await engine.readRunPublicationState(heldStartup)).toEqual({ state: "reserved" });
				await db.insert(narrators).values({
					id: "sync-held-startup-actor",
					type: "subagent",
					variant: "subagent:general",
					parentNarratorId: "parent",
					substatus: JSON.stringify(["taken_over"]),
					createdAt: now,
					updatedAt: now,
				});
				const syncHeldStartup = (
					await engine.startRun({
						...startupInput,
						narratorId: "sync-held-startup-actor",
						taskRow: {
							...startupInput.taskRow,
							id: "sync-held-startup-actor",
							subagentNarratorId: "sync-held-startup-actor",
						},
					})
				).publication!;
				await engine.commitAgentTerminal({
					...startupTerminal,
					run: syncHeldStartup,
					startupFailure: { ...startupTerminal.startupFailure, retainHeldResult: true },
				});
				expect(
					(
						await db
							.select()
							.from(backgroundTasks)
							.where(eq(backgroundTasks.id, "sync-held-startup-actor"))
					)[0]?.status,
				).toBe("failed");
				expect(
					(await db.select().from(narrators).where(eq(narrators.id, "sync-held-startup-actor")))[0]
						?.substatus,
				).toContain("taken_over");
				expect(await engine.readRunPublicationState(syncHeldStartup)).toMatchObject({
					state: "settled",
				});
				expect(
					await db.select().from(outbox).where(eq(outbox.taskId, "sync-held-startup-actor")),
				).toHaveLength(0);
				return "passed";
			} catch (error) {
				callbackError = error;
				throw error;
			} finally {
				await client.close();
			}
		});
		if (callbackError) throw callbackError;
		if (result !== "passed")
			throw new Error(`PostgreSQL harness failed: ${JSON.stringify(result)}`);
	},
	300_000,
);

(PG_ENABLED ? test : test.skip)(
	"real PG journal: a task restart adopts an unsettled run and replaces a settled one",
	async () => {
		let callbackError: unknown;
		const result = await withPostgres(async ({ port, credentials }) => {
			const url = `postgres://${encodeURIComponent(credentials.user)}:${encodeURIComponent(credentials.password)}@127.0.0.1:${port}/nf_harness`;
			const client = createPostgresClient({ driver: "bun-sql", url });
			try {
				const db = client.db;
				await migrate(db, { migrationsFolder: "drizzle-postgres" } as Parameters<
					typeof migrate
				>[1]);
				const queue = createPostgresRuntimeQueue(db);
				const engine = createPostgresRuntimePublication(
					db,
					queue,
					{ legacyReaders: new Map() },
					{ summarize: (text) => text.slice(0, 600), snapshotBytes: 64 * 1024 },
				);
				const now = new Date().toISOString();
				await db.insert(narrators).values([
					{ id: "parent", createdAt: now, updatedAt: now },
					{
						id: "actor",
						type: "subagent",
						variant: "subagent:general",
						parentNarratorId: "parent",
						status: "idle",
						createdAt: now,
						updatedAt: now,
					},
				]);
				const binding = { deliverTo: { narratorId: "parent", toolUseId: "test-tool-use" } };
				const restart = async () =>
					(await engine.startRun({ narratorId: "actor", binding, adoptRegisteredRun: true }))
						.publication!;
				const reservedTerminals = async (logicalRunId: string) =>
					(await db.select().from(outbox).where(eq(outbox.logicalRunId, logicalRunId))).filter(
						(row) => row.eventKind === "terminal" && row.state === "reserved",
					);
				const first = (await engine.startRun({ narratorId: "actor", binding })).publication!;
				// Unsettled: the restart keeps the run and its single reservation.
				expect(await restart()).toEqual(first);
				expect(await reservedTerminals(first.logicalRunId)).toHaveLength(1);
				// Settled: its terminal spent the slot, so the restart needs a new run.
				await engine.commitAgentTerminal({
					run: first,
					eventKind: "failed",
					text: "FIRST FAILURE",
					summary: "failed",
				});
				expect(await reservedTerminals(first.logicalRunId)).toHaveLength(0);
				const second = await restart();
				expect(second.logicalRunId).not.toBe(first.logicalRunId);
				expect(await reservedTerminals(second.logicalRunId)).toHaveLength(1);
				// The new run's terminal commits into its own reservation.
				expect(
					(
						await engine.commitAgentTerminal({
							run: second,
							eventKind: "completed",
							text: "SECOND ANSWER",
							summary: "done",
						})
					).status,
				).toBe("committed");
				// No task row is inserted by a restart registration.
				expect(await db.select().from(backgroundTasks)).toHaveLength(0);
				return "passed";
			} catch (error) {
				callbackError = error;
				throw error;
			} finally {
				await client.close();
			}
		});
		if (callbackError) throw callbackError;
		if (result !== "passed")
			throw new Error(`PostgreSQL harness failed: ${JSON.stringify(result)}`);
	},
	300_000,
);
