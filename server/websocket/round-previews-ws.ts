/**
 * 摘要卡长文本（`round_previews_request`）on `/ws/narrator`。
 *
 * 轮次索引随首屏下发，只带够认出「是哪一轮」的短文本；摘要卡要四五行原话，
 * 所以前端在用户悬停 / 拖动到轨道某一屏时，按那一屏的 `[fromSeq, toSeq]` 来取。
 *
 *   - 读权限由 `narrator-ws.ts` 的 `authorizeNarratorFrame` 按 `narratorId` 统一校验
 *     （本帧在 `NARRATOR_FRAME_READ_TYPES` 里）；公开分享连接不放行本帧，前端退回短文本。
 *   - 每个连接同时最多 {@link ROUND_PREVIEWS_MAX_IN_FLIGHT} 个请求，超出直接回错误帧：
 *     拖动时前端会去重、合并，正常用不到这个上限。
 *   - 任何失败都回 `round_previews_error`（按 `requestId` 对应），前端据此退回短文本。
 */
import {
	type NarratorRoundPreview,
	ROUND_PREVIEW_WINDOW_MAX_ROUNDS,
	type RoundPreviewsRequest,
	type RoundPreviewsServerMessage,
} from "@shared/narrator-rounds";
import { activeDatabaseBackend } from "../db";
import { logger } from "../lib/logger";
import { listNarratorRoundPreviews } from "../services/narrator-rounds";

export const ROUND_PREVIEWS_MAX_IN_FLIGHT = 4;
/** 单次请求的读预算（ms）：摘要卡等不了太久，超时就让前端先显示短文本。 */
export const ROUND_PREVIEWS_TIMEOUT_MS = 3_000;

export interface RoundPreviewsSocket {
	data: object;
}

export interface RoundPreviewsDeps {
	listPreviews?: (
		narratorId: string,
		options: { fromSeq: number; toSeq: number; timeoutMs?: number },
	) => Promise<NarratorRoundPreview[]>;
	backend?: string;
}

const inFlight = new WeakMap<RoundPreviewsSocket, number>();

export async function handleRoundPreviewsRequest(
	ws: RoundPreviewsSocket,
	msg: RoundPreviewsRequest,
	send: (frame: RoundPreviewsServerMessage) => void,
	deps: RoundPreviewsDeps = {},
): Promise<void> {
	const { narratorId, requestId } = msg;
	const fail = () => send({ type: "round_previews_error", narratorId, requestId });

	// 与 `/rounds` 的 HTTP 入口一致：PostgreSQL 后端还没有这套读路径。
	if ((deps.backend ?? activeDatabaseBackend) === "postgres") {
		fail();
		return;
	}
	if (msg.toSeq < msg.fromSeq) {
		send({ type: "round_previews", narratorId, requestId, previews: [] });
		return;
	}

	const current = inFlight.get(ws) ?? 0;
	if (current >= ROUND_PREVIEWS_MAX_IN_FLIGHT) {
		fail();
		return;
	}
	inFlight.set(ws, current + 1);
	try {
		const list = deps.listPreviews ?? listNarratorRoundPreviews;
		const previews = await list(narratorId, {
			fromSeq: msg.fromSeq,
			toSeq: msg.toSeq,
			timeoutMs: ROUND_PREVIEWS_TIMEOUT_MS,
		});
		send({
			type: "round_previews",
			narratorId,
			requestId,
			previews: previews.slice(-ROUND_PREVIEW_WINDOW_MAX_ROUNDS),
		});
	} catch (err) {
		logger.warn("Round previews request failed", { narratorId, error: String(err) });
		fail();
	} finally {
		const left = (inFlight.get(ws) ?? 1) - 1;
		if (left > 0) inFlight.set(ws, left);
		else inFlight.delete(ws);
	}
}
