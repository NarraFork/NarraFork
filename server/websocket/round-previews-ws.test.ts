/**
 * `round_previews_request`：按 requestId 应答、失败回错误帧、每连接在途上限、帧格式校验。
 * 读权限在 `narrator-ws.ts` 的 `authorizeNarratorFrame` 统一做（本帧在读权限集合里）。
 */
import { describe, expect, test } from "bun:test";
import type {
	NarratorRoundPreview,
	RoundPreviewsRequest,
	RoundPreviewsServerMessage,
} from "@shared/narrator-rounds";
import { narratorWsMessageSchema } from "../lib/validators";
import {
	handleRoundPreviewsRequest,
	ROUND_PREVIEWS_MAX_IN_FLIGHT,
	type RoundPreviewsSocket,
} from "./round-previews-ws";

function request(overrides: Partial<RoundPreviewsRequest> = {}): RoundPreviewsRequest {
	return {
		type: "round_previews_request",
		narratorId: "narr_1",
		requestId: "req-1",
		fromSeq: 1,
		toSeq: 9,
		...overrides,
	};
}

const PREVIEW: NarratorRoundPreview = {
	seq: 1,
	messageId: "m1",
	userText: "长原话",
	replyPreview: "长回复",
};

describe("handleRoundPreviewsRequest", () => {
	test("把范围交给读函数，按 requestId 回结果", async () => {
		const ws: RoundPreviewsSocket = { data: {} };
		const frames: RoundPreviewsServerMessage[] = [];
		const calls: Array<{ narratorId: string; fromSeq: number; toSeq: number }> = [];
		await handleRoundPreviewsRequest(ws, request(), (f) => frames.push(f), {
			backend: "sqlite",
			listPreviews: async (narratorId, options) => {
				calls.push({ narratorId, fromSeq: options.fromSeq, toSeq: options.toSeq });
				return [PREVIEW];
			},
		});
		expect(calls).toEqual([{ narratorId: "narr_1", fromSeq: 1, toSeq: 9 }]);
		expect(frames).toEqual([
			{ type: "round_previews", narratorId: "narr_1", requestId: "req-1", previews: [PREVIEW] },
		]);
	});

	test("读失败 / PostgreSQL 后端 → 错误帧", async () => {
		const ws: RoundPreviewsSocket = { data: {} };
		const frames: RoundPreviewsServerMessage[] = [];
		await handleRoundPreviewsRequest(ws, request(), (f) => frames.push(f), {
			backend: "sqlite",
			listPreviews: async () => {
				throw new Error("boom");
			},
		});
		await handleRoundPreviewsRequest(ws, request({ requestId: "req-2" }), (f) => frames.push(f), {
			backend: "postgres",
			listPreviews: async () => [PREVIEW],
		});
		expect(frames).toEqual([
			{ type: "round_previews_error", narratorId: "narr_1", requestId: "req-1" },
			{ type: "round_previews_error", narratorId: "narr_1", requestId: "req-2" },
		]);
	});

	test("范围倒置 → 空结果，不读库", async () => {
		const ws: RoundPreviewsSocket = { data: {} };
		const frames: RoundPreviewsServerMessage[] = [];
		let called = false;
		await handleRoundPreviewsRequest(ws, request({ fromSeq: 9, toSeq: 1 }), (f) => frames.push(f), {
			backend: "sqlite",
			listPreviews: async () => {
				called = true;
				return [];
			},
		});
		expect(called).toBe(false);
		expect(frames).toEqual([
			{ type: "round_previews", narratorId: "narr_1", requestId: "req-1", previews: [] },
		]);
	});

	test("每个连接同时在途有上限，超出直接回错误帧；读完后名额归还", async () => {
		const ws: RoundPreviewsSocket = { data: {} };
		const frames: RoundPreviewsServerMessage[] = [];
		const releases: Array<() => void> = [];
		const listPreviews = () =>
			new Promise<NarratorRoundPreview[]>((resolve) => {
				releases.push(() => resolve([]));
			});
		const running: Promise<void>[] = [];
		for (let i = 0; i < ROUND_PREVIEWS_MAX_IN_FLIGHT; i++) {
			running.push(
				handleRoundPreviewsRequest(ws, request({ requestId: `r${i}` }), (f) => frames.push(f), {
					backend: "sqlite",
					listPreviews,
				}),
			);
		}
		await handleRoundPreviewsRequest(ws, request({ requestId: "over" }), (f) => frames.push(f), {
			backend: "sqlite",
			listPreviews,
		});
		expect(frames).toEqual([
			{ type: "round_previews_error", narratorId: "narr_1", requestId: "over" },
		]);

		for (const release of releases) release();
		await Promise.all(running);
		expect(frames.filter((f) => f.type === "round_previews")).toHaveLength(
			ROUND_PREVIEWS_MAX_IN_FLIGHT,
		);

		// 名额已归还：另一个连接不受影响，同一连接也能再发。
		await handleRoundPreviewsRequest(ws, request({ requestId: "after" }), (f) => frames.push(f), {
			backend: "sqlite",
			listPreviews: async () => [PREVIEW],
		});
		expect(frames[frames.length - 1]).toEqual({
			type: "round_previews",
			narratorId: "narr_1",
			requestId: "after",
			previews: [PREVIEW],
		});
	});
});

describe("narratorWsMessageSchema: round_previews_request", () => {
	test("合法帧通过", () => {
		expect(narratorWsMessageSchema.safeParse(request()).success).toBe(true);
	});

	test("多余字段 / 负数 / 小数 / 空 id 被拒", () => {
		expect(narratorWsMessageSchema.safeParse({ ...request(), extra: 1 }).success).toBe(false);
		expect(narratorWsMessageSchema.safeParse(request({ fromSeq: -1 })).success).toBe(false);
		expect(narratorWsMessageSchema.safeParse(request({ toSeq: 1.5 })).success).toBe(false);
		expect(narratorWsMessageSchema.safeParse(request({ requestId: "" })).success).toBe(false);
		expect(narratorWsMessageSchema.safeParse(request({ narratorId: "" })).success).toBe(false);
	});
});
