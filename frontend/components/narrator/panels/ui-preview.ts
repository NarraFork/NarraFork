import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { previewWindowSchema } from "../../window/panel-window";
import type { UiPreviewPanelParams } from "./panel-kind";

// The host controls placement only. The source identity must work unchanged in a new window.
const previewPanelSchema = previewWindowSchema.extend({
	hostNarratorId: previewWindowSchema.shape.narratorId,
});

export function normalizeUiPreviewPanelParams(value: unknown): UiPreviewPanelParams | null {
	if (REMOTE_BUILD) return null;
	const parsed = previewPanelSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}
