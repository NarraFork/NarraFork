import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
} from "../../db/schema";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import {
	captureWorkerRejection,
	captureWorkerRejectionThrower,
	getNarratorWorkerTestDb,
} from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
afterAll(() => fixture.close());
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const session = await import("../narrator-session");
const state = await import("../narrator-session-state");
const { narratorService } = await import("../narrator-service");
const compact = await import("../narrator-compact");
const { deliverInjection } = await import("../narrator-injection");
const runner = await import("../subagent-runner");
const pipeline = await import("../../lib/agent/pipeline-state");
const uploads = await import("../../lib/uploads");
const { pushBufferedMessage } = await import("../narrator-buffer");
const ownership = await import("../agent-runtime/ownership");
const { startNarratorRun } = await import("../agent-runtime/run");
const executor = await import("../../lib/agent/tool-executor");
const agent = await import("../../lib/agent");
const { narratorPersistence } = await import("../narrator-persistence");
const prepareToolCallAttempt = narratorPersistence.prepareToolCallAttempt.bind(narratorPersistence);
const { sendSubagentMessageDetailed } = await import("../agent-communication");
const { drainPendingInjections } = await import("../parent-injection-queue");

const ROOT = "revert-admission-root";
const CHILD = "revert-admission-child";
const OTHER = "revert-admission-unrelated";
const pendingReleases: Array<() => void> = [];
const runOwners: Array<{ release(): unknown }> = [];
const rejection = { statusCode: 409, code: "NARRATOR_REVERT_IN_PROGRESS" };

function deferred() {
	return Promise.withResolvers<void>();
}

async function acquire(interrupt = false, signal = new AbortController().signal) {
	const release = await session.acquireNarratorRevertAdmission(ROOT, { interrupt, signal });
	pendingReleases.push(release);
	return release;
}

function makeActive(alive = true): import("../narrator-session-state").ActiveNarrator {
	return {
		narratorId: ROOT,
		conversationId: "test-conversation",
		cwd: process.env.HOME as string,
		model: "test:model",
		provider: "test",
		systemPrompt: null,
		events: new EventEmitter(),
		alive,
		locale: "en",
		abortController: new AbortController(),
		_enabledOptionalTools: new Set(),
		_disabledTools: new Set(),
		_blockedSkills: { all: false, names: new Set() },
		_substatus: new Set(),
	};
}

beforeEach(() => {
	cleanDb(sqlite);
	// Reexecution now prepares provider history before dispatching the tool. Keep
	// the real runtime/admission path, but do not require a configured upstream.
	spyOn(agent, "buildHistory").mockResolvedValue({ history: [] });
	const now = new Date().toISOString();
	for (const id of [ROOT, OTHER]) {
		db.insert(narrators)
			.values({
				id,
				type: "primary",
				variant: "primary",
				status: "idle",
				cwd: process.env.HOME,
				createdAt: now,
				updatedAt: now,
			})
			.run();
	}
	db.insert(narrators)
		.values({
			id: CHILD,
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: ROOT,
			policySourceNarratorId: ROOT,
			runtimeRegistrationJson: delegationRegistration(ROOT, "general"),
			status: "idle",
			createdAt: now,
			updatedAt: now,
		})
		.run();
});

afterEach(async () => {
	// A test that releases admission may start an ordinary run (drained input, automatic
	// continuation). Let it reach its terminal before the next test reuses these ids.
	for (const id of [ROOT, CHILD]) {
		const terminal = ownership.getRunControl(id)?.terminal;
		if (terminal) await Promise.race([terminal, Bun.sleep(5_000)]);
		await state.waitForNarratorAdmissionWork(id, AbortSignal.timeout(5_000)).catch(() => {});
	}
	db.delete(narratorBufferedMessages).run();
	for (const release of pendingReleases.splice(0)) release();
	state.activeNarrators.clear();
	for (const owner of runOwners.splice(0)) owner.release();
	await drainPendingInjections(ROOT);
	mock.restore();
});

afterAll(() => {
	mock.module("../../db", () => realDb);
});

const blockedEntries: Array<[string, () => Promise<unknown>]> = [
	// The one run service: every session's run, delegated or not, starts here.
	[
		"child run",
		async () => {
			const run = await startNarratorRun({ narratorId: CHILD, locale: "en", text: "input" });
			return Promise.all([run.terminal, run.completion]);
		},
	],
	[
		"child run with result destination",
		async () => {
			const run = await startNarratorRun({
				narratorId: CHILD,
				locale: "en",
				text: "input",
				binding: { deliverTo: { narratorId: ROOT, toolUseId: "tool" } },
			});
			return Promise.all([run.terminal, run.completion]);
		},
	],
	["ensure", () => session.ensureNarrator(ROOT, "en")],
	["plugin narrator deletion", () => session.deleteNarratorForPlugin(ROOT)],
	[
		"send with attachment",
		() =>
			session.sendMessage(ROOT, "send", undefined, "en", false, null, null, [
				new File(["must not write"], "admission.txt"),
			]),
	],
	["continue", () => session.continueNarrator(ROOT)],
	["retry", () => session.retryLastMessage(ROOT)],
	["direct loop", () => session.runAgentLoop(makeActive(), "direct")],
	["automatic spec", () => session.startSpecContinuationIfPossible(ROOT)],
	["automatic background", () => session.startBackgroundCompletionContinuationIfPossible(ROOT)],
	["automatic inbound", () => session.startParentInboundContinuationIfPossible(ROOT)],
	["automatic injection", () => session.startInjectionContinuationIfPossible(ROOT)],
	["buffer", () => session.resumeBufferedMessagesIfIdle(ROOT)],
	["tool reexecution", () => session.reExecuteDeniedToolCall(ROOT, "tool")],
	[
		"persisted tool recovery",
		() => session.executePersistedToolCall({ narratorId: ROOT, toolCallId: "tool-row" }),
	],
	["edit/regenerate", () => session.editAndRegenerate(ROOT, "message", "replacement")],
	["assistant edit", () => session.editAssistantMessage(ROOT, "message", "replacement")],
	["assistant restore", () => session.restoreAssistantMessage(ROOT, "message")],
	["rollback block", () => session.rollbackToBlock(ROOT, "message", 0)],
	["history injection", () => deliverInjection(ROOT, { content: "injected", source: "test" })],
	["partial cleanup", () => session.cleanupPartialMessage("message", ROOT)],
	["partial finalization", () => session.finalizeOrCleanupPartialMessage("message", ROOT)],
	["tool interruption cleanup", () => session.markInterruptedToolCallsForMessage(ROOT, "message")],
	["segment compact", () => compact.runSegmentCompact(ROOT, "en", ["message"])],
	["history compact", () => compact.runCustomCompact(ROOT, "en")],
	["plan compact", () => compact.runPlanCompact(ROOT, "plan")],
	["retry compact", () => compact.retryFailedCompact(ROOT, "en", "message")],
	["delete message", () => narratorService.deleteMessage(ROOT, "message", { skipRevert: true })],
	[
		"delete suffix",
		() => narratorService.deleteMessagesAfter(ROOT, "message", { skipRevert: true }),
	],
	[
		"delete block",
		() => narratorService.deleteMessageBlock(ROOT, "message", 0, { skipRevert: true }),
	],
	["delete compact", () => narratorService.deleteCompactMessage(ROOT, "message")],
	["edit compact", () => narratorService.updateCompactSummary(ROOT, "message", "replacement")],
	["continue child", () => session.continueNarrator(CHILD)],
	["message child", () => session.sendMessage(CHILD, "child input")],
	[
		"create child",
		() =>
			runner.runSubagent({
				parentNarratorId: ROOT,
				toolUseId: "tool",
				subagentType: "general",
				prompt: "child input",
				cwd: ".",
				signal: new AbortController().signal,
				locale: "en",
			}),
	],
];

describe("exclusive revert blocks every service entry before writes", () => {
	for (const [label, run] of blockedEntries) {
		test(label, async () => {
			const releaseRuntime = state.claimNarratorRuntime(ROOT, "queue-setup");
			await pushBufferedMessage(ROOT, "preserved queued input");
			releaseRuntime();
			await acquire();
			const before = sqlite.query("SELECT * FROM narrators ORDER BY id").all();
			const messages = sqlite.query("SELECT * FROM narrator_messages").all();
			const queue = sqlite.query("SELECT * FROM narrator_buffered_messages").all();
			const save = spyOn(uploads, "saveTextFileToWorktree").mockImplementation(async () => {
				throw new Error("Unexpected attachment write");
			});
			await expect(await captureWorkerRejection(run())).toMatchObject(rejection);
			expect(save).not.toHaveBeenCalled();
			expect(sqlite.query("SELECT * FROM narrators ORDER BY id").all()).toEqual(before);
			expect(sqlite.query("SELECT * FROM narrator_messages").all()).toEqual(messages);
			expect(sqlite.query("SELECT * FROM narrator_buffered_messages").all()).toEqual(queue);
			expect((await state.bufferedMessages.get(ROOT))?.map((entry) => entry.text)).toEqual([
				"preserved queued input",
			]);
		});
	}
});

test("admission root traversal and acquisition read only bounded identity metadata", async () => {
	const largeText = "large narrator payload ".repeat(16_384);
	db.update(narrators)
		.set({ legacySystemPrompt: largeText, legacyContextSummary: largeText })
		.run();
	const fullRow = spyOn(narratorService, "getById").mockImplementation(async () => {
		throw new Error("Admission must not load a full narrator row");
	});
	const lookup = spyOn(db.query.narrators, "findFirst");
	expect(await state.resolveNarratorAdmissionRoot(CHILD)).toBe(ROOT);
	await acquire();
	expect(fullRow).not.toHaveBeenCalled();
	expect(lookup).toHaveBeenCalledTimes(3);
	for (const [options] of lookup.mock.calls) {
		expect(options?.columns).toEqual({ id: true, variant: true, parentNarratorId: true });
	}
});

test("a subagent's work reads in its team's database read scope", async () => {
	const { currentDbReadScope } = await import("../../lib/db-worker/read-scope");
	expect(currentDbReadScope()).toBeUndefined();
	const scopes = await state.withNarratorWorkAdmission(CHILD, async () => [
		currentDbReadScope(),
		await state.withNarratorWorkAdmission(OTHER, async () => currentDbReadScope()),
	]);
	expect(scopes).toEqual([`narrator:${ROOT}`, `narrator:${OTHER}`]);
	expect(currentDbReadScope()).toBeUndefined();
});

test("minimal admission reads preserve missing narrator errors", async () => {
	for (const request of [
		() => state.resolveNarratorAdmissionRoot("missing-admission-narrator"),
		() =>
			session.acquireNarratorRevertAdmission("missing-admission-narrator", {
				signal: new AbortController().signal,
				interrupt: false,
			}),
	]) {
		await expect(await captureWorkerRejection(request())).toMatchObject({
			statusCode: 404,
			code: "NOT_FOUND",
			message: "Narrator not found: missing-admission-narrator",
		});
	}
});

test("minimal root metadata still follows variant rather than type and detects cycles", async () => {
	db.update(narrators)
		.set({ type: "subagent", parentNarratorId: CHILD })
		.where(eq(narrators.id, ROOT))
		.run();
	expect(await state.resolveNarratorAdmissionRoot(CHILD)).toBe(ROOT);
	db.update(narrators).set({ variant: "subagent:general" }).where(eq(narrators.id, ROOT)).run();
	await expect(
		await captureWorkerRejection(state.resolveNarratorAdmissionRoot(CHILD)),
	).toMatchObject({
		statusCode: 409,
		code: "NARRATOR_ADMISSION_ROOT_INVALID",
	});
});

test("release drains preserved buffered input exactly once", async () => {
	const releaseRuntime = state.claimNarratorRuntime(ROOT, "queue-setup");
	await pushBufferedMessage(ROOT, "deliver once after revert");
	releaseRuntime();
	const release = await acquire();
	const committed = deferred();
	const persist = narratorService.persistUserMessage;
	spyOn(narratorService, "persistUserMessage").mockImplementation(async (...args) => {
		const message = await persist(...args);
		committed.resolve();
		return message;
	});
	state.activeNarrators.set(ROOT, makeActive());
	release();
	release();
	await committed.promise;
	await state.waitForNarratorAdmissionWork(ROOT, AbortSignal.timeout(5_000));

	expect(await state.bufferedMessages.get(ROOT)).toBeUndefined();
	expectMaterializedUserInput();
	expect(
		(await db.select().from(narratorMessages)).filter(
			(message) => message.role === "user" && message.contentText === "deliver once after revert",
		),
	).toHaveLength(1);
});

function expectMaterializedUserInput() {
	// Delivery tombstones survive consumption; no pending payload or claim may remain.
	const rows = db.select().from(narratorBufferedMessages).all();
	expect(rows).toHaveLength(1);
	const row = rows[0];
	expect(row).toMatchObject({
		narratorId: ROOT,
		kind: "user_input",
		state: "materialized",
		text: "",
		byteSize: 0,
		claimToken: null,
		claimEpoch: null,
		payloadRefJson: null,
	});
	expect(row.recipientRefId).toBeString();
	if (!row.recipientRefId) throw new Error("Materialized user input must retain its ref identity");
	const ref = db
		.select()
		.from(narratorMessageRefs)
		.where(eq(narratorMessageRefs.id, row.recipientRefId))
		.get();
	expect(ref).toMatchObject({ narratorId: ROOT, messageId: row.currentMessageId });
}

async function seedAwaitReexecution(recovery: boolean, suffix = "") {
	const messageId = `rerun-message${suffix}`;
	const toolCallId = `rerun-row${suffix}`;
	const toolUseId = `rerun-await${suffix}`;
	const now = new Date().toISOString();
	await db.insert(narratorMessages).values({
		id: messageId,
		narratorId: ROOT,
		role: "assistant",
		contentJson: [{ type: "tool_use", id: toolUseId, name: "Await", input: { id: CHILD } }],
		createdAt: now,
	});
	await db.insert(narratorMessageRefs).values({
		id: `ref${suffix}`,
		narratorId: ROOT,
		messageId,
		seq: suffix ? 2 : 1,
	});
	await db.insert(narratorToolCalls).values({
		id: toolCallId,
		narratorId: ROOT,
		messageId,
		toolUseId,
		toolName: "Await",
		inputJson: { id: CHILD },
		executionIdentityVersion: 1,
		executionAttempt: 1,
		status: recovery ? "initializing" : "fail",
		permissionDecidedBy: recovery ? null : "user",
		createdAt: now,
	});
	// A normal retry must initially have no active session. Install the lightweight
	// fixture only after the real admission and persisted-attempt checks have run.
	spyOn(narratorPersistence, "prepareToolCallAttempt").mockImplementation(async (...args) => {
		const result = await prepareToolCallAttempt(...args);
		state.activeNarrators.set(ROOT, makeActive());
		return result;
	});
	return { toolCallId, toolUseId };
}

for (const recovery of [false, true]) {
	test(`${recovery ? "recovery" : "denied retry"} Await releases the start mutex for independent child Send(parent)`, async () => {
		const { users } = await import("../../db/schema");
		const { ensureCommunicationNodeTx, grantFixtureNarratorWrite } = await import(
			"./runtime-communication-fixtures"
		);
		const userId = "revert-send-principal";
		db.transaction((tx) => {
			tx.insert(users)
				.values({
					id: userId,
					username: userId,
					passwordHash: "test",
					createdAt: new Date().toISOString(),
				})
				.run();
			tx.update(narrators)
				.set({ ownerUserId: userId, aclRootNarratorId: ROOT })
				.where(eq(narrators.id, CHILD))
				.run();
			grantFixtureNarratorWrite(tx, ROOT, userId);
			ensureCommunicationNodeTx(tx, ROOT, null);
			ensureCommunicationNodeTx(tx, CHILD, ROOT);
		});
		const row = await seedAwaitReexecution(recovery);
		const childSendBinding = { toolCallId: "child-send-row", attempt: 1 };
		await db.insert(narratorMessages).values({
			id: "child-send-message",
			narratorId: CHILD,
			role: "assistant",
			contentJson: [{ type: "tool_use", id: "child-send", name: "Send", input: { id: "parent" } }],
			createdAt: new Date().toISOString(),
		});
		await db.insert(narratorMessageRefs).values({
			id: "child-send-ref",
			narratorId: CHILD,
			messageId: "child-send-message",
			seq: 1,
		});
		await db.insert(narratorToolCalls).values({
			id: childSendBinding.toolCallId,
			narratorId: CHILD,
			messageId: "child-send-message",
			toolUseId: "child-send",
			toolName: "Send",
			inputJson: { id: "parent", message: "independent child is ready" },
			executionIdentityVersion: 1,
			executionAttempt: childSendBinding.attempt,
			status: "running",
			createdAt: new Date().toISOString(),
		});
		await db.update(narrators).set({ isBackground: true }).where(eq(narrators.id, CHILD));
		const entered = deferred();
		const sendNow = deferred();
		const done = deferred();
		const finish = deferred();
		const child = state.withNarratorWorkAdmission(CHILD, async () => {
			await sendNow.promise;
			const result = await sendSubagentMessageDetailed({
				callerNarratorId: CHILD,
				id: "parent",
				message: "independent child is ready",
				toolUseId: "child-send",
				toolCallBinding: childSendBinding,
				signal: new AbortController().signal,
				locale: "en",
			});
			done.resolve();
			expect(result.targets).toEqual([expect.objectContaining({ status: "queued" })]);
		});
		const execute = spyOn(executor, "executeTool").mockImplementation(
			async (tool, config, options) => {
				const binding = options?.toolCallBinding;
				if (!binding) throw new Error("Missing exact tool-call binding");
				await config.onToolExecutionStarting?.(tool.toolUseId, binding, Date.now());
				entered.resolve();
				await done.promise;
				await finish.promise;
				return { output: "child completed", isError: false, durationMs: 1 };
			},
		);
		const outerClaim = recovery
			? state.claimNarratorRuntime(ROOT, "recovery-controller")
			: () => {};
		const running = recovery
			? session.executePersistedToolCall({ narratorId: ROOT, toolCallId: row.toolCallId })
			: session.reExecuteDeniedToolCall(ROOT, row.toolUseId, "en", false, null, {
					autoContinue: true,
				});
		try {
			await entered.promise;
			expect(state.isNarratorRuntimeBusy(ROOT)).toBe(true);
			expect(await session.reconcileRunningStatus(ROOT)).toBe(false);
			expect(await session.reExecuteDeniedToolCall(ROOT, row.toolUseId)).toEqual({
				ok: false,
				reason: "narrator_busy",
			});
			expect(await session.runAgentLoop(makeActive(), "second loop")).toEqual({ started: false });
			expect(await session.startParentInboundContinuationIfPossible(ROOT)).toEqual({
				started: false,
			});
			sendNow.resolve();
			await child;
			await expect(await captureWorkerRejection(acquire())).toMatchObject({
				code: "NARRATOR_REVERT_BUSY",
			});
			outerClaim();
			const active = state.activeNarrators.get(ROOT);
			if (!active) throw new Error("Reexecution lost its active session");
			const aborted = deferred();
			active.abortController.signal.addEventListener("abort", () => aborted.resolve(), {
				once: true,
			});
			let granted = false;
			const exclusive = acquire(true).then((release) => {
				granted = true;
				return release;
			});
			await aborted.promise;
			expect(granted).toBe(false);
			finish.resolve();
			expect(await running).toEqual({ ok: true, shouldContinue: true });
			await exclusive;
			expect(granted).toBe(true);
			expect(execute).toHaveBeenCalledTimes(1);
			expect(state.hasNarratorRuntimeClaim(ROOT)).toBe(false);
			expect(state.hasNarratorAdmissionWork(ROOT)).toBe(false);
		} finally {
			outerClaim();
			sendNow.resolve();
			done.resolve();
			finish.resolve();
			await Promise.allSettled([child, running]);
		}
	});
}

for (const recovery of [false, true])
	for (const rawMedia of [false, true]) {
		test(`${recovery ? "persisted recovery" : "denied retry"} replays ${rawMedia ? "raw media" : "media refs"}`, async () => {
			const { saveUploadedMedia, deleteUploadedMedia } = await import("../../lib/media-uploads");
			const { mediaRefToContentBlock } = await import("@shared/media-attachments");
			const { resolveNativeMediaBlocks, toolMediaBlocks } = await import(
				"../../lib/agent/native-media"
			);
			const bytes = Buffer.alloc(46);
			bytes.write("RIFF", 0);
			bytes.writeUInt32LE(38, 4);
			bytes.write("WAVEfmt ", 8);
			bytes.writeUInt32LE(16, 16);
			bytes.writeUInt16LE(1, 20);
			bytes.writeUInt16LE(1, 22);
			bytes.writeUInt32LE(8000, 24);
			bytes.writeUInt32LE(16000, 28);
			bytes.writeUInt16LE(2, 32);
			bytes.writeUInt16LE(16, 34);
			bytes.write("data", 36);
			bytes.writeUInt32LE(2, 40);
			const saved = rawMedia
				? undefined
				: await saveUploadedMedia(ROOT, new File([bytes], "recovered.wav", { type: "audio/wav" }));
			const row = await seedAwaitReexecution(recovery);
			try {
				const ref = saved ? mediaRefToContentBlock(saved) : undefined;
				spyOn(executor, "executeTool").mockResolvedValue({
					output: "recovered audio",
					isError: false,
					durationMs: 1,
					metadata: { source: "recovery-test" },
					...(ref
						? { mediaRefs: [ref] }
						: {
								media: [
									{
										type: "audio" as const,
										mediaType: "audio/wav",
										filename: "recovered.wav",
										base64: bytes.toString("base64"),
									},
								],
							}),
				});
				const result = recovery
					? await session.executePersistedToolCall({ narratorId: ROOT, toolCallId: row.toolCallId })
					: await session.reExecuteDeniedToolCall(ROOT, row.toolUseId, "en", false, null, {
							autoContinue: false,
						});
				expect(result).toEqual({ ok: true, shouldContinue: true });
				const history = await narratorService.getModelHistorySinceLastCompact(ROOT);
				const call = history
					.flatMap((message) => message.toolCalls ?? [])
					.find((item) => item.toolUseId === row.toolUseId);
				// Bun's toMatchObject rewrites nested arrays containing asymmetric matchers.
				// History output belongs to the source cache; assertions must not mutate it.
				const outputBeforeAssertion = JSON.stringify(call?.outputJson);
				expect(call?.outputJson).toEqual(
					expect.objectContaining({
						_text: "recovered audio",
						_metadata: { source: "recovery-test" },
						_media: [
							ref ??
								expect.objectContaining({
									type: "audio",
									mediaType: "audio/wav",
									filename: "recovered.wav",
									uploadNarratorId: ROOT,
								}),
						],
					}),
				);
				expect(JSON.stringify(call?.outputJson)).toBe(outputBeforeAssertion);
				expect(await resolveNativeMediaBlocks(toolMediaBlocks(call?.outputJson), ROOT)).toEqual([
					expect.objectContaining({
						type: "audio",
						mediaType: "audio/wav",
						base64: bytes.toString("base64"),
					}),
				]);
			} finally {
				if (saved) deleteUploadedMedia(ROOT, saved.mediaId);
				const persisted = await db.query.narratorToolCalls.findFirst({
					where: eq(narratorToolCalls.id, row.toolCallId),
				});
				for (const ref of toolMediaBlocks(persisted?.legacyOutputJson)) {
					if (
						ref &&
						typeof ref === "object" &&
						"mediaId" in ref &&
						typeof ref.mediaId === "string" &&
						ref.mediaId !== saved?.mediaId
					)
						deleteUploadedMedia(ROOT, ref.mediaId);
				}
			}
		});
	}

test("parallel persisted recovery requests serialize execution without retaining the start mutex", async () => {
	const first = await seedAwaitReexecution(true);
	const second = await seedAwaitReexecution(true, "-second");
	const entered = deferred();
	const finish = deferred();
	const order: string[] = [];
	const execute = spyOn(executor, "executeTool").mockImplementation(async (tool) => {
		order.push(tool.toolUseId);
		if (tool.toolUseId === first.toolUseId) {
			entered.resolve();
			await finish.promise;
		}
		return { output: "recovered", isError: false, durationMs: 1 };
	});
	const releaseOuter = state.claimNarratorRuntime(ROOT, "recovery-batch");
	const a = session.executePersistedToolCall({ narratorId: ROOT, toolCallId: first.toolCallId });
	await entered.promise;
	const b = session.executePersistedToolCall({ narratorId: ROOT, toolCallId: second.toolCallId });
	try {
		expect(await session.startParentInboundContinuationIfPossible(ROOT)).toEqual({
			started: false,
		});
		expect(execute).toHaveBeenCalledTimes(1);
		finish.resolve();
		expect(await a).toEqual({ ok: true, shouldContinue: true });
		expect(await b).toEqual({ ok: true, shouldContinue: true });
		expect(order).toEqual([first.toolUseId, second.toolUseId]);
		expect(state.hasNarratorRuntimeClaim(ROOT)).toBe(true);
	} finally {
		finish.resolve();
		await Promise.allSettled([a, b]);
		releaseOuter();
	}
	expect(state.isNarratorRuntimeBusy(ROOT)).toBe(false);
	await acquire();
});

test("successful retry hands its foreground slot to automatic continuation", async () => {
	const row = await seedAwaitReexecution(false);
	spyOn(executor, "executeTool").mockResolvedValue({
		output: "replayed result",
		isError: false,
		durationMs: 1,
	});
	const history = narratorService.getModelHistorySinceLastCompact.bind(narratorService);
	const claimsAtHistoryRead: boolean[] = [];
	spyOn(narratorService, "getModelHistorySinceLastCompact").mockImplementation(async (...args) => {
		claimsAtHistoryRead.push(state.hasNarratorRuntimeClaim(ROOT));
		return history(...args);
	});
	expect(await session.reExecuteDeniedToolCall(ROOT, row.toolUseId)).toEqual({ ok: true });
	// Reflection history belongs to the live retry; continuation history is read
	// after releasing that slot, still inside the handoff lock.
	expect(claimsAtHistoryRead).toEqual([true, false]);
	await state.waitForNarratorAdmissionWork(ROOT, AbortSignal.timeout(5_000));
	expect(state.hasNarratorRuntimeClaim(ROOT)).toBe(false);
});

test("failed reexecution releases its work and runtime claims after cleanup", async () => {
	const row = await seedAwaitReexecution(true);
	spyOn(executor, "executeTool").mockRejectedValue(new Error("controlled execution failure"));
	expect(
		await session.executePersistedToolCall({ narratorId: ROOT, toolCallId: row.toolCallId }),
	).toEqual({
		ok: true,
		shouldContinue: false,
		errorMessage: "controlled execution failure",
	});
	expect(state.isNarratorRuntimeBusy(ROOT)).toBe(false);
	expect(state.activeNarrators.has(ROOT)).toBe(false);
	expect(state.hasNarratorAdmissionWork(ROOT)).toBe(false);
	await acquire();
});

test("cancellation retries the real loop finalizer's consumed waiting-gate wakeup", async () => {
	const entered = deferred();
	const cleanup = deferred();
	spyOn(pipeline, "clearPipelineStateIfActive").mockImplementation(async () => {
		entered.resolve();
		await cleanup.promise;
		return false;
	});
	const active = makeActive(false);
	state.activeNarrators.set(ROOT, active);
	const running = session.runAgentLoop(active, "", undefined, { principal: null });
	await entered.promise;
	await pushBufferedMessage(ROOT, "after refused finalizer wakeup");
	const controller = new AbortController();
	const interrupted = deferred();
	active.abortController.signal.addEventListener("abort", () => interrupted.resolve(), {
		once: true,
	});
	const requested = acquire(true, controller.signal).catch((error: unknown) => error);
	await interrupted.promise;
	cleanup.resolve();
	await running;
	expect(active._resumeBufferedAfterLoop).toBe(false);
	expect(await state.bufferedMessages.get(ROOT)).toHaveLength(1);
	const committed = deferred();
	const persist = narratorService.persistUserMessage;
	spyOn(narratorService, "persistUserMessage").mockImplementation(async (...args) => {
		const message = await persist(...args);
		committed.resolve();
		return message;
	});
	state.activeNarrators.set(ROOT, makeActive());
	controller.abort(new Error("cancel after finalizer"));
	expect(await requested).toBeInstanceOf(Error);
	await committed.promise;
	await state.waitForNarratorAdmissionWork(ROOT, AbortSignal.timeout(5_000));
	expect(await state.bufferedMessages.get(ROOT)).toBeUndefined();
	expect(
		(await db.select().from(narratorMessages)).filter((message) => message.role === "user"),
	).toHaveLength(1);
});

for (const timeout of [false, true]) {
	for (const settlesLate of [false, true]) {
		test(`${timeout ? "timeout" : "cancel"} wakes buffered input when work settles ${settlesLate ? "after" : "before"} release`, async () => {
			const entered = deferred();
			const finish = deferred();
			const active = makeActive();
			state.activeNarrators.set(ROOT, active);
			const work = state.withNarratorWorkAdmission(ROOT, async () => {
				const releaseRuntime = state.claimNarratorRuntime(ROOT, "late-work");
				try {
					entered.resolve();
					await finish.promise;
				} finally {
					releaseRuntime();
				}
			});
			await entered.promise;
			const text = `${timeout}-${settlesLate} queued input`;
			await pushBufferedMessage(ROOT, text);
			const committed = deferred();
			const persist = narratorService.persistUserMessage;
			spyOn(narratorService, "persistUserMessage").mockImplementation(async (...args) => {
				const message = await persist(...args);
				committed.resolve();
				return message;
			});
			const interrupted = deferred();
			active.abortController.signal.addEventListener("abort", () => interrupted.resolve(), {
				once: true,
			});
			const controller = new AbortController();
			const signal = timeout ? AbortSignal.timeout(25) : controller.signal;
			const requested = acquire(true, signal).then(
				() => null,
				(error: unknown) => error,
			);
			await interrupted.promise;
			if (!settlesLate) {
				finish.resolve();
				await work;
				// Reproduce the loop finalizer's already-consumed, gate-refused wakeup.
				await expect(
					await captureWorkerRejection(session.resumeBufferedMessagesIfIdle(ROOT)),
				).toMatchObject(rejection);
			}
			state.activeNarrators.set(ROOT, makeActive());
			if (!timeout) controller.abort(new Error("cancel waiting revert"));
			expect(await requested).toBeInstanceOf(Error);
			expect(state.isNarratorRevertAdmissionBlocked(ROOT)).toBe(false);
			if (settlesLate) {
				expect(await session.resumeBufferedMessagesIfIdle(ROOT)).toEqual({ resumed: false });
				expect(await state.bufferedMessages.get(ROOT)).toHaveLength(1);
				finish.resolve();
				await work;
			}
			await committed.promise;
			await state.waitForNarratorAdmissionWork(ROOT, AbortSignal.timeout(5_000));
			expect(await state.bufferedMessages.get(ROOT)).toBeUndefined();
			expectMaterializedUserInput();
			expect(
				(await db.select().from(narratorMessages)).filter(
					(message) => message.role === "user" && message.contentText === text,
				),
			).toHaveLength(1);
		});
	}
}

test("SSE feed refuses without persisting a user message", async () => {
	await acquire();
	const events = [];
	for await (const event of session.startSession(ROOT, "SSE input")) events.push(event.type);
	expect(events).toEqual(["error", "done"]);
	expect(await db.select().from(narratorMessages)).toEqual([]);
});

test("a primary fork is independent; ownership follows child parent links, not cwd", async () => {
	await acquire();
	await deliverInjection(OTHER, { content: "other narrator", source: "test" });
	expect(await db.select().from(narratorMessages)).toHaveLength(1);
	await expect(
		await captureWorkerRejection(
			deliverInjection(CHILD, { content: "child narrator", source: "test" }),
		),
	).toMatchObject(rejection);
	// A root revert already reserves the whole team, so the child cannot start its own.
	await expect(
		await captureWorkerRejection(
			session.acquireNarratorRevertAdmission(CHILD, {
				signal: new AbortController().signal,
				interrupt: false,
			}),
		),
	).toMatchObject(rejection);
});

test("a subagent revert reserves only the subagent, never its parent", async () => {
	const release = await session.acquireNarratorRevertAdmission(CHILD, {
		signal: new AbortController().signal,
		interrupt: false,
	});
	pendingReleases.push(release);
	await expect(
		await captureWorkerRejection(
			deliverInjection(CHILD, { content: "child narrator", source: "test" }),
		),
	).toMatchObject(rejection);
	// The parent keeps working while one of its subagents is being reverted.
	await deliverInjection(ROOT, { content: "parent narrator", source: "test" });
	expect(await db.select().from(narratorMessages)).toHaveLength(1);
	// But the team root cannot revert concurrently: its selection reaches the child.
	await expect(await captureWorkerRejection(acquire())).toMatchObject(rejection);
	release();
	await acquire();
});

test("a subagent revert waits for the subagent's own work, not its parent's", async () => {
	const parentWork = deferred();
	const running = state.withNarratorWorkAdmission(ROOT, () => parentWork.promise);
	try {
		const release = await session.acquireNarratorRevertAdmission(CHILD, {
			signal: new AbortController().signal,
			interrupt: false,
		});
		release();
	} finally {
		parentWork.resolve();
		await running;
	}
	const childWork = deferred();
	const child = state.withNarratorWorkAdmission(CHILD, () => childWork.promise);
	try {
		await expect(
			await captureWorkerRejection(
				session.acquireNarratorRevertAdmission(CHILD, {
					signal: new AbortController().signal,
					interrupt: false,
				}),
			),
		).toMatchObject({ statusCode: 409, code: "NARRATOR_REVERT_BUSY" });
	} finally {
		childWork.resolve();
		await child;
	}
});

test("continuation admission wins before its first write: non-interrupting revert refuses", async () => {
	const entered = deferred();
	const proceed = deferred();
	const history = spyOn(narratorService, "getModelHistorySinceLastCompact").mockImplementation(
		async () => {
			entered.resolve();
			await proceed.promise;
			throw new Error("controlled pre-write stop");
		},
	);
	const continuation = session.continueNarrator(ROOT).catch((error) => error);
	await entered.promise;
	try {
		await expect(await captureWorkerRejection(acquire())).toMatchObject({
			statusCode: 409,
			code: "NARRATOR_REVERT_BUSY",
		});
		expect(await db.select().from(narratorMessages)).toEqual([]);
	} finally {
		proceed.resolve();
		await continuation;
		history.mockRestore();
	}
	await acquire();
});

test("complete finally remains busy after _loopRunning and alive clear", async () => {
	const entered = deferred();
	const cleanup = deferred();
	const clear = spyOn(pipeline, "clearPipelineStateIfActive").mockImplementation(async () => {
		entered.resolve();
		await cleanup.promise;
		return false;
	});
	const active = makeActive(false);
	state.activeNarrators.set(ROOT, active);
	const running = session.runAgentLoop(active, "", undefined, { principal: null });
	await entered.promise;
	const controller = new AbortController();
	let granted = false;
	let exclusive: Promise<() => void> | undefined;
	try {
		expect(active._loopRunning).toBe(false);
		expect(active.alive).toBe(false);
		expect(session.isLoopRunning(ROOT)).toBe(true);
		await expect(await captureWorkerRejection(acquire())).toMatchObject({
			code: "NARRATOR_REVERT_BUSY",
		});
		exclusive = acquire(true, controller.signal).then((release) => {
			granted = true;
			return release;
		});
		await Promise.resolve();
		expect(granted).toBe(false);
	} finally {
		cleanup.resolve();
		await running;
		await exclusive;
		clear.mockRestore();
	}
	expect(granted).toBe(true);
	expect(state.hasNarratorAdmissionWork(ROOT)).toBe(false);
});

test("parent revert neither waits for a running child nor lets it mutate the reserved parent", async () => {
	const entered = deferred();
	const publish = deferred();
	const owner = ownership.tryClaimExecution(CHILD, "run");
	if (!owner) throw new Error("Missing child run owner");
	runOwners.push(owner);
	const controller = new AbortController();
	ownership.setRunControl(owner, {
		startedAt: Date.now(),
		cancel: controller,
		timedOut: false,
		terminal: new Promise(() => {}),
	});
	const work = state.withNarratorWorkAdmission(CHILD, async () => {
		entered.resolve();
		await publish.promise;
		await expect(
			await captureWorkerRejection(
				deliverInjection(ROOT, { source: "test", content: "child publication" }),
			),
		).toMatchObject(rejection);
	});
	await entered.promise;
	expect(state.isNarratorRuntimeBusy(ROOT)).toBe(false);
	const release = await acquire();
	expect(controller.signal.aborted).toBe(false);
	expect(state.isNarratorRevertAdmissionBlocked(ROOT)).toBe(true);
	publish.resolve();
	await work;
	expect(await db.select().from(narratorMessages)).toHaveLength(0);
	release();
	owner.release();
});

test("reverting the primary leaves a background subagent running", async () => {
	db.update(narrators)
		.set({ isBackground: true, backgroundStatus: "running" })
		.where(eq(narrators.id, CHILD))
		.run();
	const owner = ownership.tryClaimExecution(CHILD, "run");
	if (!owner) throw new Error("Missing child run owner");
	runOwners.push(owner);
	const runCancel = new AbortController();
	ownership.setRunControl(owner, {
		startedAt: Date.now(),
		cancel: runCancel,
		timedOut: false,
		terminal: new Promise(() => {}),
	});
	const childActive = makeActive();
	childActive.narratorId = CHILD;
	childActive._loopRunning = true;
	state.activeNarrators.set(CHILD, childActive);
	const primary = makeActive();
	primary._loopRunning = true;
	state.activeNarrators.set(ROOT, primary);
	primary.abortController.signal.addEventListener(
		"abort",
		() => {
			primary._loopRunning = false;
			primary.alive = false;
		},
		{ once: true },
	);
	const entered = deferred();
	const finish = deferred();
	const child = state.withNarratorWorkAdmission(CHILD, async () => {
		entered.resolve();
		await finish.promise;
		await state.withNarratorWorkAdmission(CHILD, async () => {
			expect(state.isNarratorRevertAdmissionBlocked(CHILD)).toBe(false);
		});
	});
	await entered.promise;
	const signal = new AbortController();
	const exclusive = acquire(true, signal.signal);
	try {
		const granted = await Promise.race([
			exclusive.then((release) => ({ release, timedOut: false as const })),
			Bun.sleep(1_500).then(() => ({ release: undefined, timedOut: true as const })),
		]);
		// The primary turn still stops. The background subagent's run does not, and the
		// revert does not wait for that run to finish.
		expect(primary.abortController.signal.aborted).toBe(true);
		expect(runCancel.signal.aborted).toBe(false);
		expect(childActive.abortController.signal.aborted).toBe(false);
		expect(granted.timedOut).toBe(false);
		if (!granted.release) throw new Error("Revert admission was not granted");
		expect(state.isNarratorRevertAdmissionBlocked(ROOT)).toBe(true);
		await expect(
			await captureWorkerRejection(state.withNarratorStartAdmission(CHILD, async () => {})),
		).toMatchObject(rejection);
		finish.resolve();
		await child;
		granted.release();
	} finally {
		signal.abort(new Error("test cleanup"));
		finish.resolve();
		await Promise.allSettled([child, exclusive]);
		owner.release();
	}
});

test("reverting a background subagent still interrupts that subagent", async () => {
	db.update(narrators)
		.set({ isBackground: true, backgroundStatus: "running" })
		.where(eq(narrators.id, CHILD))
		.run();
	const active = makeActive();
	active.narratorId = CHILD;
	active._loopRunning = true;
	state.activeNarrators.set(CHILD, active);
	const aborted = deferred();
	active.abortController.signal.addEventListener(
		"abort",
		() => {
			active._loopRunning = false;
			active.alive = false;
			aborted.resolve();
		},
		{ once: true },
	);
	const entered = deferred();
	const finish = deferred();
	const work = state.withNarratorWorkAdmission(CHILD, async () => {
		entered.resolve();
		await finish.promise;
	});
	await entered.promise;
	const signal = new AbortController();
	const exclusive = session
		.acquireNarratorRevertAdmission(CHILD, { interrupt: true, signal: signal.signal })
		.then((release) => {
			pendingReleases.push(release);
			return release;
		});
	try {
		const outcome = await Promise.race([
			aborted.promise.then(() => "aborted" as const),
			Bun.sleep(1_500).then(() => "timeout" as const),
		]);
		expect(outcome).toBe("aborted");
		finish.resolve();
		await work;
		(await exclusive)();
	} finally {
		signal.abort(new Error("test cleanup"));
		finish.resolve();
		await Promise.allSettled([work, exclusive]);
	}
});

test("cancellation before acquisition releases only the waiting reservation", async () => {
	const entered = deferred();
	const leave = deferred();
	const work = state.withNarratorStartAdmission(ROOT, async () => {
		entered.resolve();
		await leave.promise;
	});
	await entered.promise;
	const active = makeActive();
	state.activeNarrators.set(ROOT, active);
	const interrupted = deferred();
	active.abortController.signal.addEventListener("abort", () => interrupted.resolve(), {
		once: true,
	});
	const controller = new AbortController();
	const requested = acquire(true, controller.signal);
	await interrupted.promise;
	expect(state.isNarratorRevertAdmissionBlocked(ROOT)).toBe(true);
	controller.abort(new Error("cancel pending acquisition"));
	// Capture the reason after abort; no ownership can have been granted while work is live.
	await expect(await captureWorkerRejectionThrower(requested)).toThrow(
		"cancel pending acquisition",
	);
	expect(state.isNarratorRevertAdmissionBlocked(ROOT)).toBe(false);
	leave.resolve();
	await work;
	await acquire();
});

test("already aborted requests leak no reservation; acquired lease ignores abort and release is idempotent", async () => {
	await expect(
		await captureWorkerRejectionThrower(
			acquire(false, AbortSignal.abort(new Error("already cancelled"))),
		),
	).toThrow("already cancelled");
	const controller = new AbortController();
	const release = await acquire(false, controller.signal);
	controller.abort();
	await expect(
		await captureWorkerRejection(deliverInjection(ROOT, { source: "test", content: "not yet" })),
	).toMatchObject(rejection);
	release();
	const nextRelease = await acquire();
	release();
	await expect(
		await captureWorkerRejection(deliverInjection(ROOT, { source: "test", content: "still held" })),
	).toMatchObject(rejection);
	nextRelease();
	await deliverInjection(ROOT, { source: "test", content: "released" });
	expect((await db.select().from(narratorMessages))[0]?.contentText).toBe("released");
});

test("an outer request's work lease does not make interruptAndWaitForIdle wait for itself", async () => {
	const active = makeActive();
	active._loopRunning = true;
	state.activeNarrators.set(ROOT, active);
	active.abortController.signal.addEventListener(
		"abort",
		() => {
			active._loopRunning = false;
			active.alive = false;
		},
		{ once: true },
	);
	await state.withNarratorWorkAdmission(ROOT, async () => {
		expect(state.hasNarratorAdmissionWork(ROOT)).toBe(true);
		expect(await session.interruptAndWaitForIdle(ROOT, { timeoutMs: 500 })).toBe(true);
		expect(state.hasNarratorAdmissionWork(ROOT)).toBe(true);
	});
});

test("nested start transactions are reentrant but escaped async work cannot reuse expired admission", async () => {
	const later = deferred();
	let escaped!: Promise<unknown>;
	await state.withNarratorStartAdmission(ROOT, async () => {
		await state.withNarratorStartAdmission(ROOT, async () => {});
		escaped = later.promise.then(() => deliverInjection(ROOT, { source: "test", content: "late" }));
	});
	await acquire();
	later.resolve();
	await expect(await captureWorkerRejection(escaped)).toMatchObject(rejection);
});
