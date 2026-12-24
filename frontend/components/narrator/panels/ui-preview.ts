import { REMOTE_BUILD } from "@frontend/lib/build-target";
import type { IDockviewPanel } from "dockview-react";
import { previewNarratorId, previewWindowSchema } from "../../window/panel-window";
import type { UiPreviewPanelParams } from "./panel-kind";

// The host controls placement only. The source identity must work unchanged in a new window.
export function normalizeUiPreviewPanelParams(value: unknown): UiPreviewPanelParams | null {
	if (REMOTE_BUILD) return null;
	const parsed = previewWindowSchema.safeParse(value);
	const host = previewNarratorId.safeParse(
		(value as { hostNarratorId?: unknown } | null)?.hostNarratorId,
	);
	return parsed.success && host.success ? { ...parsed.data, hostNarratorId: host.data } : null;
}

/** Dockview merges parameters. An explicit open replaces the entire view, including
 * clearing absent source or assignment fields. A live receipt only refreshes provenance. */
export function updateUiPreviewView(
	panel: IDockviewPanel,
	params: UiPreviewPanelParams,
	background = false,
) {
	const {
		narratorId,
		toolUseId,
		toolCallId,
		conversationId,
		targetNarratorId,
		requestId,
		assignmentVersion,
	} = params;
	const source = { narratorId, toolUseId, toolCallId };
	const changes = background
		? { ...source, conversationId: panel.params?.conversationId ?? panel.params?.narratorId }
		: { ...params, ...source, conversationId, targetNarratorId, requestId, assignmentVersion };
	if (Object.entries(changes).some(([key, value]) => panel.params?.[key] !== value)) {
		panel.api.updateParameters(changes);
	}
}
