/**
 * round-previews.test.ts — 摘要卡长文本加载器：按窗口发请求、去重、缓存失效、失败冷却。
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { NarratorRound } from "@shared/narrator-rounds";
import { ROUND_PREVIEW_WINDOW_MAX_ROUNDS } from "@shared/narrator-rounds";
import { RoundPreviewLoader, type RoundPreviewTransport } from "./round-previews";

function round(seq: number, overrides: Partial<NarratorRound> = {}): NarratorRound {
	return {
		seq,
		messageId: `m${seq}`,
		userText: `短${seq}`,
		startedAt: 1,
		repliedAt: 2,
		replyPreview: `回${seq}`,
		...overrides,
	};
}

type Frame = Record<string, unknown>;

function fakeTransport() {
	const sent: Frame[] = [];
	let callback: ((data: Frame) => void) | null = null;
	let removed = false;
	const state = { connected: true };
	const transport: RoundPreviewTransport = {
		get connected() {
			return state.connected;
		},
		send(message) {
			if (!state.connected) return false;
			sent.push(message);
			return true;
		},
		addListener(_options, cb) {
			callback = cb;
			return { _id: 1 };
		},
		removeListener() {
			removed = true;
		},
	};
	return {
		transport,
		state,
		sent,
		deliver: (frame: Frame) => callback?.(frame),
		get removed() {
			return removed;
		},
	};
}

const loaders: RoundPreviewLoader[] = [];
afterEach(() => {
	for (const loader of loaders.splice(0)) loader.dispose();
});

function loaderFor(
	transport: RoundPreviewTransport,
	options: ConstructorParameters<typeof RoundPreviewLoader>[3] = {},
) {
	let changes = 0;
	const loader = new RoundPreviewLoader(transport, "narr", () => changes++, options);
	loaders.push(loader);
	return { loader, changes: () => changes };
}

describe("RoundPreviewLoader", () => {
	test("一屏缺的轮按 seq 范围发一次；在途时不重发", () => {
		const t = fakeTransport();
		const { loader } = loaderFor(t.transport);
		const windowRounds = [round(30), round(10), round(20)];
		loader.request(windowRounds);
		loader.request(windowRounds);
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]).toMatchObject({
			type: "round_previews_request",
			narratorId: "narr",
			fromSeq: 10,
			toSeq: 30,
		});
		expect(typeof t.sent[0]!.requestId).toBe("string");
	});

	test("应答到了：缓存长文本、通知变更；已有的不再请求", () => {
		const t = fakeTransport();
		const { loader, changes } = loaderFor(t.transport);
		const r = round(10);
		loader.request([r]);
		t.deliver({
			type: "round_previews",
			narratorId: "narr",
			requestId: t.sent[0]!.requestId,
			previews: [{ seq: 10, messageId: "m10", userText: "长原话", replyPreview: "长回复" }],
		});
		expect(changes()).toBe(1);
		expect(loader.get(r)).toEqual({
			seq: 10,
			messageId: "m10",
			userText: "长原话",
			replyPreview: "长回复",
		});
		loader.request([r]);
		expect(t.sent).toHaveLength(1);
	});

	test("别的会话 / 不认识的 requestId 的应答不收", () => {
		const t = fakeTransport();
		const { loader, changes } = loaderFor(t.transport);
		const r = round(10);
		loader.request([r]);
		const preview = { seq: 10, messageId: "m10", userText: "长" };
		t.deliver({
			type: "round_previews",
			narratorId: "other",
			requestId: t.sent[0]!.requestId,
			previews: [preview],
		});
		t.deliver({
			type: "round_previews",
			narratorId: "narr",
			requestId: "nope",
			previews: [preview],
		});
		expect(changes()).toBe(0);
		expect(loader.get(r)).toBeUndefined();
	});

	test("短文本或回复时间变了 → 缓存作废，重新请求", () => {
		const t = fakeTransport();
		const { loader } = loaderFor(t.transport);
		const r = round(10);
		loader.request([r]);
		t.deliver({
			type: "round_previews",
			narratorId: "narr",
			requestId: t.sent[0]!.requestId,
			previews: [{ seq: 10, messageId: "m10", userText: "长原话", replyPreview: "旧回复" }],
		});
		const grown = { ...r, replyPreview: "新回复", repliedAt: 3 };
		expect(loader.get(grown)).toBeUndefined();
		loader.request([grown]);
		expect(t.sent).toHaveLength(2);
	});

	test("错误帧 / 超时 → 不缓存，冷却后才重试", async () => {
		let now = 1_000;
		const t = fakeTransport();
		const { loader } = loaderFor(t.transport, {
			timeoutMs: 10,
			retryAfterMs: 500,
			now: () => now,
		});
		const a = round(10);
		loader.request([a]);
		t.deliver({
			type: "round_previews_error",
			narratorId: "narr",
			requestId: t.sent[0]!.requestId,
		});
		loader.request([a]);
		expect(t.sent).toHaveLength(1);
		now += 500;
		loader.request([a]);
		expect(t.sent).toHaveLength(2);

		// 超时同样当失败。
		await new Promise((resolve) => setTimeout(resolve, 30));
		loader.request([a]);
		expect(t.sent).toHaveLength(2);
		now += 500;
		loader.request([a]);
		expect(t.sent).toHaveLength(3);
	});

	test("应答里缺的轮也进冷却", () => {
		const now = 1_000;
		const t = fakeTransport();
		const { loader } = loaderFor(t.transport, { now: () => now });
		loader.request([round(10), round(20)]);
		t.deliver({
			type: "round_previews",
			narratorId: "narr",
			requestId: t.sent[0]!.requestId,
			previews: [{ seq: 10, messageId: "m10", userText: "长" }],
		});
		loader.request([round(10), round(20)]);
		expect(t.sent).toHaveLength(1);
	});

	test("超过窗口上限的轮分批请求", () => {
		const t = fakeTransport();
		const { loader } = loaderFor(t.transport);
		const many = Array.from({ length: ROUND_PREVIEW_WINDOW_MAX_ROUNDS + 3 }, (_, i) =>
			round(i + 1),
		);
		loader.request(many);
		expect(t.sent).toHaveLength(2);
		expect(t.sent[0]).toMatchObject({ fromSeq: 1, toSeq: ROUND_PREVIEW_WINDOW_MAX_ROUNDS });
		expect(t.sent[1]).toMatchObject({
			fromSeq: ROUND_PREVIEW_WINDOW_MAX_ROUNDS + 1,
			toSeq: ROUND_PREVIEW_WINDOW_MAX_ROUNDS + 3,
		});
	});

	test("没连上就不发，也不占在途", () => {
		const t = fakeTransport();
		t.state.connected = false;
		const { loader } = loaderFor(t.transport);
		loader.request([round(10)]);
		expect(t.sent).toHaveLength(0);
		t.state.connected = true;
		loader.request([round(10)]);
		expect(t.sent).toHaveLength(1);
	});

	test("dispose 后移除监听、迟到的应答不再写缓存", () => {
		const t = fakeTransport();
		const { loader, changes } = loaderFor(t.transport);
		const r = round(10);
		loader.request([r]);
		loader.dispose();
		expect(t.removed).toBe(true);
		t.deliver({
			type: "round_previews",
			narratorId: "narr",
			requestId: t.sent[0]!.requestId,
			previews: [{ seq: 10, messageId: "m10", userText: "长" }],
		});
		expect(changes()).toBe(0);
		expect(loader.get(r)).toBeUndefined();
	});
});
