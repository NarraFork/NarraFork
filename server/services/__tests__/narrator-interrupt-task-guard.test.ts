import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { cleanDb, readTestMessageContent } from "../../../tests/setup";
import { narratorMessageRefs, narratorMessages, narrators } from "../../db/schema";

// The snapshot worker shares the preload-isolated file-backed database.
const { db, sqlite } = await import("../../db");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");

// Focused suite: keep the narrator history columns the loop reads even when the
// worktree carries unrelated deferred schema work.
for (const statement of [
	"ALTER TABLE narrator_tool_calls ADD COLUMN execution_device_id TEXT",
	"ALTER TABLE narrator_tool_calls ADD COLUMN execution_cwd TEXT",
	"ALTER TABLE narrator_tool_calls ADD COLUMN execution_path_flavor TEXT",
	"ALTER TABLE narrator_tool_calls ADD COLUMN resolved_file_path TEXT",
	"ALTER TABLE narrator_tool_calls ADD COLUMN canonical_file_path TEXT",
	"ALTER TABLE narrator_tool_calls ADD COLUMN runtime_generation INTEGER",
	"ALTER TABLE narrator_tool_calls ADD COLUMN execution_targets_json TEXT",
	"ALTER TABLE narrator_tool_calls ADD COLUMN device_selection_source TEXT",
]) {
	try {
		sqlite.run(statement);
	} catch (err) {
		if (!String(err).includes("duplicate column name")) throw err;
	}
}

// Snapshot real modules before mocking so afterAll can re-point each specifier
// back. Bun's mock.module is process-wide and mock.restore() does NOT undo it.
const realProviderModule = { ...(await import("../../lib/agent/provider")) };

/**
 * The provider chat generator is the steering wheel for these tests: it blocks
 * on a gate so the test can interrupt a genuinely running loop, and records every
 * prompt the loop sends so continuations are visible as extra calls.
 *
 * Two properties matter, and both are about passes the test does not explicitly drive:
 *
 *  1. The gate unblocks on `signal` too, as a real provider's stream does — the loop
 *     hands every attempt an AbortController.
 *  2. Setting `releaseChat = null` DISARMS the gate, so any later pass runs straight
 *     through. This is load-bearing: `sendMessage` resolves while the narrator is still
 *     `working`, and auto-continuation then starts a fresh pass. With the gate still
 *     armed that pass parks with nobody left to free it, the narrator never reaches
 *     `idle`, and a test waiting for `idle` times out — a deadlock in the harness, not
 *     in the product.
 */
let releaseChat: (() => void) | null = null;
const providerCalls: string[] = [];
const testProvider = {
	formatTools: () => [],
	buildHistory: async () => ({ history: [] }),
	injectSystemPrompt: () => {},
	async *chat(params: { content: string; onRequestStart?: () => void; signal?: AbortSignal }) {
		providerCalls.push(params.content);
		params.onRequestStart?.();
		if (releaseChat) {
			const signal = params.signal;
			await new Promise<void>((resolve) => {
				if (signal?.aborted) {
					resolve();
					return;
				}
				const release = releaseChat;
				const done = () => {
					signal?.removeEventListener("abort", done);
					resolve();
				};
				releaseChat = () => {
					release?.();
					done();
				};
				signal?.addEventListener("abort", done, { once: true });
			});
		}
		yield { text: "turn ran" };
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};

mock.module("../../lib/agent/provider", () => ({
	getProvider: () => testProvider,
	resolveProviderAndModel: () => ({
		requestedProvider: "openai",
		requestedModel: "openai:test-model",
		provider: "openai",
		adapter: testProvider,
		model: "test-model",
	}),
}));

const { writeSpecFile } = await import("../spec-vfs-service");
const { closeNarrator, interruptAndWaitForIdle, interruptNarrator, isLoopRunning, sendMessage } =
	await import("../narrator-session");
const { activeNarrators, unsavedStops } = await import("../narrator-session-state");

async function waitFor(
	predicate: () => boolean | Promise<boolean>,
	timeoutMs = 5_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for condition");
}

async function insertIdleNarrator(narratorId: string): Promise<void> {
	const now = new Date().toISOString();
	await db.insert(narrators).values({
		id: narratorId,
		type: "primary",
		variant: "primary",
		traits: ["standalone"],
		model: "openai:test-model",
		permissionMode: "bypassPermissions",
		// "always" so an open doing task WOULD auto-continue without the guard —
		// that is exactly the behavior under test.
		autoContinuationOverride: "always",
		status: "idle",
		cwd: process.cwd(),
		createdAt: now,
		updatedAt: now,
	});
}

async function waitForIdle(narratorId: string, timeoutMs?: number): Promise<void> {
	await waitFor(async () => {
		if (isLoopRunning(narratorId)) return false;
		const narrator = await db.query.narrators.findFirst({
			where: eq(narrators.id, narratorId),
			columns: { status: true },
		});
		return narrator?.status === "idle";
	}, timeoutMs);
}

async function storedMessages(narratorId: string) {
	const rows = await db.query.narratorMessages.findMany({
		where: eq(narratorMessages.narratorId, narratorId),
	});
	return rows.map((row) => ({ ...row, contentJson: readTestMessageContent(sqlite, row.id) }));
}

async function guardNoteCount(narratorId: string): Promise<number> {
	const messages = await storedMessages(narratorId);
	return messages.filter((message) =>
		(message.contentJson as Array<{ type?: string; source?: string }>).some(
			(block) => block.type === "system_injection" && block.source === "interrupt_task_guard",
		),
	).length;
}

async function specContinuationCount(narratorId: string): Promise<number> {
	const messages = await storedMessages(narratorId);
	return messages.filter((message) =>
		(message.contentJson as Array<{ type?: string }>).some(
			(block) => block.type === "spec_continuation",
		),
	).length;
}

afterAll(async () => {
	await closePrefixSnapshotStore();
	mock.module("../../lib/agent/provider", () => realProviderModule);
	mock.restore();
	cleanDb(sqlite);
});

beforeEach(() => {
	providerCalls.length = 0;
	releaseChat = null;
});

describe("interrupt task guard", () => {
	test("interrupting a running loop with open tasks suppresses the next spec continuation and injects a note", async () => {
		const narratorId = "interrupt-guard-open-tasks";
		await insertIdleNarrator(narratorId);
		await writeSpecFile(
			narratorId,
			"spec://tasks.json",
			`${JSON.stringify({ tasks: [{ text: "Old stale task", status: "doing", protected: true }] }, null, "\t")}\n`,
			{ actor: "agent", createdBy: "assistant" },
		);

		// Start a real loop and hold the provider mid-turn so the interrupt aborts
		// a genuinely running pass (the only path finalizeInterruptedRun runs on).
		let gateOpened = false;
		releaseChat = () => {
			gateOpened = true;
		};
		const sendPromise = sendMessage(
			narratorId,
			"work on the stale task",
			undefined,
			"en",
			false,
			null,
			null,
		);
		await waitFor(() => providerCalls.length === 1);

		expect(interruptNarrator(narratorId)).toBe(true);
		// Open the provider gate so the aborted stream can finish unwinding, then DISARM it:
		// `sendMessage` resolves while the narrator is still `working`, and the pass
		// auto-continuation starts next must not park on a gate nobody is left to open.
		releaseChat?.();
		await sendPromise;
		releaseChat = null;
		await waitForIdle(narratorId, 15_000);
		expect(gateOpened).toBe(true);

		const guardMessage = (await storedMessages(narratorId)).find((message) => {
			const blocks: unknown =
				typeof message.contentJson === "string"
					? JSON.parse(message.contentJson)
					: message.contentJson;
			return (blocks as Array<{ type?: string; source?: string }>).some(
				(block) => block.type === "system_injection" && block.source === "interrupt_task_guard",
			);
		});
		expect(guardMessage).toBeDefined();
		const guardBlocks = (
			typeof guardMessage?.contentJson === "string"
				? JSON.parse(guardMessage.contentJson)
				: guardMessage?.contentJson
		) as Array<{
			type?: string;
			source?: string;
			modelText?: string;
			body?: {
				kind?: string;
				variant?: string;
				tasks?: Array<{ role?: string; text?: string; protected?: boolean }>;
			};
		}>;
		const guardBlock = guardBlocks.find(
			(block) => block.type === "system_injection" && block.source === "interrupt_task_guard",
		);
		expect(guardBlock?.modelText).toContain("Old stale task");
		expect(guardBlock?.body).toMatchObject({
			kind: "tasks",
			variant: "current",
			tasks: [{ role: "doing", text: "Old stale task", protected: true }],
		});

		// The next user turn must NOT be followed by a spec auto-continuation for
		// the stale task — the one-shot suppression consumes exactly that turn.
		await sendMessage(narratorId, "changed my mind", undefined, "en", false, null, null);
		await waitForIdle(narratorId, 15_000);
		expect(await specContinuationCount(narratorId)).toBe(0);

		closeNarrator(narratorId);
	}, 15_000);

	test("a waited interrupt places the guard before the replacement turn and starts a new loop", async () => {
		const narratorId = "interrupt-guard-replacement-order";
		await insertIdleNarrator(narratorId);
		await writeSpecFile(
			narratorId,
			"spec://tasks.json",
			`${JSON.stringify({ tasks: [{ text: "Keep the task visible", status: "doing" }] }, null, "\t")}\n`,
			{ actor: "agent", createdBy: "assistant" },
		);

		releaseChat = () => {};
		const firstSend = sendMessage(narratorId, "start work", undefined, "en", false, null, null);
		await waitFor(() => providerCalls.length === 1);

		expect(await interruptAndWaitForIdle(narratorId, { timeoutMs: 5_000 })).toBe(true);
		await firstSend;
		releaseChat = null;
		await waitForIdle(narratorId);

		const replacement = sendMessage(
			narratorId,
			"replacement turn",
			undefined,
			"en",
			false,
			null,
			null,
		);
		await waitFor(() => providerCalls.length === 2);
		await replacement;
		await waitForIdle(narratorId);

		const refs = await db
			.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.narratorId, narratorId))
			.orderBy(asc(narratorMessageRefs.seq));
		const messages = await storedMessages(narratorId);
		const guardId = messages.find((message) => {
			const blocks: unknown =
				typeof message.contentJson === "string"
					? JSON.parse(message.contentJson)
					: message.contentJson;
			return (blocks as Array<{ type?: string; source?: string }>).some(
				(block) => block.type === "system_injection" && block.source === "interrupt_task_guard",
			);
		})?.id;
		const replacementId = messages.find(
			(message) => message.contentText === "replacement turn",
		)?.id;

		expect(guardId).toBeDefined();
		expect(replacementId).toBeDefined();
		expect(refs.find((ref) => ref.messageId === guardId)?.seq).toBeLessThan(
			refs.find((ref) => ref.messageId === replacementId)?.seq ?? Number.POSITIVE_INFINITY,
		);
		expect(providerCalls).toHaveLength(2);

		closeNarrator(narratorId);
	}, 15_000);

	test("no open tasks at interrupt time means no guard note", async () => {
		const narratorId = "interrupt-guard-no-tasks";
		await insertIdleNarrator(narratorId);

		releaseChat = () => {};
		const sendPromise = sendMessage(narratorId, "hello", undefined, "en", false, null, null);
		await waitFor(() => providerCalls.length === 1);

		expect(interruptNarrator(narratorId)).toBe(true);
		releaseChat?.();
		await sendPromise;
		await waitForIdle(narratorId);

		expect(await guardNoteCount(narratorId)).toBe(0);
		closeNarrator(narratorId);
	});

	test("a repeated interrupt with an unchanged spec does not stack guard notes", async () => {
		const narratorId = "interrupt-guard-dedupe";
		await insertIdleNarrator(narratorId);
		await writeSpecFile(
			narratorId,
			"spec://tasks.json",
			`${JSON.stringify({ tasks: [{ text: "Same task", status: "doing" }] }, null, "\t")}\n`,
			{ actor: "agent", createdBy: "assistant" },
		);

		for (let round = 0; round < 2; round++) {
			releaseChat = () => {};
			const sendPromise = sendMessage(
				narratorId,
				`round ${round}`,
				undefined,
				"en",
				false,
				null,
				null,
			);
			await waitFor(() => providerCalls.length === round + 1);
			interruptNarrator(narratorId);
			releaseChat?.();
			await sendPromise;
			await waitForIdle(narratorId);
			expect(await guardNoteCount(narratorId)).toBe(1);
		}

		closeNarrator(narratorId);
	});

	test("more open tasks than the note lists: the reader's body counts them, the model text does not change", async () => {
		const narratorId = "interrupt-guard-many";
		await insertIdleNarrator(narratorId);
		const tasks = Array.from({ length: 10 }, (_, i) => ({ text: `Task ${i}`, status: "todo" }));
		await writeSpecFile(
			narratorId,
			"spec://tasks.json",
			`${JSON.stringify({ tasks }, null, "\t")}\n`,
			{ actor: "agent", createdBy: "assistant" },
		);
		releaseChat = () => {};
		const sendPromise = sendMessage(narratorId, "hello", undefined, "en", false, null, null);
		await waitFor(() => providerCalls.length === 1);
		interruptNarrator(narratorId);
		releaseChat?.();
		await sendPromise;
		await waitForIdle(narratorId);

		const messages = await storedMessages(narratorId);
		const block = messages
			.flatMap(
				(message) =>
					(typeof message.contentJson === "string"
						? JSON.parse(message.contentJson)
						: message.contentJson) as Array<{
						type?: string;
						source?: string;
						modelText?: string;
						body?: { tasks?: unknown[]; taskCount?: number };
					}>,
			)
			.find(
				(entry) => entry.type === "system_injection" && entry.source === "interrupt_task_guard",
			);
		expect(block?.body?.tasks).toHaveLength(8);
		expect(block?.body?.taskCount).toBe(10);
		// The model is told about the eight it lists, as before.
		expect(block?.modelText).toContain("Task 7");
		expect(block?.modelText).not.toContain("Task 8");
		expect(block?.modelText).not.toContain("taskCount");
		closeNarrator(narratorId);
	});
});

describe("Stop while another connection holds the write lock", () => {
	const stopReason = (narratorId: string) =>
		db.select().from(narrators).where(eq(narrators.id, narratorId)).get()?.lastStopReason;

	function holdWriteLock(): () => void {
		const other = new Database(sqlite.filename);
		other.run("BEGIN IMMEDIATE");
		return () => {
			other.run("ROLLBACK");
			other.close();
		};
	}

	test("aborts the run at once and saves the reason when the lock is free", async () => {
		const narratorId = "stop-while-locked";
		await insertIdleNarrator(narratorId);
		releaseChat = () => {};
		const sendPromise = sendMessage(narratorId, "hello", undefined, "en", false, null, null);
		await waitFor(() => providerCalls.length === 1);
		const signal = activeNarrators.get(narratorId)?.abortController.signal;

		const release = holdWriteLock();
		try {
			expect(interruptNarrator(narratorId)).toBe(true);
			expect(signal?.aborted).toBe(true);
			expect(stopReason(narratorId)).toBe("normal");
		} finally {
			release();
		}
		releaseChat?.();
		await sendPromise;
		releaseChat = null;
		await waitFor(
			() => stopReason(narratorId) === "user_interrupt" && !unsavedStops.has(narratorId),
		);
		await waitForIdle(narratorId, 15_000);
		expect(providerCalls).toHaveLength(1);

		closeNarrator(narratorId);
	}, 15_000);

	test("a new run gives up the unsaved reason of the stop it replaces", async () => {
		const narratorId = "stop-replaced-by-run";
		await insertIdleNarrator(narratorId);
		const unsaved = new AbortController();
		unsavedStops.set(narratorId, unsaved);

		await sendMessage(narratorId, "go on", undefined, "en", false, null, null);
		await waitForIdle(narratorId, 15_000);

		expect(unsaved.signal.aborted).toBe(true);
		expect(unsavedStops.has(narratorId)).toBe(false);
		expect(stopReason(narratorId)).toBe("normal");
		closeNarrator(narratorId);
	}, 15_000);
});
