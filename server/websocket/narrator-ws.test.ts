import { afterAll, afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import {
	NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION,
	NARRATOR_WS_SUBSCRIPTION_LIMIT_ERROR_CODE,
} from "../../shared/recent-tabs";
import { cleanDb } from "../../tests/setup";
import {
	backgroundTasks,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	projects,
} from "../db/schema";
import { getNarratorWorkerTestDb } from "../services/__tests__/narrator-worker-fixture";
import { exactly, writeRuntimeCountersSync } from "../services/narrator-runtime-counters";
import { CATCH_UP_BUFFER_MAX_BYTES } from "./catch-up-buffer";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../db")) };
mock.module("../db", () => ({ db, sqlite }));

const {
	broadcastToNarrator,
	broadcastToUser,
	drainNarratorWsReadTasks,
	getNarratorConnections,
	handleNarratorWS,
	MAX_NARRATOR_WS_BACKLOG_BYTES,
} = await import("./narrator-ws");
const { eventBus } = await import("../lib/event-bus");
const { backgroundOccupancyStore } = await import("../services/background-occupancy-store");
const { backgroundTaskService } = await import("../services/background-task-service");

async function settleOccupancy(): Promise<void> {
	await backgroundOccupancyStore.flush();
	await new Promise<void>((resolve) => setImmediate(resolve));
	await new Promise<void>((resolve) => setImmediate(resolve));
}

type SentMessage = Record<string, unknown>;
type FakeNarratorWS = Parameters<typeof handleNarratorWS.open>[0];

const openedConnections: FakeNarratorWS[] = [];

function createFakeWs(
	options: { userId?: string; subscribedNarrators?: Set<string>; userRole?: string } = {},
) {
	const sent: SentMessage[] = [];
	let throwOnSend = false;
	const ws = {
		data: {
			channel: "narrator" as const,
			connectedAt: Date.now(),
			lastPongAt: Date.now(),
			subscribedNarrators: options.subscribedNarrators ?? new Set<string>(),
			catchingUpNarrators: new Map(),
			catchUpBuffers: new Map(),
			// Narrator subscribe/presence frames are authorized against this identity, so
			// a connection with no user is (correctly) refused everything. Default to a
			// real id here and gate visibility through the seeded rows instead.
			userId: options.userId ?? "ws-test-user",
			userRole: options.userRole,
		},
		getBufferedAmount: () => 0,
		close: mock(() => {}),
		send(payload: string) {
			if (throwOnSend) throw new Error("socket closed");
			sent.push(JSON.parse(payload) as SentMessage);
			return Buffer.byteLength(payload);
		},
	} as unknown as FakeNarratorWS;
	return {
		ws,
		sent,
		setThrowOnSend(value: boolean) {
			throwOnSend = value;
		},
	};
}

function openFakeWs(
	options: { userId?: string; subscribedNarrators?: Set<string>; userRole?: string } = {},
) {
	const connection = createFakeWs(options);
	handleNarratorWS.open(connection.ws);
	openedConnections.push(connection.ws);
	// Business-event assertions start after the independent authenticated handshake.
	const initialFrames = connection.sent.splice(0);
	return { ...connection, initialFrames };
}

async function seedNarrators() {
	const now = "2026-07-19T00:00:00.000Z";
	db.insert(projects)
		.values({
			id: "project-ws",
			name: "WebSocket Test",
			gitPath: "/tmp/narrafork-ws-test",
			createdAt: now,
			updatedAt: now,
		})
		.run();
	db.insert(narrators)
		.values([
			{
				id: "narrator-working",
				contextProjectId: "project-ws",
				status: "working",
				substatus: '["reasoning"]',
				turnStartedAt: now,
				// These fixtures exercise subscription/presence plumbing, not access control
				// (narrator-acl.test.ts owns that), so they are readable on purpose.
				visibility: "public",
				createdAt: now,
				updatedAt: now,
			},
			{
				id: "narrator-idle",
				contextProjectId: "project-ws",
				status: "idle",
				substatus: "[]",
				visibility: "public",
				createdAt: now,
				updatedAt: now,
			},
		])
		.run();
	await backgroundOccupancyStore.start();
	await settleOccupancy();
}

/** A readable standalone narrator, for frames that need an existing row. */
function seedReadableNarrator(id: string) {
	const now = "2026-07-19T00:00:00.000Z";
	db.insert(narrators)
		.values({
			id,
			status: "idle",
			substatus: "[]",
			visibility: "public",
			createdAt: now,
			updatedAt: now,
		})
		.run();
}

afterEach(async () => {
	for (const ws of openedConnections.splice(0)) handleNarratorWS.close(ws);
	getNarratorConnections().clear();
	await drainNarratorWsReadTasks({ deadlineAt: Date.now() + 5000 });
	if (backgroundOccupancyStore.isReady) await settleOccupancy();
	backgroundTaskService.resetListVersionsForTests();
	cleanDb(sqlite);
});

afterAll(async () => {
	mock.module("../db", () => realDbModule);
	await fixture.close();
});

describe("account preference invalidation", () => {
	it("reaches only the target account's sockets and carries no preferences or user identifiers", () => {
		const first = openFakeWs({ userId: "preferences-owner" });
		const second = openFakeWs({ userId: "preferences-owner" });
		const other = openFakeWs({ userId: "preferences-other" });
		const anonymous = createFakeWs();
		anonymous.ws.data.userId = undefined;
		handleNarratorWS.open(anonymous.ws);
		openedConnections.push(anonymous.ws);

		eventBus.emit({ type: "user_preferences:changed", userId: "preferences-owner" });
		const frames = (sent: SentMessage[]) =>
			sent.filter((frame) => frame.type === "user_preferences_changed");
		expect(frames(first.sent)).toEqual([{ type: "user_preferences_changed" }]);
		expect(frames(second.sent)).toEqual([{ type: "user_preferences_changed" }]);
		expect(frames(other.sent)).toEqual([]);
		expect(frames(anonymous.sent)).toEqual([]);
	});
});

describe("HumanAttention global invalidation", () => {
	it("reaches authenticated clients without any narrator subscription and carries no source data", async () => {
		const first = openFakeWs({ userId: "attention-user-a" });
		const second = openFakeWs({ userId: "attention-user-b" });
		const anonymous = createFakeWs();
		anonymous.ws.data.userId = undefined;
		handleNarratorWS.open(anonymous.ws);
		openedConnections.push(anonymous.ws);

		for (let index = 0; index < 10; index++) {
			eventBus.emit({ type: "human_attention:changed" });
		}
		await new Promise((resolve) => setTimeout(resolve, 80));
		for (const { sent, ws } of [first, second]) {
			expect(ws.data.subscribedNarrators.size).toBe(0);
			expect(sent.filter((message) => message.type === "human_attention_changed")).toEqual([
				{ type: "human_attention_changed" },
			]);
		}
		expect(anonymous.sent.filter((message) => message.type === "human_attention_changed")).toEqual(
			[],
		);

		// A later committed change must not be swallowed by the previous batch.
		eventBus.emit({ type: "human_attention:changed" });
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(first.sent.filter((message) => message.type === "human_attention_changed")).toHaveLength(
			2,
		);
	});

	it("tells only the people an outline question concerns; an untargeted change tells everyone", async () => {
		const asked = openFakeWs({ userId: "attention-asked" });
		const other = openFakeWs({ userId: "attention-other" });
		const count = (sent: typeof asked.sent) =>
			sent.filter((message) => message.type === "human_attention_changed").length;
		eventBus.emit({ type: "human_attention:changed", userIds: ["attention-asked"] });
		eventBus.emit({ type: "human_attention:changed", userIds: ["attention-asked"] });
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(count(asked.sent)).toBe(1);
		expect(count(other.sent)).toBe(0);
		eventBus.emit({ type: "human_attention:changed", userIds: ["attention-asked"] });
		eventBus.emit({ type: "human_attention:changed" });
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(count(asked.sent)).toBe(2);
		expect(count(other.sent)).toBe(1);
	});

	it("coalesces the outline's pending changes over a second", async () => {
		const { sent } = openFakeWs({ userId: "attention-locker" });
		for (let i = 0; i < 5; i++)
			eventBus.emit({ type: "outline:pending", spaceId: "space", pageIds: ["page"] });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(sent.filter((message) => message.type === "human_attention_changed")).toEqual([]);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(sent.filter((message) => message.type === "human_attention_changed")).toHaveLength(1);
	});

	it("a targeted wake-up followed by a pending change tells everyone, at the short delay (review N-3)", async () => {
		const asked = openFakeWs({ userId: "attention-target" });
		const other = openFakeWs({ userId: "attention-bystander" });
		const count = (sent: typeof asked.sent) =>
			sent.filter((message) => message.type === "human_attention_changed").length;
		eventBus.emit({ type: "human_attention:changed", userIds: ["attention-target"] });
		eventBus.emit({ type: "outline:pending", spaceId: "space", pageIds: ["page"] });
		await new Promise((resolve) => setTimeout(resolve, 120));
		// The pending change joined the pending 50 ms wake-up, which now concerns everyone.
		expect([count(asked.sent), count(other.sent)]).toEqual([1, 1]);
		await new Promise((resolve) => setTimeout(resolve, 1_100));
		expect([count(asked.sent), count(other.sent)]).toEqual([1, 1]);
	});

	it("does not hold a permission request or question back behind an open pending window (review N-c)", async () => {
		const { sent } = openFakeWs({ userId: "attention-approver" });
		const count = () => sent.filter((message) => message.type === "human_attention_changed").length;
		eventBus.emit({ type: "outline:pending", spaceId: "space", pageIds: ["page"] });
		await new Promise((resolve) => setTimeout(resolve, 20));
		eventBus.emit({ type: "human_attention:changed" });
		await new Promise((resolve) => setTimeout(resolve, 120));
		// One wake-up within the short delay, covering the pending change too.
		expect(count()).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 1_100));
		expect(count()).toBe(1);
	});

	it("invalidates cascaded question deletion without exposing the private history frame", async () => {
		const { sent } = openFakeWs();
		eventBus.emit({
			type: "narrator:message_broadcast",
			narratorId: "private-owner",
			message: {
				type: "messages_deleted",
				narratorId: "private-owner",
				deletedMessageIds: ["private-question-message"],
			},
		});
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(sent.filter((message) => message.type === "human_attention_changed")).toEqual([
			{ type: "human_attention_changed" },
		]);
		expect(sent.some((message) => message.type === "messages_deleted")).toBe(false);
	});

	it("does not turn reflection progress or narrator working status into inbox scans", async () => {
		const { sent } = openFakeWs();
		eventBus.emit({
			type: "narrator:status_changed",
			narratorId: "unsubscribed-child",
			status: "waiting",
			substatus: ["reflecting"],
		});
		eventBus.emit({
			type: "narrator:message_broadcast",
			narratorId: "unsubscribed-child",
			message: {
				type: "reflection_progress",
				narratorId: "unsubscribed-child",
				requestId: "automatic-gate",
				toolUseId: "automatic-tool",
				kind: "danger_reflection",
				phase: "thinking",
				thinkingChars: 200,
				outputChars: 0,
			},
		});
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(sent.filter((message) => message.type === "human_attention_changed")).toEqual([]);
	});
});

describe("narrator WebSocket message snapshot subscribe", () => {
	it("returns request-scoped sync_ok for a matching version-only empty snapshot", async () => {
		await seedNarrators();
		const { ws, sent } = openFakeWs();

		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "messages",
			narratorIds: ["narrator-idle"],
			version: 0,
			requestId: "messages-empty-current",
		});

		expect(sent).toContainEqual({
			type: "sync_ok",
			narratorId: "narrator-idle",
			version: 0,
			subscriptionRequestId: "messages-empty-current",
		});
		// Panel subscriptions own runtime state, independently of the message cursor.
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "panel",
			narratorIds: ["narrator-idle"],
			requestId: "messages-empty-current",
		});
		// Reconnect must explicitly clear client queue tags even with no streaming snapshot.
		expect(sent).toContainEqual({
			type: "queue_status",
			narratorId: "narrator-idle",
			position: 0,
			queueDepth: 0,
			subscriptionRequestId: "messages-empty-current",
		});
		expect(ws.data.subscribedNarrators.has("narrator-idle")).toBe(true);
	});

	it("forces a request-scoped reload when a version-only empty snapshot is stale", async () => {
		await seedNarrators();
		writeRuntimeCountersSync(db, "narrator-idle", [exactly("message_version", 1)]);
		const { ws, sent } = openFakeWs();

		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "messages",
			narratorIds: ["narrator-idle"],
			version: 0,
			requestId: "messages-empty-stale",
		});

		expect(sent).toContainEqual({
			type: "full_reload",
			narratorId: "narrator-idle",
			subscriptionRequestId: "messages-empty-stale",
		});
		expect(sent.some((message) => message.type === "sync_ok")).toBe(false);
		expect(ws.data.subscribedNarrators.has("narrator-idle")).toBe(true);
	});

	for (const batch of [1, 2]) {
		for (const failure of ["hitLimit", "aggregate error"]) {
			it(`requests exactly one scoped reload on ${failure} in batch ${batch}`, async () => {
				const { narratorService } = await import("../services/narrator-service");
				const narratorId = "catchup-budget";
				seedReadableNarrator(narratorId);
				const { ws, sent } = openFakeWs();
				const version = spyOn(narratorService, "getMessageVersion")
					.mockResolvedValueOnce(3)
					.mockResolvedValue(4);
				let count = 0;
				const read = spyOn(narratorService, "getMessagesAfter").mockImplementation(async () => {
					count++;
					if (count === batch) {
						broadcastToNarrator(narratorId, {
							type: "messages_deleted",
							narratorId,
							deletedMessageIds: ["buffered"],
						});
						if (failure === "aggregate error") throw new Error("HISTORY_AGGREGATE_UNAVAILABLE");
					}
					return {
						topLevel: [],
						orphanChildren: [],
						subagentActivities: [],
						hitLimit: count === batch,
						cursor: { parentLastMessageId: "tail" },
					};
				});
				try {
					await handleNarratorWS.message(ws, {
						type: "subscribe",
						kind: "messages",
						narratorIds: [narratorId],
						catchUpCursor: { parentLastMessageId: "start" },
						requestId: "catch-up-test",
					});
					await drainNarratorWsReadTasks({ deadlineAt: Date.now() + 5000 });
					expect(count).toBe(batch);
					expect(
						sent.filter((frame) =>
							["full_reload", "catch_up", "sync_ok", "messages_deleted"].includes(
								String(frame.type),
							),
						),
					).toEqual([
						{ type: "full_reload", narratorId, subscriptionRequestId: "catch-up-test" },
						{ type: "messages_deleted", narratorId, deletedMessageIds: ["buffered"] },
					]);
					expect(ws.data.catchingUpNarrators.size).toBe(0);
					expect(ws.data.catchUpBuffers.size).toBe(0);
				} finally {
					read.mockRestore();
					version.mockRestore();
				}
			});
		}
	}

	it("answers each overlapping failed sync request instead of redirecting to the last handle", async () => {
		const { narratorService } = await import("../services/narrator-service");
		const narratorId = "catchup-overlap";
		const { ws, sent } = openFakeWs({ subscribedNarrators: new Set([narratorId]) });
		const version = spyOn(narratorService, "getMessageVersion").mockResolvedValue(3);
		const barrier = Promise.withResolvers<void>();
		const read = spyOn(narratorService, "getMessagesAfter").mockImplementation(async () => {
			await barrier.promise;
			return { topLevel: [], orphanChildren: [], subagentActivities: [], hitLimit: true };
		});
		try {
			for (const requestId of ["document", "observer"]) {
				await handleNarratorWS.message(ws, {
					type: "sync_check",
					narratorId,
					requestId,
					version: 1,
					catchUpCursor: { parentLastMessageId: "start" },
				});
			}
			expect(ws.data.catchingUpNarrators.get(narratorId)).toBe(2);
			barrier.resolve();
			await drainNarratorWsReadTasks({ deadlineAt: Date.now() + 5000 });
			expect(sent).toEqual([
				{ type: "full_reload", narratorId, subscriptionRequestId: "document" },
				{ type: "full_reload", narratorId, subscriptionRequestId: "observer" },
			]);
		} finally {
			barrier.resolve();
			read.mockRestore();
			version.mockRestore();
		}
	});

	it("bounds overlapping queries and answers excess requests without discarding the live stream", async () => {
		const { narratorService } = await import("../services/narrator-service");
		const narratorId = "catchup-flood";
		const { ws, sent } = openFakeWs({ subscribedNarrators: new Set([narratorId]) });
		const version = spyOn(narratorService, "getMessageVersion").mockResolvedValue(3);
		const release = Promise.withResolvers<void>();
		const read = spyOn(narratorService, "getMessagesAfter").mockImplementation(async () => {
			await release.promise;
			return { topLevel: [], orphanChildren: [], subagentActivities: [], hitLimit: true };
		});
		try {
			for (let i = 0; i < 17; i++) {
				await handleNarratorWS.message(ws, {
					type: "sync_check",
					narratorId,
					requestId: `reader-${i}`,
					version: 1,
					catchUpCursor: { parentLastMessageId: "start" },
				});
			}
			expect(ws.data.catchingUpNarrators.get(narratorId)).toBe(16);
			expect(sent).toEqual([
				{ type: "full_reload", narratorId, subscriptionRequestId: "reader-16" },
			]);
			const live = { type: "status_change" as const, narratorId, status: "idle" };
			broadcastToNarrator(narratorId, live);
			release.resolve();
			await drainNarratorWsReadTasks({ deadlineAt: Date.now() + 5000 });
			expect(read).toHaveBeenCalledTimes(16);
			expect(sent.filter((frame) => frame.type === "full_reload")).toHaveLength(17);
			expect(sent.at(-1)).toEqual(live);
		} finally {
			release.resolve();
			read.mockRestore();
			version.mockRestore();
		}
	});

	it("does not resurrect an unsubscribed reader or replay a failed delta", async () => {
		const { narratorService } = await import("../services/narrator-service");
		const narratorId = "catchup-dropped";
		const { ws, sent } = openFakeWs({ subscribedNarrators: new Set([narratorId]) });
		const version = spyOn(narratorService, "getMessageVersion")
			.mockResolvedValueOnce(1)
			.mockResolvedValueOnce(2)
			.mockResolvedValue(3);
		const read = spyOn(narratorService, "getMessagesAfter").mockImplementation(
			async (_, anchor) => {
				if (anchor.parentLastMessageId === "second") {
					await handleNarratorWS.message(ws, { type: "unsubscribe", narratorIds: [narratorId] });
					throw new Error("HISTORY_AGGREGATE_UNAVAILABLE");
				}
				return {
					topLevel: [],
					orphanChildren: [],
					subagentActivities: [],
					hitLimit: false,
					cursor: { parentLastMessageId: "second" },
				};
			},
		);
		try {
			await handleNarratorWS.message(ws, {
				type: "sync_check",
				narratorId,
				version: 0,
				catchUpCursor: { parentLastMessageId: "start" },
				requestId: "dropped",
			});
			await drainNarratorWsReadTasks({ deadlineAt: Date.now() + 5000 });
			expect(read).toHaveBeenCalledTimes(2);
			expect(ws.data.subscribedNarrators.has(narratorId)).toBe(false);
			expect(sent).toEqual([]);
		} finally {
			read.mockRestore();
			version.mockRestore();
		}
	});

	async function seedCatchUpRows() {
		await seedNarrators();
		const now = "2026-07-19T00:00:01.000Z";
		db.insert(narratorMessages)
			.values([
				{
					id: "message-1",
					narratorId: "narrator-idle",
					role: "user",
					contentJson: [{ type: "text", text: "first" }],
					contentText: "first",
					createdAt: now,
				},
				{
					id: "message-2",
					narratorId: "narrator-idle",
					role: "assistant",
					contentJson: [{ type: "text", text: "second" }],
					contentText: "second",
					createdAt: now,
				},
			])
			.run();
		db.insert(narratorMessageRefs)
			.values([
				{ id: "ref-1", narratorId: "narrator-idle", messageId: "message-1", seq: 1 },
				{ id: "ref-2", narratorId: "narrator-idle", messageId: "message-2", seq: 2 },
			])
			.run();
		writeRuntimeCountersSync(db, "narrator-idle", [exactly("message_version", 2)]);
	}

	for (const failure of ["hitLimit", "aggregate error", "oversized reply", "live overflow"]) {
		it(`preserves the shared live stream after a successful document and a late ${failure}`, async () => {
			await seedCatchUpRows();
			const { narratorService } = await import("../services/narrator-service");
			const narratorId = "narrator-idle";
			const { ws, sent } = openFakeWs();
			// An already mounted native reader has no sync request id to send a reload to.
			await handleNarratorWS.message(ws, {
				type: "subscribe",
				kind: "messages",
				narratorIds: [narratorId],
				requestId: "native",
			});
			expect(sent.splice(0)).toMatchObject([
				{ type: "streaming_snapshot", subscriptionRequestId: "native" },
			]);
			const observerStarted = Promise.withResolvers<void>();
			const releaseObserver = Promise.withResolvers<void>();
			const documentSent = Promise.withResolvers<void>();
			const originalSend = ws.send.bind(ws);
			ws.send = (payload) => {
				const result = originalSend(payload);
				if (sent.at(-1)?.type === "catch_up") documentSent.resolve();
				return result;
			};
			const originalRead = narratorService.getMessagesAfter.bind(narratorService);
			const read = spyOn(narratorService, "getMessagesAfter").mockImplementation(
				async (id, anchor) => {
					if (anchor.parentLastMessageId === "message-1") {
						await observerStarted.promise;
						return originalRead(id, anchor);
					}
					observerStarted.resolve();
					await releaseObserver.promise;
					if (failure === "aggregate error") throw new Error("HISTORY_AGGREGATE_UNAVAILABLE");
					if (failure === "oversized reply") {
						const rows = await originalRead(id, { parentLastMessageId: "message-1" });
						if (!rows.cursor) throw new Error("Expected a replayable catch-up row");
						const contentText = "界".repeat(CATCH_UP_BUFFER_MAX_BYTES / 2);
						return { ...rows, topLevel: rows.topLevel.map((row) => ({ ...row, contentText })) };
					}
					return { topLevel: [], orphanChildren: [], subagentActivities: [], hitLimit: true };
				},
			);
			try {
				for (const requestId of ["document", "observer"]) {
					await handleNarratorWS.message(ws, {
						type: "sync_check",
						narratorId,
						requestId,
						version: 1,
						catchUpCursor: {
							parentLastMessageId: requestId === "document" ? "message-1" : "older",
						},
					});
				}
				expect(ws.data.catchingUpNarrators.get(narratorId)).toBe(2);
				await documentSent.promise;
				expect(ws.data.catchingUpNarrators.get(narratorId)).toBe(1);
				expect(sent).toMatchObject([
					{ type: "catch_up", subscriptionRequestId: "document", messages: [{ id: "message-2" }] },
				]);
				broadcastToNarrator(narratorId, {
					type: "message",
					narratorId,
					message: { id: "live-B", role: "assistant", contentJson: [{ type: "text", text: "B" }] },
				});
				const overflow = failure === "live overflow";
				broadcastToNarrator(narratorId, {
					type: "status_change",
					narratorId,
					status: overflow ? "界".repeat(CATCH_UP_BUFFER_MAX_BYTES / 2) : "idle",
				});
				expect(sent).toHaveLength(1);
				releaseObserver.resolve();
				await drainNarratorWsReadTasks({ deadlineAt: Date.now() + 5000 });
				if (overflow) {
					expect(sent.slice(1)).toEqual([{ type: "full_reload", narratorId }]);
				} else {
					expect(sent.slice(1)).toMatchObject([
						{ type: "full_reload", subscriptionRequestId: "observer" },
						{ type: "message_upserted", messages: [{ id: "live-B" }] },
						{ type: "status_change", status: "idle" },
					]);
					expect(sent[2]).not.toHaveProperty("subscriptionRequestId");
				}
				expect(ws.data.catchUpBuffers.size).toBe(0);
				expect(ws.close).not.toHaveBeenCalled();
			} finally {
				observerStarted.resolve();
				releaseObserver.resolve();
				read.mockRestore();
			}
		});
	}

	it("keeps a scoped readiness barrier for an oversized snapshot and still serves the next document", async () => {
		await seedNarrators();
		const handler = await import("../services/narrator-event-handler");
		const { ws, sent } = openFakeWs();
		const snapshot = spyOn(handler, "getStreamingSnapshot").mockImplementation((id) => ({
			model: "model",
			provider: "provider",
			streamingBlocks: [
				{
					type: "text",
					text:
						id === "narrator-working" ? "界".repeat(MAX_NARRATOR_WS_BACKLOG_BYTES / 2) : "small",
				},
			],
			toolChunks: new Map(),
		}));
		try {
			for (const id of ["narrator-working", "narrator-idle"]) {
				await handleNarratorWS.message(ws, {
					type: "subscribe",
					kind: "messages",
					narratorIds: [id],
					requestId: `doc-${id}`,
				});
			}
			expect(sent).toEqual([
				{
					type: "streaming_snapshot",
					narratorId: "narrator-working",
					subscriptionRequestId: "doc-narrator-working",
					protocol: 2,
					incomplete: true,
					streamingBlocks: [],
					toolChunks: [],
				},
				{
					type: "streaming_snapshot",
					narratorId: "narrator-idle",
					subscriptionRequestId: "doc-narrator-idle",
					protocol: 2,
					model: "model",
					provider: "provider",
					streamingBlocks: [{ type: "text", text: "small" }],
					toolChunks: [],
				},
			]);
			expect(ws.close).not.toHaveBeenCalled();
			expect(getNarratorConnections().has(ws)).toBe(true);
		} finally {
			snapshot.mockRestore();
		}
	});

	it("does not disguise accumulated snapshot backpressure as incomplete content", async () => {
		const narratorId = "snapshot-backpressure";
		seedReadableNarrator(narratorId);
		const { ws, sent } = openFakeWs();
		const handler = await import("../services/narrator-event-handler");
		const snapshot = spyOn(handler, "getStreamingSnapshot").mockReturnValue({
			streamingBlocks: [{ type: "text", text: "x".repeat(2048) }],
			toolChunks: new Map(),
		});
		ws.getBufferedAmount = () => MAX_NARRATOR_WS_BACKLOG_BYTES - 1024;
		try {
			await handleNarratorWS.message(ws, {
				type: "subscribe",
				kind: "messages",
				narratorIds: [narratorId],
				requestId: "doc",
			});
			expect(sent).toEqual([]);
			expect(ws.close).toHaveBeenCalledWith(1013, expect.any(String));
		} finally {
			snapshot.mockRestore();
		}
	});

	it("recovers a fixed oversized persisted message without disconnecting sibling documents", () => {
		const narratorId = "oversized-broadcast";
		const { ws, sent } = openFakeWs({ subscribedNarrators: new Set([narratorId, "sibling"]) });
		broadcastToNarrator(narratorId, {
			type: "message",
			narratorId,
			message: {
				id: "large",
				role: "assistant",
				contentJson: [{ type: "text", text: "界".repeat(MAX_NARRATOR_WS_BACKLOG_BYTES / 2) }],
			},
		});
		const live = { type: "status_change" as const, narratorId: "sibling", status: "idle" };
		broadcastToNarrator("sibling", live);
		expect(sent).toEqual([{ type: "full_reload", narratorId }, live]);
		expect(ws.close).not.toHaveBeenCalled();
	});

	for (const type of ["status_change", "streaming_snapshot", "catch_up"]) {
		for (const result of [-1, 0, "throw"] as const) {
			it(`sends ${type} once and reconnects only for failed sends (send: ${result})`, async () => {
				const narratorId = "narrator-idle";
				if (type === "catch_up") await seedCatchUpRows();
				if (type === "streaming_snapshot") seedReadableNarrator(narratorId);
				const { ws } = openFakeWs({ subscribedNarrators: new Set([narratorId]) });
				const send = spyOn(ws, "send").mockImplementation(() => {
					if (result === "throw") throw new Error("test transport failure");
					return result;
				});
				if (type === "status_change") {
					broadcastToNarrator(narratorId, { type, narratorId, status: "idle" });
				} else if (type === "streaming_snapshot") {
					await handleNarratorWS.message(ws, {
						type: "subscribe",
						kind: "messages",
						narratorIds: [narratorId],
						requestId: "native",
					});
				} else {
					await handleNarratorWS.message(ws, {
						type: "sync_check",
						narratorId,
						version: 1,
						catchUpCursor: { parentLastMessageId: "message-1" },
						requestId: "doc",
					});
					await drainNarratorWsReadTasks({ deadlineAt: Date.now() + 5000 });
				}
				expect(send).toHaveBeenCalledTimes(1);
				expect(JSON.parse(String(send.mock.calls[0][0]))).toMatchObject({ type, narratorId });
				expect(getNarratorConnections().has(ws)).toBe(result === -1);
				if (result === -1) expect(ws.close).not.toHaveBeenCalled();
				else expect(ws.close).toHaveBeenCalledWith(1013, expect.any(String));
			});
		}
	}

	it("charges UTF-8 bytes alongside the native backlog without dropping healthy recipients", () => {
		const narratorId = "narrator-idle";
		const frame = { type: "status_change" as const, narratorId, status: "界" };
		const bytes = Buffer.byteLength(JSON.stringify(frame));
		const slow = openFakeWs({ subscribedNarrators: new Set([narratorId]) });
		const healthy = openFakeWs({ subscribedNarrators: new Set([narratorId]) });
		slow.ws.getBufferedAmount = () => MAX_NARRATOR_WS_BACKLOG_BYTES - bytes + 1;
		healthy.ws.getBufferedAmount = () => MAX_NARRATOR_WS_BACKLOG_BYTES - bytes;
		broadcastToNarrator(narratorId, frame);
		expect(slow.sent).toEqual([]);
		expect(slow.ws.close).toHaveBeenCalledWith(1013, expect.any(String));
		expect(healthy.sent).toEqual([frame]);
		expect(healthy.ws.close).not.toHaveBeenCalled();
	});

	it("closes without retrying a queued frame if Bun's reported backlog exceeds the budget", () => {
		const narratorId = "narrator-idle";
		const { ws } = openFakeWs({ subscribedNarrators: new Set([narratorId]) });
		spyOn(ws, "getBufferedAmount")
			.mockReturnValueOnce(0)
			.mockReturnValue(MAX_NARRATOR_WS_BACKLOG_BYTES + 1);
		const send = spyOn(ws, "send").mockReturnValue(-1);
		broadcastToNarrator(narratorId, { type: "status_change", narratorId, status: "idle" });
		expect(send).toHaveBeenCalledTimes(1);
		expect(ws.close).toHaveBeenCalledWith(1013, expect.any(String));
		expect(getNarratorConnections().has(ws)).toBe(false);
	});

	it("rejects both catch-up batches before publishing a cursor when their combined wire size is too large", async () => {
		await seedCatchUpRows();
		const { narratorService } = await import("../services/narrator-service");
		const narratorId = "narrator-idle";
		const { ws, sent } = openFakeWs();
		const cursor = { parentLastMessageId: "message-1" };
		const rows = await narratorService.getMessagesAfter(narratorId, cursor);
		if (!rows.cursor) throw new Error("Expected a replayable catch-up row");
		const contentText = "界".repeat(CATCH_UP_BUFFER_MAX_BYTES / 5);
		const version = spyOn(narratorService, "getMessageVersion")
			.mockResolvedValueOnce(2)
			.mockResolvedValue(3);
		const read = spyOn(narratorService, "getMessagesAfter").mockResolvedValue({
			...rows,
			topLevel: rows.topLevel.map((row) => ({ ...row, contentText })),
		});
		try {
			await handleNarratorWS.message(ws, {
				type: "subscribe",
				kind: "messages",
				narratorIds: [narratorId],
				catchUpCursor: cursor,
				requestId: "doc",
			});
			await drainNarratorWsReadTasks({ deadlineAt: Date.now() + 5000 });
			expect(read).toHaveBeenCalledTimes(2);
			expect(sent.map((frame) => frame.type)).toEqual(["streaming_snapshot", "full_reload"]);
			expect(sent[1].subscriptionRequestId).toBe("doc");
			expect(ws.close).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
			version.mockRestore();
		}
	});

	it("catches up a stale snapshot cursor instead of accepting sync_ok", async () => {
		await seedCatchUpRows();
		const { ws, sent } = openFakeWs();

		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "messages",
			narratorIds: ["narrator-idle"],
			catchUpCursor: { parentLastMessageId: "message-1" },
			version: 1,
			requestId: "messages-cursor-stale",
		});
		// The catch-up query and its block conversion run after the subscribe returns.
		for (let waited = 0; waited < 2000; waited += 10) {
			if (sent.some((message) => message.type === "catch_up")) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}

		const catchUp = sent.find((message) => message.type === "catch_up");
		expect(catchUp).toMatchObject({
			narratorId: "narrator-idle",
			messageVersion: 2,
			subscriptionRequestId: "messages-cursor-stale",
		});
		// Catch-up arrives as envelopes + blocks (message protocol v2).
		expect(catchUp).toMatchObject({ protocol: 2, orphanMessageIds: [] });
		expect(
			(catchUp?.messages as Array<{ id?: string }> | undefined)?.map((message) => message.id),
		).toEqual(["message-2"]);
		expect(sent.some((message) => message.type === "sync_ok")).toBe(false);
	});
});

describe("narrator WebSocket RecentTabs scaling", () => {
	it("sends list initial state as one batch snapshot instead of status_change frames", async () => {
		await seedNarrators();
		const { ws, sent } = openFakeWs();

		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "list",
			narratorIds: ["narrator-idle", "narrator-working"],
		});

		expect(sent).toHaveLength(1);
		expect(sent[0]).toEqual({
			type: "list_state_snapshot",
			items: [
				{
					narratorId: "narrator-idle",
					status: "idle",
					substatus: [],
					statusEpoch: expect.any(String),
					statusRevision: expect.any(Number),
					activeBackgroundTaskCount: 0,
					activeBackgroundWorkCount: 0,
					activeBackgroundServiceCount: 0,
				},
				{
					narratorId: "narrator-working",
					status: "working",
					substatus: ["reasoning"],
					turnStartedAt: "2026-07-19T00:00:00.000Z",
					statusEpoch: expect.any(String),
					statusRevision: expect.any(Number),
					activeBackgroundTaskCount: 0,
					activeBackgroundWorkCount: 0,
					activeBackgroundServiceCount: 0,
				},
			],
		});
		expect(sent.some((message) => message.type === "status_change")).toBe(false);
	});

	it("initial and reconnect list snapshots include work that outlives the foreground", async () => {
		await seedNarrators();
		const { backgroundTasks } = await import("../db/schema");
		const now = new Date().toISOString();
		db.insert(backgroundTasks)
			.values({
				id: "snapshot-background-bash",
				parentNarratorId: "narrator-idle",
				type: "bash",
				status: "running",
				startedAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		backgroundOccupancyStore.refreshTask("snapshot-background-bash");
		await settleOccupancy();
		for (let attempt = 0; attempt < 2; attempt++) {
			const { ws, sent } = openFakeWs();
			await handleNarratorWS.message(ws, {
				type: "subscribe",
				kind: "list",
				narratorIds: ["narrator-idle"],
			});
			expect(sent[0]).toMatchObject({
				type: "list_state_snapshot",
				items: [{ narratorId: "narrator-idle", status: "idle", activeBackgroundTaskCount: 1 }],
			});
			handleNarratorWS.close(ws);
		}
	});

	it("an in-flight old count snapshot cannot overwrite a delivered live count", async () => {
		await seedNarrators();
		const { backgroundTaskService } = await import("../services/background-task-service");
		const original = backgroundTaskService.countActiveKindsByParentBatch;
		let releaseRead = () => {};
		let readStarted = () => {};
		let liveDelivered = () => {};
		const blockedRead = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		const started = new Promise<void>((resolve) => {
			readStarted = resolve;
		});
		const delivered = new Promise<void>((resolve) => {
			liveDelivered = resolve;
		});
		let firstRead = true;
		backgroundTaskService.countActiveKindsByParentBatch = async (ids) => {
			const block = firstRead;
			firstRead = false;
			const oldCounts = await original.call(backgroundTaskService, ids);
			if (block) {
				readStarted();
				await blockedRead;
			}
			return oldCounts;
		};
		backgroundTaskService.setBroadcastFnForTests((id, message) => {
			broadcastToNarrator(id, message);
			if (
				id === "narrator-idle" &&
				message.type === "background_task_count_changed" &&
				message.activeBackgroundTaskCount === 1
			)
				liveDelivered();
		});
		const { ws, sent } = openFakeWs();
		const subscription = handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "list",
			narratorIds: ["narrator-idle", "narrator-working"],
		});
		try {
			await started;
			await backgroundTaskService.createBashTask({
				id: "snapshot-racing-bash",
				parentNarratorId: "narrator-idle",
				command: "long work",
			});
			await delivered;
			expect(sent.some((message) => message.type === "list_state_snapshot")).toBe(false);
			releaseRead();
			await subscription;
			const snapshot = sent.find((message) => message.type === "list_state_snapshot");
			const items = snapshot?.items as Record<string, unknown>[];
			expect(items.find((item) => item.narratorId === "narrator-idle")).not.toHaveProperty(
				"activeBackgroundTaskCount",
			);
			expect(items.find((item) => item.narratorId === "narrator-working")).toHaveProperty(
				"activeBackgroundTaskCount",
				0,
			);
			expect(
				sent.find((message) => message.type === "background_task_count_changed"),
			).toMatchObject({ narratorId: "narrator-idle", activeBackgroundTaskCount: 1 });
		} finally {
			releaseRead();
			await subscription;
			backgroundTaskService.countActiveKindsByParentBatch = original;
			backgroundTaskService.setBroadcastFnForTests(null);
		}
	});

	it("restores service and work counts together without treating a service as unfinished work", async () => {
		await seedNarrators();
		const { backgroundTasks } = await import("../db/schema");
		const now = new Date().toISOString();
		await db.insert(backgroundTasks).values({
			id: "snapshot-service",
			parentNarratorId: "narrator-idle",
			type: "bash",
			backgroundKind: "service",
			status: "running",
			startedAt: now,
			createdAt: now,
			updatedAt: now,
		});
		backgroundOccupancyStore.refreshTask("snapshot-service");
		await settleOccupancy();
		const { ws, sent } = openFakeWs();
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "list",
			narratorIds: ["narrator-idle"],
		});
		expect(sent[0]).toMatchObject({
			type: "list_state_snapshot",
			items: [
				{
					narratorId: "narrator-idle",
					activeBackgroundTaskCount: 1,
					activeBackgroundWorkCount: 0,
					activeBackgroundServiceCount: 1,
				},
			],
		});
	});

	it("keeps basic list status and omits unknown counts when occupancy loading fails", async () => {
		await seedNarrators();
		const { backgroundTaskService } = await import("../services/background-task-service");
		const original = backgroundTaskService.countActiveKindsByParentBatch;
		backgroundTaskService.countActiveKindsByParentBatch = async () => {
			throw new Error("occupancy unavailable");
		};
		try {
			const { ws, sent } = openFakeWs();
			await handleNarratorWS.message(ws, {
				type: "subscribe",
				kind: "list",
				narratorIds: ["narrator-idle", "narrator-working"],
			});
			expect(sent).toHaveLength(1);
			expect(sent[0]).toMatchObject({
				type: "list_state_snapshot",
				items: [
					{ narratorId: "narrator-idle", status: "idle", substatus: [] },
					{ narratorId: "narrator-working", status: "working", substatus: ["reasoning"] },
				],
			});
			for (const item of sent[0]?.items as Record<string, unknown>[]) {
				expect(item).not.toHaveProperty("activeBackgroundTaskCount");
				expect(item).not.toHaveProperty("activeBackgroundWorkCount");
				expect(item).not.toHaveProperty("activeBackgroundServiceCount");
			}
		} finally {
			backgroundTaskService.countActiveKindsByParentBatch = original;
		}
	});

	it("rejects subscriptions above the per-connection total without changing existing ones", async () => {
		const existing = new Set(
			Array.from(
				{ length: NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION - 1 },
				(_, index) => `existing-${index}`,
			),
		);
		existing.add("panel-existing");
		const { ws, sent } = openFakeWs({ subscribedNarrators: existing });

		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "list",
			narratorIds: ["new-1", "new-2"],
		});

		expect(ws.data.subscribedNarrators.size).toBe(NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION);
		expect(ws.data.subscribedNarrators.has("panel-existing")).toBe(true);
		expect(ws.data.subscribedNarrators.has("new-1")).toBe(false);
		expect(ws.data.subscribedNarrators.has("new-2")).toBe(false);
		expect(sent).toEqual([
			expect.objectContaining({
				type: "error",
				code: NARRATOR_WS_SUBSCRIPTION_LIMIT_ERROR_CODE,
				maxSubscriptions: NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION,
			}),
		]);
	});

	it("broadcasts an empty presence update when the last viewer explicitly leaves", async () => {
		const narratorId = "presence-leave-narrator";
		seedReadableNarrator(narratorId);
		const observer = openFakeWs({ subscribedNarrators: new Set([narratorId]) });
		const viewer = openFakeWs({
			userId: "viewer-leave",
			subscribedNarrators: new Set([narratorId]),
		});

		await handleNarratorWS.message(viewer.ws, { type: "presence_join", narratorId });
		observer.sent.length = 0;
		await handleNarratorWS.message(viewer.ws, { type: "presence_leave", narratorId });

		expect(observer.sent).toEqual([{ type: "presence_update", narratorId, viewers: [] }]);
	});

	it("broadcasts an empty presence update when the last viewer connection closes", async () => {
		const narratorId = "presence-close-narrator";
		seedReadableNarrator(narratorId);
		const observer = openFakeWs({ subscribedNarrators: new Set([narratorId]) });
		const viewer = openFakeWs({
			userId: "viewer-close",
			subscribedNarrators: new Set([narratorId]),
		});

		await handleNarratorWS.message(viewer.ws, { type: "presence_join", narratorId });
		observer.sent.length = 0;
		handleNarratorWS.close(viewer.ws);

		expect(observer.sent).toEqual([{ type: "presence_update", narratorId, viewers: [] }]);
	});

	it("indexes user connections and cleans the index on close and send errors", () => {
		const first = openFakeWs({ userId: "user-1" });
		const otherUser = openFakeWs({ userId: "user-2" });
		const unindexed = createFakeWs({ userId: "user-1" });
		getNarratorConnections().add(unindexed.ws);

		broadcastToUser("user-1", {
			type: "user:recent_tabs_snapshot",
			tabs: [],
			revision: 1,
		});
		expect(first.sent).toHaveLength(1);
		expect(otherUser.sent).toHaveLength(0);
		expect(unindexed.sent).toHaveLength(0);

		handleNarratorWS.close(first.ws);
		broadcastToUser("user-1", {
			type: "user:recent_tabs_snapshot",
			tabs: [],
			revision: 2,
		});
		expect(first.sent).toHaveLength(1);

		const broken = openFakeWs({ userId: "user-1" });
		broken.setThrowOnSend(true);
		broadcastToUser("user-1", {
			type: "user:recent_tabs_snapshot",
			tabs: [],
			revision: 3,
		});
		expect(getNarratorConnections().has(broken.ws)).toBe(false);

		broken.setThrowOnSend(false);
		broadcastToUser("user-1", {
			type: "user:recent_tabs_snapshot",
			tabs: [],
			revision: 4,
		});
		expect(broken.sent).toHaveLength(0);
	});
});

describe("narrator WebSocket backgroundWorkActive snapshot flag", () => {
	/** Idle + unread narrator whose background occupancy we control per test. */
	function seedUnreadNarrator(id: string) {
		const now = "2026-07-19T00:00:00.000Z";
		db.insert(narrators)
			.values({
				id,
				status: "idle",
				substatus: '["unread"]',
				visibility: "public",
				createdAt: now,
				updatedAt: now,
			})
			.run();
	}

	async function seedRunningTask(id: string, parentNarratorId: string, kind: "task" | "service") {
		const now = new Date().toISOString();
		db.insert(backgroundTasks)
			.values({
				id,
				parentNarratorId,
				type: "bash",
				backgroundKind: kind,
				status: "running",
				startedAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		backgroundOccupancyStore.refreshTask(id);
		await settleOccupancy();
	}

	async function seedRunningTransfer(id: string, parentNarratorId: string) {
		const now = new Date().toISOString();
		db.insert(backgroundTasks)
			.values({
				id,
				parentNarratorId,
				type: "transfer",
				status: "running",
				startedAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		backgroundOccupancyStore.refreshTask(id);
		await settleOccupancy();
	}

	it("flags an idle+unread list snapshot item whose background work is still running", async () => {
		await seedNarrators();
		seedUnreadNarrator("narrator-unread-work");
		await seedRunningTask("snapshot-flag-task", "narrator-unread-work", "task");

		const { ws, sent } = openFakeWs();
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "list",
			narratorIds: ["narrator-unread-work"],
		});

		expect(sent[0]).toMatchObject({
			type: "list_state_snapshot",
			items: [
				{
					narratorId: "narrator-unread-work",
					status: "idle",
					substatus: ["unread"],
					activeBackgroundWorkCount: 1,
					backgroundWorkActive: true,
				},
			],
		});
	});

	it("does not flag an idle+unread list snapshot item with only a service running", async () => {
		await seedNarrators();
		seedUnreadNarrator("narrator-unread-service");
		await seedRunningTask("snapshot-flag-service", "narrator-unread-service", "service");

		const { ws, sent } = openFakeWs();
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "list",
			narratorIds: ["narrator-unread-service"],
		});

		const item = (sent[0]?.items as Record<string, unknown>[])[0];
		expect(item).toMatchObject({
			narratorId: "narrator-unread-service",
			status: "idle",
			activeBackgroundServiceCount: 1,
		});
		expect(item).not.toHaveProperty("backgroundWorkActive");
	});

	it("flags the panel status_change snapshot for a done narrator with running work", async () => {
		await seedNarrators();
		seedUnreadNarrator("narrator-unread-panel");
		await seedRunningTask("snapshot-flag-panel-task", "narrator-unread-panel", "task");

		const { ws, sent } = openFakeWs();
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "panel",
			narratorIds: ["narrator-unread-panel"],
		});

		const statusFrame = sent.find((message) => message.type === "status_change");
		expect(statusFrame).toMatchObject({
			narratorId: "narrator-unread-panel",
			status: "idle",
			substatus: ["unread"],
			backgroundWorkActive: true,
		});
	});

	it("omits the flag on panel snapshots when nothing runs in the background", async () => {
		await seedNarrators();
		seedUnreadNarrator("narrator-unread-quiet");

		const { ws, sent } = openFakeWs();
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "panel",
			narratorIds: ["narrator-unread-quiet"],
		});

		const statusFrame = sent.find((message) => message.type === "status_change");
		expect(statusFrame).toMatchObject({
			narratorId: "narrator-unread-quiet",
			status: "idle",
			substatus: ["unread"],
		});
		expect(statusFrame).not.toHaveProperty("backgroundWorkActive");
	});

	it("never flags a running transfer — its completion has no wake-up turn to re-raise", async () => {
		await seedNarrators();
		seedUnreadNarrator("narrator-unread-transfer");
		await seedRunningTransfer("snapshot-flag-transfer", "narrator-unread-transfer");

		const { ws, sent } = openFakeWs();
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "list",
			narratorIds: ["narrator-unread-transfer"],
		});

		const item = (sent[0]?.items as Record<string, unknown>[])[0];
		expect(item).toMatchObject({
			narratorId: "narrator-unread-transfer",
			status: "idle",
			// The badge still shows the transfer as work; only the notification
			// suppression flag must not.
			activeBackgroundWorkCount: 1,
		});
		expect(item).not.toHaveProperty("backgroundWorkActive");
	});

	it("keeps the suppression flag when badge counts go stale during the snapshot read", async () => {
		await seedNarrators();
		seedUnreadNarrator("narrator-unread-stale-counts");
		await seedRunningTask("snapshot-flag-stale", "narrator-unread-stale-counts", "task");

		const realGet = backgroundTaskService.getListVersion.bind(backgroundTaskService);
		const realCount =
			backgroundTaskService.countActiveKindsByParentBatch.bind(backgroundTaskService);
		let bumped = false;
		const versionSpy = spyOn(backgroundTaskService, "getListVersion").mockImplementation(
			(id: string) => {
				const current = realGet(id);
				// versionsAtRead runs before the count flush returns. A bump after that
				// flush is what a count frame published during the read looks like.
				return bumped ? current + 1 : current;
			},
		);
		const countSpy = spyOn(
			backgroundTaskService,
			"countActiveKindsByParentBatch",
		).mockImplementation(async (ids: string[]) => {
			const counts = await realCount(ids);
			bumped = true;
			return counts;
		});
		try {
			const { ws, sent } = openFakeWs();
			await handleNarratorWS.message(ws, {
				type: "subscribe",
				kind: "list",
				narratorIds: ["narrator-unread-stale-counts"],
			});

			const item = (sent[0]?.items as Record<string, unknown>[])[0];
			expect(item).toMatchObject({
				narratorId: "narrator-unread-stale-counts",
				status: "idle",
				substatus: ["unread"],
				backgroundWorkActive: true,
			});
			// Stale badge numbers are omitted so the live count frame wins.
			expect(item).not.toHaveProperty("activeBackgroundWorkCount");
		} finally {
			versionSpy.mockRestore();
			countSpy.mockRestore();
		}
	});
});

describe("narrator WebSocket activity subscription", () => {
	it.each([
		{ name: "slash Bash", skipUserMessage: false, reuseStart: false, throws: false },
		{ name: "pre-prompt Bash", skipUserMessage: true, reuseStart: false, throws: false },
		{
			name: "existing execution timestamp",
			skipUserMessage: true,
			reuseStart: true,
			throws: false,
		},
		{ name: "throwing Bash", skipUserMessage: true, reuseStart: false, throws: true },
	])("publishes started → executing → completed for $name", async (scenario) => {
		await seedNarrators();
		const { handleBashCommand } = await import("../services/narrator-service");
		const { narratorStore } = await import("../services/narrator-store");
		const { bashTool } = await import("../lib/agent/tools/bash");
		const { ws, sent } = openFakeWs();
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "activity",
			narratorIds: ["narrator-idle"],
		});
		sent.length = 0;
		const existingStartedAt = new Date(Date.now() - 2000).toISOString();
		let executionBoundary = 0;
		const callManualTool = narratorStore.callManualTool;
		const persist = spyOn(narratorStore, "callManualTool").mockImplementation(async (...args) => {
			const message = await callManualTool(...args);
			if (scenario.reuseStart) {
				await db
					.update(narratorToolCalls)
					.set({ executionStartedAt: existingStartedAt })
					.where(eq(narratorToolCalls.id, args[1].toolCallId));
			}
			executionBoundary = Date.now();
			return message;
		});
		const execute = spyOn(bashTool, "execute").mockImplementation(async (_input, context) => {
			expect(sent.map((event) => event.type)).toEqual(["tool_started", "tool_executing"]);
			const executing = sent[1];
			expect(executing).toMatchObject({
				narratorId: "narrator-idle",
				toolUseId: context.currentToolUseId,
			});
			const row = await db.query.narratorToolCalls.findFirst({
				where: eq(narratorToolCalls.toolUseId, context.currentToolUseId as string),
			});
			expect(row?.status).toBe("running");
			expect(row?.executionStartedAt).toBe(
				new Date(executing.executionStartedAt as number).toISOString(),
			);
			if (scenario.reuseStart) {
				expect(row?.executionStartedAt).toBe(existingStartedAt);
			} else {
				expect(executing.executionStartedAt as number).toBeGreaterThanOrEqual(executionBoundary);
				expect(executing.executionStartedAt as number).toBeLessThanOrEqual(Date.now());
			}
			if (scenario.throws) throw new Error("direct Bash failed");
			return { output: "done" };
		});
		try {
			const result = await handleBashCommand(
				"narrator-idle",
				"bun test",
				"/bash bun test",
				undefined,
				{
					skipUserMessage: scenario.skipUserMessage,
				},
			);
			expect(execute).toHaveBeenCalledTimes(1);
			expect(result.isError).toBe(scenario.throws);
			expect(result.output).toBe(scenario.throws ? "Tool error: direct Bash failed" : "done");
			expect(sent.map((event) => event.type)).toEqual([
				"tool_started",
				"tool_executing",
				"tool_completed",
			]);
			const [started, executing, completed] = sent;
			expect(executing.toolUseId).toBe(started.toolUseId);
			expect(completed).toMatchObject({
				narratorId: started.narratorId,
				toolUseId: started.toolUseId,
				toolCallId: started.toolCallId,
				status: scenario.throws ? "fail" : "success",
			});
			const settled = await db.query.narratorToolCalls.findFirst({
				where: eq(narratorToolCalls.id, started.toolCallId as string),
			});
			expect(settled?.executionStartedAt).toBe(
				new Date(executing.executionStartedAt as number).toISOString(),
			);
			expect(settled?.status).toBe(scenario.throws ? "fail" : "success");
			expect(settled?.durationMs).toBe(completed.durationMs as number);
			expect(settled?.durationMs).toBe(
				Date.parse(settled?.completedAt as string) - (executing.executionStartedAt as number),
			);
		} finally {
			execute.mockRestore();
			persist.mockRestore();
		}
	});

	it("reads the activity snapshot in a database worker, newest four calls per narrator", async () => {
		await seedNarrators();
		const at = (second: number) => `2026-07-19T00:00:${String(second).padStart(2, "0")}.000Z`;
		db.insert(narratorMessages)
			.values({
				id: "activity-message",
				narratorId: "narrator-idle",
				role: "assistant",
				contentJson: [{ type: "text", text: "tools" }],
				contentText: "tools",
				createdAt: at(1),
			})
			.run();
		db.insert(narratorMessageRefs)
			.values({
				id: "activity-ref",
				narratorId: "narrator-idle",
				messageId: "activity-message",
				seq: 1,
			})
			.run();
		db.insert(narratorToolCalls)
			.values(
				[1, 2, 3, 4, 5].map((n) => ({
					id: `activity-call-${n}`,
					narratorId: "narrator-idle",
					messageId: "activity-message",
					toolUseId: `activity-use-${n}`,
					toolName: "Read",
					status: "success" as const,
					createdAt: at(n + 1),
				})),
			)
			.run();
		const query = spyOn(sqlite, "query");
		const prepare = spyOn(sqlite, "prepare");
		const { ws, sent } = openFakeWs();
		let mainThreadSql: string[] = [];
		try {
			await handleNarratorWS.message(ws, {
				type: "subscribe",
				kind: "activity",
				narratorIds: ["narrator-idle"],
				requestId: "activity-worker",
			});
			mainThreadSql = [...query.mock.calls, ...prepare.mock.calls].map(([sql]) => String(sql));
		} finally {
			query.mockRestore();
			prepare.mockRestore();
		}
		const snapshot = sent.find((event) => event.type === "activity_snapshot") as
			{ toolCalls: Array<{ toolUseId: string }> } | undefined;
		expect(snapshot?.toolCalls.map((call) => call.toolUseId)).toEqual([
			"activity-use-2",
			"activity-use-3",
			"activity-use-4",
			"activity-use-5",
		]);
		// One query per subscribed narrator on the main connection held the event loop for
		// seconds when a client subscribed to a hundred narrators at once.
		expect(mainThreadSql.filter((sql) => /narrator_tool_calls/.test(sql))).toEqual([]);
	});

	it("sends a snapshot and only the activity projection of the stream", async () => {
		await seedNarrators();
		const { ws, sent } = openFakeWs();

		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "activity",
			narratorIds: ["narrator-idle"],
			requestId: "activity-1",
		});
		expect(sent).toContainEqual({
			type: "activity_snapshot",
			narratorId: "narrator-idle",
			toolCalls: [],
			subscriptionRequestId: "activity-1",
		});

		sent.length = 0;
		broadcastToNarrator("narrator-idle", {
			type: "text",
			narratorId: "narrator-idle",
			text: "streamed prose",
		} as never);
		broadcastToNarrator("narrator-idle", {
			type: "tool_started",
			narratorId: "narrator-idle",
			toolCallId: "call-1",
			toolUseId: "use-1",
			toolName: "Bash",
			input: { command: "bun test", content: "x".repeat(10_000) },
		});
		broadcastToNarrator("narrator-idle", {
			type: "tool_started",
			narratorId: "narrator-idle",
			toolCallId: "call-child",
			toolUseId: "use-child",
			toolName: "Read",
			parentToolUseId: "use-agent",
		});
		broadcastToNarrator("narrator-idle", {
			type: "tool_executing",
			narratorId: "narrator-idle",
			toolUseId: "use-1",
			executionStartedAt: 1_800_000_000_000,
		});
		broadcastToNarrator("narrator-idle", {
			type: "tool_executing",
			narratorId: "narrator-idle",
			toolUseId: "use-child",
			executionStartedAt: 1_800_000_000_001,
			parentToolUseId: "use-agent",
		});
		broadcastToNarrator("narrator-idle", {
			type: "tool_completed",
			narratorId: "narrator-idle",
			toolCallId: "call-1",
			toolUseId: "use-1",
			toolName: "Bash",
			status: "success",
			output: "y".repeat(10_000),
		});
		expect(sent).toEqual([
			{
				type: "tool_started",
				narratorId: "narrator-idle",
				toolCallId: "call-1",
				toolUseId: "use-1",
				toolName: "Bash",
				inputSummary: { command: "bun test" },
			},
			{
				type: "tool_executing",
				narratorId: "narrator-idle",
				toolUseId: "use-1",
				executionStartedAt: 1_800_000_000_000,
			},
			{
				type: "tool_completed",
				narratorId: "narrator-idle",
				toolCallId: "call-1",
				toolUseId: "use-1",
				toolName: "Bash",
				status: "success",
			},
		]);

		// Any fuller subscription upgrades the narrator back to the complete stream...
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "list",
			narratorIds: ["narrator-idle"],
		});
		sent.length = 0;
		broadcastToNarrator("narrator-idle", {
			type: "text",
			narratorId: "narrator-idle",
			text: "streamed prose",
		} as never);
		expect(sent.map((message) => message.type)).toEqual(["text"]);

		// ...and a later plain activity frame only re-sends the snapshot.
		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "activity",
			narratorIds: ["narrator-idle"],
		});
		expect(ws.data.activityOnlyNarrators?.has("narrator-idle")).toBe(false);
		expect(sent.at(-1)).toMatchObject({ type: "activity_snapshot", narratorId: "narrator-idle" });

		await handleNarratorWS.message(ws, {
			type: "subscribe",
			kind: "activity",
			narratorIds: ["narrator-idle"],
			downgrade: true,
		});
		expect(ws.data.activityOnlyNarrators?.has("narrator-idle")).toBe(true);
	});
});

describe("initial runtime settings revision handshake", () => {
	it("sends only a bounded revision hint before any narrator subscription", () => {
		const { initialFrames, sent, ws } = openFakeWs({ userId: "handshake-user" });
		expect(initialFrames).toEqual([
			{ type: "settings_runtime_changed", revision: expect.any(Number), initial: true },
		]);
		expect(JSON.stringify(initialFrames).length).toBeLessThan(192);
		expect(ws.data.subscribedNarrators.size).toBe(0);
		expect(sent).toEqual([]);
	});

	it("does not reveal host revision state to an unidentified connection", () => {
		const anonymous = createFakeWs();
		delete anonymous.ws.data.userId;
		handleNarratorWS.open(anonymous.ws);
		openedConnections.push(anonymous.ws);
		expect(anonymous.sent).toEqual([]);
	});
});
