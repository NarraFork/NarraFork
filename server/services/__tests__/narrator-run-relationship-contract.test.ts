/** Ownership, cancellation and mailbox delivery are independent of creation shape. */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { insertToolCalls, storedToolOutput } from "../../../tests/tool-output";
import {
	backgroundTasks,
	fileChangeExecutionSegments,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	runtimePublicationOutbox,
} from "../../db/schema";
import type { ProviderAdapter } from "../../lib/agent/provider";
import type { ExecuteLoopOptions, ExecuteLoopResult } from "../narrator-executor";
import { drainRuntimeTestWork } from "./agent-runtime-test-database";

// The snapshot worker shares the preload-isolated file-backed database.
const { db, sqlite } = await import("../../db");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const { registerExternalProviderResolver } = await import("../../lib/agent/provider");
const { settings } = await import("../../lib/settings");
const executor = await import("../narrator-executor");
const { controlRun, startNarratorRun } = await import("../agent-runtime/run");
const { getExecutionOwner, getRunControl, listRuns } = await import("../agent-runtime/ownership");
const inbox = await import("../agent-runtime/inbox");
const session = await import("../narrator-session");
const { activeNarrators } = await import("../narrator-session-state");
const { createAgentMessageDelivery } = await import("../agent-message-delivery");
const provider: ProviderAdapter = {
	formatTools: () => [],
	buildHistory: async () => ({ history: [] }),
	injectSystemPrompt: () => {},
	chat() {
		throw new Error("Contract must never call a model");
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
const unregisterProvider = registerExternalProviderResolver({
	resolve: (name) => (name === "test" ? provider : null),
	listReadiness: () => [],
});

const CALLER = "contract-caller";
const OTHER = "contract-other-caller";
const RUN = "contract-run-session";
const SIBLING = "contract-sibling-session";
const ORIGIN = "origin-call";
const ORIGIN_ROW = "origin-row";
const NOW = "2026-09-30T00:00:00.000Z";
const ids = [CALLER, OTHER, RUN, SIBLING];
let cwd: string;
let seq = 0;

const shapes: Array<{
	name: string;
	row: (
		parent: string,
	) => Pick<typeof narrators.$inferInsert, "type" | "variant" | "parentNarratorId">;
}> = [
	{
		name: "delegated session",
		row: (parent) => ({ type: "subagent", variant: "subagent:general", parentNarratorId: parent }),
	},
	{ name: "session without a parent", row: () => ({ type: "primary", variant: "primary" }) },
];
type Shape = (typeof shapes)[number];

beforeEach(async () => {
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	seq = 0;
	settings.agent.autoContinuationMode = "off";
	cwd = mkdtempSync(join(tmpdir(), "nf-run-contract-"));
});
afterEach(async () => {
	for (const id of ids) {
		getExecutionOwner(id)?.release();
		activeNarrators.delete(id);
	}
	await drainRuntimeTestWork();
	mock.restore();
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	rmSync(cwd, { recursive: true, force: true });
});
afterAll(async () => {
	await closePrefixSnapshotStore();
	unregisterProvider();
});

function callerCall(narratorId: string, toolUseId: string, toolCallId: string) {
	db.insert(narratorMessages)
		.values({
			id: `${toolCallId}-message`,
			narratorId,
			role: "assistant",
			contentJson: [{ type: "tool_use", id: toolUseId, name: "Agent", input: {} }],
			createdAt: NOW,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({
			id: `${toolCallId}-ref`,
			narratorId,
			messageId: `${toolCallId}-message`,
			seq: seq++,
		})
		.run();
	insertToolCalls(db, {
		id: toolCallId,
		narratorId,
		messageId: `${toolCallId}-message`,
		toolUseId,
		toolName: "Agent",
		inputJson: {},
		outputJson: "PENDING",
		status: "running",
		executionIdentityVersion: 1,
		executionAttempt: 1,
		createdAt: NOW,
	});
}

function seed(shape: Shape) {
	db.insert(narrators)
		.values([
			{ id: CALLER, variant: "primary", cwd, createdAt: NOW, updatedAt: NOW },
			{ id: OTHER, variant: "primary", cwd, createdAt: NOW, updatedAt: NOW },
			...[RUN, SIBLING].map((id): typeof narrators.$inferInsert => ({
				id,
				...shape.row(CALLER),
				cwd,
				status: "idle",
				model: "test:model",
				autoContinuationOverride: "off",
				createdAt: NOW,
				updatedAt: NOW,
			})),
		])
		.run();
	callerCall(CALLER, ORIGIN, ORIGIN_ROW);
	callerCall(OTHER, "other-origin", "other-origin-row");
}

async function seedSendContact(shape: Shape) {
	const { ensureCommunicationNodeTx, grantFixtureNarratorWrite, seedFixtureCommunicationPeer } =
		await import("./runtime-communication-fixtures");
	const { users } = await import("../../db/schema");
	const userId = "sender-user";
	db.transaction((tx) => {
		tx.insert(users)
			.values({ id: userId, username: userId, passwordHash: "test", createdAt: NOW })
			.run();
		tx.update(narrators).set({ ownerUserId: userId }).where(eq(narrators.id, OTHER)).run();
		const delegated = shape.row(CALLER).type === "subagent";
		if (delegated)
			tx.update(narrators).set({ aclRootNarratorId: CALLER }).where(eq(narrators.id, RUN)).run();
		grantFixtureNarratorWrite(tx, delegated ? CALLER : RUN, userId);
		ensureCommunicationNodeTx(tx, OTHER, null);
		ensureCommunicationNodeTx(tx, CALLER, null);
		ensureCommunicationNodeTx(tx, RUN, delegated ? CALLER : null);
		seedFixtureCommunicationPeer(tx, OTHER, RUN, userId);
	});
}

/** A scripted model pass: optionally blocks until released, then replies. */
function scriptPasses(
	steps: Array<(options: ExecuteLoopOptions) => Promise<Partial<ExecuteLoopResult> | undefined>>,
) {
	const calls: ExecuteLoopOptions[] = [];
	const spy = spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
		calls.push(options);
		const step = steps[calls.length - 1];
		const result = (step ? await step(options) : undefined) ?? {};
		const finalText = result.finalText ?? `reply ${calls.length}`;
		if (!options.config.signal?.aborted) {
			const id = `reply-${options.config.narratorId}-${calls.length}`;
			db.insert(narratorMessages)
				.values({
					id,
					narratorId: options.config.narratorId,
					role: "assistant",
					contentText: finalText,
					contentJson: [{ type: "text", text: finalText }],
					parentToolUseId: ORIGIN,
					createdAt: NOW,
				})
				.run();
			db.insert(narratorMessageRefs)
				.values({
					id: `ref-${id}`,
					narratorId: options.config.narratorId,
					messageId: id,
					seq: seq++,
				})
				.run();
		}
		return { finalText, hasError: false, shouldUpdateTitle: false, ...result } as ExecuteLoopResult;
	});
	return { calls, spy };
}

const toolOutput = (id = ORIGIN_ROW) => storedToolOutput(sqlite, id);
const publicationRows = (logicalRunId: string | undefined) =>
	db
		.select()
		.from(runtimePublicationOutbox)
		.where(eq(runtimePublicationOutbox.logicalRunId, logicalRunId ?? ""))
		.all();
async function settle(condition: () => boolean) {
	for (let i = 0; i < 300 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
	expect(condition()).toBe(true);
}

for (const shape of shapes) {
	describe(shape.name, () => {
		test("an explicit administrative abort cancels only its run, not a sibling", async () => {
			seed(shape);
			const siblingGate = Promise.withResolvers<void>();
			spyOn(executor, "executeAgentLoop").mockImplementation(async (options) => {
				if (options.config.narratorId === SIBLING) {
					await siblingGate.promise;
					return { finalText: "sibling finished", hasError: false, shouldUpdateTitle: false };
				}
				// The target waits until its own turn is aborted by its caller.
				await new Promise<void>((resolve) => {
					if (options.config.signal?.aborted) resolve();
					options.config.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return {
					finalText: "",
					hasError: false,
					shouldUpdateTitle: false,
					aborted: true,
				} as ExecuteLoopResult;
			});
			const caller = new AbortController();
			const target = await startNarratorRun({
				narratorId: RUN,
				locale: "en",
				text: "work",
				principal: null,
				cancelSignal: caller.signal,
			});
			await settle(() => !!getRunControl(RUN)?.logicalRunId);
			const sibling = await startNarratorRun({
				narratorId: SIBLING,
				principal: null,
				locale: "en",
				text: "work",
			});
			await settle(() => !!getRunControl(SIBLING)?.logicalRunId);
			caller.abort("caller interrupted");
			const ended = await target.terminal;
			expect(ended.interrupted).toBe(true);
			// The unrelated run keeps going, untouched; nothing else is bound to that caller.
			expect(getRunControl(SIBLING)?.cancel.signal.aborted).toBe(false);
			siblingGate.resolve();
			expect((await sibling.terminal).finalText).toContain("sibling finished");
		});

		test("terminal updates child history only, never the originating or unrelated call", async () => {
			seed(shape);
			scriptPasses([async () => ({ finalText: "the answer" })]);
			const handle = await startNarratorRun({
				narratorId: RUN,
				locale: "en",
				text: "work",
				principal: null,
			});
			const result = await handle.completion;
			expect(result).toMatchObject({ finalText: "the answer", hasError: false });
			expect(
				db
					.select()
					.from(narratorMessages)
					.where(eq(narratorMessages.contentText, "the answer"))
					.all(),
			).toMatchObject([{ narratorId: RUN }]);
			expect(toolOutput()).toBe("PENDING");
			expect(toolOutput("other-origin-row")).toBe("PENDING");
			expect(publicationRows(result.logicalRunId)).toEqual([]);
			expect(
				db
					.select()
					.from(narratorBufferedMessages)
					.where(eq(narratorBufferedMessages.narratorId, CALLER))
					.all(),
			).toEqual([]);
			expect(
				db.select().from(backgroundTasks).where(eq(backgroundTasks.id, RUN)).get(),
			).toBeUndefined();
		});
		test("5. recovery re-enters the same logical run with a single execution owner", async () => {
			seed(shape);
			const gate = Promise.withResolvers<void>();
			scriptPasses([
				async () => ({ finalText: "first life" }),
				async () => {
					await gate.promise;
					return { finalText: "recovered answer" };
				},
			]);
			const first = await startNarratorRun({
				narratorId: RUN,
				locale: "en",
				text: "work",
				principal: null,
			});
			const logicalRunId = (await first.terminal).logicalRunId;
			// After a restart only the durable row is left; recovery continues that run.
			activeNarrators.delete(RUN);
			const recovered = await session.continueNarrator(RUN, "en", false, undefined, {
				resumeRunId: logicalRunId,
				recovered: true,
			});
			expect(recovered.ok).toBe(true);
			// The run is mounted before its durable registration returns the id.
			await settle(() => !!getRunControl(RUN)?.logicalRunId);
			// A second recovery attempt cannot mount a second owner.
			const second = await session.continueNarrator(RUN, "en", false, undefined, {
				resumeRunId: logicalRunId,
				recovered: true,
			});
			expect(second.ok).toBe(false);
			expect(listRuns().filter((run) => run.narratorId === RUN)).toHaveLength(1);
			expect(getRunControl(RUN)?.logicalRunId).toBe(logicalRunId);
			const recoveredRun = getRunControl(RUN);
			expect(await controlRun(RUN, { kind: "stop" })).toBe(true);
			expect(recoveredRun?.cancel.signal.aborted).toBe(true);
			gate.resolve();
			await recovered.terminal;
			await settle(() => !getExecutionOwner(RUN));
			expect(db.select().from(narrators).where(eq(narrators.id, RUN)).get()?.logicalRunId).toBe(
				logicalRunId,
			);
		});

		test("6. a Send is visible at consecutive tool boundaries and never changes who executes", async () => {
			seed(shape);
			await seedSendContact(shape);
			const seen: Array<string | undefined> = [];
			let principal: string | null | undefined = "unset";
			const send = async (text: string) => {
				const id = `send-${seq++}`;
				db.insert(narratorMessages)
					.values({ id, narratorId: OTHER, role: "assistant", contentJson: [], createdAt: NOW })
					.run();
				db.insert(narratorToolCalls)
					.values({
						id: `${id}-call`,
						narratorId: OTHER,
						messageId: id,
						toolUseId: `${id}-use`,
						toolName: "Send",
						status: "running",
						executionAttempt: 1,
						executionIdentityVersion: 1,
						createdAt: NOW,
					})
					.run();
				db.insert(fileChangeExecutionSegments)
					.values({
						id: `${id}-segment`,
						narratorId: OTHER,
						sourceToolCallId: `${id}-call`,
						sourceExecutionAttempt: 1,
						createdAt: NOW,
					})
					.run();
				const value = createAgentMessageDelivery(
					RUN,
					{ id: OTHER, title: "Other", label: "other", type: "general", isParent: false },
					`${id}-use`,
					text,
					{ toolCallId: `${id}-call`, attempt: 1 },
				);
				await inbox.enqueueInboxAgent(value, value.text, {
					userId: "sender-user",
					createdBy: null,
				});
			};
			const text = (value: unknown) =>
				typeof value === "string" ? value : (value as { text?: string } | undefined)?.text;
			scriptPasses([
				async (options) => {
					await send("first report");
					const a = await options.config.getAfterToolsInjections?.();
					seen.push(text(a));
					if (a && typeof a !== "string") a.onConsumed?.();
					await send("second report");
					const b = await options.config.getAfterToolsInjections?.();
					seen.push(text(b));
					if (b && typeof b !== "string") b.onConsumed?.();
					principal = options.config.userId;
					return { finalText: "done" };
				},
			]);
			const handle = await startNarratorRun({
				narratorId: RUN,
				locale: "en",
				text: "work",
				principal: null,
			});
			await handle.terminal;
			expect(seen[0]).toContain("first report");
			expect(seen[0]).not.toContain("second report");
			expect(seen[1]).toContain("second report");
			// The run's principal is its own registration (anonymous), never the sender's.
			expect(principal ?? null).toBeNull();
		});

		test("6b. several Sends queued before one boundary are adopted together, in FIFO order", async () => {
			seed(shape);
			await seedSendContact(shape);
			let seen: string | undefined;
			const send = async (text: string) => {
				const id = `send-${seq++}`;
				db.insert(narratorMessages)
					.values({ id, narratorId: OTHER, role: "assistant", contentJson: [], createdAt: NOW })
					.run();
				db.insert(narratorToolCalls)
					.values({
						id: `${id}-call`,
						narratorId: OTHER,
						messageId: id,
						toolUseId: `${id}-use`,
						toolName: "Send",
						status: "running",
						executionAttempt: 1,
						executionIdentityVersion: 1,
						createdAt: NOW,
					})
					.run();
				db.insert(fileChangeExecutionSegments)
					.values({
						id: `${id}-segment`,
						narratorId: OTHER,
						sourceToolCallId: `${id}-call`,
						sourceExecutionAttempt: 1,
						createdAt: NOW,
					})
					.run();
				const value = createAgentMessageDelivery(
					RUN,
					{ id: OTHER, title: "Other", label: "other", type: "general", isParent: false },
					`${id}-use`,
					text,
					{ toolCallId: `${id}-call`, attempt: 1 },
				);
				await inbox.enqueueInboxAgent(value, value.text, { createdBy: null, userId: null });
			};
			scriptPasses([
				async (options) => {
					await send("alpha report");
					await send("beta report");
					await send("gamma report");
					const packet = await options.config.getAfterToolsInjections?.();
					seen = typeof packet === "string" ? packet : packet?.text;
					if (packet && typeof packet !== "string") packet.onConsumed?.();
					return { finalText: "done" };
				},
			]);
			const handle = await startNarratorRun({
				narratorId: RUN,
				locale: "en",
				text: "work",
				principal: null,
			});
			await handle.terminal;
			const text = seen ?? "";
			const positions = ["alpha report", "beta report", "gamma report"].map((part) =>
				text.indexOf(part),
			);
			expect(positions.every((position) => position >= 0)).toBe(true);
			expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		});
	});
}
