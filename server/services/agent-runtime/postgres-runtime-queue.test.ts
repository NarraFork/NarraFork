/**
 * Unit coverage for the PostgreSQL runtime queue adapter that needs NO database:
 * the boundary behavior (whole-section retry + conflict vocabulary), the fail-closed
 * legacy surface, the schema probe, and the composition-root binding.
 *
 * The fake `db` rejects from `transaction()` BEFORE the section runs, so no drizzle
 * query-builder chain is exercised here — that is deliberate. Statement semantics
 * (SKIP LOCKED claim, idempotent enqueue, materialize, outbox transfer) are verified
 * against a real PostgreSQL in
 * `tests/server/services/agent-runtime/pg-runtime-queue-adapter.test.ts`; this file
 * pins everything that is true regardless of the engine answering.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { WriteConflictError } from "@server/db/backend/write-port";
import type { SQL } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { PgDialect } from "drizzle-orm/pg-core";
import { setKnowledgeWriteStore } from "../knowledge/store";
import { composePostgresStores } from "../postgres-composition";
import { setProjectReadAdapter } from "../read";
import { setRegistrationAccountStore } from "../registration/store";
import { unbindPostgresSearchClientForTests } from "../search/postgres-store";
import { requirePublicationTx } from "./postgres-runtime-publication";
import {
	createPostgresRuntimeQueue,
	getPostgresRuntimeQueue,
	LegacySourceChangedError,
	probeRuntimeQueueSchema,
	requirePostgresRuntimeQueue,
	RuntimeQueueSchemaPendingError,
	setPostgresRuntimeQueue,
} from "./postgres-runtime-queue";

/** Bun SQL shape: the server SQLSTATE rides on `errno` (see pg-errors.ts). */
function pgError(sqlstate: string, message = `pg ${sqlstate}`): Error {
	return Object.assign(new Error(message), { errno: sqlstate });
}

/** Minimal thenable standing in for an awaited drizzle select chain. */
function fakeSelect(rows: unknown[]) {
	const chain: Record<string, unknown> = {};
	for (const method of ["from", "where", "limit", "orderBy", "for"]) chain[method] = () => chain;
	// intentional thenable — it stands in for drizzle's awaited query builder
	chain.then = (
		onFulfilled?: (value: unknown[]) => unknown,
		onRejected?: (reason: unknown) => unknown,
	) => Promise.resolve(rows).then(onFulfilled, onRejected);
	return chain;
}

function fakeDb(options: {
	/** Each call to `transaction` rejects with the next error (last one repeats). */
	errors: unknown[];
	selectRows?: unknown[];
	attempts: { count: number };
	transactionConfigs?: unknown[];
}): BunSQLDatabase {
	return {
		transaction: (_work: unknown, config: unknown) => {
			options.transactionConfigs?.push(config);
			options.attempts.count += 1;
			const error = options.errors[Math.min(options.attempts.count - 1, options.errors.length - 1)];
			return Promise.reject(error);
		},
		select: () => fakeSelect(options.selectRows ?? []),
	} as unknown as BunSQLDatabase;
}

// `withPgRetry` waits 50/100/200 ms (with jitter) between whole-section retries. Those waits are
// the only timers in this file; collapse them so the retry-count assertions do not sleep.
let realSetTimeout: typeof setTimeout;
let backoffSpy: ReturnType<typeof spyOn> | undefined;
beforeAll(() => {
	realSetTimeout = globalThis.setTimeout;
	const fast = Object.assign(
		(handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
			realSetTimeout(
				handler,
				delay !== undefined && delay >= 50 && delay < 400 ? 0 : delay,
				...args,
			),
		{ __promisify__: realSetTimeout.__promisify__ },
	);
	backoffSpy = spyOn(globalThis, "setTimeout").mockImplementation(fast as typeof setTimeout);
});
afterAll(() => backoffSpy?.mockRestore());

describe("postgres queue mode atomic mutations", () => {
	test("delivery receipt reads only four bounded columns by indexed identity", async () => {
		let columns: string[] = [];
		const receipt = {
			id: "m1",
			state: "materialized",
			recipientMessageId: "user-1",
			lastError: null,
		};
		const store = createPostgresRuntimeQueue({
			select: (projection: Record<string, unknown>) => {
				columns = Object.keys(projection);
				return fakeSelect([receipt]);
			},
		} as unknown as BunSQLDatabase);
		expect(await store.mailbox.readUserBufferedDeliveryReceipt("n1", "m1")).toEqual(receipt);
		expect(columns).toEqual(["id", "state", "recipientMessageId", "lastError"]);
	});
	for (const won of [true, false]) {
		test(`independent command cancellation checks observed state and revision (won=${won})`, async () => {
			let predicate: SQL | undefined;
			const tx = {
				update: () => ({
					set: () => ({
						where: (condition: SQL) => {
							predicate = condition;
							return { returning: async () => (won ? [{ id: "m1" }] : []) };
						},
					}),
				}),
			};
			const store = createPostgresRuntimeQueue({
				transaction: (section: (tx: unknown) => unknown) => section(tx),
			} as unknown as BunSQLDatabase);
			expect(
				await store.mailbox.cancel("delivery", "independent /new", {
					state: "queued",
					revision: 7,
				}),
			).toBe(won);
			if (!predicate) throw new Error("Missing cancellation predicate");
			const query = new PgDialect().sqlToQuery(predicate);
			expect(query.sql).toContain('"content_revision"');
			expect(query.sql).toContain('"state"');
			expect(query.params).toEqual(["delivery", "queued", "failed", "queued", 7]);
		});
	}
	for (const state of ["queued", "failed", "claimed"] as const) {
		for (const won of [true, false]) {
			test(`independent command hold retains payload with exact ${state} CAS (won=${won})`, async () => {
				let predicate: SQL | undefined;
				let patch: Record<string, unknown> = {};
				const metadataJson = JSON.stringify({
					stagingId: "source-staging",
					executionIntent: { controlCommand: true },
					independentNewNarratorId: "target",
				});
				const claim = { id: "m1", narratorId: "n1", token: "token", epoch: "epoch" };
				const tx = {
					update: () => ({
						set: (value: Record<string, unknown>) => {
							patch = value;
							return {
								where: (condition: SQL) => {
									predicate = condition;
									return { returning: async () => (won ? [{ id: "m1" }] : []) };
								},
							};
						},
					}),
				};
				const store = createPostgresRuntimeQueue({
					transaction: (section: (tx: unknown) => unknown) => section(tx),
				} as unknown as BunSQLDatabase);
				expect(
					await store.mailbox.holdIndependentUserCommand(
						"n1",
						"m1",
						"target",
						{ state, revision: 7, metadataJson, claim: state === "claimed" ? claim : undefined },
						"explicit retry required",
					),
				).toBe(won);
				expect(patch).toMatchObject({
					state: "failed",
					contentRevision: 8,
					claimToken: null,
					claimEpoch: null,
					claimedAt: null,
					lastError: "explicit retry required",
				});
				expect(JSON.parse(patch.metadataJson as string)).toEqual(JSON.parse(metadataJson));
				for (const field of [
					"text",
					"payloadRefJson",
					"imagesJson",
					"mediaJson",
					"textFilePathsJson",
					"fileReferencesJson",
					"commandText",
					"bashCommand",
				])
					expect(patch[field]).toBeUndefined();
				if (!predicate) throw new Error("Missing independent CAS predicate");
				const query = new PgDialect().sqlToQuery(predicate);
				expect(query.params).toEqual([
					"m1",
					"n1",
					"user_input",
					state,
					7,
					metadataJson,
					...(state === "claimed" ? ["token", "epoch"] : []),
				]);
				expect(query.sql).toContain('"content_revision"');
				if (state === "claimed") {
					expect(query.sql).toContain('"claim_token"');
					expect(query.sql).toContain('"claim_epoch"');
				}
			});
		}
	}
	test("independent hold rejects a mismatched recipient or claim before touching the database", async () => {
		const store = createPostgresRuntimeQueue({
			transaction: () => {
				throw new Error("Forbidden database access");
			},
		} as unknown as BunSQLDatabase);
		expect(
			await store.mailbox.holdIndependentUserCommand(
				"n1",
				"m1",
				"new-target",
				{
					state: "failed",
					revision: 7,
					metadataJson: JSON.stringify({ independentNewNarratorId: "original-target" }),
				},
				"retry",
			),
		).toBe(false);
		for (const claim of [
			undefined,
			{ id: "wrong", narratorId: "n1", token: "token", epoch: "epoch" },
			{ id: "m1", narratorId: "wrong", token: "token", epoch: "epoch" },
		]) {
			expect(
				await store.mailbox.holdIndependentUserCommand(
					"n1",
					"m1",
					"target",
					{ state: "claimed", revision: 7, metadataJson: null, claim },
					"retry",
				),
			).toBe(false);
		}
	});
	for (const won of [true, false]) {
		test(`independent completion CAS releases payload but retains replay and submission receipts (won=${won})`, async () => {
			let predicate: SQL | undefined;
			let patch: Record<string, unknown> = {};
			const metadataJson = JSON.stringify({
				stagingId: "source-staging",
				independentNewNarratorId: "target",
				commandTextPath: "/no-longer-needed",
				executionIntent: { controlCommand: true },
				submissionFingerprint: "fingerprint",
				submissionAttachments: [],
			});
			const tx = {
				update: () => ({
					set: (value: Record<string, unknown>) => {
						patch = value;
						return {
							where: (condition: SQL) => {
								predicate = condition;
								return { returning: async () => (won ? [{ id: "m1" }] : []) };
							},
						};
					},
				}),
			};
			const store = createPostgresRuntimeQueue({
				transaction: (section: (tx: unknown) => unknown) => section(tx),
			} as unknown as BunSQLDatabase);
			expect(
				await store.mailbox.completeIndependentUserCommand(
					"n1",
					"m1",
					"target",
					{ revision: 8, metadataJson },
					"accepted independent target",
				),
			).toBe(won);
			expect(patch).toMatchObject({
				state: "cancelled",
				contentRevision: 9,
				text: "",
				payloadRefJson: null,
				imagesJson: null,
				mediaJson: null,
				textFilePathsJson: null,
				fileReferencesJson: null,
				commandText: null,
				bashCommand: null,
				byteSize: 0,
				projectedByteSize: 0,
			});
			expect(JSON.parse(patch.metadataJson as string)).toEqual({
				independentNewNarratorId: "target",
				independentNewCompleted: true,
				stagingId: "source-staging",
				submissionFingerprint: "fingerprint",
				submissionAttachments: [],
			});
			if (!predicate) throw new Error("Missing completion predicate");
			const query = new PgDialect().sqlToQuery(predicate);
			expect(query.params).toEqual(["m1", "n1", "user_input", "failed", 8, metadataJson]);
			expect(query.sql).toContain('"content_revision"');
			expect(query.sql).toContain('"metadata_json"');
		});
	}
	test("independent completion cannot change another reserved target", async () => {
		const store = createPostgresRuntimeQueue({
			transaction: () => {
				throw new Error("Forbidden database access");
			},
		} as unknown as BunSQLDatabase);
		expect(
			await store.mailbox.completeIndependentUserCommand(
				"n1",
				"m1",
				"wrong-target",
				{ revision: 8, metadataJson: JSON.stringify({ independentNewNarratorId: "target" }) },
				"done",
			),
		).toBe(false);
	});
	test("ordinary failed retry excludes independent commands in the atomic predicate", async () => {
		let predicate: SQL | undefined;
		const tx = {
			update: () => ({
				set: () => ({
					where: (condition: SQL) => {
						predicate = condition;
						return { returning: async () => [] };
					},
				}),
			}),
		};
		const store = createPostgresRuntimeQueue({
			transaction: (section: (tx: unknown) => unknown) => section(tx),
		} as unknown as BunSQLDatabase);
		expect(await store.mailbox.retryFailed("delivery")).toBe(false);
		if (!predicate) throw new Error("Missing retry predicate");
		const query = new PgDialect().sqlToQuery(predicate);
		expect(query.sql).toContain("independentNewNarratorId");
		expect(query.sql).toContain("IS NULL");
		expect(query.params).toEqual(["delivery", "failed"]);
	});
	test("mode patches preserve payload metadata and return false for a lost CAS", async () => {
		for (const won of [true, false]) {
			let selections = 0;
			let patch: Record<string, unknown> = {};
			const row = {
				id: "m1",
				seq: 2,
				priority: true,
				contentRevision: 4,
				metadataJson: JSON.stringify({
					stagingId: "kept",
					executionIntent: { controlCommand: true },
				}),
			};
			const tx = {
				select: () =>
					fakeSelect(
						++selections === 1 ? [{ id: "n1" }] : [{ ...row, id: "older-tool", seq: -4 }, row],
					),
				update: () => ({
					set: (value: Record<string, unknown>) => {
						patch = value;
						return {
							where: () => ({ returning: () => Promise.resolve(won ? [{ id: "m1" }] : []) }),
						};
					},
				}),
			};
			const store = createPostgresRuntimeQueue({
				transaction: (section: (tx: unknown) => unknown) => section(tx),
			} as unknown as BunSQLDatabase);
			expect(await store.mailbox.updateUserBufferedMode("n1", "m1", "interrupt")).toBe(won);
			expect(patch.contentRevision).toBe(5);
			expect(patch.priority).toBe(true);
			expect(patch.seq).toBe(-5);
			expect(JSON.parse(patch.metadataJson as string)).toEqual({
				stagingId: "kept",
				queueMode: "interrupt",
				executionIntent: { controlCommand: true },
			});
			expect(patch.text).toBeUndefined();
			expect(patch.payloadRefJson).toBeUndefined();
			expect(patch.state).toBeUndefined();
		}
	});
	test("claimed or missing messages cannot mutate", async () => {
		let updates = 0;
		const store = createPostgresRuntimeQueue({
			transaction: (section: (tx: unknown) => unknown) =>
				section({
					select: () => fakeSelect([]),
					update: () => {
						updates++;
					},
				}),
		} as unknown as BunSQLDatabase);
		expect(await store.mailbox.updateUserBufferedMode("n1", "gone", "turn")).toBe(false);
		expect(updates).toBe(0);
	});
});

describe("postgres runtime queue boundary: whole-section retry and error vocabulary", () => {
	test("retryable SQLSTATE (40001) replays the whole section, then rethrows the ORIGINAL error", async () => {
		const attempts = { count: 0 };
		const error = pgError("40001", "could not serialize access");
		const store = createPostgresRuntimeQueue(fakeDb({ errors: [error], attempts }));
		const claim = { id: "m1", narratorId: "n1", token: "t", epoch: "e" };
		const failure = await store.mailbox.failClaim(claim, "boom").then(
			() => null,
			(rejected: unknown) => rejected,
		);
		// Default maxRetries is 3 retries AFTER the first attempt (pg-retry.ts).
		expect(attempts.count).toBe(4);
		// Identity is diagnostic evidence: never wrapped, never translated.
		expect(failure).toBe(error);
	});

	test("unique violation (23505) is never retried and crosses as WriteConflictError", async () => {
		const attempts = { count: 0 };
		const store = createPostgresRuntimeQueue(
			fakeDb({ errors: [pgError("23505", "duplicate key")], attempts }),
		);
		const claim = { id: "m1", narratorId: "n1", token: "t", epoch: "e" };
		const failure = await store.mailbox.failClaim(claim, "boom").then(
			() => null,
			(rejected: unknown) => rejected,
		);
		expect(attempts.count).toBe(1);
		expect(failure).toBeInstanceOf(WriteConflictError);
	});

	test("non-retryable SQLSTATE (42883) and unrecognized errors pass through untouched, once", async () => {
		for (const error of [pgError("42883", "undefined function"), new Error("socket closed")]) {
			const attempts = { count: 0 };
			const store = createPostgresRuntimeQueue(fakeDb({ errors: [error], attempts }));
			const claim = { id: "m1", narratorId: "n1", token: "t", epoch: "e" };
			const failure = await store.mailbox.failClaim(claim, "boom").then(
				() => null,
				(rejected: unknown) => rejected,
			);
			expect(attempts.count).toBe(1);
			expect(failure).toBe(error);
		}
	});

	test("enqueue turns a lost dedupe race (23505) into the duplicate receipt it raced with", async () => {
		const attempts = { count: 0 };
		const delivery = { id: "m-existing", deliveryId: "dv-1" };
		const store = createPostgresRuntimeQueue(
			fakeDb({ errors: [pgError("23505", "duplicate key")], selectRows: [delivery], attempts }),
		);
		const result = await store.mailbox.enqueue({
			kind: "user_input",
			narratorId: "n1",
			requestKey: "rk-1",
			text: "hi",
			projectedByteSize: 2,
		});
		expect(attempts.count).toBe(1);
		expect(result.status).toBe("duplicate");
		if (result.status === "duplicate") expect(result.delivery as unknown).toBe(delivery);
	});

	test("enqueue conflict with NO existing row rethrows the conflict — never a fabricated receipt", async () => {
		const attempts = { count: 0 };
		const store = createPostgresRuntimeQueue(
			fakeDb({ errors: [pgError("23505", "duplicate key")], selectRows: [], attempts }),
		);
		const failure = await store.mailbox
			.enqueue({
				kind: "user_input",
				narratorId: "n1",
				requestKey: "rk-1",
				text: "hi",
				projectedByteSize: 2,
			})
			.then(
				() => null,
				(rejected: unknown) => rejected,
			);
		expect(failure).toBeInstanceOf(WriteConflictError);
	});
});

describe("postgres runtime queue: legacy admission activation (real capability gate)", () => {
	const pendingColumns = [
		"background_tasks.insert_seq",
		"narrators.insert_seq",
		"narrator_tool_continuations.insert_seq",
	];

	test("default-constructed store has verified NOTHING and blocks legacy admission (activation)", async () => {
		const store = createPostgresRuntimeQueue({} as BunSQLDatabase);
		expect(store.backendId).toBe("postgres");
		expect(store.schemaReadiness).toEqual({
			insertSeqOrdinal: "unknown",
			pendingSchema: pendingColumns,
			legacyAdmission: "blocked",
		});
		for (const invoke of [
			() =>
				store.legacy.registerLegacyRunningRunSlots(
					{ producerKind: "bash", taskId: "t", recipientId: "r" },
					{ kind: "persisted_task" },
				),
			() =>
				store.legacy.registerLegacyUnknownBashFailure({
					producerKind: "bash",
					taskId: "t",
					recipientId: "r",
				}),
			() =>
				store.legacy.registerLegacyCompletedRunSlots({
					producerKind: "agent",
					taskId: "t",
					recipientId: "r",
				}),
		]) {
			const failure = await invoke().then(
				() => null,
				(rejected: unknown) => rejected,
			);
			expect(failure).toBeInstanceOf(RuntimeQueueSchemaPendingError);
			// Not probed yet: the failure names ACTIVATION, not a schema verdict.
			expect((failure as RuntimeQueueSchemaPendingError).reason).toBe("activation");
		}
	});

	/** Fake handle for activation: db.execute answers the catalog probe; db.transaction runs the capture section. */
	function fakeActivationDb(options: {
		probeTables: string[];
		maxima?: Record<string, unknown>;
		probeCalls: { count: number };
	}): BunSQLDatabase {
		return {
			transaction: (cb: (tx: unknown) => Promise<unknown>) => {
				let txExecute = 0;
				const tx = {
					execute: () => {
						txExecute += 1;
						// Timeout statements, catalog probe, lock, then the maxima capture.
						if (txExecute === 3) {
							options.probeCalls.count += 1;
							return Promise.resolve(options.probeTables.map((table_name) => ({ table_name })));
						}
						if (txExecute !== 5) return Promise.resolve([]);
						return Promise.resolve([
							options.maxima ?? { background_top: 7, narrator_top: 3, checkpoint_top: null },
						]);
					},
				};
				return cb(tx);
			},
		} as unknown as BunSQLDatabase;
	}

	test("activation probes the live catalog, captures the boundary once, then unlocks", async () => {
		const probeCalls = { count: 0 };
		const store = createPostgresRuntimeQueue(
			fakeActivationDb({
				probeTables: ["background_tasks", "narrators", "narrator_tool_continuations"],
				probeCalls,
			}),
		);
		const readiness = await store.activateLegacyAdmission();
		expect(readiness).toEqual({
			insertSeqOrdinal: "available",
			pendingSchema: [],
			legacyAdmission: "available",
		});
		expect(store.schemaReadiness.legacyAdmission).toBe("available");
		// A null top (empty table) collapses to 0 without failing activation.
		// Idempotent: a second activation does NOT re-probe or re-capture.
		const again = await store.activateLegacyAdmission();
		expect(again.legacyAdmission).toBe("available");
		expect(probeCalls.count).toBe(1);
	});

	test("activation with a missing column stays blocked with the exact pending list — and is re-runnable", async () => {
		const probeCalls = { count: 0 };
		// First probe: narrators lacks insert_seq (i.e. only two tables report it).
		const handle = { probeTables: ["background_tasks", "narrator_tool_continuations"], probeCalls };
		const db = fakeActivationDb(handle);
		const store = createPostgresRuntimeQueue(db);
		const missing = await store.activateLegacyAdmission();
		expect(missing).toEqual({
			insertSeqOrdinal: "missing",
			pendingSchema: ["narrators.insert_seq"],
			legacyAdmission: "blocked",
		});
		const failure = await store.legacy
			.registerLegacyUnknownBashFailure({ producerKind: "bash", taskId: "t", recipientId: "r" })
			.then(
				() => null,
				(rejected: unknown) => rejected,
			);
		expect(failure).toBeInstanceOf(RuntimeQueueSchemaPendingError);
		expect((failure as RuntimeQueueSchemaPendingError).reason).toBe("schema");
		expect((failure as RuntimeQueueSchemaPendingError).pendingSchema).toEqual([
			"narrators.insert_seq",
		]);
		// The schema lands; activation is re-runnable and now succeeds.
		handle.probeTables = ["background_tasks", "narrators", "narrator_tool_continuations"];
		const activated = await store.activateLegacyAdmission();
		expect(activated.legacyAdmission).toBe("available");
		expect(probeCalls.count).toBe(2);
	});

	test("activation failure rethrows and leaves the store blocked — never partially applied", async () => {
		const db = {
			transaction: () => Promise.reject(new Error("connection reset")),
		} as unknown as BunSQLDatabase;
		const store = createPostgresRuntimeQueue(db);
		const failure = await store.activateLegacyAdmission().then(
			() => null,
			(rejected: unknown) => rejected,
		);
		expect((failure as Error).message).toBe("connection reset");
		expect(store.schemaReadiness.legacyAdmission).toBe("blocked");
		expect(store.schemaReadiness.insertSeqOrdinal).toBe("unknown");
	});

	test("probeRuntimeQueueSchema reports exactly which insert_seq columns are absent", async () => {
		const probe = (tables: string[]) => ({
			unsafe: () => Promise.resolve(tables.map((table_name) => ({ table_name }))),
		});
		const missing = await probeRuntimeQueueSchema(probe(["narrators"]));
		expect(missing.insertSeqOrdinal).toBe("missing");
		expect(missing.pendingSchema).toEqual([
			"background_tasks.insert_seq",
			"narrator_tool_continuations.insert_seq",
		]);
		expect(missing.legacyAdmission).toBe("blocked");
		const available = await probeRuntimeQueueSchema(
			probe(["background_tasks", "narrators", "narrator_tool_continuations"]),
		);
		expect(available.insertSeqOrdinal).toBe("available");
		expect(available.pendingSchema).toEqual([]);
	});
});

describe("postgres runtime queue: producer-half admission/read surface (P2)", () => {
	const agentInput = {
		kind: "agent_message" as const,
		narratorId: "n1",
		text: "hello",
		projectedByteSize: 4096 + 5,
		sourceNarratorId: "sender",
		sourceToolCallId: "tc-1",
		sourceAttempt: 1,
		sourceKey: "send",
	};
	const receipt = { toolCallId: "tc-1", attempt: 1, narratorId: "sender", toolUseId: "tu-1" };

	/** Captures BOTH a synchronous validation throw and an async rejection. */
	const captureInvoke = async (invoke: () => Promise<unknown>) => {
		try {
			return await invoke().then(
				() => null,
				(rejected: unknown) => rejected,
			);
		} catch (thrown) {
			return thrown;
		}
	};

	test("admitAgentMessage rejects an invalid receipt BEFORE touching the database", async () => {
		const attempts = { count: 0 };
		const store = createPostgresRuntimeQueue(fakeDb({ errors: [], attempts }));
		for (const bad of [
			{ ...receipt, toolCallId: "" },
			{ ...receipt, attempt: 0 },
			{ ...receipt, attempt: 1.5 },
			{ ...receipt, toolUseId: "" },
		]) {
			const failure = await captureInvoke(() => store.mailbox.admitAgentMessage(agentInput, bad));
			expect(failure).toBeInstanceOf(Error);
		}
		expect(attempts.count).toBe(0);
	});

	test("admitAgentMessage turns a lost dedupe race (23505) into the duplicate it raced with", async () => {
		const attempts = { count: 0 };
		const existing = { id: "m-existing", deliveryId: "dv-1" };
		const store = createPostgresRuntimeQueue(
			fakeDb({ errors: [pgError("23505", "duplicate key")], selectRows: [existing], attempts }),
		);
		const result = await store.mailbox.admitAgentMessage(agentInput, receipt);
		expect(attempts.count).toBe(1);
		expect(result.status).toBe("duplicate");
		if (result.status === "duplicate") expect(result.delivery as unknown).toBe(existing);
	});

	test("admitAgentMessage retries a retryable SQLSTATE as ONE whole section, then rethrows", async () => {
		const attempts = { count: 0 };
		const error = pgError("40001", "could not serialize access");
		const store = createPostgresRuntimeQueue(fakeDb({ errors: [error], attempts }));
		const failure = await store.mailbox.admitAgentMessage(agentInput, receipt).then(
			() => null,
			(rejected: unknown) => rejected,
		);
		expect(attempts.count).toBe(4);
		expect(failure).toBe(error);
	});

	test("every ordinary-message and connection admission retries the whole serializable snapshot", async () => {
		for (const operation of ["enqueue", "agent", "user"] as const) {
			const attempts = { count: 0 };
			const transactionConfigs: unknown[] = [];
			const error = pgError("40001", "authorization snapshot changed");
			const store = createPostgresRuntimeQueue(
				fakeDb({ errors: [error], attempts, transactionConfigs }),
			);
			const result = await captureInvoke(() =>
				operation === "enqueue"
					? store.mailbox.enqueue(agentInput)
					: operation === "agent"
						? store.mailbox.admitAgentMessage(agentInput, receipt)
						: store.mailbox.admitUserBuffered(
								{ kind: "user_input", narratorId: "n1", text: "hello", projectedByteSize: 5 },
								{ position: "back", frontOrder: "fifo" },
							),
			);
			expect(result).toBe(error);
			expect(attempts.count).toBe(4);
			expect(transactionConfigs).toEqual(
				Array.from({ length: 4 }, () => ({ isolationLevel: "serializable" })),
			);
		}
	});

	test("a canvas must remain authorized inside each user admission attempt", async () => {
		const snapshots: unknown[] = [];
		const checks: unknown[] = [];
		const revoked = new Error("canvas no longer available");
		const store = createPostgresRuntimeQueue({
			transaction: async (work: (tx: unknown) => Promise<unknown>) => {
				const tx = { select: () => fakeSelect([]) };
				snapshots.push(tx);
				return work(tx);
			},
		} as unknown as BunSQLDatabase);
		const failure = await captureInvoke(() =>
			store.mailbox.admitUserBuffered(
				{ kind: "user_input", narratorId: "n1", text: "hi", projectedByteSize: 2 },
				{
					position: "back",
					frontOrder: "fifo",
					assertCanvasAccess: async (tx) => {
						checks.push(tx);
						if (checks.length === 1) throw pgError("40001");
						throw revoked;
					},
				},
			),
		);
		expect(failure).toBe(revoked);
		expect(snapshots).toHaveLength(2);
		expect(checks[0]).toBe(snapshots[0]);
		expect(checks[1]).toBe(snapshots[1]);
	});

	test("a serializable retry persists only the source authorized by the winning attempt", async () => {
		let attempt = 0;
		const queue = createPostgresRuntimeQueue({
			transaction: async (work: (tx: unknown) => Promise<unknown>) => {
				attempt++;
				const result = await work({
					select: () => fakeSelect([]),
					update: () => ({ set: () => ({ where: () => ({ returning: () => [{ seq: 1 }] }) }) }),
					insert: () => ({ values: (row: unknown) => ({ returning: () => [row] }) }),
				});
				if (attempt === 1) throw pgError("40001");
				return result;
			},
		} as unknown as BunSQLDatabase);
		const result = await queue.mailbox.admitUserBuffered(
			{
				kind: "user_input",
				narratorId: "n1",
				text: "hi",
				projectedByteSize: 2,
				createdBy: "author",
				metadata: { queueMode: "turn" },
			},
			{
				position: "back",
				frontOrder: "fifo",
				assertCanvasAccess: async () => ({
					origin: "canvas" as const,
					canvasId: "palette",
					sourceNarratorId: `designer-${attempt}`,
				}),
			},
		);
		if (result.status !== "accepted") throw new Error("Expected accepted canvas message");
		expect(result.delivery.createdBy).toBe("author");
		expect(JSON.parse(result.delivery.metadataJson ?? "{}")).toEqual({
			queueMode: "turn",
			canvasOrigin: { origin: "canvas", canvasId: "palette", sourceNarratorId: "designer-2" },
		});
	});

	test("admitUserBuffered shares the enqueue conflict vocabulary (23505 → duplicate)", async () => {
		const attempts = { count: 0 };
		const existing = { id: "m-existing", deliveryId: "dv-1" };
		const store = createPostgresRuntimeQueue(
			fakeDb({ errors: [pgError("23505", "duplicate key")], selectRows: [existing], attempts }),
		);
		const result = await store.mailbox.admitUserBuffered(
			{ kind: "user_input", narratorId: "n1", text: "hi", projectedByteSize: 2 },
			{ position: "front", frontOrder: "fifo" },
		);
		expect(result.status).toBe("duplicate");
		if (result.status === "duplicate") expect(result.delivery as unknown).toBe(existing);
	});

	test("updateUserBuffered validates revision and byte size BEFORE any query", async () => {
		const attempts = { count: 0 };
		const store = createPostgresRuntimeQueue(fakeDb({ errors: [], attempts }));
		const patch = {
			text: "body",
			byteSize: 4,
			payloadRefJson: null,
			imagesJson: null,
			mediaJson: null,
			textFilePathsJson: null,
			fileReferencesJson: null,
			metadataJson: "{}",
		};
		for (const invoke of [
			() => store.mailbox.updateUserBuffered("m1", "n1", patch, 0),
			() => store.mailbox.updateUserBuffered("m1", "n1", patch, 1.5),
			() => store.mailbox.updateUserBuffered("m1", "n1", { ...patch, byteSize: 1 }, 1),
		]) {
			const failure = await captureInvoke(invoke);
			expect(failure).toBeInstanceOf(Error);
		}
		expect(attempts.count).toBe(0);
	});

	test("updateUserBuffered/reorderUserPending/recordDeliveryConsumption retry as whole sections", async () => {
		for (const invoke of [
			(store: ReturnType<typeof createPostgresRuntimeQueue>) =>
				store.mailbox.updateUserBuffered(
					"m1",
					"n1",
					{
						text: "body",
						byteSize: 4,
						payloadRefJson: null,
						imagesJson: null,
						mediaJson: null,
						textFilePathsJson: null,
						fileReferencesJson: null,
						metadataJson: "{}",
					},
					1,
				),
			(store: ReturnType<typeof createPostgresRuntimeQueue>) =>
				store.mailbox.reorderUserPending("n1", ["a", "b"]),
			(store: ReturnType<typeof createPostgresRuntimeQueue>) =>
				store.mailbox.recordDeliveryConsumption(
					{ deliveryId: "d1", recipientNarratorId: "n1" },
					new Date(0).toISOString(),
				),
		]) {
			const attempts = { count: 0 };
			const error = pgError("55P03", "lock not available");
			const store = createPostgresRuntimeQueue(fakeDb({ errors: [error], attempts }));
			const failure = await invoke(store).then(
				() => null,
				(rejected: unknown) => rejected,
			);
			expect(attempts.count).toBe(4);
			expect(failure).toBe(error);
		}
	});

	test("reorderUserPending rejects invalid identity pointers BEFORE any query", async () => {
		const attempts = { count: 0 };
		const store = createPostgresRuntimeQueue(fakeDb({ errors: [], attempts }));
		const failure = await captureInvoke(() => store.mailbox.reorderUserPending("n1", ["ok", ""]));
		expect(failure).toBeInstanceOf(Error);
		expect(attempts.count).toBe(0);
	});

	test("recordDeliveryConsumption rejects an unparseable consumption time BEFORE any query", async () => {
		const attempts = { count: 0 };
		const store = createPostgresRuntimeQueue(fakeDb({ errors: [], attempts }));
		const failure = await captureInvoke(() =>
			store.mailbox.recordDeliveryConsumption(
				{ deliveryId: "d1", recipientNarratorId: "n1" },
				"not-a-date",
			),
		);
		expect(failure).toBeInstanceOf(Error);
		expect(attempts.count).toBe(0);
	});

	test("read-only probes answer directly from the handle and never open a transaction", async () => {
		const attempts = { count: 0 };
		const row = {
			state: "materialized",
			currentMessageId: "m9",
			recipientMessageId: "m0",
			kind: "task_notice",
			lastError: null,
		};
		const store = createPostgresRuntimeQueue(fakeDb({ errors: [], selectRows: [row], attempts }));
		expect(await store.mailbox.getStateById("m1", "n1")).toBe(row);
		expect(await store.mailbox.hasQueuedKind("n1", [])).toBe(false);
		expect(await store.mailbox.hasQueuedKind("n1", ["agent_message"])).toBe(true);
		expect((await store.mailbox.getById("m1")) as unknown).toBe(row);
		expect((await store.mailbox.getByStagingId("n1", "stage-1")) as unknown).toBe(row);
		expect((await store.mailbox.readRecipientRoute("n1")) as unknown).toBe(row);
		expect(await store.mailbox.listMaterializedReceipts("n1", [])).toEqual([]);
		expect(attempts.count).toBe(0);
	});
});

describe("postgres runtime queue: composition-root binding (the P2 consumption point)", () => {
	afterAll(() => {
		// Restore environment-resolved defaults, mirroring postgres-composition.test.ts, so no
		// later test file in this process keeps stubbed stores.
		setPostgresRuntimeQueue(undefined);
		setRegistrationAccountStore(undefined);
		setKnowledgeWriteStore(undefined);
		setProjectReadAdapter(undefined);
		unbindPostgresSearchClientForTests();
	});

	test("publicationTx exposes the queue-owned transaction primitives and preserves the exported legacy race error", () => {
		const db = {} as BunSQLDatabase;
		const store = createPostgresRuntimeQueue(db);
		const primitives = requirePublicationTx(store);
		expect(primitives.handle).toBe(db);
		for (const key of [
			"persistLogicalRun",
			"reserveRunSlots",
			"commitIntent",
			"registerLegacyRunningRunSlots",
			"registerLegacyUnknownBashFailure",
			"registerLegacyCompletedRunSlots",
			"freezeLegacyCompletionEvidence",
		] as const)
			expect(typeof primitives[key]).toBe("function");
		expect(new LegacySourceChangedError("race").name).toBe("LegacySourceChangedError");
	});

	test("unbound access fails closed; the seam injects a queue store whose readiness is honestly blocked", async () => {
		setPostgresRuntimeQueue(undefined);
		expect(getPostgresRuntimeQueue()).toBeUndefined();
		expect(() => requirePostgresRuntimeQueue()).toThrow(/not bound/);

		// The minimal composition seam: one stub runtime in, the queue store bound. The
		// stub's db is never queried at construction time (injection is lazy).
		composePostgresStores({
			backend: "postgres",
			client: {
				sql: { unsafe: () => Promise.resolve([]) },
				db: {},
				close: () => Promise.resolve(),
			},
			executor: { unsafe: () => Promise.resolve([]) },
			migration: { folder: "/stub" },
			probeFtsDrift: () => Promise.reject(new Error("stub")),
			readMigrationState: () => Promise.resolve([]),
			closed: false,
			close: () => Promise.resolve(),
			// stub runtime matches postgres-composition.test.ts
		} as any);

		const bound = getPostgresRuntimeQueue();
		expect(bound).toBeDefined();
		if (!bound) throw new Error("composition seam did not bind the queue store");
		expect(requirePostgresRuntimeQueue()).toBe(bound);
		// The interface P2 wires against: mailbox + outbox + legacy surfaces exist.
		for (const key of [
			"enqueue",
			"claimEligibleHead",
			"claimBatch",
			"materialize",
			"failClaim",
		] as const)
			expect(typeof bound?.mailbox[key]).toBe("function");
		for (const key of ["reserveRunSlots", "commitIntent", "transferNext", "listPending"] as const)
			expect(typeof bound?.outbox[key]).toBe("function");
		// Construction alone is NOT capability proof. Startup must explicitly activate;
		// that production caller wiring is intentionally outside this change.
		expect(bound?.schemaReadiness.insertSeqOrdinal).toBe("unknown");
		expect(bound?.schemaReadiness.legacyAdmission).toBe("blocked");
		const failure = await bound?.legacy
			.registerLegacyUnknownBashFailure({ producerKind: "bash", taskId: "t", recipientId: "r" })
			.then(
				() => null,
				(rejected: unknown) => rejected,
			);
		expect(failure).toBeInstanceOf(RuntimeQueueSchemaPendingError);
	});
});
