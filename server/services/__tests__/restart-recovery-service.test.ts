import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { testEnvironment } from "../../../tests/preload";
import { cleanDb } from "../../../tests/setup";
import {
	insertToolCalls,
	setStoredToolOutput,
	type ToolCallSeed,
} from "../../../tests/tool-output";
import {
	backgroundTasks,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	narratorTurns,
} from "../../db/schema";
import * as reads from "../../db/worker-read";
import * as pool from "../../lib/db-worker/pool";
import { getNarraforkPath } from "../../lib/narrafork-home";
import {
	beginRecoveryDiscovery,
	finishRecoveryDiscovery,
	resetRecoveryHandoffForTests,
} from "../recovery-handoff";
import { decodeRelationalToolOutputs, toolCallRowQueryOptions } from "../tool-call-output";
import { captureWorkerRejection } from "./narrator-worker-fixture";

// Use preload's isolated file DB and real manifests across simulated cold starts.
// Only the boundaries that would launch a tool/model are replaced below.
const { db, sqlite } = await import("../../db");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");
const { drainCommunicationWork } = await import("../agent-runtime/async-work");
await pool.runReadTask(sqlite.filename, {
	kind: "selectRows",
	sql: "SELECT 1",
	params: [],
	maxRows: 1,
});
// Initialize the service first to avoid its persistence facade's circular import.
await import("../narrator-service");
const recovery = await import("../restart-recovery-service");
const { toolContinuationService } = await import("../tool-continuation-service");
const { narratorPersistence } = await import("../narrator-persistence");
const coordinator = await import("../update-coordinator");
const session = await import("../narrator-session");
const now = "2026-10-07T00:00:00.000Z";
const backgroundStartOutput =
	'<background_task_id>helper</background_task_id>\n\nBackground task started. Await({ type: "agent", id: "helper" })';
const originalArgs = [...process.argv];
type RecoveredRun = NonNullable<Parameters<typeof session.continueNarrator>[4]>;
/** Every recovery start goes through the one entry: the session and its run options. */
const runs: Array<{
	narratorId: string;
	locale?: string;
	replyInUserLanguage?: boolean;
	userId?: string | null;
	run?: RecoveredRun;
}> = [];
/** Recovery that did not re-enter the session's own persisted run. */
const freshRuns: string[] = [];
const started = () => runs.map((entry) => entry.narratorId);
let executedTools = 0;

function emptyProtection() {
	return {
		narratorIds: new Set<string>(),
		toolCallIds: new Set<string>(),
		backgroundTaskIds: new Set<string>(),
	};
}

/** A run registration that delivers its result to `deliverTo` (what makes a run delegated). */
function deliveringRun(
	id: string,
	deliverTo: { narratorId: string; toolUseId: string; toolCallId?: string },
) {
	return { version: 1 as const, run: { logicalRunId: `run-${id}`, deliverTo } };
}

/**
 * By default a seeded session's run delivers to a caller that is not itself being
 * recovered (an independently mounted delegated run). Pass `runtimeRegistrationJson:
 * null` for a session that delivers to nobody.
 */
async function seedNarrator(id: string, values: Partial<typeof narrators.$inferInsert> = {}) {
	await db.insert(narrators).values({
		id,
		variant: "subagent:general",
		type: "subagent",
		status: "working",
		logicalRunId: `run-${id}`,
		runtimeRegistrationJson: deliveringRun(id, {
			narratorId: "external-caller",
			toolUseId: `use-for-${id}`,
		}),
		createdAt: now,
		updatedAt: now,
		...values,
	});
}

async function seedPrimary(id: string, values: Partial<typeof narrators.$inferInsert> = {}) {
	await seedNarrator(id, {
		type: "primary",
		variant: "primary",
		runtimeRegistrationJson: null,
		...values,
	});
}

function coldReset() {
	recovery.resetRestartRecoveryForTests();
	resetRecoveryHandoffForTests();
	coordinator.resetUpdateCoordinationForTests();
}

async function seedTool(id: string, narratorId: string, values: Partial<ToolCallSeed> = {}) {
	const messageId = `message-${id}`;
	const toolUseId = `use-${id}`;
	const toolName = values.toolName ?? "Bash";
	await db.insert(narratorMessages).values({
		id: messageId,
		narratorId,
		role: "assistant",
		contentJson: [{ type: "tool_use", id: toolUseId, name: toolName, input: {} }],
		createdAt: now,
	});
	const refs = await db.query.narratorMessageRefs.findMany({
		where: eq(narratorMessageRefs.narratorId, narratorId),
	});
	await db.insert(narratorMessageRefs).values({
		id: `ref-${id}`,
		narratorId,
		messageId,
		seq: refs.length,
	});
	insertToolCalls(db, {
		id,
		narratorId,
		messageId,
		toolUseId,
		toolName,
		inputJson: {},
		executionIdentityVersion: 1,
		executionAttempt: 1,
		status: "running",
		createdAt: now,
		...values,
	});
}

/** Authorize exactly the captured loops, not their creation relationships. */
async function snapshotRuns(...ids: string[]) {
	for (const id of ids) coordinator.registerNarratorLoop(id, "en");
	await recovery.prepareSignalRestartRecovery();
	coldReset();
}

async function seedAgent(background = false) {
	await seedNarrator("parent", {
		variant: "primary",
		type: "primary",
		runtimeRegistrationJson: null,
		status: "waiting",
		substatus: JSON.stringify(["awaiting_subagent"]),
	});
	await seedTool("agent-call", "parent", {
		toolName: "Agent",
		executionStartedAt: now,
		...(background ? { status: "success", outputJson: backgroundStartOutput } : {}),
	});
	await seedNarrator("child", {
		parentNarratorId: "parent",
		originToolCallId: "agent-call",
		runtimeRegistrationJson: deliveringRun("child", {
			narratorId: "parent",
			toolUseId: "use-agent-call",
			toolCallId: "agent-call",
		}),
	});
	if (background) {
		await db.insert(backgroundTasks).values({
			id: "background-child",
			parentNarratorId: "parent",
			subagentNarratorId: "child",
			type: "agent",
			status: "running",
			toolCallId: "agent-call",
			logicalRunId: "run-child",
			alias: "helper",
			startedAt: now,
			createdAt: now,
			updatedAt: now,
		});
	}
}

async function tool(id: string) {
	return decodeRelationalToolOutputs(
		await db.query.narratorToolCalls.findFirst({
			where: eq(narratorToolCalls.id, id),
			...toolCallRowQueryOptions(),
		}),
	);
}

beforeEach(async () => {
	await drainCommunicationWork();
	await backgroundOccupancyStore.drain();
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	recovery.resetRestartRecoveryForTests();
	resetRecoveryHandoffForTests();
	coordinator.resetUpdateCoordinationForTests();
	process.argv = originalArgs.filter((arg) => arg !== recovery.NO_AUTO_RESUME_FLAG);
	runs.length = 0;
	freshRuns.length = 0;
	executedTools = 0;
	await unlink(getNarraforkPath("restart-recovery.json")).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	spyOn(session, "continueNarrator").mockImplementation(
		async (narratorId, locale, replyInUserLanguage, userId, run) => {
			runs.push({ narratorId, locale, replyInUserLanguage, userId, run });
			// Recovery always continues the persisted run (same id, same deadline), never a new one.
			const row = await db.query.narrators.findFirst({ where: eq(narrators.id, narratorId) });
			if (!run?.recovered || (row?.logicalRunId && run.resumeRunId !== row.logicalRunId))
				freshRuns.push(narratorId);
			return { ok: true, terminal: Promise.resolve("Recovered child result") };
		},
	);
	spyOn(session, "executePersistedToolCall").mockImplementation(async () => {
		executedTools++;
		throw new Error("Unexpected tool execution in restart recovery test");
	});
	spyOn(session, "resumeBufferedMessagesIfIdle").mockResolvedValue(undefined as never);
});

afterEach(async () => {
	await drainCommunicationWork();
	await backgroundOccupancyStore.drain();
	expect(freshRuns).toEqual([]);
	process.argv = [...originalArgs];
	coordinator.resetUpdateCoordinationForTests();
	mock.restore();
});

afterAll(async () => {
	const { runtimePublication, getRuntimePublicationService } =
		await import("../agent-runtime/publication");
	runtimePublication.stop();
	getRuntimePublicationService().stop();
	await drainCommunicationWork();
	await backgroundOccupancyStore.drain();
	await closePrefixSnapshotStore();
	await pool.shutdownDbWorkerPool();
	cleanDb(sqlite);
	sqlite.close();
});

function interleaveActiveNarrator(mutate: () => void) {
	const original = reads.readQuery;
	let fired = false;
	spyOn(reads, "readQuery").mockImplementation((async (query, options) => {
		const result = await original(query as Parameters<typeof reads.readQuery>[0], options);
		const compiled = query.toSQL();
		if (
			!fired &&
			compiled.sql.includes('from "narrators"') &&
			compiled.params.includes("working")
		) {
			fired = true;
			mutate();
		}
		return result;
	}) as typeof reads.readQuery);
	return () => expect(fired).toBe(true);
}

function expectReadConflict(error: unknown) {
	expect(error).toMatchObject({ statusCode: 409, code: "RUNTIME_READ_CONFLICT" });
}

describe("restart classification Worker observations", () => {
	test("same-epoch cold permission recovery revalidates its continuation", async () => {
		await seedNarrator("owner");
		await seedTool("approval", "owner", { status: "pending" });
		await snapshotRuns("owner");
		const manifest = JSON.parse(await readFile(getNarraforkPath("restart-recovery.json"), "utf8"));
		const toolCallId = "approval";
		await toolContinuationService.upsert({
			toolCallId,
			narratorId: "owner",
			updateEpoch: manifest.snapshot.updateEpoch,
			kind: "pending_permission",
			state: "paused",
			payloadJson: {},
		});
		coldReset();
		const { narratorToolContinuations } = await import("../../db/schema");
		let fired = false;
		const mutate = () => {
			fired = true;
			db.update(narratorToolContinuations)
				.set({ state: "resuming", claimToken: "replacement-owner" })
				.run();
		};
		const original = toolContinuationService.controlledColdTakeover;
		spyOn(toolContinuationService, "controlledColdTakeover").mockImplementation(
			(input, evidence) => {
				mutate();
				return original(input, evidence);
			},
		);
		expectReadConflict(
			await captureWorkerRejection(recovery.prepareOrdinaryRestartRecovery(emptyProtection())),
		);
		expect(fired).toBe(true);
		expect((await toolContinuationService.getByToolCallId(toolCallId))?.claimToken).toBe(
			"replacement-owner",
		);
	});

	test.each(["renew", "takeover", "payload"])(
		"ordinary cold adoption checks the batch observation but tolerates lease-only %s",
		async (change) => {
			await seedNarrator("owner");
			await seedTool("approval", "owner", { status: "pending" });
			await toolContinuationService.upsert({
				toolCallId: "approval",
				narratorId: "owner",
				updateEpoch: "old-source",
				kind: "pending_permission",
				state: "waiting",
			});
			await toolContinuationService.claim("approval", {
				claimToken: "old-token",
				deadlineAt: new Date(Date.now() + 60_000).toISOString(),
			});
			await snapshotRuns("owner");
			const original = reads.readQuery;
			let fired = false;
			spyOn(reads, "readQuery").mockImplementation((async (query, options) => {
				const result = await original(query as Parameters<typeof reads.readQuery>[0], options);
				if (
					!fired &&
					query.toSQL().sql.includes('from "narrator_tool_continuations"') &&
					Array.isArray(result) &&
					result.some((row) => row && typeof row === "object" && "toolCallId" in row)
				) {
					fired = true;
					if (change === "renew")
						await toolContinuationService.renewClaim("approval", {
							claimToken: "old-token",
							deadlineAt: new Date(Date.now() + 120_000).toISOString(),
						});
					else {
						const { narratorToolContinuations } = await import("../../db/schema");
						db.update(narratorToolContinuations)
							.set(
								change === "takeover"
									? { claimToken: "new-token" }
									: { payloadJson: { executionAttempt: 1, replacement: true } },
							)
							.run();
					}
				}
				return result;
			}) as typeof reads.readQuery);
			beginRecoveryDiscovery();
			try {
				if (change === "renew") {
					const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
					expect((await toolContinuationService.getByToolCallId("approval"))?.updateEpoch).toBe(
						prepared.manifest?.snapshot.updateEpoch,
					);
				} else
					expectReadConflict(
						await captureWorkerRejection(
							recovery.prepareOrdinaryRestartRecovery(emptyProtection()),
						),
					);
				expect(fired).toBe(true);
			} finally {
				finishRecoveryDiscovery();
			}
		},
	);

	test("pending tools reuse their batched execution receipts instead of probing per tool", async () => {
		await seedNarrator("owner");
		for (let index = 0; index < 12; index++)
			await seedTool(`approval-${index}`, "owner", { status: "pending" });
		await snapshotRuns("owner");
		const probe = spyOn(reads, "readQueryFirst");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(prepared.protection.toolCallIds.size).toBe(12);
		expect(
			probe.mock.calls.filter(([query]) =>
				query.toSQL().sql.startsWith('select "execution_attempt"'),
			),
		).toHaveLength(0);
	});

	test("empty classification is Worker-required and forwards the caller budget", async () => {
		const original = pool.runReadTask;
		const seen: string[] = [];
		const signal = new AbortController().signal;
		const deadlineAt = Date.now() + 10_000;
		spyOn(pool, "runReadTask").mockImplementation(((path, params, options) => {
			if (
				params.kind === "selectRows" &&
				params.sql.includes("runtime_registration_json") &&
				params.sql.includes("status")
			) {
				seen.push(params.sql);
				expect(path).toBe(sqlite.filename);
				expect(options).toMatchObject({ signal, deadlineAt, timeoutMs: 2_000 });
			}
			return original(path, params, options);
		}) as typeof pool.runReadTask);
		const result = await recovery.prepareOrdinaryRestartRecovery(emptyProtection(), {
			signal,
			deadlineAt,
			timeoutMs: 2_000,
		});
		expect(result.manifest).toBeNull();
		expect(seen.length).toBeGreaterThan(0);
	});

	test.each(["status", "run", "registration"])(
		"pending continuation rejects changed narrator %s",
		async (field) => {
			await seedNarrator("owner");
			await seedTool("approval", "owner", { status: "pending" });
			await snapshotRuns("owner");
			const fired = interleaveActiveNarrator(() => {
				db.update(narrators)
					.set(
						field === "status"
							? { status: "idle" }
							: field === "run"
								? { logicalRunId: "new-run" }
								: { runtimeRegistrationJson: null },
					)
					.where(eq(narrators.id, "owner"))
					.run();
			});
			expectReadConflict(
				await captureWorkerRejection(recovery.prepareOrdinaryRestartRecovery(emptyProtection())),
			);
			fired();
			expect(await toolContinuationService.getByToolCallId("approval")).toBeNull();
			expect((await tool("approval"))?.status).toBe("pending");
		},
	);

	test.each(["status", "attempt", "execution"])(
		"unknown-result repair rejects changed tool %s",
		async (field) => {
			await seedNarrator("owner");
			await seedTool("started", "owner", { executionStartedAt: now });
			await snapshotRuns("owner");
			const original = reads.readQuery;
			let fired = false;
			spyOn(reads, "readQuery").mockImplementation((async (query, options) => {
				const result = await original(query as Parameters<typeof reads.readQuery>[0], options);
				if (
					!fired &&
					query.toSQL().sql.includes("execution_attempt") &&
					query.toSQL().params.includes("initializing")
				) {
					fired = true;
					db.update(narratorToolCalls)
						.set(
							field === "status"
								? { status: "success" }
								: field === "attempt"
									? { executionAttempt: 2 }
									: { executionStartedAt: "2026-10-08T00:00:00.000Z" },
						)
						.where(eq(narratorToolCalls.id, "started"))
						.run();
					if (field === "status") setStoredToolOutput(sqlite, "started", JSON.stringify("kept"));
				}
				return result;
			}) as typeof reads.readQuery);
			expectReadConflict(
				await captureWorkerRejection(recovery.prepareOrdinaryRestartRecovery(emptyProtection())),
			);
			expect(fired).toBe(true);
			expect((await tool("started"))?.errorMessage).not.toBe(recovery.RESTART_EXECUTION_UNKNOWN);
		},
	);

	test.each([false, true])(
		"old Agent destination and task row cannot authorize a cold restart (background=%s)",
		async (background) => {
			await seedAgent(background);
			const initial = await tool("agent-call");
			const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
			expect(prepared.manifest).toBeNull();
			expect(await tool("agent-call")).toEqual(initial);
			expect(await toolContinuationService.getByToolCallId("agent-call")).toBeNull();
			expect(await recovery.restoreOrdinaryRestartRecovery(prepared)).toBeNull();
			expect(runs).toEqual([]);
		},
	);

	test("Worker failure is not empty success and a later retry is admitted", async () => {
		const failure = new Error("injected restart read failure");
		const original = pool.runReadTask;
		const injected = spyOn(pool, "runReadTask").mockImplementation(((path, params, options) => {
			if (params.kind === "selectRows" && params.sql.includes("runtime_registration_json"))
				return Promise.reject(failure);
			return original(path, params, options);
		}) as typeof pool.runReadTask);
		expect(
			await captureWorkerRejection(recovery.prepareOrdinaryRestartRecovery(emptyProtection())),
		).toBe(failure);
		injected.mockRestore();
		expect((await recovery.prepareOrdinaryRestartRecovery(emptyProtection())).manifest).toBeNull();
	});

	test.each(["abort", "deadline"])("classification fails closed on %s", async (mode) => {
		const controller = new AbortController();
		if (mode === "abort") controller.abort();
		const error = await captureWorkerRejection(
			recovery.prepareOrdinaryRestartRecovery(emptyProtection(), {
				signal: controller.signal,
				deadlineAt: mode === "deadline" ? Date.now() - 1 : undefined,
			}),
		);
		expect(error).toBeDefined();
	});
});

describe("ordinary restart eligibility and tool disposition", () => {
	test("preload isolates all manifests from the user's data", () => {
		expect(process.env.NARRAFORK_HOME).toBe(testEnvironment.narraforkHome);
		expect(process.env.NARRAFORK_HOME).not.toBe(testEnvironment.realNarraforkHome);
		expect(sqlite.filename).toBe(getNarraforkPath("narrafork.db"));
	});

	test("automatic resume is enabled unless the exact opt-out flag is present", () => {
		expect(recovery.automaticResumeEnabled([])).toBe(true);
		expect(recovery.automaticResumeEnabled(["bun", "--no-auto-resume"])).toBe(false);
		expect(recovery.automaticResumeEnabled(["--no-auto-resume=false"])).toBe(true);
	});

	test("only active non-severed runs are eligible", () => {
		for (const status of ["working", "waiting"]) {
			expect(recovery.restartEligible({ status, substatus: null })).toBe(true);
			for (const tag of ["taken_over", "manual_override", "cancelled", "error"]) {
				expect(recovery.restartEligible({ status, substatus: JSON.stringify([tag]) })).toBe(false);
			}
		}
		for (const status of ["idle", "archived"]) {
			expect(recovery.restartEligible({ status, substatus: null })).toBe(false);
		}
	});

	test("terminal results win; execution evidence never becomes permission to retry", () => {
		const row = { status: "running", executionStartedAt: null, fileChangeOperationId: null };
		expect(recovery.restartToolDisposition(row)).toBe("deferred");
		expect(recovery.restartToolDisposition({ ...row, status: "pending" })).toBe("permission");
		expect(recovery.restartToolDisposition({ ...row, executionStartedAt: now })).toBe(
			"execution_unknown",
		);
		expect(recovery.restartToolDisposition({ ...row, fileChangeOperationId: "operation" })).toBe(
			"execution_unknown",
		);
		for (const status of ["success", "fail"]) {
			expect(recovery.restartToolDisposition({ ...row, status, executionStartedAt: now })).toBe(
				"terminal",
			);
		}
	});
});

describe("ordinary restart with real persisted recovery records", () => {
	test("an independent run cannot adopt an existing agent task row with the same session id", async () => {
		await seedAgent(true);
		await db
			.update(backgroundTasks)
			.set({ id: "child" })
			.where(eq(backgroundTasks.id, "background-child"));
		const { getRuntimePublicationService } = await import("../agent-runtime/publication");
		const run = await getRuntimePublicationService().startRun({ narratorId: "child", binding: {} });
		expect(run.binding.logicalRunId).not.toBe("run-child");
		expect(run.publication).toBeUndefined();
		const [task] = await db.select().from(backgroundTasks);
		expect(task?.logicalRunId).toBe("run-child");
		const child = await db.query.narrators.findFirst({ where: eq(narrators.id, "child") });
		expect(child?.runtimeRegistrationJson?.historyPlacement).toEqual({
			toolUseId: "use-agent-call",
		});
	});

	test("publishes validated previous targets before an early bounded continuation read fails", async () => {
		await seedNarrator("parent", { type: "primary", variant: "primary", status: "idle" });
		await seedNarrator("child", { parentNarratorId: "parent" });
		await seedNarrator("unrelated");
		await writeFile(
			getNarraforkPath("restart-recovery.json"),
			JSON.stringify({
				version: 1,
				snapshot: {
					version: 2,
					updateEpoch: "restart-early-bounded-failure",
					capturedAt: now,
					narrators: [{ narratorId: "child", locale: "en" }],
				},
				targets: [{ narratorId: "child", logicalRunId: "run-child" }],
			}),
		);
		const error = new Error("Continuation payload exceeds startup budget");
		spyOn(toolContinuationService, "listByEpoch").mockRejectedValue(error);
		const discovered = new Set<string>();
		await expect(
			recovery.prepareOrdinaryRestartRecovery(emptyProtection(), {
				onTargetsDiscovered: (ids) => {
					for (const id of ids) discovered.add(id);
				},
			}),
		).rejects.toThrow(error.message);
		expect([...discovered]).toEqual(["child"]);
		expect(await session.failUnownedStartupRecovery(discovered, error)).toBe(1);
		const child = await db.query.narrators.findFirst({ where: eq(narrators.id, "child") });
		expect(child?.status).toBe("idle");
		expect(child?.errorMessage).toBe(`Startup recovery failed: ${error.message}`);
		expect(JSON.parse(child?.substatus ?? "[]")).toContain("interrupted");
		expect(
			(await db.query.narrators.findFirst({ where: eq(narrators.id, "unrelated") }))?.status,
		).toBe("working");
	});

	test("publishes newly selected targets before output repair can fail", async () => {
		await seedNarrator("parent", { type: "primary", variant: "primary", status: "idle" });
		await seedNarrator("child", { parentNarratorId: "parent" });
		await snapshotRuns("child");
		const outputRecovery = await import("../narrator-output-recovery");
		const error = new Error("output repair failed");
		spyOn(outputRecovery, "cleanupIncompleteNarratorOutput").mockRejectedValue(error);
		const discovered: string[] = [];
		await expect(
			recovery.prepareOrdinaryRestartRecovery(emptyProtection(), {
				onTargetsDiscovered: (ids) => discovered.push(...ids),
			}),
		).rejects.toThrow(error.message);
		expect([...new Set(discovered)]).toEqual(["child"]);
		expect(await session.failUnownedStartupRecovery(discovered, error)).toBe(1);
		expect(
			(await db.query.narrators.findFirst({ where: eq(narrators.id, "child") }))?.errorMessage,
		).toBe(`Startup recovery failed: ${error.message}`);
	});

	test("does not publish targets from an invalid previous manifest", async () => {
		await writeFile(
			getNarraforkPath("restart-recovery.json"),
			JSON.stringify({
				version: 1,
				snapshot: { updateEpoch: "unowned-epoch", narrators: [] },
				targets: [{ narratorId: "untrusted", logicalRunId: null }],
			}),
		);
		const discovered: string[] = [];
		await expect(
			recovery.prepareOrdinaryRestartRecovery(emptyProtection(), {
				onTargetsDiscovered: (ids) => discovered.push(...ids),
			}),
		).rejects.toThrow("Invalid restart recovery manifest");
		expect(discovered).toEqual([]);
	});

	test("ordinary same-epoch external manifest edits reject a new handoff before changing the gate", async () => {
		await seedNarrator("child");
		await snapshotRuns("child");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		if (!prepared.manifest) throw new Error("Missing ordinary manifest");
		const foreign = {
			...prepared.manifest,
			targets: [{ narratorId: "child", logicalRunId: "foreign-run" }],
		};
		await writeFile(getNarraforkPath("restart-recovery.json"), JSON.stringify(foreign));
		expect(() =>
			coordinator.scheduleUpdate(undefined, "system_shutdown", {
				supportedRecoveryManifestVersions: [1, 2, 3],
			}),
		).toThrow("manifest changed");
		expect(coordinator.getUpdateCoordinationStatus().phase).toBe("idle");
		expect(coordinator.getUpdateCoordinationStatus().updateEpoch).toBeUndefined();
		expect(runs).toEqual([]);
		expect(JSON.parse(await readFile(getNarraforkPath("restart-recovery.json"), "utf8"))).toEqual(
			foreign,
		);
	});

	test("ordinary legitimate manual target shrink refreshes its identity for the next handoff", async () => {
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		await seedNarrator("chosen");
		await seedNarrator("remaining");
		await snapshotRuns("chosen", "remaining");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		await db.update(narrators).set({ status: "idle", substatus: JSON.stringify(["interrupted"]) });
		const handle = await recovery.restoreOrdinaryRestartRecovery(prepared, {
			manual: true,
			includedNarratorIds: new Set(["chosen"]),
		});
		await handle?.completion;
		const current = JSON.parse(await readFile(getNarraforkPath("restart-recovery.json"), "utf8"));
		expect(current.targets.map((target: { narratorId: string }) => target.narratorId)).toEqual([
			"remaining",
		]);
		coordinator.scheduleUpdate(undefined, "system_shutdown", {
			supportedRecoveryManifestVersions: [1, 2, 3],
		});
		await coordinator.waitForScheduledRecoveryHandoff();
		expect(coordinator.getScheduledRecoverySources()[0]?.pendingNarratorIds).toEqual(["remaining"]);
		const epoch = coordinator.getUpdateCoordinationStatus().updateEpoch;
		if (!epoch) throw new Error("Missing handoff epoch");
		coordinator.cancelScheduledUpdate();
		coordinator.rollbackPreparedUpdateRecoverySnapshot(epoch);
		coordinator.releasePreparedUpdateRecoveryHandoff(epoch);
	});

	for (const background of [false, true]) {
		test(`v3 reattached ${background ? "background" : "foreground"} Agent protects its child before ordinary classification`, async () => {
			await seedAgent(background);
			await toolContinuationService.upsert({
				toolCallId: "agent-call",
				narratorId: "parent",
				updateEpoch: "old-source",
				kind: "pending_permission",
				state: "waiting",
			});
			await toolContinuationService.claim("agent-call", {
				claimToken: "old-claim",
				deadlineAt: new Date(Date.now() + 300_000).toISOString(),
			});
			coordinator.writePlannedUpdateRecoverySnapshot({
				version: 3,
				updateEpoch: "new-root",
				capturedAt: now,
				resumeOnNextStartup: true,
				narrators: [],
				sources: [
					{
						updateEpoch: "old-source",
						kind: "planned",
						capturedAt: now,
						narrators: [
							{ narratorId: "parent", locale: "en" },
							{ narratorId: "child", locale: "en" },
						],
						pendingNarratorIds: ["parent", "child"],
						unstartedTools: [{ toolCallId: "agent-call", executionAttempt: 1 }],
					},
				],
			});
			const { getPlannedUpdateStartupProtection } = await import("../update-recovery-service");
			const startup = await getPlannedUpdateStartupProtection();
			const record = await toolContinuationService.getByToolCallId("agent-call");
			expect(record?.kind).toBe("foreground_agent");
			expect(record?.updateEpoch).toBe("old-source");
			expect(record?.claimToken).toBeNull();
			expect(startup.protection.narratorIds.has("child")).toBe(false);
			expect(startup.protection.backgroundTaskIds.size).toBe(0);
			const ordinary = await recovery.prepareOrdinaryRestartRecovery(startup.protection);
			expect(ordinary.manifest).toBeNull();
			expect(runs).toEqual([]);
			expect(executedTools).toBe(0);
		});
	}

	test("v3 clears only an evidenced unstarted permission claim and consumes root authorization once", async () => {
		await seedNarrator("child");
		await seedTool("approval", "child", { status: "pending" });
		await toolContinuationService.upsert({
			toolCallId: "approval",
			narratorId: "child",
			updateEpoch: "old-source",
			kind: "pending_permission",
			state: "waiting",
		});
		await toolContinuationService.claim("approval", {
			claimToken: "old-claim",
			deadlineAt: new Date(Date.now() + 300_000).toISOString(),
		});
		coordinator.writePlannedUpdateRecoverySnapshot({
			version: 3,
			updateEpoch: "new-root",
			capturedAt: now,
			resumeOnNextStartup: true,
			narrators: [],
			sources: [
				{
					updateEpoch: "old-source",
					kind: "ordinary",
					capturedAt: now,
					narrators: [{ narratorId: "child", locale: "en" }],
					pendingNarratorIds: ["child"],
					logicalRuns: [{ narratorId: "child", logicalRunId: "run-child" }],
					unstartedTools: [{ toolCallId: "approval", executionAttempt: 1 }],
				},
			],
		});
		const { getPlannedUpdateStartupProtection } = await import("../update-recovery-service");
		const startup = await getPlannedUpdateStartupProtection();
		expect(startup.snapshot?.updateEpoch).toBe("new-root");
		expect(await toolContinuationService.getByToolCallId("approval")).toMatchObject({
			updateEpoch: "old-source",
			state: "waiting",
			claimToken: null,
		});
		await toolContinuationService.claim("approval", {
			claimToken: "current-claim",
			deadlineAt: new Date(Date.now() + 300_000).toISOString(),
		});
		expect((await getPlannedUpdateStartupProtection()).snapshot).toBeNull();
		expect((await toolContinuationService.getByToolCallId("approval"))?.claimToken).toBe(
			"current-claim",
		);
	});

	test.each([false, true])(
		"captured child resumes without restarting its caller or rewriting its launch card (background=%s)",
		async (background) => {
			await seedAgent(background);
			const initial = await tool("agent-call");
			await snapshotRuns("child");
			const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
			expect(prepared.protection.narratorIds).toEqual(new Set(["child"]));
			await (
				await recovery.restoreOrdinaryRestartRecovery(prepared)
			)?.completion;
			expect(started()).toEqual(["child"]);
			expect(runs[0]?.run).toMatchObject({ recovered: true, resumeRunId: "run-child" });
			expect(runs[0]?.run?.binding?.deliverTo).toBeUndefined();
			expect(await tool("agent-call")).toEqual(initial);
			expect((await db.select().from(backgroundTasks)).length).toBe(background ? 1 : 0);
		},
	);

	test("a started side-effect tool gets an explicit unknown result without being executed", async () => {
		await seedNarrator("standalone");
		await seedTool("started-write", "standalone", { toolName: "Write", executionStartedAt: now });
		await snapshotRuns("standalone");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		const repaired = await tool("started-write");
		expect(repaired?.status).toBe("fail");
		expect(repaired?.outputJson).toBe(recovery.RESTART_EXECUTION_UNKNOWN);
		expect(repaired?.errorMessage).toContain("not automatically retried");
		expect(repaired?.completedAt).not.toBeNull();
		expect(await toolContinuationService.getByToolCallId("started-write")).toBeNull();
		await (
			await recovery.restoreOrdinaryRestartRecovery(prepared)
		)?.completion;
		expect(executedTools).toBe(0);
		expect(started()).toEqual(["standalone"]);
	});

	test("pending approval and not-yet-started tools are protected, not blanket-failed", async () => {
		await seedNarrator("standalone");
		await seedTool("approval", "standalone", { status: "pending", permissionStartedAt: now });
		await seedTool("deferred", "standalone", { status: "initializing" });
		await snapshotRuns("standalone");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(prepared.protection.toolCallIds).toEqual(new Set(["approval", "deferred"]));
		const approval = await toolContinuationService.getByToolCallId("approval");
		expect(approval?.kind).toBe("pending_permission");
		expect(approval?.state).toBe("waiting");
		expect(approval?.payloadJson?.preservePendingPermission).toBe(true);
		expect(approval?.payloadJson?.permissionMode).toBe("normal");
		expect((await tool("approval"))?.status).toBe("pending");
		expect((await toolContinuationService.getByToolCallId("deferred"))?.kind).toBe("deferred_tool");
		expect(executedTools).toBe(0);
		expect(runs).toEqual([]);
	});

	test("scanner protects only verified execution rows, never COW history clones or legacy identities", async () => {
		await seedNarrator("owner");
		await seedTool("real", "owner", { status: "pending" });
		await seedTool("history", "owner", {
			status: "pending",
			executionOriginToolCallId: "real",
			executionIdentityVersion: 1,
		});
		await seedTool("unverified", "owner", {
			status: "running",
			executionIdentityVersion: 0,
			executionStartedAt: now,
		});
		await snapshotRuns("owner");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(prepared.protection.toolCallIds).toEqual(new Set(["real"]));
		expect(await toolContinuationService.getByToolCallId("history")).toBeNull();
		expect(await toolContinuationService.getByToolCallId("unverified")).toBeNull();
		expect((await tool("history"))?.status).toBe("pending");
		expect((await tool("unverified"))?.status).toBe("running");
		expect(executedTools).toBe(0);
	});

	test("approval remount keeps normal permissions and does not block an independent streaming child", async () => {
		await seedNarrator("approval-child");
		await seedTool("approval", "approval-child", { status: "pending", permissionStartedAt: now });
		await seedNarrator("streaming-child");
		let releaseApproval: () => void = () => {};
		const decision = new Promise<void>((resolve) => {
			releaseApproval = resolve;
		});
		const mountedInputs: Array<Parameters<typeof session.executePersistedToolCall>[0]> = [];
		let reportMounted: () => void = () => {};
		const approvalMounted = new Promise<void>((resolve) => {
			reportMounted = resolve;
		});
		spyOn(session, "executePersistedToolCall").mockImplementation(async (input) => {
			mountedInputs.push(input);
			reportMounted();
			await decision;
			const call = await tool(input.toolCallId);
			if (!call) throw new Error("Missing pending approval fixture");
			await narratorPersistence.updateToolCallResultIfActive(
				call.toolUseId,
				{ status: "success", output: "Explicit approval result", completedAt: Date.now() },
				call.messageId,
				call.id,
			);
			return { ok: true, shouldContinue: true } as never;
		});
		await snapshotRuns("approval-child", "streaming-child");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		const handle = await recovery.restoreOrdinaryRestartRecovery(prepared);
		try {
			expect(handle).not.toBeNull();
			await approvalMounted;
			expect(mountedInputs).toHaveLength(1);
			expect(mountedInputs[0]?.permissionMode).toBe("normal");
			expect((await tool("approval"))?.status).toBe("pending");
			expect(started()).toEqual(["streaming-child"]);
		} finally {
			releaseApproval();
			await handle?.completion;
		}
		expect((await tool("approval"))?.status).toBe("success");
		expect(started().sort()).toEqual(["approval-child", "streaming-child"]);
	});

	test("terminal tool results and completed or severed legacy children are never revived", async () => {
		await seedNarrator("active-legacy", { logicalRunId: null });
		await seedTool("legacy-success", "active-legacy", {
			status: "success",
			outputJson: "kept",
		});
		await seedTool("legacy-fail", "active-legacy", {
			status: "fail",
			outputJson: "kept failure",
		});
		await seedNarrator("done", { status: "idle", logicalRunId: null });
		await seedNarrator("cancelled", {
			substatus: JSON.stringify(["cancelled"]),
			logicalRunId: null,
		});
		await seedNarrator("taken-over", {
			substatus: JSON.stringify(["taken_over"]),
			logicalRunId: null,
		});
		await seedNarrator("unrelated-primary", {
			type: "primary",
			variant: "primary",
			runtimeRegistrationJson: null,
		});
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(prepared.manifest).toBeNull();
		expect(prepared.protection.toolCallIds.size).toBe(0);
		await (
			await recovery.restoreOrdinaryRestartRecovery(prepared)
		)?.completion;
		expect(started()).toEqual([]);
		expect((await tool("legacy-success"))?.outputJson).toBe("kept");
		expect((await tool("legacy-fail"))?.outputJson).toBe("kept failure");
		expect(executedTools).toBe(0);
	});

	test("a terminal historical foreground Agent call is not replayed for a child's later run", async () => {
		await seedAgent();
		await db
			.update(narratorToolCalls)
			.set({ status: "success" })
			.where(eq(narratorToolCalls.id, "agent-call"));
		setStoredToolOutput(sqlite, "agent-call", JSON.stringify("Historical result"));
		await snapshotRuns("child");
		let prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(
			prepared.manifest?.snapshot.narrators.some((target) => target.narratorId === "parent"),
		).toBe(false);
		coldReset();
		prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(prepared.protection.narratorIds.has("parent")).toBe(false);
		expect(await toolContinuationService.getByToolCallId("agent-call")).toBeNull();
		await (
			await recovery.restoreOrdinaryRestartRecovery(prepared)
		)?.completion;
		expect(started()).toEqual(["child"]);
		// The call already has its result: the child's later run must not deliver into it.
		expect(runs[0]?.run?.binding?.deliverTo).toBeUndefined();
		expect((await tool("agent-call"))?.outputJson).toBe("Historical result");
		expect(executedTools).toBe(0);
	});

	test("planned-update protected rows remain owned by their existing recovery", async () => {
		await seedNarrator("planned-child");
		await seedTool("planned-tool", "planned-child", { executionStartedAt: now });
		const protection = emptyProtection();
		protection.narratorIds.add("planned-child");
		protection.toolCallIds.add("planned-tool");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(protection);
		expect(prepared.manifest).toBeNull();
		expect((await tool("planned-tool"))?.status).toBe("running");
		expect(await toolContinuationService.getByToolCallId("planned-tool")).toBeNull();
	});

	test("--no-auto-resume still repairs and protects durable records but launches nothing", async () => {
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		await seedAgent();
		await seedTool("approval", "child", { status: "pending" });
		await seedTool("started", "child", { executionStartedAt: now });
		await snapshotRuns("child");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(prepared.protection.toolCallIds.has("approval")).toBe(true);
		expect((await tool("started"))?.status).toBe("fail");
		expect(await recovery.restoreOrdinaryRestartRecovery(prepared)).toBeNull();
		expect(runs).toEqual([]);
		expect(executedTools).toBe(0);
		const manifest = JSON.parse(await readFile(getNarraforkPath("restart-recovery.json"), "utf8"));
		expect(manifest.snapshot.updateEpoch).toBe(prepared.manifest?.snapshot.updateEpoch);
	});

	test("opt-out boot followed by real signal preparation retains paused runs for default cold recovery", async () => {
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		await seedNarrator("paused");
		await seedTool("approval", "paused", { status: "pending" });
		for (const id of ["done", "cancelled", "archived", "taken-over", "new-run"]) {
			await seedNarrator(id);
		}
		await snapshotRuns("paused", "done", "cancelled", "archived", "taken-over", "new-run");
		const first = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		const approvalId = (await toolContinuationService.getByToolCallId("approval"))?.id;
		await recovery.restoreOrdinaryRestartRecovery(first);
		await db.update(narrators).set({ status: "idle", substatus: '["interrupted"]' });
		await db.update(narrators).set({ substatus: "[]" }).where(eq(narrators.id, "done"));
		await db
			.update(narrators)
			.set({ substatus: '["cancelled"]' })
			.where(eq(narrators.id, "cancelled"));
		await db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "archived"));
		await db
			.update(narrators)
			.set({ substatus: '["taken_over"]' })
			.where(eq(narrators.id, "taken-over"));
		await db
			.update(narrators)
			.set({ logicalRunId: "replacement-run" })
			.where(eq(narrators.id, "new-run"));
		await seedNarrator("live");
		coordinator.registerNarratorLoop("live", "zh-CN", {
			userId: "signal-user",
			replyInUserLanguage: true,
		});
		await recovery.prepareSignalRestartRecovery();
		const signal = JSON.parse(await readFile(getNarraforkPath("restart-recovery.json"), "utf8"));
		expect(signal.snapshot.updateEpoch).toBe(first.manifest?.snapshot.updateEpoch);
		expect(
			signal.targets.map((target: { narratorId: string }) => target.narratorId).sort(),
		).toEqual(["live", "paused"]);
		expect(
			signal.snapshot.narrators.find(
				(target: { narratorId: string }) => target.narratorId === "live",
			),
		).toEqual({
			narratorId: "live",
			locale: "zh-CN",
			userId: "signal-user",
			replyInUserLanguage: true,
		});
		coordinator.resetUpdateCoordinationForTests();
		recovery.resetRestartRecoveryForTests();
		resetRecoveryHandoffForTests();
		process.argv = originalArgs.filter((arg) => arg !== recovery.NO_AUTO_RESUME_FLAG);
		spyOn(session, "executePersistedToolCall").mockImplementation(async (input) => {
			const call = await tool(input.toolCallId);
			if (!call) throw new Error("Missing signal approval fixture");
			await narratorPersistence.updateToolCallResultIfActive(
				call.toolUseId,
				{
					status: "success",
					output: "Approved after cold boot",
					completedAt: Date.now(),
				},
				call.messageId,
				call.id,
			);
			return { ok: true, shouldContinue: true } as never;
		});
		const cold = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect((await toolContinuationService.getByToolCallId("approval"))?.id).toBe(approvalId);
		await (
			await recovery.restoreOrdinaryRestartRecovery(cold)
		)?.completion;
		expect(started().sort()).toEqual(["live", "paused"]);
		expect((await tool("approval"))?.status).toBe("success");
	});

	test("signal preparation preserves terminal result epoch until its idle owner receives continuation", async () => {
		await seedNarrator("result-owner");
		await seedTool("finished", "result-owner", { status: "initializing" });
		await snapshotRuns("result-owner");
		const first = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		await toolContinuationService.claim("finished", {
			claimToken: "result-claim",
			deadlineAt: new Date(Date.now() + 60_000).toISOString(),
		});
		const call = await tool("finished");
		if (!call) throw new Error("Missing finished signal fixture");
		await narratorPersistence.updateToolCallResultIfActive(
			call.toolUseId,
			{
				status: "success",
				output: "Durable signal result",
				completedAt: Date.now(),
			},
			call.messageId,
			call.id,
		);
		await toolContinuationService.markResultWritten("finished", { claimToken: "result-claim" });
		await db.update(narrators).set({ status: "idle", substatus: "[]" });
		await recovery.prepareSignalRestartRecovery();
		const signal = JSON.parse(await readFile(getNarraforkPath("restart-recovery.json"), "utf8"));
		expect(signal.snapshot.updateEpoch).toBe(first.manifest?.snapshot.updateEpoch);
		expect(signal.targets.map((target: { narratorId: string }) => target.narratorId)).toEqual([
			"result-owner",
		]);
		coordinator.resetUpdateCoordinationForTests();
		recovery.resetRestartRecoveryForTests();
		resetRecoveryHandoffForTests();
		const cold = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		await (
			await recovery.restoreOrdinaryRestartRecovery(cold)
		)?.completion;
		expect(started()).toEqual(["result-owner"]);
		expect((await tool("finished"))?.outputJson).toBe("Durable signal result");
		expect(
			(await toolContinuationService.getByToolCallId("finished"))?.payloadJson?.recoveryPhase,
		).toBe("owner_continuation_started");
		expect(executedTools).toBe(0);
	});

	test("cancelled continuations do not drop independently paused runs", async () => {
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		await seedNarrator("cancelled-owner");
		await seedTool("cancelled-tool", "cancelled-owner", { status: "pending" });
		await seedNarrator("paused-owner");
		await seedTool("paused-tool", "paused-owner", { status: "pending" });
		await seedNarrator("streaming-only");
		await seedNarrator("mixed-owner");
		await seedTool("mixed-cancelled", "mixed-owner", { status: "pending" });
		await snapshotRuns("cancelled-owner", "paused-owner", "streaming-only", "mixed-owner");
		const first = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		const epoch = first.manifest?.snapshot.updateEpoch;
		if (!epoch) throw new Error("Missing cancellation test epoch");
		await toolContinuationService.cancelInterruptibleForNarrator("cancelled-owner", epoch);
		await toolContinuationService.cancelInterruptibleForNarrator("mixed-owner", epoch);
		await seedTool("mixed-pending", "mixed-owner", { status: "pending" });
		await toolContinuationService.upsert({
			toolCallId: "mixed-pending",
			narratorId: "mixed-owner",
			updateEpoch: epoch,
			kind: "pending_permission",
			state: "waiting",
			payloadJson: { ordinaryRestart: true },
		});
		await db.update(narrators).set({ status: "idle", substatus: '["interrupted"]' });
		await recovery.prepareSignalRestartRecovery();
		const signal = JSON.parse(await readFile(getNarraforkPath("restart-recovery.json"), "utf8"));
		expect(signal.snapshot.updateEpoch).toBe(epoch);
		expect(
			signal.targets.map((target: { narratorId: string }) => target.narratorId).sort(),
		).toEqual(["mixed-owner", "paused-owner", "streaming-only"]);
		coordinator.resetUpdateCoordinationForTests();
		recovery.resetRestartRecoveryForTests();
		resetRecoveryHandoffForTests();
		const cold = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(cold.manifest?.targets.map((target) => target.narratorId).sort()).toEqual([
			"mixed-owner",
			"paused-owner",
			"streaming-only",
		]);
		expect(await recovery.restoreOrdinaryRestartRecovery(cold)).toBeNull();
		expect(runs).toEqual([]);
		expect(executedTools).toBe(0);
	});

	test("signal does not retain an idle owner after its continuation was already delivered", async () => {
		await seedNarrator("delivered");
		await seedTool("delivered-tool", "delivered", { status: "initializing" });
		await snapshotRuns("delivered");
		const first = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		const epoch = first.manifest?.snapshot.updateEpoch;
		if (!epoch) throw new Error("Missing delivered owner epoch");
		const call = await tool("delivered-tool");
		if (!call) throw new Error("Missing delivered owner tool");
		await toolContinuationService.claim(call.id, {
			claimToken: "delivered-claim",
			deadlineAt: new Date(Date.now() + 60_000).toISOString(),
		});
		await narratorPersistence.updateToolCallResultIfActive(
			call.toolUseId,
			{
				status: "success",
				output: "Already delivered",
				completedAt: Date.now(),
			},
			call.messageId,
			call.id,
		);
		await toolContinuationService.markResultWritten(call.id, { claimToken: "delivered-claim" });
		await toolContinuationService.markOwnerContinuationPendingForMessage(call.messageId, epoch);
		await toolContinuationService.markOwnerContinuationStartedForMessage(call.messageId, epoch);
		expect(
			(await toolContinuationService.getByToolCallId(call.id))?.payloadJson?.recoveryPhase,
		).toBe("owner_continuation_started");
		await db.update(narrators).set({ status: "idle", substatus: "[]" });
		await recovery.prepareSignalRestartRecovery();
		const signal = JSON.parse(await readFile(getNarraforkPath("restart-recovery.json"), "utf8"));
		expect(signal.targets).toEqual([]);
		coordinator.resetUpdateCoordinationForTests();
		recovery.resetRestartRecoveryForTests();
		resetRecoveryHandoffForTests();
		const cold = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(cold.manifest).toBeNull();
		expect(runs).toEqual([]);
		expect(executedTools).toBe(0);
	});

	test("a mounted manual prepared recovery survives a later signal with its original primary run", async () => {
		await seedPrimary("primary");
		const options = { userId: "prepared-user", replyInUserLanguage: true };
		coordinator.writePlannedUpdateRecoverySnapshot({
			version: 2,
			capturedAt: now,
			updateEpoch: "manual-prepared-then-signal",
			resumeOnNextStartup: true,
			narrators: [{ narratorId: "primary", locale: "zh-CN", ...options }],
		});
		// Replace only the model-launch boundary; authorization, source claims and manifests are real.
		spyOn(session, "continueNarratorAfterPlannedUpdate").mockImplementation(
			async (id, _token, locale, replyInUserLanguage, userId, run) =>
				session.continueNarrator(id, locale, replyInUserLanguage, userId, run),
		);
		const planned = await import("../update-recovery-service");
		const first = await planned.getPlannedUpdateStartupProtection();
		await (
			await planned.restoreNarratorsAfterPlannedUpdate(first)
		)?.completion;
		expect(started()).toEqual(["primary"]);
		expect(coordinator.consumePlannedUpdateRecoverySnapshot()).toBeNull();

		// The mounted run is still working when the operator stops this process again.
		coordinator.registerNarratorLoop("primary", "zh-CN", options);
		await recovery.prepareSignalRestartRecovery();
		coordinator.markUpdateRestarting();
		coldReset();
		const second = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		await (
			await recovery.restoreOrdinaryRestartRecovery(second)
		)?.completion;
		expect(started()).toEqual(["primary", "primary"]);
		for (const entry of runs) {
			expect(entry).toMatchObject({
				locale: "zh-CN",
				...options,
				run: { resumeRunId: "run-primary", recovered: true },
			});
		}
		expect(executedTools).toBe(0);
		expect(await Bun.file(getNarraforkPath("restart-recovery.json")).exists()).toBe(false);
	});
	test("recorded independent primary and Agent cold-resume together, keeping the primary run across another shutdown", async () => {
		await seedAgent();
		await seedPrimary("primary");
		await seedPrimary("unlisted");
		await seedTool("primary-saved", "primary", {
			status: "success",
			outputJson: "Saved result",
		});
		await seedTool("primary-started", "primary", { executionStartedAt: now });
		const replyOptions = { userId: "primary-user", replyInUserLanguage: true };
		coordinator.registerNarratorLoop("primary", "zh-CN", replyOptions);
		coordinator.registerNarratorLoop("parent", "en");
		coordinator.registerNarratorLoop("child", "en");
		await recovery.prepareSignalRestartRecovery();

		coldReset();
		const first = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(first.protection.narratorIds.has("primary")).toBe(true);
		expect(first.protection.narratorIds.has("unlisted")).toBe(false);
		Reflect.deleteProperty(globalThis, Symbol.for("narrafork.narrator.initialized"));
		try {
			await session.recoverOnStartup(first.protection);
		} finally {
			Reflect.deleteProperty(globalThis, Symbol.for("narrafork.narrator.initialized"));
		}
		await (
			await recovery.restoreOrdinaryRestartRecovery(first)
		)?.completion;
		expect(started().sort()).toEqual(["child", "parent", "primary"]);
		expect(runs.find((entry) => entry.narratorId === "primary")).toMatchObject({
			locale: "zh-CN",
			...replyOptions,
			run: { resumeRunId: "run-primary", recovered: true },
		});
		expect((await tool("primary-saved"))?.outputJson).toBe("Saved result");
		expect(await tool("primary-started")).toMatchObject({
			status: "fail",
			outputJson: recovery.RESTART_EXECUTION_UNKNOWN,
		});
		expect((await tool("agent-call"))?.outputJson).toBe(recovery.RESTART_EXECUTION_UNKNOWN);
		expect(await Bun.file(getNarraforkPath("restart-recovery.json")).exists()).toBe(false);

		// Model launch is mocked: register its still-live primary loop for the next real signal capture.
		for (const id of ["parent", "child"]) {
			await db
				.update(narrators)
				.set({ status: "idle", substatus: "[]" })
				.where(eq(narrators.id, id));
		}
		coordinator.registerNarratorLoop("primary", "zh-CN", replyOptions);
		await recovery.prepareSignalRestartRecovery();
		coldReset();
		const second = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(second.manifest?.targets).toEqual([
			{ narratorId: "primary", logicalRunId: "run-primary" },
		]);
		await (
			await recovery.restoreOrdinaryRestartRecovery(second)
		)?.completion;
		const primaryRuns = runs.filter((entry) => entry.narratorId === "primary");
		expect(primaryRuns).toHaveLength(2);
		for (const entry of primaryRuns) {
			expect(entry).toMatchObject({
				locale: "zh-CN",
				...replyOptions,
				run: { resumeRunId: "run-primary", recovered: true },
			});
		}
		expect((await tool("primary-saved"))?.outputJson).toBe("Saved result");
		expect((await tool("agent-call"))?.outputJson).toBe(recovery.RESTART_EXECUTION_UNKNOWN);
		expect(executedTools).toBe(0);
	});

	test("a latest run that already completed is settled, not resumed into an empty turn", async () => {
		await seedPrimary("idle");
		await db.insert(narratorTurns).values({
			id: "turn-idle",
			narratorId: "idle",
			status: "completed",
			startedAt: now,
			endedAt: now,
			stopReason: "end_turn",
		});
		coordinator.registerNarratorLoop("idle", "en");
		await recovery.prepareSignalRestartRecovery();

		coldReset();
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(prepared.manifest?.targets).toEqual([{ narratorId: "idle", logicalRunId: "run-idle" }]);
		Reflect.deleteProperty(globalThis, Symbol.for("narrafork.narrator.initialized"));
		try {
			await session.recoverOnStartup(prepared.protection);
		} finally {
			Reflect.deleteProperty(globalThis, Symbol.for("narrafork.narrator.initialized"));
		}
		await (
			await recovery.restoreOrdinaryRestartRecovery(prepared)
		)?.completion;

		// Nothing to continue: no model run, and the row is parked instead of left "working"
		// for the next restart to pick up again.
		expect(started()).toEqual([]);
		const row = await db.query.narrators.findFirst({ where: eq(narrators.id, "idle") });
		expect(row).toMatchObject({ status: "idle", substatus: "[]" });
	});

	test("a stale recovery target does not settle a replacement run", async () => {
		await seedPrimary("replaced");
		await db.insert(narratorTurns).values({
			id: "turn-replaced",
			narratorId: "replaced",
			status: "completed",
			startedAt: now,
			endedAt: now,
			stopReason: "end_turn",
		});
		coordinator.registerNarratorLoop("replaced", "en");
		await recovery.prepareSignalRestartRecovery();

		coldReset();
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(prepared.manifest?.targets).toEqual([
			{ narratorId: "replaced", logicalRunId: "run-replaced" },
		]);
		// Another run took over the narrator and was interrupted before the stale target ran.
		await db
			.update(narrators)
			.set({
				logicalRunId: "run-replacement",
				status: "idle",
				substatus: '["interrupted"]',
			})
			.where(eq(narrators.id, "replaced"));

		await (
			await recovery.restoreOrdinaryRestartRecovery(prepared)
		)?.completion;

		expect(started()).toEqual([]);
		const row = await db.query.narrators.findFirst({ where: eq(narrators.id, "replaced") });
		expect(row).toMatchObject({
			logicalRunId: "run-replacement",
			status: "idle",
			substatus: '["interrupted"]',
		});
	});

	test("lastTurnUnfinished reads the latest run, not the narrator status row", async () => {
		const { lastTurnUnfinished } = await import("../narrator-turns");
		await seedPrimary("turns");
		// No recorded run: keep the recovery rather than dropping it on missing evidence.
		expect(lastTurnUnfinished("turns")).toBe(true);
		await db.insert(narratorTurns).values({
			id: "turn-done",
			narratorId: "turns",
			status: "completed",
			startedAt: now,
			endedAt: now,
			stopReason: "end_turn",
		});
		expect(lastTurnUnfinished("turns")).toBe(false);
		await db.insert(narratorTurns).values({
			id: "turn-cut",
			narratorId: "turns",
			status: "interrupted",
			startedAt: "2026-10-08T00:00:00.000Z",
		});
		expect(lastTurnUnfinished("turns")).toBe(true);
	});

	for (const invalidateBeforeClassification of [true, false]) {
		test(`recorded primary invalidated ${invalidateBeforeClassification ? "before classification" : "before mounting"} is not revived`, async () => {
			const invalid = [
				"done",
				"cancelled",
				"archived",
				"taken_over",
				"manual_override",
				"error",
				"new-run",
			];
			for (const id of ["eligible", ...invalid, "missing-run", "unlisted"]) {
				await seedPrimary(id, id === "missing-run" ? { logicalRunId: null } : {});
				if (id !== "unlisted") coordinator.registerNarratorLoop(id, "zh-CN");
			}
			await recovery.prepareSignalRestartRecovery();
			coldReset();
			const invalidate = async () => {
				await db
					.update(narrators)
					.set({ status: "idle", substatus: "[]" })
					.where(eq(narrators.id, "done"));
				await db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "archived"));
				await db
					.update(narrators)
					.set({ logicalRunId: "replacement-run" })
					.where(eq(narrators.id, "new-run"));
				for (const tag of ["cancelled", "taken_over", "manual_override", "error"]) {
					await db
						.update(narrators)
						.set({
							status: "idle",
							substatus: JSON.stringify(["interrupted", tag]),
						})
						.where(eq(narrators.id, tag));
				}
			};
			if (invalidateBeforeClassification) await invalidate();
			const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
			expect(prepared.manifest?.targets.map((target) => target.narratorId).sort()).toEqual(
				invalidateBeforeClassification ? ["eligible"] : ["eligible", ...invalid].sort(),
			);
			if (!invalidateBeforeClassification) await invalidate();
			await (
				await recovery.restoreOrdinaryRestartRecovery(prepared)
			)?.completion;
			expect(started()).toEqual(["eligible"]);
			expect(executedTools).toBe(0);
		});
	}

	test("recorded independent primary survives an opt-out cold boot and another signal without losing reply options", async () => {
		await seedPrimary("primary");
		const options = { userId: "paused-primary-user", replyInUserLanguage: false };
		coordinator.registerNarratorLoop("primary", "zh-CN", options);
		await recovery.prepareSignalRestartRecovery();
		coldReset();
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		const paused = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(await recovery.restoreOrdinaryRestartRecovery(paused)).toBeNull();
		expect(started()).toEqual([]);
		await db.update(narrators).set({ status: "idle", substatus: '["interrupted"]' });
		await recovery.prepareSignalRestartRecovery();
		coldReset();
		process.argv = originalArgs.filter((arg) => arg !== recovery.NO_AUTO_RESUME_FLAG);
		const resumed = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(resumed.manifest?.snapshot.updateEpoch).toBe(paused.manifest?.snapshot.updateEpoch);
		await (
			await recovery.restoreOrdinaryRestartRecovery(resumed)
		)?.completion;
		expect(runs).toMatchObject([
			{
				narratorId: "primary",
				locale: "zh-CN",
				...options,
				run: { resumeRunId: "run-primary", recovered: true },
			},
		]);
		expect(executedTools).toBe(0);
	});

	test("manual Continue can mount a recorded independent primary while automatic resume is disabled", async () => {
		await seedPrimary("primary");
		coordinator.registerNarratorLoop("primary", "zh-CN", {
			userId: "manual-user",
			replyInUserLanguage: true,
		});
		await recovery.prepareSignalRestartRecovery();
		coldReset();
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		await db.update(narrators).set({ status: "idle", substatus: '["interrupted"]' });
		expect(await recovery.restoreOrdinaryRestartRecovery(prepared)).toBeNull();
		expect(await recovery.manuallyResumeRestartRecovery("primary")).toBe(true);
		expect(runs).toMatchObject([
			{
				narratorId: "primary",
				locale: "zh-CN",
				userId: "manual-user",
				replyInUserLanguage: true,
				run: { resumeRunId: "run-primary", recovered: true },
			},
		]);
		expect(await recovery.manuallyResumeRestartRecovery("primary")).toBe(false);
		// Join the queue's already-mounted cleanup before resetting the next test's DB.
		const deadline = Date.now() + 2_000;
		while (await Bun.file(getNarraforkPath("restart-recovery.json")).exists()) {
			if (Date.now() > deadline)
				throw new Error("Manual primary recovery did not consume its manifest");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(executedTools).toBe(0);
	});

	test("a planned v3 source carries recorded independent primary recovery with the same run and reply options", async () => {
		await seedPrimary("primary");
		const options = { userId: "carried-user", replyInUserLanguage: false };
		coordinator.registerNarratorLoop("primary", "zh-CN", options);
		await recovery.prepareSignalRestartRecovery();
		coldReset();
		const ordinary = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		if (!ordinary.manifest) throw new Error("Missing recorded primary manifest");
		const { snapshot, targets } = ordinary.manifest;
		coordinator.writePlannedUpdateRecoverySnapshot({
			version: 3,
			updateEpoch: "carried-primary-root",
			capturedAt: now,
			resumeOnNextStartup: true,
			narrators: [],
			sources: [
				{
					updateEpoch: snapshot.updateEpoch,
					kind: "ordinary",
					capturedAt: snapshot.capturedAt,
					narrators: snapshot.narrators,
					pendingNarratorIds: targets.map((target) => target.narratorId),
					logicalRuns: targets,
				},
			],
		});
		// Reset process-local recovery without the coordinator helper deleting the planned file.
		recovery.resetRestartRecoveryForTests();
		resetRecoveryHandoffForTests();
		const planned = await import("../update-recovery-service");
		const startup = await planned.getPlannedUpdateStartupProtection();
		expect((await recovery.prepareOrdinaryRestartRecovery(startup.protection)).manifest).toBeNull();
		await (
			await planned.restoreNarratorsAfterPlannedUpdate(startup)
		)?.completion;
		expect(runs).toMatchObject([
			{
				narratorId: "primary",
				locale: "zh-CN",
				...options,
				run: { resumeRunId: "run-primary", recovered: true },
			},
		]);
		expect(await Bun.file(getNarraforkPath("restart-recovery.json")).exists()).toBe(false);
		expect(executedTools).toBe(0);
	});

	test("fresh signal snapshot keeps only eligible live targets and their locale/user options", async () => {
		await seedNarrator("live");
		await seedNarrator("done", { status: "idle" });
		await seedNarrator("taken-over", { substatus: '["taken_over"]' });
		for (const id of ["live", "done", "taken-over"]) {
			coordinator.registerNarratorLoop(id, "zh-CN", {
				userId: "live-user",
				replyInUserLanguage: false,
			});
		}
		await recovery.prepareSignalRestartRecovery();
		const signal = JSON.parse(await readFile(getNarraforkPath("restart-recovery.json"), "utf8"));
		expect(signal.snapshot.updateEpoch.startsWith("restart-")).toBe(true);
		expect(signal.targets).toEqual([{ narratorId: "live", logicalRunId: "run-live" }]);
		expect(signal.snapshot.narrators).toEqual([
			{
				narratorId: "live",
				locale: "zh-CN",
				userId: "live-user",
				replyInUserLanguage: false,
			},
		]);
		expect(signal.snapshot.handoffMarkerNonce).toBeUndefined();
		expect(signal.snapshot.resumeOnNextStartup).toBeUndefined();
	});

	test("signal during a planned update cannot translate its epoch or handoff into restart authorization", async () => {
		await seedNarrator("planned-child");
		coordinator.registerNarratorLoop("planned-child", "zh-CN");
		coordinator.scheduleUpdate("future-version", "update");
		await recovery.prepareSignalRestartRecovery();
		expect(await Bun.file(getNarraforkPath("restart-recovery.json")).exists()).toBe(false);
		expect(coordinator.getUpdateCoordinationStatus().operation).toBe("update");
	});

	test("explicit manual continue resumes only the chosen session with --no-auto-resume", async () => {
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		await seedNarrator("chosen");
		await seedNarrator("descendant", {
			runtimeRegistrationJson: deliveringRun("descendant", {
				narratorId: "chosen",
				toolUseId: "use-chosen",
			}),
		});
		await seedNarrator("unrelated");
		await snapshotRuns("chosen", "descendant", "unrelated");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(prepared.protection.narratorIds.size).toBe(0);
		// Startup's generic cleanup may rest these rows; the durable manifest still authorizes Continue.
		await db.update(narrators).set({ status: "idle", substatus: JSON.stringify(["interrupted"]) });
		expect(await recovery.restoreOrdinaryRestartRecovery(prepared)).toBeNull();
		expect(await recovery.manuallyResumeRestartRecovery("missing")).toBe(false);
		expect(runs).toEqual([]);
		expect(await recovery.manuallyResumeRestartRecovery("chosen")).toBe(true);
		expect(started()).toEqual(["chosen"]);
		expect(runs[0]?.run?.resumeRunId).toBe("run-chosen");
		expect(executedTools).toBe(0);
		// Manual entry returns after mounting; wait for its real background manifest transaction.
		let remaining: string[] = [];
		const deadline = Date.now() + 2_000;
		do {
			const manifest = JSON.parse(
				await readFile(getNarraforkPath("restart-recovery.json"), "utf8"),
			);
			remaining = manifest.targets.map((target: { narratorId: string }) => target.narratorId);
			if (remaining.length === 2) break;
			await new Promise((resolve) => setTimeout(resolve, 5));
		} while (Date.now() < deadline);
		expect(remaining.sort()).toEqual(["descendant", "unrelated"]);
		expect(await recovery.manuallyResumeRestartRecovery("chosen")).toBe(false);
		expect(runs).toHaveLength(1);
	});

	test("idle children without interrupted tags retain eligibility for undelivered persisted results", async () => {
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		await seedNarrator("result-owner");
		await seedTool("finished", "result-owner", { status: "initializing" });
		await snapshotRuns("result-owner");
		const first = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		const epoch = first.manifest?.snapshot.updateEpoch;
		if (!epoch) throw new Error("Missing initial restart manifest");
		const claim = await toolContinuationService.claim("finished", {
			claimToken: "old-result-claim",
			deadlineAt: new Date(Date.now() + 60_000).toISOString(),
		});
		expect(claim).not.toBeNull();
		const call = await tool("finished");
		if (!call) throw new Error("Missing finished tool fixture");
		await narratorPersistence.updateToolCallResultIfActive(
			call.toolUseId,
			{ status: "success", output: "Persisted before owner resumed", completedAt: Date.now() },
			call.messageId,
			call.id,
		);
		await toolContinuationService.markResultWritten("finished", { claimToken: "old-result-claim" });
		await db
			.update(narrators)
			.set({ status: "idle", substatus: "[]" })
			.where(eq(narrators.id, "result-owner"));
		recovery.resetRestartRecoveryForTests();
		resetRecoveryHandoffForTests();
		const second = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(second.manifest?.snapshot.updateEpoch).toBe(epoch);
		expect(second.manifest?.targets.map((target) => target.narratorId)).toEqual(["result-owner"]);
		expect(
			(await toolContinuationService.getByToolCallId("finished"))?.payloadJson?.recoveryPhase,
		).toBe("result_written");
		expect(await recovery.restoreOrdinaryRestartRecovery(second)).toBeNull();
		expect(runs).toEqual([]);
		expect(executedTools).toBe(0);
	});

	test("manual child-only recovery is not deferred behind its excluded foreground parent", async () => {
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		await seedAgent();
		await seedTool("child-approval", "child", { status: "pending" });
		await snapshotRuns("child");
		const prepared = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(await toolContinuationService.getByToolCallId("agent-call")).toBeNull();
		await db.update(narrators).set({ status: "idle", substatus: JSON.stringify(["interrupted"]) });
		spyOn(session, "executePersistedToolCall").mockImplementation(async (input) => {
			executedTools++;
			expect(input.permissionMode).toBe("normal");
			const call = await tool(input.toolCallId);
			if (!call) throw new Error("Missing child approval fixture");
			await narratorPersistence.updateToolCallResultIfActive(
				call.toolUseId,
				{ status: "success", output: "Child approved result", completedAt: Date.now() },
				call.messageId,
				call.id,
			);
			return { ok: true, shouldContinue: true } as never;
		});
		const handle = await recovery.restoreOrdinaryRestartRecovery(prepared, {
			manual: true,
			includedNarratorIds: new Set(["child"]),
		});
		expect(handle).not.toBeNull();
		await handle?.completion;
		expect(started()).toEqual(["child"]);
		expect(runs[0]?.run?.resumeRunId).toBe("run-child");
		expect(executedTools).toBe(1);
		expect((await tool("agent-call"))?.status).toBe("running");
		expect(await toolContinuationService.getByToolCallId("agent-call")).toBeNull();
		expect(
			(await toolContinuationService.getByToolCallId("child-approval"))?.payloadJson?.recoveryPhase,
		).toBe("owner_continuation_started");
	});

	test("cold recovery reconciles a terminal tool result before an expired execution claim", async () => {
		await seedNarrator("result-owner");
		await seedTool("finished", "result-owner", { status: "initializing" });
		await snapshotRuns("result-owner");
		const first = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		await toolContinuationService.claim("finished", {
			claimToken: "expired-execution",
			deadlineAt: now,
			now: new Date(Date.parse(now) - 60_000).toISOString(),
		});
		const call = await tool("finished");
		if (!call) throw new Error("Missing finished tool fixture");
		await narratorPersistence.updateToolCallResultIfActive(
			call.toolUseId,
			{ status: "success", output: "Successful durable side effect", completedAt: Date.now() },
			call.messageId,
			call.id,
		);
		const before = await toolContinuationService.getByToolCallId("finished");
		expect(before?.state).toBe("resuming");
		expect(before?.payloadJson?.recoveryPhase).toBeUndefined();
		const completedAt = (await tool("finished"))?.completedAt;
		await db
			.update(narrators)
			.set({ status: "idle", substatus: "[]" })
			.where(eq(narrators.id, "result-owner"));
		recovery.resetRestartRecoveryForTests();
		resetRecoveryHandoffForTests();
		const second = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(second.manifest?.snapshot.updateEpoch).toBe(first.manifest?.snapshot.updateEpoch);
		await (
			await recovery.restoreOrdinaryRestartRecovery(second)
		)?.completion;
		const after = await tool("finished");
		expect(after?.status).toBe("success");
		expect(after?.outputJson).toBe("Successful durable side effect");
		expect(after?.completedAt).toBe(completedAt);
		expect(after?.errorMessage).toBeNull();
		expect(executedTools).toBe(0);
		expect(started()).toEqual(["result-owner"]);
		expect(
			(await toolContinuationService.getByToolCallId("finished"))?.payloadJson?.recoveryPhase,
		).toBe("owner_continuation_started");
	});

	test("repeated cold boots retain the epoch, one continuation per call, and repaired results", async () => {
		process.argv.push(recovery.NO_AUTO_RESUME_FLAG);
		await seedAgent();
		await seedTool("approval", "child", { status: "pending" });
		await seedTool("started", "child", { executionStartedAt: now });
		await snapshotRuns("child");
		const first = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		const approvalId = (await toolContinuationService.getByToolCallId("approval"))?.id;
		const completedAt = (await tool("started"))?.completedAt;
		await db.update(narrators).set({ status: "idle", substatus: JSON.stringify(["interrupted"]) });
		recovery.resetRestartRecoveryForTests();
		resetRecoveryHandoffForTests();
		const second = await recovery.prepareOrdinaryRestartRecovery(emptyProtection());
		expect(second.manifest?.snapshot.updateEpoch).toBe(first.manifest?.snapshot.updateEpoch);
		expect((await toolContinuationService.getByToolCallId("approval"))?.id).toBe(approvalId);
		expect(
			await toolContinuationService.listByEpoch(second.manifest?.snapshot.updateEpoch ?? ""),
		).toHaveLength(1);
		expect((await tool("started"))?.completedAt).toBe(completedAt);
		expect((await tool("started"))?.outputJson).toBe(recovery.RESTART_EXECUTION_UNKNOWN);
		expect(await recovery.restoreOrdinaryRestartRecovery(second)).toBeNull();
		expect(runs).toEqual([]);
		expect(executedTools).toBe(0);
	});
});
