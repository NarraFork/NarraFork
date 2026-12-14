/**
 * round-previews.ts — 摘要卡长文本的按窗口拉取（`round_previews_request`，走会话 WebSocket）。
 *
 * 轮次索引随首屏下发，只带短文本（原话 80 字、回复 120 字），够认出「是哪一轮」；
 * 摘要卡要四五行，所以在用户悬停 / 拖动到轨道某一屏时，按这一屏的轮首 seq 范围取长文本。
 *
 *   - 按 seq 缓存；同一轮在途时不重发。
 *   - 缓存项记下取它时那一轮的短文本 + 回复时间：最新一轮的回复还在长，或者会话被改写过，
 *     短的一变长的就作废，下次悬停重取（长文本带「…」，不能当短文本的前缀来比）。
 *   - 失败 / 超时 / 没连上 → 不报错，摘要卡继续用短文本；失败的轮冷却一会儿再重试。
 */

import type {
	ListenerHandle,
	ListenerOptions,
	MessageCallback,
} from "@frontend/lib/narrator-ws-manager";
import type {
	NarratorRound,
	NarratorRoundPreview,
	RoundPreviewsServerMessage,
} from "@shared/narrator-rounds";
import { ROUND_PREVIEW_WINDOW_MAX_ROUNDS } from "@shared/narrator-rounds";

export interface RoundPreviewTransport {
	readonly connected: boolean;
	send(message: Record<string, unknown>): boolean;
	addListener(options: ListenerOptions, callback: MessageCallback): ListenerHandle;
	removeListener(handle: ListenerHandle): void;
}

/** 等应答多久（ms）；超过就当失败，摘要卡继续用短文本。 */
export const ROUND_PREVIEW_TIMEOUT_MS = 8_000;
/** 失败的轮多久后才允许重取（ms），免得拖动时反复打同一批失败的请求。 */
export const ROUND_PREVIEW_RETRY_AFTER_MS = 15_000;

type CacheEntry = { key: string; preview: NarratorRoundPreview };
type Pending = {
	seqs: Map<number, string>;
	timer: ReturnType<typeof setTimeout>;
};

/** 一轮的「短文本身份」：变了就说明缓存的长文本过期。 */
export function roundPreviewKey(round: NarratorRound): string {
	return `${round.userText}\u0000${round.replyPreview ?? ""}\u0000${round.repliedAt ?? ""}`;
}

let nextRequestId = 0;

export class RoundPreviewLoader {
	private readonly cache = new Map<number, CacheEntry>();
	private readonly inFlight = new Set<number>();
	private readonly failedAt = new Map<number, number>();
	private readonly pending = new Map<string, Pending>();
	private readonly listener: ListenerHandle;
	private disposed = false;

	constructor(
		private readonly transport: RoundPreviewTransport,
		private readonly narratorId: string,
		private readonly onChange: () => void,
		private readonly options: {
			timeoutMs?: number;
			retryAfterMs?: number;
			now?: () => number;
		} = {},
	) {
		this.listener = transport.addListener(
			{ types: ["round_previews", "round_previews_error"] },
			(frame) => this.onFrame(frame as unknown as RoundPreviewsServerMessage),
		);
	}

	/** 这一轮的长文本；没取到 / 已过期 → undefined（调用方用短文本）。 */
	get(round: NarratorRound): NarratorRoundPreview | undefined {
		const entry = this.cache.get(round.seq);
		if (!entry || entry.key !== roundPreviewKey(round)) return undefined;
		if (entry.preview.messageId !== round.messageId) return undefined;
		return entry.preview;
	}

	/** 轨道当前这一屏：缺的轮按 seq 范围去取（最多每批 {@link ROUND_PREVIEW_WINDOW_MAX_ROUNDS} 轮）。 */
	request(windowRounds: readonly NarratorRound[]): void {
		if (this.disposed || !this.transport.connected) return;
		const now = this.now();
		const retryAfter = this.options.retryAfterMs ?? ROUND_PREVIEW_RETRY_AFTER_MS;
		const missing = windowRounds
			.filter((round) => {
				if (this.inFlight.has(round.seq)) return false;
				if (this.get(round)) return false;
				const failed = this.failedAt.get(round.seq);
				return failed === undefined || now - failed >= retryAfter;
			})
			.sort((a, b) => a.seq - b.seq);
		for (let i = 0; i < missing.length; i += ROUND_PREVIEW_WINDOW_MAX_ROUNDS) {
			this.send(missing.slice(i, i + ROUND_PREVIEW_WINDOW_MAX_ROUNDS));
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.transport.removeListener(this.listener);
		for (const pending of this.pending.values()) clearTimeout(pending.timer);
		this.pending.clear();
		this.inFlight.clear();
	}

	private send(batch: readonly NarratorRound[]): void {
		const first = batch[0];
		const last = batch[batch.length - 1];
		if (!first || !last) return;
		const requestId = `round-previews-${++nextRequestId}`;
		const sent = this.transport.send({
			type: "round_previews_request",
			narratorId: this.narratorId,
			requestId,
			fromSeq: first.seq,
			toSeq: last.seq,
		});
		if (!sent) return;
		const seqs = new Map(batch.map((round) => [round.seq, roundPreviewKey(round)] as const));
		for (const seq of seqs.keys()) this.inFlight.add(seq);
		const timer = setTimeout(
			() => this.settle(requestId, null),
			this.options.timeoutMs ?? ROUND_PREVIEW_TIMEOUT_MS,
		);
		this.pending.set(requestId, { seqs, timer });
	}

	private onFrame(frame: RoundPreviewsServerMessage): void {
		if (frame.narratorId !== this.narratorId) return;
		if (frame.type === "round_previews") {
			this.settle(frame.requestId, Array.isArray(frame.previews) ? frame.previews : []);
		} else if (frame.type === "round_previews_error") {
			this.settle(frame.requestId, null);
		}
	}

	private settle(requestId: string, previews: readonly NarratorRoundPreview[] | null): void {
		const pending = this.pending.get(requestId);
		if (!pending || this.disposed) return;
		this.pending.delete(requestId);
		clearTimeout(pending.timer);
		const now = this.now();
		let changed = false;
		const answered = new Set<number>();
		for (const preview of previews ?? []) {
			const key = pending.seqs.get(preview.seq);
			if (key === undefined || typeof preview.userText !== "string") continue;
			answered.add(preview.seq);
			this.cache.set(preview.seq, { key, preview });
			this.failedAt.delete(preview.seq);
			changed = true;
		}
		for (const seq of pending.seqs.keys()) {
			this.inFlight.delete(seq);
			// 失败、或应答里没有这一轮（已被删 / 不再是轮首）：冷却后再试。
			if (!answered.has(seq)) this.failedAt.set(seq, now);
		}
		if (changed) this.onChange();
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}
}
