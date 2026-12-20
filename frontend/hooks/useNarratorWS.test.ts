import { describe, expect, test } from "bun:test";
import type { CatchUpCursor } from "@shared/narrator-catch-up";
import { createStreamingEditOrigin } from "@shared/streaming-edit-origin";
import { parseHTML } from "linkedom";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { narratorWSManager } from "../lib/narrator-ws-manager";
import {
	coerceCompactProgressEvent,
	coercePermissionRoutingFields,
	normalizeSubagentActivityCatchUp,
	useNarratorWS,
} from "./useNarratorWS";

describe("coerceCompactProgressEvent", () => {
	test("normalizes live compact progress", () => {
		expect(
			coerceCompactProgressEvent({
				messageId: "compact-1",
				phase: "thinking",
				thinkingChars: 88.7,
				outputChars: 123.9,
				isSegment: true,
				mode: "background",
			}),
		).toEqual({
			messageId: "compact-1",
			phase: "thinking",
			thinkingChars: 88,
			outputChars: 123,
			isSegment: true,
			mode: "background",
			retryCount: 0,
		});
	});

	test("falls back to the output phase for a payload from an older server", () => {
		// Pre-two-phase servers send only outputChars; that must keep behaving exactly
		// as it did before (single-phase output counting).
		expect(
			coerceCompactProgressEvent({ messageId: "compact-1", outputChars: 42, mode: "blocking" }),
		).toEqual({
			messageId: "compact-1",
			phase: "output",
			thinkingChars: 0,
			outputChars: 42,
			isSegment: false,
			mode: "blocking",
			retryCount: 0,
		});
	});

	test("parses the retry state of an in-flight summary retry", () => {
		expect(
			coerceCompactProgressEvent({
				messageId: "compact-1",
				outputChars: 0,
				retryCount: 2.9,
				retryError: "provider overloaded",
			}),
		).toEqual({
			messageId: "compact-1",
			phase: "output",
			thinkingChars: 0,
			outputChars: 0,
			isSegment: false,
			mode: "blocking",
			retryCount: 2,
			retryError: "provider overloaded",
		});
	});

	test("drops a blank retry error and a malformed retry count", () => {
		expect(
			coerceCompactProgressEvent({
				messageId: "compact-1",
				outputChars: 0,
				retryCount: "3",
				retryError: "",
			}),
		).toEqual({
			messageId: "compact-1",
			phase: "output",
			thinkingChars: 0,
			outputChars: 0,
			isSegment: false,
			mode: "blocking",
			retryCount: 0,
		});
	});

	test("rejects malformed compact progress", () => {
		expect(coerceCompactProgressEvent({ messageId: "compact-1", outputChars: "12" })).toBeNull();
		expect(coerceCompactProgressEvent({ messageId: "", outputChars: 12 })).toBeNull();
	});
});

describe("coercePermissionRoutingFields", () => {
	test("keeps subagent permission ownership fields from reflection events", () => {
		expect(
			coercePermissionRoutingFields({
				parentToolUseId: "parent-tool",
				subagentNarratorId: "subagent-1",
				ownerNarratorId: "subagent-1",
			}),
		).toEqual({
			parentToolUseId: "parent-tool",
			subagentNarratorId: "subagent-1",
			ownerNarratorId: "subagent-1",
		});
	});
});

describe("useNarratorWS window recovery", () => {
	test("keeps the current scope, forwards streaming and translation, and never acknowledges legacy history", async () => {
		const { window } = parseHTML("<!doctype html><html><body></body></html>");
		const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
		const originals = new Map(
			Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
		);
		for (const [key, value] of Object.entries(globals)) {
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
		}
		const id = "window-recovery";
		const manager = narratorWSManager as unknown as {
			ws: { readyState: number; send(payload: string): void } | null;
			catchUpCursors: Map<string, CatchUpCursor>;
			_dispatchImmediate(data: Record<string, unknown>): void;
		};
		const previous = manager.ws;
		const requests: string[] = [];
		const sent: Record<string, unknown>[] = [];
		const events: string[] = [];
		manager.ws = {
			readyState: 1,
			send(raw) {
				const frame = JSON.parse(raw);
				sent.push(frame);
				if (frame.type === "subscribe") requests.push(frame.requestId);
			},
		};
		const receive = (type: string, frame?: Record<string, unknown>) =>
			manager._dispatchImmediate({ narratorId: id, type, ...frame });
		let checkDuringRender = false;
		function Harness({ scope, label }: { scope: string; label: string }) {
			useNarratorWS(
				id,
				{
					onHistoryRecovery: (phase) => events.push(`${label}:${phase}:${requests.length}`),
					onStreamingSnapshot: (snapshot) => events.push(`${label}:${snapshot.model}`),
					onSubscribeDenied: () => events.push(`${label}:denied`),
					onMessage: () => events.push(`${label}:live`),
					onCatchUp: () => {
						events.push("legacy catch-up");
						return false;
					},
					onSyncOk: () => events.push("legacy sync"),
					onFullReload: () => events.push("legacy reload"),
				},
				undefined,
				{ callbackScope: scope },
			);
			useNarratorWS(id, {
				onReasoningTranslationPatch: (patch) => events.push(patch.part.translatedText),
				onStreamingSnapshot: () => events.push("auxiliary snapshot"),
			});
			if (checkDuringRender) {
				checkDuringRender = false;
				narratorWSManager.checkSync(id);
			}
			return null;
		}
		const root = createRoot(document.createElement("div"));
		const render = (scope: string, label: string) =>
			act(async () => root.render(createElement(Harness, { scope, label })));
		try {
			narratorWSManager.updateMessageVersion(id, 90);
			await render("first", "mount");
			expect(events).toEqual(["mount:begin:0"]);
			await render("first", "latest");
			expect(requests).toHaveLength(2);
			const [documentRequest, observerRequest] = requests;
			receive("streaming_snapshot", { subscriptionRequestId: observerRequest, incomplete: true });
			expect(events).toEqual(["mount:begin:0"]);
			receive("streaming_snapshot", { subscriptionRequestId: observerRequest });
			receive("catch_up", { subscriptionRequestId: documentRequest, messageVersion: 200 });
			receive("sync_ok", { subscriptionRequestId: documentRequest, version: 200 });
			receive("full_reload");
			narratorWSManager.checkSync(id);
			expect(narratorWSManager.getMessageVersion(id)).toBe(90);
			receive("streaming_snapshot", { subscriptionRequestId: documentRequest, model: "model" });
			receive("reasoning_translation_patch", {
				ownerNarratorId: id,
				messageId: "m",
				blockId: "b",
				elementId: "e",
				blockRevision: 1,
				stateRevision: 2,
				translationGeneration: "g",
				part: { id: "p", generation: "g", start: 0, end: 1, sourceText: "A", translatedText: "甲" },
			});
			receive("message", { message: { id: "streamed" } });
			receive("user_message", { message: { id: "optimistic" } });
			expect(manager.catchUpCursors.has(id)).toBeFalse();
			receive("full_reload");
			receive("full_reload");
			expect(events).toEqual([
				"mount:begin:0",
				"auxiliary snapshot",
				"latest:ready:2",
				"latest:model",
				"甲",
				"latest:live",
				"latest:ready:2",
				"latest:ready:2",
			]);
			events.length = 0;
			checkDuringRender = true;
			await render("second", "new");
			receive("streaming_snapshot", { subscriptionRequestId: documentRequest });
			receive("subscribe_denied", { subscriptionRequestId: requests[2] });
			receive("streaming_snapshot", { subscriptionRequestId: requests[2] });
			narratorWSManager.checkSync(id);
			expect(events).toEqual(["new:begin:2", "new:denied"]);
			expect(requests).toHaveLength(3);
			for (const frame of sent) {
				expect(frame.type).not.toBe("sync_check");
				expect(frame).not.toHaveProperty("version");
				expect(frame).not.toHaveProperty("catchUpCursor");
			}
		} finally {
			await act(async () => root.unmount());
			manager.ws = previous;
			narratorWSManager.clearCatchUpState(id);
			for (const [key, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else delete (globalThis as Record<string, unknown>)[key];
			}
		}
	});
});

describe("useNarratorWS initial catch-up cursor ownership", () => {
	test("only a fully applied document batch can publish a coordinate; a failed batch requests one reload", async () => {
		const { window } = parseHTML("<!doctype html><html><body></body></html>");
		const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
		const originals = new Map(
			Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
		);
		for (const [key, value] of Object.entries(globals)) {
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
		}
		const id = "document-reconnect";
		const cursors = (narratorWSManager as unknown as { catchUpCursors: Map<string, CatchUpCursor> })
			.catchUpCursors;
		const applied: string[][] = [];
		let reloads = 0;
		let observed = 0;
		function Harness({ tail }: { tail?: string }) {
			useNarratorWS(
				tail ? id : undefined,
				{
					onCatchUp: (_, rows) => {
						applied.push(rows.map((row) => row.id));
						return rows.some((row) => row.id === "declined") ? "reload" : false;
					},
					onFullReload: () => {
						reloads++;
					},
				},
				tail ? { cursor: { parentLastMessageId: tail }, messageVersion: 3 } : undefined,
			);
			// Mounted AFTER the document. Its callback must still run, but it may not
			// commit the same handle's rejected coordinate or confirm a later sync_ok.
			useNarratorWS(id, {
				onCatchUp: () => {
					observed++;
					return undefined;
				},
			});
			return null;
		}
		const root = createRoot(document.createElement("div"));
		const render = (tail?: string) =>
			act(async () => root.render(createElement(Harness, { tail })));
		const send = (frame: Record<string, unknown>) =>
			narratorWSManager.dispatchLocalFrame({ narratorId: id, ...frame });
		const batch = {
			type: "catch_up",
			orphanChildren: [],
			subagentActivities: [],
			messageVersion: 4,
			cursor: {
				parentLastMessageId: "m4",
				childAnchors: [{ parentToolUseId: "child", lastMessageId: "child-reply" }],
			},
			topLevel: [
				{ id: "m4", narratorId: "fork-origin", seq: 4, blocks: [] },
				{ id: "reply", parentMessageId: "m4", blocks: [] },
			],
		};
		try {
			await render("m3");
			send(batch);
			expect(observed).toBe(1);
			expect(applied).toEqual([["m4", "reply"]]);
			expect(cursors.get(id)).toEqual(batch.cursor);
			send({ type: "sync_ok", version: 5 });
			expect(narratorWSManager.getMessageVersion(id)).toBe(5);
			expect(cursors.get(id)).toEqual(batch.cursor);
			send(batch); // A late, older frame cannot reapply an old projection.
			expect(applied).toHaveLength(1);
			send({
				...batch,
				messageVersion: 6,
				cursor: { parentLastMessageId: "declined" },
				topLevel: [
					{ id: "partial", seq: 5, blocks: [] },
					{ id: "declined", seq: 6, blocks: [] },
				],
			});
			expect(applied).toHaveLength(2);
			await render("partial");
			send({ ...batch, messageVersion: 7 });
			send({ type: "sync_ok", version: 8 });
			send({ type: "full_reload" });
			expect(reloads).toBe(1);
			expect(applied).toHaveLength(2);
			expect(cursors.has(id)).toBe(false);
			expect(narratorWSManager.getMessageVersion(id)).toBeUndefined();
			expect(narratorWSManager.isMessageReconcilePending(id)).toBe(false);
			for (const malformed of [
				{ ...batch, cursor: undefined },
				{ ...batch, cursor: { parentLastMessageId: "reply" } },
				{ ...batch, messageVersion: undefined },
				{ ...batch, topLevel: [{ id: "m4", blocks: [] }] },
				{ type: "sync_ok", version: -1 },
			]) {
				await render(); // REST loading tears down the document handle, not the observer.
				await render("m3");
				const before = reloads;
				send(malformed);
				expect(reloads).toBe(before + 1);
				expect(applied).toHaveLength(2);
				expect(cursors.has(id)).toBe(false);
				expect(narratorWSManager.getMessageVersion(id)).toBeUndefined();
			}
			await render();
			await render("m3");
			send(batch);
			expect(narratorWSManager.getMessageVersion(id)).toBe(4);
			expect(cursors.get(id)).toEqual(batch.cursor);
		} finally {
			await act(async () => root.unmount());
			narratorWSManager.clearCatchUpState(id);
			for (const [key, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else delete (globalThis as Record<string, unknown>)[key];
			}
		}
	});

	test("does not reuse another narrator's cursor and does not resubscribe for a late seed", async () => {
		const domKeys = [
			"window",
			"document",
			"navigator",
			"HTMLElement",
			"Element",
			"Node",
			"IS_REACT_ACT_ENVIRONMENT",
		] as const;
		const previousGlobals = new Map(
			domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
		);
		const { window } = parseHTML("<!doctype html><html><body></body></html>");
		const globals: Record<(typeof domKeys)[number], unknown> = {
			window,
			document: window.document,
			navigator: window.navigator,
			HTMLElement: window.HTMLElement,
			Element: window.Element,
			Node: window.Node,
			IS_REACT_ACT_ENVIRONMENT: false,
		};
		for (const key of domKeys) {
			Object.defineProperty(globalThis, key, {
				configurable: true,
				writable: true,
				value: globals[key],
			});
		}

		const subscribeCalls: Array<{
			narratorId: string;
			cursor: CatchUpCursor | undefined;
			messageVersion: number | undefined;
		}> = [];
		const seedCalls: Array<{ narratorId: string; cursor: CatchUpCursor | undefined }> = [];
		const originals = {
			subscribe: narratorWSManager.subscribe,
			unsubscribe: narratorWSManager.unsubscribe,
			joinPresence: narratorWSManager.joinPresence,
			leavePresence: narratorWSManager.leavePresence,
			addListener: narratorWSManager.addListener,
			removeListener: narratorWSManager.removeListener,
			onConnectionChange: narratorWSManager.onConnectionChange,
			seedCatchUpCursor: narratorWSManager.seedCatchUpCursor,
		};
		let nextHandleId = 1;
		narratorWSManager.subscribe = ((narratorIds, options) => {
			subscribeCalls.push({
				narratorId: narratorIds[0],
				cursor: options?.initialMessageSnapshot?.cursor,
				messageVersion: options?.initialMessageSnapshot?.messageVersion,
			});
			return {
				_id: nextHandleId++,
				_narratorIds: [...narratorIds],
				_kind: options?.kind ?? "list",
			};
		}) as typeof narratorWSManager.subscribe;
		narratorWSManager.unsubscribe = (() => {}) as typeof narratorWSManager.unsubscribe;
		narratorWSManager.joinPresence = (() => {}) as typeof narratorWSManager.joinPresence;
		narratorWSManager.leavePresence = (() => {}) as typeof narratorWSManager.leavePresence;
		const sourceListeners: Array<(data: Record<string, unknown>) => void> = [];
		const sourceUpdates: unknown[] = [];
		const countUpdates: unknown[] = [];
		const warnings: unknown[] = [];
		const subagentWarnings: unknown[] = [];
		const errors: unknown[] = [];
		const statusUpdates: unknown[] = [];
		const paymentUpdates: unknown[] = [];
		const dangerDecisions: string[] = [];
		const substatusUpdates: unknown[] = [];
		narratorWSManager.addListener = ((_opts, listener) => {
			sourceListeners.push(listener);
			return { _id: nextHandleId++ };
		}) as typeof narratorWSManager.addListener;
		narratorWSManager.removeListener = (() => {}) as typeof narratorWSManager.removeListener;
		narratorWSManager.onConnectionChange = (() =>
			() => {}) as typeof narratorWSManager.onConnectionChange;
		narratorWSManager.seedCatchUpCursor = ((narratorId, cursor) => {
			seedCalls.push({ narratorId, cursor });
			return true;
		}) as typeof narratorWSManager.seedCatchUpCursor;

		let props: { narratorId: string; cursor?: CatchUpCursor; messageVersion?: number } = {
			narratorId: "n1",
			cursor: { parentLastMessageId: "n1-tail" },
			messageVersion: 4,
		};
		function Harness(): ReactNode {
			useNarratorWS(
				props.narratorId,
				{
					onDangerReflectionResolved: ({ decision }) => dangerDecisions.push(decision),
					onNarratorWarning: (info) => warnings.push(info),
					onPaymentRequired: (info) => paymentUpdates.push(info),
					onSubagentWarning: (id, info) => subagentWarnings.push({ id, ...info }),
					onNarratorError: (...args) => errors.push(args),
					onStatusChange: (...args) => statusUpdates.push(args),
					onSubstatusChange: (substatus) => substatusUpdates.push(substatus),
					onToolUseChunk: (...args) => sourceUpdates.push(args[10]),
					onToolStarted: (...args) => sourceUpdates.push(args[8]),
					onToolOutput: (_id, output) => countUpdates.push(output),
					onStreamingSnapshot: (snapshot) => {
						sourceUpdates.push(snapshot.toolChunks[0]?.inputDocument);
					},
				},
				props.cursor || props.messageVersion != null
					? { cursor: props.cursor, messageVersion: props.messageVersion }
					: undefined,
				{ kind: "messages" },
			);
			return null;
		}
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		const settle = async () => {
			for (let turn = 0; turn < 3; turn++) {
				await Promise.resolve();
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
		};

		try {
			root.render(createElement(Harness));
			await settle();
			for (const listener of sourceListeners) {
				const frame = {
					type: "danger_reflection_resolved",
					narratorId: "n1",
					toolUseId: "tool-1",
					requestId: "req-1",
					decision: "deny",
				};
				listener({ ...frame, failed: true });
				listener(frame);
				listener({ ...frame, failed: "false" });
				listener({ ...frame, decision: "aborted" });
				listener({ ...frame, decision: "allow" });
			}
			expect(dangerDecisions).toEqual(["failed", "deny", "deny", "aborted", "allow"]);
			const paymentContext = `npc1.${(Date.now() + 900000).toString(36)}.${"n".repeat(22)}.${"m".repeat(43)}`;
			for (const listener of sourceListeners) {
				listener({
					type: "payment_required",
					narratorId: "n1",
					providerId: "source-B",
					paymentContext,
					credentialId: "private-CID",
					providerIdentity: "private-identity",
					resumeAction: "retry",
				});
				listener({
					type: "payment_required",
					narratorId: "n1",
					providerId: "source-B",
					paymentContext: '["private-CID","private-identity"]',
					resumeAction: "retry",
				});
				listener({
					type: "payment_required",
					narratorId: "n1",
					isSubagent: true,
					paymentContext,
					resumeAction: "retry",
				});
			}
			expect(paymentUpdates).toHaveLength(2);
			expect(paymentUpdates[0]).toMatchObject({ providerId: "source-B", paymentContext });
			expect(paymentUpdates[1]).not.toHaveProperty("paymentContext");
			expect(JSON.stringify(paymentUpdates)).not.toContain("private-CID");
			expect(JSON.stringify(paymentUpdates)).not.toContain("private-identity");
			const statusPatch = {
				status: "idle",
				statusEpoch: "server-process",
				statusRevision: 1,
				messageCount: 17,
				substatus: [],
				turnStartedAt: null,
				updatedAt: "2026-11-24T01:00:00.000Z",
				errorMessage: null,
				errorRetryable: null,
				archivedWithNarratorId: null,
			};
			const substatusPatch = {
				...statusPatch,
				status: "waiting",
				substatus: ["reflecting"],
				statusRevision: 2,
			};
			for (const listener of sourceListeners) {
				listener({ type: "status_change", narratorId: "n1", ...statusPatch });
				listener({ type: "status_change", narratorId: "n1", status: "working" });
				listener({ type: "substatus_change", narratorId: "n1", ...substatusPatch });
				listener({ type: "substatus_change", narratorId: "n1", substatus: ["reasoning"] });
			}
			expect(statusUpdates).toEqual([
				["idle", undefined, [], statusPatch],
				["working", undefined, undefined, { status: "working" }],
				["waiting", undefined, ["reflecting"], substatusPatch],
			]);
			expect(substatusUpdates).toEqual([["reasoning"]]);
			const inputDocument = {
				ref: {
					id: "source",
					epoch: "epoch",
					revision: 2,
					length: 7,
					complete: true,
					originKnown: true,
				},
				offset: 3,
			};
			for (const frame of [
				{
					type: "tool_use_chunk",
					narratorId: "n1",
					toolUseId: "tool",
					toolName: "Write",
					inputCharsTotal: 100,
					streamingField: { name: "content", delta: "tail", offset: 3, complete: true },
					inputDocument,
				},
				{
					type: "tool_started",
					narratorId: "n1",
					toolUseId: "tool",
					toolName: "Write",
					inputDocument,
				},
				{
					type: "streaming_snapshot",
					narratorId: "n1",
					toolChunks: [
						{ toolUseId: "tool", toolName: "Write", inputCharsTotal: 100, inputDocument },
					],
				},
			])
				for (const listener of sourceListeners) listener(frame);
			expect(sourceUpdates).toEqual([inputDocument, inputDocument, inputDocument]);
			const count = {
				childNarratorId: "child",
				logicalRunId: "run",
				toolUseId: "agent",
				toolCallId: "pk",
				attempt: 0,
				count: 12,
				active: true,
			};
			for (const frame of [
				{
					type: "tool_output",
					narratorId: "n1",
					toolUseId: "agent",
					output: "12",
					subagentOutputCount: count,
				},
				{
					type: "tool_output",
					narratorId: "n1",
					toolUseId: "agent",
					output: "12",
					subagentOutputCount: { ...count, count: -1 },
				},
				{
					type: "tool_output",
					narratorId: "n1",
					toolUseId: "wrong-agent",
					output: "12",
					subagentOutputCount: count,
				},
				{ type: "tool_output", narratorId: "n1", toolUseId: "shell", output: "12" },
				{
					type: "streaming_snapshot",
					narratorId: "n1",
					subagentOutputCounts: [count, { ...count, attempt: -1 }],
				},
				{ type: "streaming_snapshot", narratorId: "n1", subagentOutputCounts: [] },
			])
				for (const listener of sourceListeners) listener(frame);
			expect(countUpdates).toEqual(["12"]);
			for (const frame of [
				{
					type: "warning",
					narratorId: "n1",
					message: "voice.mp3：当前模型不支持读取该模态数据，回退到一般文件",
					warningCode: "native_media_fallback",
				},
				{
					type: "warning",
					narratorId: "n1",
					message: "provider busy",
					retryCount: 1,
					maxRetries: 3,
					delayMs: 2000,
					diagnostics: { kind: "provider_error" },
				},
				{
					type: "warning",
					narratorId: "n1",
					message: "unknown warning",
					warningCode: "future_warning",
				},
				{
					type: "subagent_warning",
					narratorId: "n1",
					subagentNarratorId: "child",
					message: "clip.mp4 downgraded",
					warningCode: "native_media_fallback",
				},
			]) {
				for (const listener of sourceListeners) listener(frame);
			}
			expect(warnings).toEqual([
				expect.objectContaining({
					warningCode: "native_media_fallback",
					message: "voice.mp3：当前模型不支持读取该模态数据，回退到一般文件",
				}),
				expect.objectContaining({
					warningCode: undefined,
					message: "provider busy",
					retryCount: 1,
					maxRetries: 3,
					delayMs: 2000,
					diagnostics: { kind: "provider_error" },
				}),
				expect.objectContaining({ warningCode: undefined, message: "unknown warning" }),
			]);
			expect(subagentWarnings).toEqual([
				expect.objectContaining({
					id: "child",
					warningCode: "native_media_fallback",
					message: "clip.mp4 downgraded",
				}),
			]);
			expect(errors).toEqual([]);
			props = { narratorId: "n2" };
			root.render(createElement(Harness));
			await settle();
			props = {
				narratorId: "n2",
				cursor: { parentLastMessageId: "n2-tail" },
				messageVersion: 7,
			};
			root.render(createElement(Harness));
			await settle();

			expect(subscribeCalls).toEqual([
				{
					narratorId: "n1",
					cursor: { parentLastMessageId: "n1-tail" },
					messageVersion: 4,
				},
				{ narratorId: "n2", cursor: undefined, messageVersion: undefined },
			]);
			expect(seedCalls).toEqual([
				{ narratorId: "n1", cursor: { parentLastMessageId: "n1-tail" } },
				{ narratorId: "n2", cursor: { parentLastMessageId: "n2-tail" } },
			]);
		} finally {
			root.unmount();
			await settle();
			container.remove();
			Object.assign(narratorWSManager, originals);
			for (const key of [...domKeys].reverse()) {
				const descriptor = previousGlobals.get(key);
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else delete (globalThis as Record<string, unknown>)[key];
			}
		}
	});

	test("drops an old narrator frame during render before the previous effect cleanup", async () => {
		const domKeys = [
			"window",
			"document",
			"navigator",
			"HTMLElement",
			"Element",
			"Node",
			"IS_REACT_ACT_ENVIRONMENT",
		] as const;
		const previousGlobals = new Map(
			domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
		);
		const { window } = parseHTML("<!doctype html><html><body></body></html>");
		const globals: Record<(typeof domKeys)[number], unknown> = {
			window,
			document: window.document,
			navigator: window.navigator,
			HTMLElement: window.HTMLElement,
			Element: window.Element,
			Node: window.Node,
			IS_REACT_ACT_ENVIRONMENT: false,
		};
		for (const key of domKeys) {
			Object.defineProperty(globalThis, key, {
				configurable: true,
				writable: true,
				value: globals[key],
			});
		}

		type ListenerCallback = Parameters<typeof narratorWSManager.addListener>[1];
		const listeners = new Map<
			number,
			{ narratorId: string | undefined; callback: ListenerCallback }
		>();
		const originals = {
			subscribe: narratorWSManager.subscribe,
			unsubscribe: narratorWSManager.unsubscribe,
			joinPresence: narratorWSManager.joinPresence,
			leavePresence: narratorWSManager.leavePresence,
			addListener: narratorWSManager.addListener,
			removeListener: narratorWSManager.removeListener,
			onConnectionChange: narratorWSManager.onConnectionChange,
		};
		let nextHandleId = 1;
		narratorWSManager.subscribe = ((narratorIds, options) => ({
			_id: nextHandleId++,
			_narratorIds: [...narratorIds],
			_kind: options?.kind ?? "list",
		})) as typeof narratorWSManager.subscribe;
		narratorWSManager.unsubscribe = (() => {}) as typeof narratorWSManager.unsubscribe;
		narratorWSManager.joinPresence = (() => {}) as typeof narratorWSManager.joinPresence;
		narratorWSManager.leavePresence = (() => {}) as typeof narratorWSManager.leavePresence;
		narratorWSManager.addListener = ((options, callback) => {
			const id = nextHandleId++;
			listeners.set(id, {
				narratorId: Array.isArray(options.narratorIds) ? options.narratorIds[0] : undefined,
				callback,
			});
			return { _id: id };
		}) as typeof narratorWSManager.addListener;
		narratorWSManager.removeListener = ((handle) => {
			listeners.delete(handle._id);
		}) as typeof narratorWSManager.removeListener;
		narratorWSManager.onConnectionChange = (() =>
			() => {}) as typeof narratorWSManager.onConnectionChange;

		let narratorId = "n1";
		let dispatchOldFrameDuringRender = false;
		let oldListener: ListenerCallback | undefined;
		const oldWrites: string[] = [];
		const newWrites: string[] = [];
		const receipts: unknown[] = [];
		const editOrigins: unknown[] = [];
		const snapshotOrigins: unknown[] = [];
		const gitStatuses: unknown[] = [];
		function Harness(): ReactNode {
			useNarratorWS(narratorId, {
				onGitStatus: (status) => gitStatuses.push(status),
				onToolStarted: (_id, _name, _start, _end, _input, _parent, _meta, origin) =>
					editOrigins.push(origin),
				onStreamingSnapshot: (snapshot) =>
					snapshotOrigins.push(snapshot.toolChunks[0]?.streamingEditOrigin),
				onSendDeliveryResolved: (
					toolUseId,
					targets,
					parentToolUseId,
					toolCallBinding,
					targetCount,
				) => receipts.push({ toolUseId, targets, parentToolUseId, toolCallBinding, targetCount }),
				onTitleUpdated:
					narratorId === "n1" ? (title) => oldWrites.push(title) : (title) => newWrites.push(title),
			});
			if (dispatchOldFrameDuringRender && oldListener) {
				dispatchOldFrameDuringRender = false;
				oldListener({ type: "title_updated", narratorId: "n1", title: "stale-old-frame" });
			}
			return null;
		}
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		const settle = async () => {
			for (let turn = 0; turn < 3; turn++) {
				await Promise.resolve();
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
		};

		try {
			root.render(createElement(Harness));
			await settle();
			oldListener = [...listeners.values()].find((entry) => entry.narratorId === "n1")?.callback;
			expect(oldListener).toBeFunction();

			narratorId = "n2";
			dispatchOldFrameDuringRender = true;
			root.render(createElement(Harness));
			await settle();

			expect(oldWrites).toEqual([]);
			expect(newWrites).toEqual([]);
			const newListener = [...listeners.values()].find(
				(entry) => entry.narratorId === "n2",
			)?.callback;
			expect(newListener).toBeFunction();
			newListener?.({ type: "title_updated", narratorId: "n2", title: "fresh-new-frame" });
			expect(newWrites).toEqual(["fresh-new-frame"]);
			newListener?.({
				type: "git_status",
				narratorId: "n2",
				linesAdded: 7,
				linesRemoved: 2,
			});
			newListener?.({ type: "git_status", narratorId: "n2" });
			expect(gitStatuses).toEqual([
				{ linesAdded: 7, linesRemoved: 2 },
				{ linesAdded: undefined, linesRemoved: undefined },
			]);
			// Dedicated evidence crosses the raw WS dispatcher; input metadata is not a fallback.
			const editInput = { file_path: "a.ts", old_string: "h".repeat(20_000), new_string: "new" };
			const origin = createStreamingEditOrigin("edit", editInput, {
				startLine: 42,
				matchStatus: "matched",
			});
			if (!origin) throw new Error("missing fixture origin");
			newListener?.({
				type: "tool_started",
				narratorId: "n2",
				toolUseId: "edit",
				toolName: "Edit",
				input: editInput,
				streamingEditOrigin: origin,
			});
			newListener?.({
				type: "tool_started",
				narratorId: "n2",
				toolUseId: "edit",
				toolName: "Edit",
				input: {
					...editInput,
					_streamingMetadata: { startLine: 999 },
					streamingEditOrigin: origin,
				},
			});
			newListener?.({
				type: "tool_started",
				narratorId: "n2",
				toolUseId: "edit",
				toolName: "Edit",
				input: editInput,
				streamingEditOrigin: { ...origin, startLine: 0 },
			});
			newListener?.({
				type: "streaming_snapshot",
				narratorId: "n2",
				streamingBlocks: [],
				toolChunks: [
					{
						toolUseId: "edit",
						toolName: "Edit",
						inputCharsTotal: 20_000,
						started: true,
						input: editInput,
						streamingEditOrigin: origin,
					},
				],
			});
			expect(editOrigins).toEqual([origin, undefined, undefined]);
			expect(snapshotOrigins).toEqual([origin]);
			const targets = [
				{
					id: "child",
					deliveryMessageId: "reserved",
					title: "Worker",
					injectionConsumedAt: "2026-07-18T00:00:00.000Z",
				},
			];
			const targetCount = 3;
			const toolCallBinding = { toolCallId: "row", attempt: 2 };
			newListener?.({
				type: "send_delivery_resolved",
				narratorId: "n2",
				toolUseId: "send-tool",
				targets,
				toolCallBinding,
				targetCount,
			});
			expect(receipts).toEqual([
				{
					toolUseId: "send-tool",
					targets,
					parentToolUseId: undefined,
					toolCallBinding,
					targetCount,
				},
			]);
			oldListener?.({
				type: "send_delivery_resolved",
				narratorId: "n1",
				toolUseId: "stale-send",
				targets,
			});
			expect(receipts).toHaveLength(1);
		} finally {
			root.unmount();
			await settle();
			container.remove();
			Object.assign(narratorWSManager, originals);
			for (const key of [...domKeys].reverse()) {
				const descriptor = previousGlobals.get(key);
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else delete (globalThis as Record<string, unknown>)[key];
			}
		}
	});
});

describe("normalizeSubagentActivityCatchUp", () => {
	const changedFile = {
		filePath: "/repo/a.ts",
		linesAdded: 2,
		linesRemoved: 1,
		editCount: 1,
	};
	const fileChanges = {
		files: [changedFile],
		totalFiles: 1,
		totalUnmeasured: 0,
		bashTouchedCount: 2,
		countsTruncated: false,
	};
	function normalizeActivity(fields: Record<string, unknown>) {
		return normalizeSubagentActivityCatchUp([
			{ parentToolUseId: "parent-tool", activity: { latestToolCalls: [], ...fields } },
		])[0].activity;
	}

	test("preserves nonempty legacy file changes without inventing optional metadata", () => {
		expect(normalizeActivity({ fileChanges }).fileChanges).toEqual(fileChanges);
	});

	test("forwards an explicitly empty file-change aggregate", () => {
		const empty = { ...fileChanges, files: [], totalFiles: 0, bashTouchedCount: 0 };
		expect(normalizeActivity({ fileChanges: empty }).fileChanges).toEqual(empty);
	});

	test("omits absent file changes rather than synthesizing an empty aggregate", () => {
		for (const fields of [{}, { fileChanges: undefined }]) {
			expect(normalizeActivity(fields)).not.toHaveProperty("fileChanges");
		}
	});

	test("preserves file lists beyond the card preview up to the actual aggregate limit", () => {
		// queryChanges forwards all files up to MAX_AGGREGATED_FILES (2000), not
		// just CARD_FILE_LIST_MAX (5). A ten-file reconnect must keep all ten rows.
		for (const length of [5, 10, 2000]) {
			const projection = {
				...fileChanges,
				files: Array.from({ length }, (_, index) => ({
					...changedFile,
					filePath: `/repo/${index}.ts`,
				})),
				totalFiles: length,
				countsTruncated: length === 2000,
			};
			expect(normalizeActivity({ fileChanges: projection }).fileChanges).toEqual(projection);
		}
	});

	test("omits oversized aggregates without forwarding a silently truncated list", () => {
		const files = Array.from({ length: 2001 }, (_, index) => ({
			...changedFile,
			filePath: `/repo/${index}.ts`,
		}));
		expect(
			normalizeActivity({ fileChanges: { ...fileChanges, files, totalFiles: files.length } }),
		).not.toHaveProperty("fileChanges");
	});

	test("preserves optional attribution, nullable measurements and workspace metadata", () => {
		for (const attributionScope of ["exact_attempt", "mixed", "legacy_unscoped"] as const) {
			for (const outsideParentWorkspace of [true, false, null]) {
				const projection = {
					...fileChanges,
					files: [
						{
							...changedFile,
							linesAdded: null,
							linesRemoved: null,
							unmeasuredCount: 1,
							subagentNarratorId: "subagent-1",
							deviceId: "local",
							workspacePath: "/repo",
							outsideParentWorkspace,
						},
					],
					totalUnmeasured: 1,
					attributionScope,
					scope: {
						sourceToolUseId: "parent-tool",
						startedAt: "2026-09-01T00:00:00.000Z",
						completedAt: null,
					},
				};
				expect(normalizeActivity({ fileChanges: projection }).fileChanges).toEqual(projection);
			}
		}
		const nullable = {
			...fileChanges,
			files: [{ ...changedFile, subagentNarratorId: null, deviceId: null, workspacePath: null }],
			scope: { sourceToolUseId: null },
		};
		expect(normalizeActivity({ fileChanges: nullable }).fileChanges).toEqual(nullable);
	});

	test("rejects malformed aggregate shapes and counts without replacing previous data", () => {
		const malformed: unknown[] = [
			null,
			false,
			"changes",
			[],
			{},
			{ ...fileChanges, files: null },
			{ ...fileChanges, files: {} },
			{ ...fileChanges, countsTruncated: "false" },
			{ ...fileChanges, countsTruncated: undefined },
		];
		for (const key of ["totalFiles", "totalUnmeasured", "bashTouchedCount"]) {
			for (const invalid of [
				undefined,
				null,
				"1",
				-1,
				0.5,
				Number.MAX_SAFE_INTEGER + 1,
				Number.NaN,
				Infinity,
				-Infinity,
			]) {
				malformed.push({ ...fileChanges, [key]: invalid });
			}
		}
		for (const value of malformed) {
			const activity = normalizeActivity({ fileChanges: value });
			expect(activity).not.toHaveProperty("fileChanges");
			expect({ fileChanges, ...activity }.fileChanges).toEqual(fileChanges);
		}
	});

	test("rejects the entire file-change snapshot if any file row is malformed", () => {
		const malformed: unknown[] = [
			null,
			[],
			"file",
			{},
			{ ...changedFile, filePath: " " },
			{ ...changedFile, filePath: 42 },
			{ ...changedFile, filePath: undefined },
			{ ...changedFile, outsideParentWorkspace: "false" },
		];
		for (const key of ["linesAdded", "linesRemoved", "editCount", "unmeasuredCount"]) {
			for (const invalid of [
				"1",
				-1,
				0.5,
				Number.MAX_SAFE_INTEGER + 1,
				Number.NaN,
				Infinity,
				-Infinity,
			]) {
				malformed.push({ ...changedFile, [key]: invalid });
			}
		}
		for (const key of ["linesAdded", "linesRemoved", "editCount"]) {
			malformed.push({ ...changedFile, [key]: undefined });
		}
		malformed.push({ ...changedFile, editCount: null });
		malformed.push({ ...changedFile, unmeasuredCount: null });
		for (const key of ["subagentNarratorId", "deviceId", "workspacePath"]) {
			malformed.push({ ...changedFile, [key]: 42 });
		}
		for (const invalid of malformed) {
			// Neither a sole bad row nor a mixed valid/invalid list may be filtered.
			for (const files of [[invalid], [changedFile, invalid]]) {
				expect(
					normalizeActivity({ fileChanges: { ...fileChanges, files, totalFiles: files.length } }),
				).not.toHaveProperty("fileChanges");
			}
		}
	});

	test("rejects invalid optional scope metadata and strips unknown fields", () => {
		for (const metadata of [
			{ attributionScope: "unknown" },
			{ attributionScope: null },
			{ scope: null },
			{ scope: [] },
			{ scope: {} },
			{ scope: { sourceToolUseId: 42 } },
			{ scope: { sourceToolUseId: null, startedAt: 42 } },
			{ scope: { sourceToolUseId: null, completedAt: false } },
		]) {
			expect(
				normalizeActivity({ fileChanges: { ...fileChanges, ...metadata } }),
			).not.toHaveProperty("fileChanges");
		}
		expect(
			normalizeActivity({
				fileChanges: {
					...fileChanges,
					unknown: "ignored",
					files: [{ ...changedFile, unknown: "ignored" }],
					scope: { sourceToolUseId: null, unknown: "ignored" },
				},
			}).fileChanges,
		).toEqual({ ...fileChanges, scope: { sourceToolUseId: null } });
	});

	test("ignores retired takeover state on reconnect", () => {
		for (const takenOver of [true, undefined, null, false, "true", 1]) {
			expect(normalizeActivity({ takenOver })).not.toHaveProperty("takenOver");
		}
	});

	test("normalizes the canonical array contract", () => {
		const activity = {
			subagentNarratorId: "subagent-1",
			model: "model-1",
			reasoningEffort: "max",
			latestToolCalls: [
				{
					toolCallId: "row-1",
					toolUseId: "tool-1",
					toolName: "Read",
					status: "success",
					createdAt: "2026-07-18T00:00:00.000Z",
					completedAt: "2026-07-18T00:00:01.000Z",
					durationMs: 1000,
				},
			],
		};

		expect(
			normalizeSubagentActivityCatchUp([{ parentToolUseId: "parent-tool", activity }]),
		).toEqual([
			{
				parentToolUseId: "parent-tool",
				activity: {
					subagentNarratorId: "subagent-1",
					model: "model-1",
					reasoningEffort: "max",
					latestToolCalls: [
						{
							toolCallId: "row-1",
							toolUseId: "tool-1",
							toolName: "Read",
							status: "success",
							createdAt: "2026-07-18T00:00:00.000Z",
							timing: {
								completedAt: "2026-07-18T00:00:01.000Z",
								durationMs: 1000,
							},
						},
					],
				},
			},
		]);
	});

	test("rejects record payload (no longer supported)", () => {
		const activity = {
			subagentNarratorId: "subagent-1",
			model: "model-1",
			latestToolCalls: [],
		};
		expect(normalizeSubagentActivityCatchUp({ "parent-tool": activity })).toEqual([]);
	});

	test("does not accept id alias on tool call headers", () => {
		const result = normalizeSubagentActivityCatchUp([
			{
				parentToolUseId: "parent-tool",
				activity: {
					subagentNarratorId: null,
					model: null,
					latestToolCalls: [
						{ id: "alias-id", toolUseId: "tool-1", toolName: "Read", status: "success" },
					],
				},
			},
		]);
		expect(result[0].activity.latestToolCalls[0].toolCallId).toBeNull();
	});

	// Reconnect catch-up ships the same projected summary the REST fetch does. Dropping
	// it here used to re-blank every activity row the moment a reconnect snapshot
	// replaced the fetched activity.
	test("keeps the projected input summary on catch-up headers", () => {
		const result = normalizeSubagentActivityCatchUp([
			{
				parentToolUseId: "parent-tool",
				activity: {
					subagentNarratorId: "sub-1",
					model: null,
					latestToolCalls: [
						{
							toolCallId: "row-1",
							toolUseId: "tool-1",
							toolName: "Bash",
							status: "success",
							inputSummary: { description: "列出文件", command: "ls -la" },
						},
					],
				},
			},
		]);
		expect(result[0].activity.latestToolCalls[0].inputSummary).toEqual({
			description: "列出文件",
			command: "ls -la",
		});
	});

	test("re-applies the whitelist and cap to an untrusted summary", () => {
		const result = normalizeSubagentActivityCatchUp([
			{
				parentToolUseId: "parent-tool",
				activity: {
					subagentNarratorId: null,
					model: null,
					latestToolCalls: [
						{
							toolCallId: null,
							toolUseId: "tool-1",
							toolName: "Write",
							status: "running",
							// A frame that tried to smuggle the payload through the summary field.
							inputSummary: { file_path: "/repo/a.ts", content: "z".repeat(5_000) },
						},
					],
				},
			},
		]);
		expect(result[0].activity.latestToolCalls[0].inputSummary).toEqual({
			file_path: "/repo/a.ts",
		});
	});

	test("omits the key entirely when no whitelisted value survives", () => {
		const result = normalizeSubagentActivityCatchUp([
			{
				parentToolUseId: "parent-tool",
				activity: {
					subagentNarratorId: null,
					model: null,
					latestToolCalls: [
						{
							toolCallId: null,
							toolUseId: "tool-1",
							toolName: "Read",
							status: "running",
							inputSummary: { unknown_key: "ignored" },
						},
					],
				},
			},
		]);
		// Absent, not `{}`: the tree merge spreads an incoming header over the existing
		// one, so an empty object would overwrite a label already on screen.
		expect(result[0].activity.latestToolCalls[0]).not.toHaveProperty("inputSummary");
	});
});
