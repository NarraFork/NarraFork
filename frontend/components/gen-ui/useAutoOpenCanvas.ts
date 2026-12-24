import { useNarratorPanelVisible } from "@frontend/components/narrator/narrator-panel-visibility";
import { getAuthSnapshot } from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import { isCanvasId, isCanvasRef } from "@shared/canvas";
import { readGenUiFileReference, readGenUiShow } from "@shared/gen-ui-files";
import { GEN_UI_TOOL_NAME } from "@shared/gen-ui-tool-policy";
import { useEffect } from "react";
import type { CanvasHost } from "./canvas-navigation";
import { isCanvasOpen } from "./preview-updates";

/** A receipt may refresh an existing binding. Only an explicit panel show can create one. */
export function canvasReceipt(frame: Record<string, unknown>) {
	if (
		frame.toolName !== GEN_UI_TOOL_NAME ||
		frame.status !== "success" ||
		frame.parentToolUseId ||
		(frame.subagentNarratorId && frame.subagentNarratorId !== frame.narratorId)
	)
		return;
	const metadata = frame.metadata as Record<string, unknown> | undefined;
	const file = readGenUiFileReference(metadata?.genUi);
	if (file && (file.toolCallId !== frame.toolCallId || file.toolUseId !== frame.toolUseId)) return;
	const inline = metadata?.genUiInline as { version?: unknown; canvasId?: unknown } | undefined;
	const canvasId = file?.canvasId ?? (inline?.version === 1 ? inline.canvasId : undefined);
	if (!file && !isCanvasId(canvasId)) return;
	const source = {
		narratorId: frame.narratorId,
		canvasId,
		toolUseId: frame.toolUseId,
		toolCallId: frame.toolCallId,
	};
	if (!isCanvasRef(source)) return;
	return { source, file, display: readGenUiShow(metadata?.genUiShow)?.display };
}

/** Listen to live receipts, never card mounts. Scroll, history, catch-up and restoring
 * an old dock layout cannot replay a show or navigate a background session. */
export function useAutoOpenCanvas(host: CanvasHost | null) {
	const visible = useNarratorPanelVisible();
	useEffect(() => {
		if (!host) return;
		const { narratorId } = host;
		const owner = getAuthSnapshot();
		if (!owner.hasToken) return;
		const handle = narratorWSManager.addListener(
			{ narratorIds: [narratorId], types: ["tool_completed"] },
			(frame) => {
				if (frame.narratorId !== narratorId || getAuthSnapshot().generation !== owner.generation)
					return;
				const receipt = canvasReceipt(frame);
				if (!receipt) return;
				const { source, file, display } = receipt;
				// New provenance must reach hidden panels too, without activating them.
				if (source.canvasId && host.refresh?.(source)) return;
				if (
					!file ||
					display !== "panel" ||
					!visible ||
					document.visibilityState === "hidden" ||
					document.hasFocus?.() === false ||
					!host.ownsFocus?.() ||
					(!source.canvasId && isCanvasOpen(narratorId, file))
				)
					return;
				host.open(source, true);
			},
		);
		return () => narratorWSManager.removeListener(handle);
	}, [visible, host]);
}
