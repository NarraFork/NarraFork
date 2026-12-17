/** A user-continued session owns its reply, even when old metadata names a caller's tool. */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import {
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	runtimePublicationOutbox,
} from "../../db/schema";
import { type ProviderAdapter, registerExternalProviderResolver } from "../../lib/agent/provider";
import { runtimePublication } from "../agent-runtime/publication";
import * as passExecutor from "../narrator-executor";
import { closePrefixSnapshotStore } from "../narrator-prefix-snapshots";

const provider: ProviderAdapter = {
	formatTools: () => [],
	buildHistory: async () => ({ history: [] }),
	injectSystemPrompt: () => {},
	chat() {
		throw new Error("Isolation test must never call a model");
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
let unregisterProvider: () => void = () => {};
beforeAll(() => {
	unregisterProvider = registerExternalProviderResolver({
		resolve: (name) => (name === "noticetest" ? provider : null),
		listReadiness: () => [],
	});
});
afterAll(async () => {
	await closePrefixSnapshotStore();
	unregisterProvider();
});

describe("independent runs have no automatic result producer", () => {
	it("the launcher neither announces a resumed task nor publishes a started notice", async () => {
		const runner = await Bun.file(new URL("../subagent-runner.ts", import.meta.url)).text();
		expect(runner).not.toContain('eventKind: "started"');
		expect(runner).not.toContain("announceResumedBackgroundTask");
		expect(runner).not.toContain("pushBgCompletionNotification(");
	});

	it("the finalizer cannot overwrite a caller's tool conclusion or publish its result", async () => {
		const source = await Bun.file(new URL("../agent-runtime/run.ts", import.meta.url)).text();
		expect(source).not.toContain("deliverDetachedResult(");
		expect(source).not.toContain("updateToolCallConclusion(");
		expect(source).not.toContain("runtimePublication.persistResult(");
		expect(source).not.toContain("runtimePublication.commit(");
	});
});

async function seedDestination(time: string) {
	await db.insert(narrators).values([
		{ id: "notice-parent", createdAt: time, updatedAt: time },
		{
			id: "notice-child",
			parentNarratorId: "notice-parent",
			type: "subagent",
			variant: "subagent:general",
			model: "noticetest:model",
			cwd: process.env.HOME,
			autoContinuationOverride: "off",
			originToolCallId: "notice-agent-call",
			createdAt: time,
			updatedAt: time,
		},
	]);
	await db.insert(narratorMessages).values({
		id: "notice-agent-message",
		narratorId: "notice-parent",
		role: "assistant",
		contentJson: [],
		createdAt: time,
	});
	await db.insert(narratorMessageRefs).values({
		id: "notice-agent-ref",
		narratorId: "notice-parent",
		messageId: "notice-agent-message",
		seq: 1,
	});
	await db.insert(narratorToolCalls).values({
		id: "notice-agent-call",
		narratorId: "notice-parent",
		messageId: "notice-agent-message",
		toolUseId: "notice-origin",
		toolName: "Agent",
		executionAttempt: 1,
		executionIdentityVersion: 1,
		status: "success",
		legacyOutputJson: "START RECEIPT",
		createdAt: time,
	});
}

describe("a user-continued run keeps its result in its own session", () => {
	for (const [status, result] of [
		["completed", "本轮复核结果：滚动位置正确"],
		["cancelled", "取消时已完成的结果"],
		["completed", ""],
		["completed", "x".repeat(12001)],
	] as const) {
		it(`keeps the ${status} run's ${result.length}-character reply without waking or rewriting its caller`, async () => {
			await closePrefixSnapshotStore();
			cleanDb(sqlite);
			runtimePublication.stop();
			let wakes = 0;
			runtimePublication.setWake(() => {
				wakes++;
			});
			await seedDestination(new Date().toISOString());
			const replyPersisted = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const execute = spyOn(passExecutor, "executeAgentLoop").mockImplementation(async () => {
				await db.insert(narratorMessages).values({
					id: "notice-child-answer",
					narratorId: "notice-child",
					role: "assistant",
					contentJson: [{ type: "text", text: result }],
					contentText: result,
					createdAt: new Date().toISOString(),
				});
				await db.insert(narratorMessageRefs).values({
					id: "notice-child-answer-ref",
					narratorId: "notice-child",
					messageId: "notice-child-answer",
					seq: 1,
				});
				replyPersisted.resolve();
				if (status === "cancelled") await finish.promise;
				return {
					finalText: result,
					hasError: false,
					shouldUpdateTitle: false,
					completedNaturally: status === "completed",
					completedAssistantTurn: status === "completed",
				};
			});
			try {
				const { startNarratorRun, controlRun } = await import("../agent-runtime/run");
				const handle = await startNarratorRun({
					narratorId: "notice-child",
					locale: "en",
					text: "continue",
					principal: null,
					// A historical delivery binding is not authorization to forward a new reply.
					binding: {
						deliverTo: {
							narratorId: "notice-parent",
							toolUseId: "notice-origin",
							toolCallId: "notice-agent-call",
						},
					},
				});
				expect(handle.started).toBe(true);
				if (status === "cancelled") {
					await replyPersisted.promise;
					expect(
						await controlRun("notice-child", { kind: "cancel", reason: "Stopped by user" }),
					).toBe(true);
					finish.resolve();
				}
				expect(await handle.completion).toMatchObject({
					finalText: result || "(no output)",
					hasError: false,
					interrupted: status === "cancelled",
				});
				await runtimePublication.flushRecipient("notice-parent");
				await runtimePublication.flushRecipient("notice-parent");
				expect(
					await db
						.select({ id: narratorBufferedMessages.id })
						.from(narratorBufferedMessages)
						.where(eq(narratorBufferedMessages.narratorId, "notice-parent")),
				).toEqual([]);
				expect(
					await db.select({ id: runtimePublicationOutbox.id }).from(runtimePublicationOutbox),
				).toEqual([]);
				expect(
					(
						await db
							.select({ output: narratorToolCalls.legacyOutputJson })
							.from(narratorToolCalls)
							.where(eq(narratorToolCalls.id, "notice-agent-call"))
					)[0]?.output,
				).toBe("START RECEIPT");
				expect(
					(
						await db
							.select({ text: narratorMessages.contentText })
							.from(narratorMessages)
							.where(eq(narratorMessages.id, "notice-child-answer"))
					)[0]?.text,
				).toBe(result);
				expect(
					await db
						.select({ id: narratorMessages.id })
						.from(narratorMessages)
						.where(eq(narratorMessages.narratorId, "notice-parent")),
				).toEqual([{ id: "notice-agent-message" }]);
				expect(wakes).toBe(0);
			} finally {
				finish.resolve();
				execute.mockRestore();
				runtimePublication.setWake(undefined);
				await closePrefixSnapshotStore();
				cleanDb(sqlite);
			}
		});
	}
});
