import { isCanvasNarratorId } from "@shared/canvas";
import { type AttentionPanelParams, PANEL_COMPONENT, PANEL_DEFAULT_TITLE } from "./panel-kind";

/** The layout host owns placement, but a child keeps its own session and authorization. */
export function attentionPanelId(hostNarratorId: string, narratorId: string) {
	return `ndock-attention-${hostNarratorId}:${narratorId}`;
}

/** Rebuild from IDs only, even on restore: no question, account, title or draft in the layout. */
export function attentionPanel(hostNarratorId: unknown, narratorId: unknown) {
	if (!isCanvasNarratorId(hostNarratorId) || !isCanvasNarratorId(narratorId)) return null;
	const params: AttentionPanelParams = { panelType: "attention", hostNarratorId, narratorId };
	return {
		id: attentionPanelId(hostNarratorId, narratorId),
		component: PANEL_COMPONENT.attention,
		title: PANEL_DEFAULT_TITLE.attention,
		params,
	};
}

/** One store per surface. A tab can still be mounted while hidden by another float or Director. */
export class AttentionVisibility {
	private visible = new Set<string>();
	private listeners = new Set<() => void>();

	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	isVisible(id: string) {
		return this.visible.has(id);
	}

	show(id: string) {
		this.visible.add(id);
		for (const listener of this.listeners) listener();
		return () => {
			this.visible.delete(id);
			for (const listener of this.listeners) listener();
		};
	}
}
