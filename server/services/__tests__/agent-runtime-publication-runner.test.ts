import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { insertToolCalls } from "../../../tests/tool-output";
import { db, sqlite } from "../../db";
import {
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	runtimePublicationOutbox,
} from "../../db/schema";
import type { ProviderAdapter } from "../../lib/agent/provider";
import { registerExternalProviderResolver } from "../../lib/agent/provider";
import { generateId } from "../../lib/id";
import { getExecutionOwner } from "../agent-runtime/ownership";
import { getRuntimePublicationService, runtimePublication } from "../agent-runtime/publication";
import { startNarratorRun } from "../agent-runtime/run";
import { closePrefixSnapshotStore } from "../narrator-prefix-snapshots";
import { activeNarrators } from "../narrator-session-state";
import { toolOutputJson } from "../tool-call-output";

const provider: ProviderAdapter = {
	formatTools: () => [],
	buildHistory: async () => ({ history: [] }),
	injectSystemPrompt: () => {},
	chat() {
		throw new Error("Publication test must never call a model");
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
const unregisterProvider = registerExternalProviderResolver({
	resolve: (name) => (name === "test" ? provider : null),
	listReadiness: () => [],
});

runtimePublication.stop();
const created: string[] = [];
afterEach(async () => {
	for (const id of created.splice(0)) {
		getExecutionOwner(id)?.release();
		activeNarrators.delete(id);
	}
	runtimePublication.setWake(undefined);
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
});
afterAll(() => unregisterProvider());

/** A delegated session `child` whose run delivers to the parent's Agent call. */
async function fixture() {
	const parent = generateId(),
		child = generateId(),
		messageId = generateId(),
		toolCallId = generateId(),
		toolUseId = generateId();
	created.push(parent, child);
	const now = new Date().toISOString();
	db.insert(narrators)
		.values([
			{ id: parent, variant: "primary", status: "idle", createdAt: now, updatedAt: now },
			{
				id: child,
				variant: "subagent:general",
				type: "subagent",
				parentNarratorId: parent,
				status: "idle",
				model: "test:model",
				cwd: process.env.HOME,
				isBackground: false,
				originToolCallId: toolCallId,
				subagentOriginKind: "tool",
				autoContinuationOverride: "off",
				createdAt: now,
				updatedAt: now,
			},
		])
		.run();
	db.insert(narratorMessages)
		.values({
			id: messageId,
			narratorId: parent,
			role: "assistant",
			contentJson: [{ type: "tool_use", id: toolUseId, name: "Agent", input: {} }],
			createdAt: now,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: generateId(), narratorId: parent, messageId, seq: 1 })
		.run();
	insertToolCalls(db, {
		id: toolCallId,
		narratorId: parent,
		messageId,
		toolUseId,
		toolName: "Agent",
		inputJson: {},
		outputJson: "OLD RESULT",
		status: "success",
		executionIdentityVersion: 1,
		executionAttempt: 1,
		executionStartedAt: now,
		createdAt: now,
	});
	const childMessageId = generateId();
	db.insert(narratorMessages)
		.values({
			id: childMessageId,
			narratorId: child,
			parentToolUseId: toolUseId,
			role: "user",
			contentJson: [{ type: "text", text: "original task" }],
			contentText: "original task",
			createdAt: now,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: generateId(), narratorId: child, messageId: childMessageId, seq: 1 })
		.run();
	const binding = {
		deliverTo: { narratorId: parent, toolUseId, toolCallId, attempt: 1 },
		principal: { userId: null },
	};
	return { parent, child, toolCallId, toolUseId, binding };
}

const parentRows = (parent: string) =>
	db
		.select()
		.from(narratorBufferedMessages)
		.where(eq(narratorBufferedMessages.narratorId, parent))
		.all();
const toolOutput = (toolCallId: string) =>
	db
		.select({ outputJson: toolOutputJson })
		.from(narratorToolCalls)
		.where(eq(narratorToolCalls.id, toolCallId))
		.get()?.outputJson;

for (const fail of [false, true]) {
	test(`a legacy registration cannot publish a new answer even after pass failure=${fail}`, async () => {
		const f = await fixture();
		const { binding } = await getRuntimePublicationService().startRun({
			narratorId: f.child,
			binding: f.binding,
		});
		const published = () =>
			db
				.select()
				.from(runtimePublicationOutbox)
				.where(eq(runtimePublicationOutbox.taskId, f.child))
				.all()
				.filter((row) => row.resultRef?.startsWith("message:"));
		const orchestrator = await import("../agent-runtime/orchestrator");
		const pass = spyOn(orchestrator, "runAgentLoopUnlocked").mockImplementation(async () => {
			if (fail) throw new Error("private failure");
			return { started: true, finalText: "private output", hasError: false, allowInboxWake: false };
		});
		try {
			const handle = await startNarratorRun({
				narratorId: f.child,
				locale: "en",
				text: "",
				resumeRunId: binding.logicalRunId,
			});
			const result = await handle.terminal;
			expect(result.hasError).toBe(fail);
			expect(result.finalText).toBe(fail ? "Error: private failure" : "private output");
			expect(pass).toHaveBeenCalledTimes(1);
			expect(toolOutput(f.toolCallId)).toBe("OLD RESULT");
			expect(parentRows(f.parent)).toHaveLength(0);
			expect(published()).toHaveLength(0);
			expect(getExecutionOwner(f.child)).toBeUndefined();
		} finally {
			pass.mockRestore();
		}
	});
}
