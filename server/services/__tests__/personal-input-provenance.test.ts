import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { formatOriginLabel } from "@shared/message-origin";
import { cleanDb } from "../../../tests/setup";
import {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import type { ProviderAdapter } from "../../lib/agent/provider";
import type { AgentConfig } from "../../lib/agent/types";
import { settings } from "../../lib/settings";
import { createAgentMessageDelivery } from "../agent-message-delivery";
import { ensureCommunicationNodeTx } from "./runtime-communication-fixtures";

/**
 * Whose own app input a run acts on (`ActiveNarrator._personalInputUserId`): the only provenance
 * a personal ModelRouting pre-authorization accepts. Real entries, inbox and orchestrator; only
 * the model pass is scripted.
 */
const { db, sqlite } = await import("../../db");
const provider = await import("../../lib/agent/provider");
const executor = await import("../narrator-executor");
const session = await import("../narrator-session");
const { enqueueInboxAgent } = await import("../agent-runtime/inbox");
const { getRunControl } = await import("../agent-runtime/ownership");
const { enqueueBufferedMessage, updateBufferedMessage } = await import("../narrator-buffer");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");

const unregister = provider.registerExternalProviderResolver({
	resolve: (name) =>
		name === "provenance"
			? ({
					formatTools: () => [],
					buildHistory: async () => ({ history: [] }),
					injectSystemPrompt: () => {},
				} as unknown as ProviderAdapter)
			: null,
	listReadiness: () => [],
});
const ID = "provenance-session";
const PEER = "provenance-peer";
const admin = "provenance-admin";
const context = { locale: "en", replyInUserLanguage: false } as const;
const stamp = "2026-01-02T12:00:00.000Z";

type Pass = (config: AgentConfig) => Promise<void> | void;
let passes: Pass[] = [];
/** `[execution principal, personal input]` of each scripted pass, at its start. */
let seen: Array<[unknown, unknown]> = [];

beforeEach(async () => {
	backgroundOccupancyStore.resetForTests();
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	await backgroundOccupancyStore.start();
	settings.agent.autoContinuationMode = "off";
	for (const id of [admin, "provenance-other"])
		db.insert(users).values({ id, username: id, passwordHash: "fixture", createdAt: stamp }).run();
	for (const id of [ID, PEER])
		db.insert(narrators)
			.values({
				id,
				title: id,
				ownerUserId: admin,
				...(id === PEER
					? {
							type: "subagent" as const,
							variant: "subagent:general",
							parentNarratorId: ID,
							aclRootNarratorId: ID,
						}
					: {}),
				model: "provenance:model",
				cwd: process.env.HOME,
				autoContinuationOverride: "off",
				createdAt: stamp,
				updatedAt: stamp,
			})
			.run();
	db.transaction((tx) => {
		ensureCommunicationNodeTx(tx, ID, null);
		ensureCommunicationNodeTx(tx, PEER, ID);
	});
	backgroundOccupancyStore.refreshNarrators([ID, PEER]);
	await backgroundOccupancyStore.flush();
	passes = [];
	seen = [];
	spyOn(executor, "executeAgentLoop").mockImplementation(async ({ config }) => {
		seen.push([config.userId, config.getPersonalInputUserId?.()]);
		await passes.shift()?.(config);
		return {
			finalText: "finished",
			hasError: false,
			shouldUpdateTitle: false,
			completedAssistantTurn: true,
			completedNaturally: true,
		};
	});
});
afterEach(() => mock.restore());
afterAll(async () => {
	await closePrefixSnapshotStore();
	backgroundOccupancyStore.resetForTests();
	unregister();
});

async function settle() {
	await getRunControl(ID)?.terminal;
	const deadline = Date.now() + 5_000;
	while (session.isLoopRunning(ID) && Date.now() < deadline) await Bun.sleep(5);
}
async function untilPasses(count: number) {
	const deadline = Date.now() + 5_000;
	while (seen.length < count && Date.now() < deadline) await Bun.sleep(5);
	await settle();
}
async function appMessage(text: string) {
	return session.acceptUserMessage(ID, text, { userId: admin, humanReplyContext: context });
}
let sends = 0;
async function agentMessage() {
	const call = `provenance-send-${++sends}`;
	db.insert(narratorMessages)
		.values({ id: call, narratorId: PEER, role: "assistant", contentJson: [], createdAt: stamp })
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: `${call}-ref`, narratorId: PEER, messageId: call, seq: sends })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: call,
			narratorId: PEER,
			messageId: call,
			toolUseId: call,
			toolName: "Send",
			status: "running",
			executionAttempt: 1,
			executionIdentityVersion: 1,
			createdAt: stamp,
		})
		.run();
	const text = "Please change the routing rule";
	const delivery = createAgentMessageDelivery(
		ID,
		{ id: PEER, title: PEER, label: PEER, type: "subagent", isParent: false },
		call,
		text,
		{ toolCallId: call, attempt: 1 },
	);
	await enqueueInboxAgent(delivery, text, { createdBy: admin });
}

test("an app message carries its sender; an agent wake and an IM message run as the same user without it", async () => {
	await appMessage("change the rule");
	await untilPasses(1);
	expect(seen).toEqual([[admin, admin]]);

	await agentMessage();
	expect(await session.startParentInboundContinuationIfPossible(ID)).toEqual({ started: true });
	await untilPasses(2);
	expect(seen[1]).toEqual([admin, undefined]);

	await session.sendMessage(
		ID,
		"change the rule",
		undefined,
		undefined,
		false,
		undefined,
		admin,
		undefined,
		null,
		{ origin: "user", originLabel: formatOriginLabel("gateway", "telegram @someone") },
	);
	await untilPasses(3);
	expect(seen[2]).toEqual([admin, undefined]);
	// Retry replays that IM message: pressing it does not make the words the person's.
	expect(await session.retryLastMessage(ID, "en", false, admin, context)).toEqual({ ok: true });
	await untilPasses(4);
	expect(seen[3]).toEqual([admin, undefined]);
});

test("input taken up inside a run decides: an agent or IM message withdraws it, the person's own restores it", async () => {
	passes = [
		async (config) => {
			await agentMessage();
			expect(config.getPersonalInputUserId?.()).toBe(admin);
			// The tool boundary of a live pass.
			const drained = await config.getAfterToolsInjections?.();
			expect(typeof drained === "string" ? drained : drained?.text).toContain("routing rule");
			expect(config.getPersonalInputUserId?.()).toBeUndefined();
			await enqueueBufferedMessage(
				ID,
				"from the app",
				undefined,
				null,
				admin,
				null,
				undefined,
				"back",
				null,
				undefined,
				"fifo",
				undefined,
				"turn",
				undefined,
				undefined,
				context,
			);
		},
		async () => {
			// What an IM gateway or a plugin can queue: the bound account, no trusted admission.
			await enqueueBufferedMessage(ID, "from an IM channel", undefined, null, admin);
		},
		async () => {
			await agentMessage();
		},
	];
	await appMessage("start");
	await untilPasses(4);
	expect(seen).toEqual([
		[admin, admin],
		[admin, admin],
		[admin, undefined],
		[admin, undefined],
	]);
});

test("a queued message someone else edited is no longer the sender's own", async () => {
	for (const [editor, expected] of [
		[admin, admin],
		["provenance-other", undefined],
		[undefined, undefined],
	] as const) {
		seen = [];
		passes = [
			async () => {
				const queued = await appMessage("draft");
				if (!queued.buffered) throw new Error("Expected a queued message");
				expect(await updateBufferedMessage(ID, queued.id, "edited", { editedBy: editor })).toBe(
					true,
				);
			},
		];
		await appMessage("start");
		await untilPasses(2);
		expect(seen[1]).toEqual([admin, expected]);
	}
});

test("Continue counts only when the person pressed it, not when recovery or a restart resumes the run", async () => {
	await appMessage("start");
	await untilPasses(1);
	await session.continueNarrator(ID, "en", false, admin, undefined, context);
	await untilPasses(2);
	expect(seen[1]).toEqual([admin, admin]);
	await session.continueNarrator(
		ID,
		"en",
		false,
		admin,
		{ entry: "recovery", recovered: true },
		context,
	);
	await untilPasses(3);
	expect(seen[2]).toEqual([admin, undefined]);
	await session.continueNarrator(ID, "en", false, admin);
	await untilPasses(4);
	expect(seen[3]).toEqual([admin, undefined]);
});
