import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { and, eq } from "drizzle-orm";
import { z } from "zod/v4";
import { cleanDb } from "../../../tests/setup";
import {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	permissionRuleRequests,
	users,
} from "../../db/schema";
import type { ProviderAdapter } from "../../lib/agent/provider";
import type { ActiveNarrator } from "../narrator-session-state";
import { toolOutputJson } from "../tool-call-output";
import { closeRuntimeTestDb, getRuntimeTestDb } from "./agent-runtime-test-database";

// A real isolated WAL database and real run/orchestrator/finalizers. Only the model-pass
// seam is scripted: no network, server lifecycle, production signals or process shutdown.
const { db, sqlite, ready } = getRuntimeTestDb();
await ready;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const coordinator = await import("../update-coordinator");
const executor = await import("../narrator-executor");
const session = await import("../narrator-session");
const runs = await import("../agent-runtime/run");
const { getExecutionOwner, getRunControl } = await import("../agent-runtime/ownership");
const { CheckpointStop, freezeCheckpointStopAdmission, isCheckpointStop } =
	await import("../agent-runtime/checkpoint-stop");
const { executeTool } = await import("../../lib/agent/tool-executor");
const { toolRegistry } = await import("../../lib/agent/tool-registry");
const { requestPermissionRuleTool } = await import("../../lib/agent/tools/request-permission-rule");
const { checkpointPreparedUpdateFence } = await import("../update-service");
const { getPlannedUpdateStartupProtection } = await import("../update-recovery-service");
const { activeNarrators, claimNarratorRuntime, hasNarratorRuntimeClaim } =
	await import("../narrator-session-state");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");
const { settings } = await import("../../lib/settings");
const provider = await import("../../lib/agent/provider");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
let providerScript: ProviderAdapter["chat"] | undefined;
const adapter: ProviderAdapter = {
	formatTools: () => [],
	buildHistory: async (messages) => ({
		history: messages.map((message) => ({ role: message.role, content: message.contentJson })),
	}),
	injectSystemPrompt() {},
	chat(params) {
		if (!providerScript) throw new Error("Fixture must not contact a model");
		return providerScript(params);
	},
	generate: async () => {
		throw new Error("Fixture must not generate a title");
	},
	generateWithMeta: async () => {
		throw new Error("Fixture must not generate a summary");
	},
	generateWithHistory: async () => {
		throw new Error("Fixture must not generate history");
	},
};
const unregister = provider.registerExternalProviderResolver({
	resolve: (name) => (name === "checkpointfixture" ? adapter : null),
	listReadiness: () => [],
});
const ids = ["checkpoint-primary", "checkpoint-parent", "checkpoint-child"];
const spawnedIds = new Set<string>();
let expectedRunCleanupFailures = 0;
let releaseCheckpointUnwind: (() => void) | undefined;
beforeEach(async () => {
	providerScript = undefined;
	coordinator.resetUpdateCoordinationForTests();
	backgroundOccupancyStore.resetForTests();
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	await backgroundOccupancyStore.start();
	settings.agent.autoContinuationMode = "off";
	const now = new Date().toISOString();
	db.insert(users)
		.values({ id: "checkpoint-user", username: "fixture", passwordHash: "fixture", createdAt: now })
		.run();
	for (const id of ids)
		db.insert(narrators)
			.values({
				id,
				...(id === ids[2] && {
					type: "subagent" as const,
					subagentType: "general",
					parentNarratorId: ids[1],
				}),
				title: "Checkpoint fixture",
				model: "checkpointfixture:model",
				cwd: process.env.HOME,
				autoContinuationOverride: "off",
				createdAt: now,
				updatedAt: now,
			})
			.run();
	backgroundOccupancyStore.refreshNarrators(ids);
	await backgroundOccupancyStore.flush();
});
afterEach(async () => {
	releaseCheckpointUnwind?.();
	releaseCheckpointUnwind = undefined;
	try {
		coordinator.resetUpdateCoordinationForTests();
		if (expectedRunCleanupFailures)
			await expect(
				runs.drainNarratorRunCompletions({ deadlineAt: Date.now() + 2_000 }),
			).rejects.toThrow("cleanup failed");
		else await runs.drainNarratorRunCompletions({ deadlineAt: Date.now() + 2_000 });
		expect(runs.getNarratorRunShutdownSnapshot().failed).toBe(expectedRunCleanupFailures);
		await session.drainNarratorSessionTails({ deadlineAt: Date.now() + 2_000 });
		for (const id of [...ids, ...spawnedIds]) {
			getExecutionOwner(id)?.release();
			activeNarrators.delete(id);
			backgroundOccupancyStore.setRuntimeLive(id, false);
		}
		spawnedIds.clear();
		await backgroundOccupancyStore.flush();
	} finally {
		mock.restore();
	}
});
afterAll(async () => {
	await closeRuntimeTestDb(sqlite, { sessionTails: true });
	backgroundOccupancyStore.resetForTests();
	unregister();
	mock.module("../../db", () => realDb);
});
function active(id: string): ActiveNarrator {
	const narrator: ActiveNarrator = {
		narratorId: id,
		conversationId: `${id}-conversation`,
		cwd: process.env.HOME as string,
		model: "checkpointfixture:model",
		provider: "checkpointfixture",
		systemPrompt: null,
		events: new EventEmitter(),
		alive: true,
		locale: "en",
		abortController: new AbortController(),
		_enabledOptionalTools: new Set(),
		_disabledTools: new Set(),
		_blockedSkills: { all: false, names: new Set() },
		_substatus: new Set(),
	};
	// Prepared sessions participate in the same live-identity fence as ensureNarrator().
	activeNarrators.set(id, narrator);
	return narrator;
}
async function publishCheckpoint(restarting = true) {
	const epoch = coordinator.getUpdateCoordinationStatus().updateEpoch;
	if (!epoch) throw new Error("Fixture update has no epoch");
	await coordinator.waitForScheduledRecoveryHandoff();
	coordinator.beginQuiescingTools();
	const snapshot = await checkpointPreparedUpdateFence(epoch);
	const published = coordinator.writePreparedUpdateRecoverySnapshot({
		...snapshot,
		resumeOnNextStartup: true,
	});
	if (restarting) coordinator.markUpdateRestarting();
	// The fixture closes only the checkpoint admission latch; application main closes
	// the actual run/publication/inbox producers before setting this latch.
	freezeCheckpointStopAdmission();
	return published;
}

test("signal shutdown unwinds prepared maintenance runs before database drain", async () => {
	const entered = Promise.withResolvers<void>();
	let passes = 0;
	spyOn(executor, "executeAgentLoop").mockImplementation(async ({ config }) => {
		passes++;
		coordinator.scheduleUpdate(undefined, "system_shutdown");
		const parked = coordinator.beginNarratorResponseActivity(config.narratorId, config.signal);
		entered.resolve();
		await parked;
		throw new Error("A prepared shutdown must not reopen the model gate");
	});
	await session.acceptUserMessage(ids[0], "checkpoint input", { userId: "checkpoint-user" });
	await entered.promise;
	const snapshot = await publishCheckpoint(false);
	expect(coordinator.getUpdateCoordinationStatus().phase).toBe("quiescing_tools");
	expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(1);
	expect(session.getNarratorSessionTailStatus()).toEqual({ pending: 2, failed: 0 });
	const running = activeNarrators.get(ids[0]);
	if (!running) throw new Error("Missing live fixture session");
	const terminalEvents: string[] = [];
	running.events.on("event", (event) => {
		if (event.type === "done" || event.type === "error") terminalEvents.push(event.type);
	});
	try {
		// Execute the actual signal wiring without importing main or signaling a server.
		const main = await Bun.file(new URL("../../main.ts", import.meta.url)).text();
		const shutdownStart = main.indexOf("async function performGracefulShutdown(");
		const start = main.indexOf("httpLifecycle.abortAll();", shutdownStart);
		const end = main.indexOf("const shutdownRequestId", start);
		expect(shutdownStart).toBeGreaterThanOrEqual(0);
		expect(start).toBeGreaterThan(shutdownStart);
		expect(end).toBeGreaterThan(start);
		const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
			`async function close() { ${main.slice(start, end)} }`,
		);
		const close = new Function(
			"httpLifecycle",
			"producerOutcome",
			"step",
			"stopCheckpointedNarratorRuns",
			"options",
			"prepareSignalRestartRecovery",
			"markUpdateRestarting",
			`${code}\nreturn close();`,
		);
		const { prepareSignalRestartRecovery } = await import("../restart-recovery-service");
		const stages: string[] = [];
		let checkpointStops: unknown;
		await close(
			{ abortAll() {} },
			"ok",
			async (label: string, action: () => unknown) => {
				stages.push(label);
				const result = await action();
				if (label === "checkpointRuns.pause") checkpointStops = result;
				return "ok";
			},
			coordinator.stopCheckpointedNarratorRuns,
			{ reason: "signal" },
			prepareSignalRestartRecovery,
			coordinator.markUpdateRestarting,
		);
		expect(checkpointStops).toBe(1);
		expect(stages).toEqual(["restartRecovery.prepare", "checkpointRuns.pause"]);
		await runs.drainNarratorRunCompletions({ deadlineAt: Date.now() + 2_000 });
		await session.drainNarratorSessionTails({ deadlineAt: Date.now() + 2_000 });
		expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(0);
		expect(session.getNarratorSessionTailStatus()).toEqual({ pending: 0, failed: 0 });
		expect(coordinator.getUpdateCoordinationStatus().phase).toBe("restarting");
		expect(passes).toBe(1);
		expect(terminalEvents).toEqual([]);
		expect(running.abortController.signal.aborted).toBe(false);
		expect(getExecutionOwner(ids[0])).toBeUndefined();
		expect(db.select().from(narrators).where(eq(narrators.id, ids[0])).get()).toMatchObject({
			status: "working",
			logicalRunId: snapshot.narrators[0]?.logicalRunId,
		});
	} finally {
		// A regression must not leave this fixture's real run/session promises parked.
		coordinator.markUpdateRestarting();
		coordinator.stopCheckpointedNarratorRuns();
		await runs.drainNarratorRunCompletions({ deadlineAt: Date.now() + 2_000 });
		await session.drainNarratorSessionTails({ deadlineAt: Date.now() + 2_000 });
	}
});

test("one parked loop retains both real session tails until checkpoint unwind finishes", async () => {
	const entered = Promise.withResolvers<void>();
	const unwindEntered = Promise.withResolvers<void>();
	const releaseUnwind = Promise.withResolvers<void>();
	releaseCheckpointUnwind = releaseUnwind.resolve;
	let passes = 0;
	const stopHooks: string[] = [];
	const { hookService } = await import("../hook-service");
	spyOn(hookService, "runHooks").mockImplementation(async (event) => {
		if (event === "Stop") stopHooks.push(event);
		return { outcome: "success" };
	});
	spyOn(executor, "executeAgentLoop").mockImplementation(async ({ config }) => {
		passes++;
		coordinator.scheduleUpdate(undefined, "system_shutdown");
		const parked = coordinator.beginNarratorResponseActivity(config.narratorId, config.signal);
		entered.resolve();
		try {
			await parked;
			throw new Error("Gate must not reopen");
		} finally {
			// The real run and both session callers must await the model pass's unwind.
			unwindEntered.resolve();
			await releaseUnwind.promise;
		}
	});
	try {
		await session.acceptUserMessage(ids[0], "checkpoint input", { userId: "checkpoint-user" });
		await entered.promise;
		expect(session.getNarratorSessionTailStatus()).toEqual({ pending: 2, failed: 0 });
		const running = activeNarrators.get(ids[0]);
		if (!running) throw new Error("Missing live fixture session");
		const terminalEvents: string[] = [];
		running.events.on("event", (event) => {
			if (event.type === "done" || event.type === "error") terminalEvents.push(event.type);
		});
		const runId = db
			.select({ run: narrators.logicalRunId })
			.from(narrators)
			.where(eq(narrators.id, ids[0]))
			.get()?.run;
		expect(runId).toBeTruthy();
		expect(coordinator.stopCheckpointedNarratorRuns()).toBe(0);
		const snapshot = await publishCheckpoint();
		expect(coordinator.stopCheckpointedNarratorRuns()).toBe(1);
		await unwindEntered.promise;
		expect(session.getNarratorSessionTailStatus()).toEqual({ pending: 2, failed: 0 });
		expect(getExecutionOwner(ids[0])).toBeDefined();
		expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(1);
		releaseUnwind.resolve();
		await runs.drainNarratorRunCompletions({ deadlineAt: Date.now() + 2_000 });
		await session.drainNarratorSessionTails({ deadlineAt: Date.now() + 2_000 });
		expect(session.getNarratorSessionTailStatus()).toEqual({ pending: 0, failed: 0 });
		expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(0);
		const saved = db
			.select({
				status: narrators.status,
				logicalRunId: narrators.logicalRunId,
				backgroundStatus: narrators.backgroundStatus,
			})
			.from(narrators)
			.where(eq(narrators.id, ids[0]))
			.get();
		expect(saved).toMatchObject({ status: "working", logicalRunId: runId });
		expect(saved?.backgroundStatus).not.toBe("completed");
		expect(passes).toBe(1);
		expect(stopHooks).toEqual([]);
		expect(terminalEvents).toEqual([]);
		expect(running.abortController.signal.aborted).toBe(false);
		expect(running._resumeBufferedAfterLoop).toBe(false);
		expect(getExecutionOwner(ids[0])).toBeUndefined();
		expect(coordinator.getUpdateCoordinationStatus().phase).toBe("restarting");
		// The replacement has a fresh process-local handoff registry, with the same durable rows.
		coordinator.resetUpdateCoordinationForTests();
		coordinator.writePlannedUpdateRecoverySnapshot(snapshot);
		const recovered = await getPlannedUpdateStartupProtection({ claimAuthorization: false });
		expect(recovered.severedNarratorIds.has(ids[0])).toBe(true);
		expect(
			recovered.snapshot?.narrators.some(
				(target) => target.narratorId === ids[0] && target.logicalRunId === runId,
			),
		).toBe(true);
	} finally {
		releaseUnwind.resolve();
		releaseCheckpointUnwind = undefined;
	}
});

test("a failure-handler checkpoint pause retains Stop hooks and temporary model state", async () => {
	const entered = Promise.withResolvers<void>();
	const fail = Promise.withResolvers<void>();
	releaseCheckpointUnwind = fail.resolve;
	const stopHooks: string[] = [];
	const { hookService } = await import("../hook-service");
	spyOn(hookService, "runHooks").mockImplementation(async (event) => {
		if (event === "Stop") stopHooks.push(event);
		return { outcome: "success" };
	});
	spyOn(executor, "executeAgentLoop").mockImplementation(async () => {
		entered.resolve();
		await fail.promise;
		throw new Error("Provider teardown failed during restart");
	});
	db.update(narrators)
		.set({ pendingModelRestore: "checkpointfixture:original" })
		.where(eq(narrators.id, ids[0]))
		.run();
	await session.acceptUserMessage(ids[0], "checkpoint input", { userId: "checkpoint-user" });
	await entered.promise;
	coordinator.scheduleUpdate(undefined, "system_shutdown");
	await publishCheckpoint();
	expect(coordinator.stopCheckpointedNarratorRuns()).toBe(0);
	const running = activeNarrators.get(ids[0]);
	if (!running) throw new Error("Missing live fixture session");
	expect(coordinator.checkpointStopForSignal(running.abortController.signal, ids[0])).toBeDefined();
	fail.resolve();
	await runs.drainNarratorRunCompletions({ deadlineAt: Date.now() + 2_000 });
	await session.drainNarratorSessionTails({ deadlineAt: Date.now() + 2_000 });
	expect(stopHooks).toEqual([]);
	expect(db.select().from(narrators).where(eq(narrators.id, ids[0])).get()).toMatchObject({
		status: "working",
		model: "checkpointfixture:model",
		pendingModelRestore: "checkpointfixture:original",
	});
});

function startFixtureRun(id: string) {
	db.update(narrators).set({ status: "working" }).where(eq(narrators.id, id)).run();
	return runs.startNarratorRun({
		narratorId: id,
		active: active(id),
		locale: "en",
		text: "",
		principal: "checkpoint-user",
	});
}

for (const claimTiming of ["none", "before-child-register", "before-stop"] as const) {
	test(`independent checkpoint stops respect only the claiming session: ${claimTiming}`, async () => {
		const [parentId, childId] = ids.slice(1);
		const parentEntered = Promise.withResolvers<void>();
		const childEntered = Promise.withResolvers<void>();
		const park = Promise.withResolvers<void>();
		const bothParked = Promise.withResolvers<void>();
		let waiters = 0;
		spyOn(executor, "executeAgentLoop").mockImplementation(async ({ config }) => {
			(config.narratorId === parentId ? parentEntered : childEntered).resolve();
			await park.promise;
			const waiting = coordinator.beginNarratorResponseActivity(config.narratorId, config.signal);
			if (++waiters === 2) bothParked.resolve();
			await waiting;
			throw new Error("Checkpointed models must stay parked");
		});
		let releaseClaim: (() => void) | undefined;
		const claimParent = () => {
			releaseClaim = claimNarratorRuntime(parentId, "checkpoint-recovery-consumer");
			expect(hasNarratorRuntimeClaim(parentId)).toBe(true);
		};
		try {
			const parent = await startFixtureRun(parentId);
			await parentEntered.promise;
			if (claimTiming === "before-child-register") claimParent();
			const child = await startFixtureRun(childId);
			await childEntered.promise;
			coordinator.scheduleUpdate(undefined, "system_shutdown");
			park.resolve();
			await bothParked.promise;
			const checkpoint = await publishCheckpoint();
			if (claimTiming === "before-stop") claimParent();
			expect(coordinator.stopCheckpointedNarratorRuns()).toBe(claimTiming === "none" ? 2 : 1);
			await expect(child.terminal).rejects.toMatchObject({ identity: { narratorId: childId } });
			expect(getExecutionOwner(childId)).toBeUndefined();
			if (claimTiming !== "none") {
				expect(getExecutionOwner(parentId)).toBeDefined();
				expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(1);
				await expect(
					runs.drainNarratorRunCompletions({ deadlineAt: Date.now() - 1 }),
				).rejects.toThrow("deadline");
				releaseClaim?.();
				expect(hasNarratorRuntimeClaim(parentId)).toBe(false);
				expect(coordinator.stopCheckpointedNarratorRuns()).toBe(1);
			}
			for (const [id, handle] of [
				[parentId, parent],
				[childId, child],
			] as const) {
				const logicalRunId = checkpoint.narrators.find(
					(target) => target.narratorId === id,
				)?.logicalRunId;
				expect(logicalRunId).toBeTruthy();
				for (const outcome of await Promise.allSettled([handle.completion, handle.terminal])) {
					expect(outcome.status).toBe("rejected");
					if (outcome.status === "rejected") {
						expect(isCheckpointStop(outcome.reason)).toBe(true);
						expect(outcome.reason.identity).toMatchObject({ narratorId: id, logicalRunId });
					}
				}
				expect(db.select().from(narrators).where(eq(narrators.id, id)).get()).toMatchObject({
					status: "working",
					logicalRunId,
				});
				expect(getExecutionOwner(id)).toBeUndefined();
			}
			expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(0);
		} finally {
			releaseClaim?.();
			park.resolve();
			coordinator.stopCheckpointedNarratorRuns();
		}
	});
}

test("a completed creator turn is not needed to checkpoint a remaining session", async () => {
	const childEntered = Promise.withResolvers<void>();
	const parentFinished = Promise.withResolvers<void>();
	const parked = Promise.withResolvers<void>();
	spyOn(executor, "executeAgentLoop").mockImplementation(async ({ config }) => {
		if (config.narratorId === ids[1]) {
			await childEntered.promise;
			return { finalText: "creator finished", hasError: false, shouldUpdateTitle: false };
		}
		childEntered.resolve();
		await parentFinished.promise;
		coordinator.scheduleUpdate(undefined, "system_shutdown");
		const waiting = coordinator.beginNarratorResponseActivity(config.narratorId, config.signal);
		parked.resolve();
		await waiting;
		throw new Error("Child model must stay parked");
	});
	try {
		const parent = await startFixtureRun(ids[1]);
		const child = await startFixtureRun(ids[2]);
		expect((await parent.completion).hasError).toBe(false);
		expect(getExecutionOwner(ids[1])).toBeUndefined();
		expect(getExecutionOwner(ids[2])).toBeDefined();
		parentFinished.resolve();
		await parked.promise;
		const checkpoint = await publishCheckpoint();
		expect(checkpoint.narrators.map((target) => target.narratorId)).toEqual([ids[2]]);
		expect(coordinator.stopCheckpointedNarratorRuns()).toBe(1);
		await expect(child.completion).rejects.toMatchObject({ identity: { narratorId: ids[2] } });
		expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(0);
	} finally {
		childEntered.resolve();
		parentFinished.resolve();
	}
});

test.each([false, true])(
	"checkpoint drains the Agent receipt before its preparing child unwinds (preparation failure=%s)",
	async (failPreparation) => {
		const parentId = ids[1];
		const { agentTool } = await import("../../lib/agent/tools/task");
		const previous = toolRegistry.get("Agent");
		toolRegistry.register(agentTool);
		const preparingChild = Promise.withResolvers<string>();
		const releasePreparation = Promise.withResolvers<void>();
		const writingReceipt = Promise.withResolvers<void>();
		const releaseWrite = Promise.withResolvers<void>();
		const parentParked = Promise.withResolvers<void>();
		const ensure = session.ensureNarrator;
		spyOn(session, "ensureNarrator").mockImplementation(async (...args) => {
			if (args[0] !== parentId) {
				spawnedIds.add(args[0]);
				preparingChild.resolve(args[0]);
				await releasePreparation.promise;
				if (failPreparation) throw new Error("Preparation interrupted by restart");
			}
			return ensure(...args);
		});
		const { narratorStore } = await import("../narrator-store");
		const settle = narratorStore.settleTool;
		spyOn(narratorStore, "settleTool").mockImplementation(async (...args) => {
			if (args[0] === "slow-agent-receipt") {
				writingReceipt.resolve();
				await releaseWrite.promise;
			}
			return settle(...args);
		});
		const begin = coordinator.beginNarratorResponseActivity;
		spyOn(coordinator, "beginNarratorResponseActivity").mockImplementation(
			(id, signal, options) => {
				const gate = begin(id, signal, options);
				if (id === parentId && coordinator.getUpdateCoordinationStatus().scheduled)
					parentParked.resolve();
				return gate;
			},
		);
		let parentCalls = 0;
		let childCalls = 0;
		providerScript = async function* (params) {
			params.onRequestStart?.();
			if (params.stickySessionKey !== parentId) childCalls++;
			if (params.stickySessionKey === parentId && ++parentCalls === 1) {
				yield {
					toolUses: [
						{
							toolUseId: "slow-agent-receipt",
							name: "Agent",
							input: { prompt: "Independent child", description: "Slow child" },
						},
					],
				};
			} else yield { text: "done" };
		};
		db.update(narrators)
			.set({
				status: "working",
				permissionMode: "bypassPermissions",
				ownerUserId: "checkpoint-user",
			})
			.where(eq(narrators.id, parentId))
			.run();
		let child: ReturnType<typeof getRunControl>;
		try {
			const parent = await runs.startNarratorRun({
				narratorId: parentId,
				active: active(parentId),
				locale: "en",
				text: "Start a child",
				principal: "checkpoint-user",
			});
			const [childId] = await Promise.all([preparingChild.promise, writingReceipt.promise]);
			child = getRunControl(childId);
			expect(child).toBeDefined();
			const childRunId = db
				.select({ id: narrators.logicalRunId })
				.from(narrators)
				.where(eq(narrators.id, childId))
				.get()?.id;
			expect(childRunId).toBeTruthy();
			const readReceipt = () =>
				db
					.select({ status: narratorToolCalls.status, output: toolOutputJson })
					.from(narratorToolCalls)
					.where(
						and(
							eq(narratorToolCalls.narratorId, parentId),
							eq(narratorToolCalls.toolUseId, "slow-agent-receipt"),
						),
					)
					.get();
			expect(readReceipt()?.status).toBe("running");
			coordinator.scheduleUpdate(undefined, "system_shutdown");
			expect(coordinator.getUpdateCoordinationStatus().pendingOrdinaryExecutionCount).toBe(1);
			const drainEntered = Promise.withResolvers<void>();
			const drain = coordinator.waitForOrdinaryToolDrain;
			spyOn(coordinator, "waitForOrdinaryToolDrain").mockImplementation(() => {
				const waiting = drain();
				drainEntered.resolve();
				return waiting;
			});
			const checkpoint = publishCheckpoint();
			expect(
				await Promise.race([
					drainEntered.promise.then(() => "draining"),
					checkpoint.then(() => "published"),
				]),
			).toBe("draining");
			expect(readReceipt()?.status).toBe("running");
			releaseWrite.resolve();
			const snapshot = await checkpoint;
			expect(readReceipt()?.status).toBe("success");
			expect(JSON.stringify(readReceipt()?.output)).toContain(`nf-agent://open?id=${childId}`);
			expect(snapshot.narrators).toContainEqual(
				expect.objectContaining({ narratorId: childId, logicalRunId: childRunId }),
			);
			expect(getExecutionOwner(childId)).toBeDefined();
			expect(coordinator.getUpdateCoordinationStatus().pendingOrdinaryExecutionCount).toBe(0);
			await parentParked.promise;
			expect(coordinator.stopCheckpointedNarratorRuns()).toBe(1);
			await expect(parent.completion).rejects.toMatchObject({ identity: { narratorId: parentId } });
			// Opening the delayed constructor after the single stop sweep must not start a
			// model or strand this already-checkpointed owner behind the closed restart gate.
			releasePreparation.resolve();
			await runs.drainNarratorRunCompletions({ deadlineAt: Date.now() + 2_000 });
			await expect(child?.terminal).rejects.toMatchObject({
				identity: { narratorId: childId, logicalRunId: childRunId },
			});
			expect(childCalls).toBe(0);
			expect(readReceipt()?.status).toBe("success");
		} finally {
			releaseWrite.resolve();
			coordinator.resetUpdateCoordinationForTests();
			releasePreparation.resolve();
			await child?.terminal.catch(() => {});
			toolRegistry.unregister("Agent");
			if (previous) toolRegistry.register(previous);
		}
	},
	15_000,
);

for (const failPersistence of [false, true]) {
	test(`Agent receipt stays final while the parent drains its own tools, persistenceFailure=${failPersistence}`, async () => {
		const { agentTool } = await import("../../lib/agent/tools/task");
		const oldAgent = toolRegistry.get("Agent");
		const oldRead = toolRegistry.get("Read");
		toolRegistry.register(agentTool);
		toolRegistry.register({
			name: "Read",
			description: "Controlled permission decision",
			parameters: z.object({ file_path: z.string() }),
			execute: async () => {
				throw new Error("Neither pending read should execute");
			},
		});
		const childStarted = Promise.withResolvers<string>();
		const finishChild = Promise.withResolvers<void>();
		const mainGate = Promise.withResolvers<void>();
		const companionStarted = Promise.withResolvers<AbortSignal>();
		const releaseCompanion = Promise.withResolvers<void>();
		const parentParked = Promise.withResolvers<void>();
		const childText = "checkpoint child private result";
		let childModelCalls = 0;
		let parentModelCalls = 0;
		let parentSettled = false;
		const parentActive = active(ids[1]);
		const readTool = (toolUseId: string) =>
			db
				.select({ status: narratorToolCalls.status, output: toolOutputJson })
				.from(narratorToolCalls)
				.where(
					and(eq(narratorToolCalls.narratorId, ids[1]), eq(narratorToolCalls.toolUseId, toolUseId)),
				)
				.get();
		providerScript = async function* (params) {
			params.onRequestStart?.();
			if (params.stickySessionKey !== ids[1]) {
				if (!params.stickySessionKey) throw new Error("Missing child identity");
				childModelCalls++;
				spawnedIds.add(params.stickySessionKey);
				childStarted.resolve(params.stickySessionKey);
				await finishChild.promise;
				yield { text: childText };
				return;
			}
			parentModelCalls++;
			if (parentModelCalls === 1) {
				yield {
					toolUses: [
						{
							toolUseId: "actual-agent",
							name: "Agent",
							input: {
								prompt: "Run independently",
								description: "Checkpoint child",
								subagent_type: "general",
							},
						},
					],
				};
			} else if (parentModelCalls === 2) {
				yield {
					toolUses: ["waiting-read", "companion-read"].map((toolUseId) => ({
						toolUseId,
						name: "Read",
						input: { file_path: "fixture.txt" },
					})),
				};
			} else throw new Error("Parent must not call the model past checkpoint");
		};
		// Checkpointable work here belongs to the parent's *next* step, not its settled
		// Agent call. Script just the human decision boundary; keep execution and writes real.
		const toolExecutor = await import("../../lib/agent/tool-executor");
		spyOn(toolExecutor, "executeTool").mockImplementation((tool, config, options) => {
			if (tool.name !== "Read") return executeTool(tool, config, options);
			return executeTool(
				tool,
				{
					...config,
					permissionHandler: async (_name, _input, id, permission) => {
						const binding = permission?.toolCallBinding;
						if (!binding) throw new Error("Missing persisted permission target");
						db.update(narratorToolCalls)
							.set({ status: "pending" })
							.where(eq(narratorToolCalls.id, binding.toolCallId))
							.run();
						permission?.onAwaitingUserDecision?.();
						if (id === "companion-read") {
							companionStarted.resolve(config.signal);
							await releaseCompanion.promise;
							return { behavior: "deny", message: "controlled denial" };
						}
						await mainGate.promise;
						const parked = coordinator.beginNarratorResponseActivity(
							config.narratorId,
							config.signal,
						);
						parentParked.resolve();
						(await parked).release();
						return { behavior: "deny", message: "fixture released" };
					},
				},
				options,
			);
		});
		db.update(narrators)
			.set({
				status: "working",
				permissionMode: "bypassPermissions",
				ownerUserId: "checkpoint-user",
			})
			.where(eq(narrators.id, ids[1]))
			.run();
		let parent: Awaited<ReturnType<typeof runs.startNarratorRun>> | undefined;
		try {
			parent = await runs.startNarratorRun({
				narratorId: ids[1],
				active: parentActive,
				locale: "en",
				text: "Start an independent session, then request two reads",
				principal: "checkpoint-user",
			});
			void parent.completion.then(
				() => {
					parentSettled = true;
				},
				() => {
					parentSettled = true;
				},
			);
			const [childId, companionSignal] = await Promise.all([
				childStarted.promise,
				companionStarted.promise,
			]);
			const child = getRunControl(childId);
			if (!child) throw new Error("Real child did not start");
			const receipt = readTool("actual-agent");
			expect(receipt?.status).toBe("success");
			expect(JSON.stringify(receipt?.output)).toContain(`nf-agent://open?id=${childId}`);
			finishChild.resolve();
			expect(await child.terminal).toMatchObject({ hasError: false, finalText: childText });
			expect(readTool("actual-agent")).toEqual(receipt);
			expect(JSON.stringify(receipt?.output)).not.toContain(childText);
			expect(companionSignal).not.toBe(parentActive.abortController.signal);
			coordinator.scheduleUpdate(undefined, "system_shutdown");
			mainGate.resolve();
			await parentParked.promise;
			await publishCheckpoint();
			expect(coordinator.stopCheckpointedNarratorRuns()).toBe(1);
			expect(
				coordinator.checkpointStopForSignal(companionSignal, ids[1])?.identity.narratorId,
			).toBe(ids[1]);
			expect(parentSettled).toBe(false);
			expect(getExecutionOwner(ids[1])).toBeDefined();
			expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(1);
			await expect(
				runs.drainNarratorRunCompletions({ deadlineAt: Date.now() - 1 }),
			).rejects.toThrow("deadline");
			expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(1);
			let persistFailures = 0;
			if (failPersistence) {
				const { narratorStore } = await import("../narrator-store");
				const settle = narratorStore.settleTool;
				spyOn(narratorStore, "settleTool").mockImplementation(async (...args) => {
					if (args[0] === "companion-read") {
						persistFailures++;
						throw new Error("Injected companion result write failure");
					}
					return await settle(...args);
				});
			}
			releaseCompanion.resolve();
			const outcome = await parent.completion.catch((error) => error);
			expect(isCheckpointStop(outcome)).toBe(true);
			if (!isCheckpointStop(outcome)) throw new Error("Parent did not preserve checkpoint control");
			if (failPersistence) {
				// Non-lock settlement errors surface after one attempt.
				expect(persistFailures).toBe(1);
				expect(outcome.cleanupFailure).toMatchObject({ name: "CriticalEventPersistenceError" });
				expectedRunCleanupFailures++;
				expect(runs.getNarratorRunShutdownSnapshot().failed).toBe(expectedRunCleanupFailures);
				await expect(
					runs.drainNarratorRunCompletions({ deadlineAt: Date.now() + 1_000 }),
				).rejects.toThrow("cleanup failed");
			}
			expect(readTool("actual-agent")).toEqual(receipt);
			expect(readTool("waiting-read")?.status).toBe("pending");
			const companion = readTool("companion-read");
			expect(companion?.status).toBe(failPersistence ? "pending" : "fail");
			if (!failPersistence)
				expect(JSON.stringify(companion?.output)).toContain("controlled denial");
			const saved = db
				.select({
					status: narrators.status,
					error: narrators.errorMessage,
					backgroundCompletedAt: narrators.backgroundCompletedAt,
					logicalRunId: narrators.logicalRunId,
				})
				.from(narrators)
				.where(eq(narrators.id, ids[1]))
				.get();
			expect(saved?.error).toBeNull();
			expect(saved?.backgroundCompletedAt).toBeNull();
			expect(saved?.logicalRunId).toBeTruthy();
			expect(saved?.status).toBe("working");
			expect(parentModelCalls).toBe(2);
			expect(childModelCalls).toBe(1);
			expect(runs.getNarratorRunShutdownSnapshot().pending).toBe(0);
		} finally {
			finishChild.resolve();
			mainGate.resolve();
			releaseCompanion.resolve();
			coordinator.resetUpdateCoordinationForTests();
			await parent?.completion.catch(() => {});
			toolRegistry.unregister("Agent");
			if (oldAgent) toolRegistry.register(oldAgent);
			toolRegistry.unregister("Read");
			if (oldRead) toolRegistry.register(oldRead);
		}
	}, 15_000);
}

for (const mode of ["checkpoint", "cancel", "uncovered"] as const) {
	test(`permission-rule approval keeps its exact checkpoint boundary for ${mode}`, async () => {
		const previous = toolRegistry.get("RequestPermissionRule");
		toolRegistry.register(requestPermissionRuleTool);
		const id = ids[0];
		const now = new Date().toISOString();
		const identity = {
			narratorId: id,
			logicalRunId: "request-run",
			executionEpoch: "request-owner",
		};
		const controller = new AbortController();
		const unregisterLoop = coordinator.registerNarratorLoop(id, "en", identity);
		coordinator.bindCheckpointGateActor(controller.signal, identity);
		db.update(narrators)
			.set({ status: "waiting", logicalRunId: identity.logicalRunId })
			.where(eq(narrators.id, id))
			.run();
		db.insert(narratorMessages)
			.values({
				id: "request-message",
				narratorId: id,
				role: "assistant",
				contentJson: [],
				createdAt: now,
			})
			.run();
		db.insert(narratorMessageRefs)
			.values({ id: "request-ref", narratorId: id, messageId: "request-message", seq: 1 })
			.run();
		db.insert(narratorToolCalls)
			.values({
				id: "request-tool",
				narratorId: id,
				messageId: "request-message",
				toolUseId: "request-use",
				toolName: "RequestPermissionRule",
				inputJson: {},
				status: "pending",
				executionAttempt: 1,
				executionIdentityVersion: 1,
				createdAt: now,
			})
			.run();
		db.insert(permissionRuleRequests)
			.values({
				id: "request-audit",
				narratorId: id,
				toolCallId: "request-tool",
				toolUseId: "request-use",
				attempt: 1,
				proposalJson: { input: {}, rule: {} },
				proposalHash: "fixture",
				reason: "fixture",
				scope: "narrator",
				deviceId: "local",
				contextRevision: "fixture",
				status: "approved",
				approvalSource: "user",
				approvalUserId: "checkpoint-user",
			})
			.run();
		try {
			const operation = executeTool(
				{
					name: "RequestPermissionRule",
					toolUseId: "request-use",
					input: { ruleType: "commandWhitelist", pattern: "git status", reason: "fixture" },
				},
				{
					narratorId: id,
					conversationId: "request-conversation",
					provider: "fixture",
					model: "fixture:model",
					cwd: process.env.HOME as string,
					signal: controller.signal,
					permissionHandler: async (_name, _input, _toolUseId, options) => {
						if (mode === "cancel") {
							controller.abort("User interrupted");
							return { behavior: "allow" as const };
						}
						if (mode === "uncovered") throw new CheckpointStop("uncovered-epoch", identity);
						options?.onAwaitingUserDecision?.();
						coordinator.scheduleUpdate(undefined, "system_shutdown");
						await publishCheckpoint();
						coordinator.stopCheckpointedNarratorRuns();
						const stop = coordinator.checkpointStopForSignal(controller.signal, id);
						if (!stop) throw new Error("Fixture owner did not receive checkpoint authority");
						throw stop;
					},
				},
				{ toolCallBinding: { toolCallId: "request-tool", attempt: 1 } },
			);
			if (mode === "checkpoint")
				expect(isCheckpointStop(await operation.catch((error) => error))).toBe(true);
			else expect((await operation).isError).toBe(true);
			const audit = db
				.select()
				.from(permissionRuleRequests)
				.where(eq(permissionRuleRequests.id, "request-audit"))
				.get();
			expect(audit?.status).toBe(
				mode === "checkpoint" ? "approved" : mode === "cancel" ? "cancelled" : "failed",
			);
			expect(audit?.approvalUserId).toBe("checkpoint-user");
		} finally {
			unregisterLoop();
			toolRegistry.unregister("RequestPermissionRule");
			if (previous) toolRegistry.register(previous);
		}
	});
}

test("the same real result-persistence failure outside checkpoint drain remains an ordinary failed run", async () => {
	const previous = toolRegistry.get("Read");
	toolRegistry.register({
		name: "Read",
		description: "Controlled receipt",
		parameters: z.object({ file_path: z.string() }),
		execute: async () => ({ output: "ordinary result" }),
	});
	let attempts = 0;
	const { narratorStore } = await import("../narrator-store");
	const settle = narratorStore.settleTool;
	spyOn(narratorStore, "settleTool").mockImplementation(async (...args) => {
		if (args[0] === "ordinary-read") {
			attempts++;
			throw new Error("Ordinary companion result write failure");
		}
		return await settle(...args);
	});
	providerScript = async function* (params) {
		params.onRequestStart?.();
		yield {
			toolUses: [{ toolUseId: "ordinary-read", name: "Read", input: { file_path: "fixture.txt" } }],
		};
	};
	db.update(narrators)
		.set({ status: "working", permissionMode: "bypassPermissions", ownerUserId: "checkpoint-user" })
		.where(eq(narrators.id, ids[1]))
		.run();
	try {
		const handle = await runs.startNarratorRun({
			narratorId: ids[1],
			active: active(ids[1]),
			locale: "en",
			text: "Persist ordinary receipt",
			principal: "checkpoint-user",
		});
		const outcome = await handle.completion;
		expect(outcome.hasError).toBe(true);
		expect(isCheckpointStop(outcome)).toBe(false);
		// Non-lock settlement errors surface after one attempt.
		expect(attempts).toBe(1);
		const saved = db
			.select({ status: narrators.status, error: narrators.errorMessage })
			.from(narrators)
			.where(eq(narrators.id, ids[1]))
			.get();
		expect(saved?.status).toBe("idle");
		expect(saved?.error).toContain("Tool result could not be persisted");
		expect(runs.getNarratorRunShutdownSnapshot().failed).toBe(expectedRunCleanupFailures);
	} finally {
		toolRegistry.unregister("Read");
		if (previous) toolRegistry.register(previous);
	}
}, 10_000);
