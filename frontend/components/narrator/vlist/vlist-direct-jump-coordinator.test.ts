/**
 * vlist-direct-jump-coordinator.test.ts — Verifies direct long-range window jumps
 * (`loadAround`), downward pagination (`loadNewer`), and detached-window invariants
 * on PretextLayoutCoordinator.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import type { PretextDocumentPageResult, TreeMessage } from "@frontend/lib/api/types";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { installCanvasStub } from "./measure/test-canvas-stub";
import { clearPretextDocumentCache, peekCachedPretextDocument } from "./pretext-document-cache";
import type { PretextDocumentFetchPage } from "./pretext-document-loader";
import {
	type PretextLayoutBuildOptions,
	PretextLayoutCoordinator,
} from "./pretext-layout-coordinator";

beforeAll(() => {
	installCanvasStub();
});

function makeMessage(seq: number): TreeMessage {
	return rowWithElements(
		{
			id: `dj-m-${seq}`,
			narratorId: "n-long",
			parentToolUseId: null,
			role: seq % 2 === 0 ? "user" : "assistant",
			contentText: `Message #${seq}`,
			toolCalls: [],
			createdAt: "2026-07-23T00:00:00.000Z",
			seq,
		},
		[{ type: "text", text: `Message #${seq}` }],
	) as TreeMessage;
}

const BUILD_OPTIONS: PretextLayoutBuildOptions = {
	contentWidth: 640,
	widthBucket: "640",
	lod: 3,
	isSubagent: false,
	keepEmptyReasoningLive: false,
};

function makeFakeHistoryFetch(totalMessages: number): {
	fetchPage: PretextDocumentFetchPage;
	requests: Array<Parameters<PretextDocumentFetchPage>[1]>;
} {
	const all = Array.from({ length: totalMessages }, (_, seq) => makeMessage(seq));
	const requests: Array<Parameters<PretextDocumentFetchPage>[1]> = [];
	const fetchPage: PretextDocumentFetchPage = async (
		_id,
		opts,
	): Promise<PretextDocumentPageResult> => {
		requests.push({ ...opts });
		const limit = opts.limit;
		if (opts.aroundSeq != null) {
			const beforeLimit = Math.min(20, Math.floor(limit / 4));
			const afterLimit = Math.max(1, limit - beforeLimit);
			const start = Math.max(0, opts.aroundSeq - beforeLimit);
			const end = Math.min(totalMessages, opts.aroundSeq + afterLimit);
			const slice = all.slice(start, end);
			return {
				messages: slice,
				minSeq: slice[0]?.seq ?? null,
				maxSeq: slice.at(-1)?.seq ?? null,
				hasPrev: start > 0,
				hasNext: end < totalMessages,
				messageVersion: 42,
			};
		}
		if (opts.afterSeq != null) {
			const start = Math.max(0, opts.afterSeq + 1);
			const end = Math.min(totalMessages, start + limit);
			const slice = all.slice(start, end);
			return {
				messages: slice,
				minSeq: slice[0]?.seq ?? null,
				maxSeq: slice.at(-1)?.seq ?? null,
				hasPrev: start > 0,
				hasNext: end < totalMessages,
				messageVersion: 42,
			};
		}
		if (opts.beforeSeq != null) {
			const end = Math.max(0, opts.beforeSeq);
			const start = Math.max(0, end - limit);
			const slice = all.slice(start, end);
			return {
				messages: slice,
				minSeq: slice[0]?.seq ?? null,
				maxSeq: slice.at(-1)?.seq ?? null,
				hasPrev: start > 0,
				hasNext: end < totalMessages,
				messageVersion: 42,
			};
		}
		// Tail page
		const start = Math.max(0, totalMessages - limit);
		const slice = all.slice(start);
		return {
			messages: slice,
			minSeq: slice[0]?.seq ?? null,
			maxSeq: slice.at(-1)?.seq ?? null,
			hasPrev: start > 0,
			hasNext: false,
			messageVersion: 42,
		};
	};
	return { fetchPage, requests };
}

describe("PretextLayoutCoordinator direct long-range jump", () => {
	it("loads a distant target in one aroundSeq fetch without loading middle or tail pages", async () => {
		clearPretextDocumentCache();
		const { fetchPage, requests } = makeFakeHistoryFetch(2000);
		const coordinator = new PretextLayoutCoordinator();

		// 1. Initial tail load: only the newest 40 messages.
		const tailSnap = await coordinator.load(
			"n-long",
			BUILD_OPTIONS,
			{ fetchPage, firstScreenPageSize: 40, pageSize: 40 },
			undefined,
			800,
		);
		expect(tailSnap.status).toBe("ready");
		expect(tailSnap.input?.messages.length).toBe(40);
		expect(tailSnap.input?.oldestLoadedSeq).toBe(1960);
		expect(tailSnap.input?.newestLoadedSeq).toBe(1999);
		expect(tailSnap.hasPrev).toBe(true);
		expect(tailSnap.hasNext).toBe(false);

		// 2. Direct jump to seq 5: single aroundSeq request, no intermediate pages.
		const aroundSnap = await coordinator.loadAround(5, BUILD_OPTIONS, 800);
		expect(requests.length).toBe(2);
		expect(requests[1]?.aroundSeq).toBe(5);
		expect(aroundSnap.status).toBe("ready");
		expect(aroundSnap.input?.messages.length).toBe(35);
		expect(aroundSnap.input?.oldestLoadedSeq).toBe(0);
		expect(aroundSnap.input?.newestLoadedSeq).toBe(34);
		expect(aroundSnap.hasPrev).toBe(false);
		expect(aroundSnap.hasNext).toBe(true);
		// The tail snapshot was preserved in cache before detaching.
		expect(peekCachedPretextDocument("n-long")?.oldestLoadedSeq).toBe(1960);

		// 3. Downward pagination appends newer pages without touching the tail.
		const added = await coordinator.loadNewer(BUILD_OPTIONS, () => ({
			scrollTop: 100,
			pinnedToBottom: false,
			viewportHeight: 800,
		}));
		expect(added).toBe(40);
		const afterNewer = coordinator.getSnapshot();
		expect(afterNewer.input?.oldestLoadedSeq).toBe(0);
		expect(afterNewer.input?.newestLoadedSeq).toBe(74);
		expect(afterNewer.hasNext).toBe(true);
	});

	it("keeps live tail appends, streaming rows, and head trims out of a detached window", async () => {
		clearPretextDocumentCache();
		const { fetchPage } = makeFakeHistoryFetch(1000);
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load(
			"n-long",
			BUILD_OPTIONS,
			{ fetchPage, firstScreenPageSize: 40, pageSize: 40 },
			undefined,
			800,
		);
		await coordinator.loadAround(10, BUILD_OPTIONS, 800);

		const beforeCount = coordinator.getSnapshot().input?.messages.length ?? 0;
		const beforeItemsCount = coordinator.getSnapshot().items?.length ?? 0;

		// New tail message arrives via WS: ignored cleanly without reload or gap.
		expect(coordinator.appendMessage(makeMessage(1000))).toBe(true);
		expect(coordinator.upsertMessage(makeMessage(1001))).toBe(true);
		expect(coordinator.getSnapshot().input?.messages.length).toBe(beforeCount);

		// Live streaming row is recorded but NOT laid out at the bottom of the old slice.
		const streaming = makeMessage(1002);
		expect(coordinator.setStreamingMessage(streaming)).toBe(true);
		expect(coordinator.getSnapshot().items?.length).toBe(beforeItemsCount);

		// Head trim is disabled while viewing a detached slice.
		expect(coordinator.trimHead(10)).toBe(false);
	});

	it("does not let live streaming deltas cancel an in-flight loadAround jump", async () => {
		clearPretextDocumentCache();
		const { fetchPage: baseFetch } = makeFakeHistoryFetch(1000);
		let releaseAround!: () => void;
		const aroundGate = new Promise<void>((resolve) => {
			releaseAround = resolve;
		});
		const fetchPage: PretextDocumentFetchPage = async (narratorId, opts) => {
			if (opts.aroundSeq != null) await aroundGate;
			return baseFetch(narratorId, opts);
		};
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load(
			"n-long",
			BUILD_OPTIONS,
			{ fetchPage, firstScreenPageSize: 40, pageSize: 40 },
			undefined,
			800,
		);

		const jumpPromise = coordinator.loadAround(10, BUILD_OPTIONS, 800);
		// Live streaming output arrives while the aroundSeq fetch is still in flight.
		expect(coordinator.setStreamingMessage(makeMessage(1001))).toBe(true);
		releaseAround();

		const snap = await jumpPromise;
		expect(snap.status).toBe("ready");
		expect(snap.hasNext).toBe(true);
		expect(snap.input?.oldestLoadedSeq).toBe(0);
	});

	it("keeps Ask in Passing cards anchored in a detached window and advances newestLoadedSeq", async () => {
		clearPretextDocumentCache();
		const { fetchPage } = makeFakeHistoryFetch(1000);
		const coordinator = new PretextLayoutCoordinator();
		await coordinator.load(
			"n-long",
			BUILD_OPTIONS,
			{ fetchPage, firstScreenPageSize: 40, pageSize: 40 },
			undefined,
			800,
		);
		await coordinator.loadAround(10, BUILD_OPTIONS, 800);
		const snap0 = coordinator.getSnapshot();
		const initialVersion = snap0.input?.messageVersion ?? 1;
		const initialNewest = snap0.input?.newestLoadedSeq ?? 0;

		// 1. Mid-window Ask in Passing shifts subsequent seqs (+1); newestLoadedSeq must advance.
		const midAsk = rowWithElements(
			{
				id: "ask-mid",
				narratorId: "n-long",
				parentToolUseId: null,
				role: "assistant",
				contentText: "",
				toolCalls: [],
				seq: 11,
				askInsertVersion: initialVersion + 1,
				createdAt: "2026-01-01T00:00:00Z",
			},
			[
				{
					type: "ask_in_passing",
					sourceMessageId: "dj-m-10",
					question: "mid question",
					status: "pending",
				},
			],
		) as TreeMessage;
		expect(coordinator.upsertMessage(midAsk)).toBe(true);
		const afterMid = coordinator.getSnapshot().input;
		expect(afterMid?.messages.some((m) => m.id === "ask-mid")).toBe(true);
		expect(afterMid?.newestLoadedSeq).toBe(initialNewest + 1);

		// 2. Ask in Passing anchored on the LAST loaded row (seq = newestLoadedSeq + 1) is NOT dropped.
		const lastRow = afterMid?.messages.at(-1);
		expect(lastRow).toBeDefined();
		const tailAsk = rowWithElements(
			{
				id: "ask-tail",
				narratorId: "n-long",
				parentToolUseId: null,
				role: "assistant",
				contentText: "",
				toolCalls: [],
				seq: (afterMid?.newestLoadedSeq ?? 0) + 1,
				askInsertVersion: initialVersion + 2,
				createdAt: "2026-01-01T00:00:01Z",
			},
			[
				{
					type: "ask_in_passing",
					sourceMessageId: lastRow?.id ?? "",
					question: "tail question",
					status: "pending",
				},
			],
		) as TreeMessage;
		expect(coordinator.upsertMessage(tailAsk)).toBe(true);
		const afterTailAsk = coordinator.getSnapshot().input;
		expect(afterTailAsk?.messages.some((m) => m.id === "ask-tail")).toBe(true);
		expect(afterTailAsk?.newestLoadedSeq).toBe((afterMid?.newestLoadedSeq ?? 0) + 1);
	});
});
