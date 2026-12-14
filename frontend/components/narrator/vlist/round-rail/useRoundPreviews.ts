"use client";

/**
 * useRoundPreviews.ts — 把 {@link RoundPreviewLoader} 接到会话 WebSocket 上。
 *
 * 公开分享的连接拿不到长文本（服务端直接回错误帧），摘要卡就用索引里的短文本。
 */

import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import type { NarratorRound, NarratorRoundPreview } from "@shared/narrator-rounds";
import * as React from "react";
import { RoundPreviewLoader } from "./round-previews";

export function useRoundPreviews(
	narratorId: string | null | undefined,
	enabled: boolean,
): {
	getPreview: (round: NarratorRound) => NarratorRoundPreview | undefined;
	requestWindow: (rounds: readonly NarratorRound[]) => void;
} {
	// 每次有新长文本到达都换一个对象，让 `getPreview` 换引用、轨道重渲染。
	const [snapshot, setSnapshot] = React.useState<{ loader: RoundPreviewLoader } | null>(null);

	React.useEffect(() => {
		if (!narratorId || !enabled) {
			setSnapshot(null);
			return;
		}
		let loader: RoundPreviewLoader | null = null;
		loader = new RoundPreviewLoader(narratorWSManager, narratorId, () => {
			if (loader) setSnapshot({ loader });
		});
		setSnapshot({ loader });
		return () => {
			loader?.dispose();
			loader = null;
		};
	}, [narratorId, enabled]);

	const getPreview = React.useCallback(
		(round: NarratorRound) => snapshot?.loader.get(round),
		[snapshot],
	);
	const loader = snapshot?.loader;
	const requestWindow = React.useCallback(
		(rounds: readonly NarratorRound[]) => loader?.request(rounds),
		[loader],
	);
	return { getPreview, requestWindow };
}
