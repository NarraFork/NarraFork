import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import { type NarratorDockContextValue, useNarratorDockContext } from "../dock/NarratorDockContext";
import { attentionPanelId } from "../panels/attention";

/** Child chats clear the general dock context. Carry only this resource's navigation across. */
export const ParentAttentionDock = createContext<NarratorDockContextValue["attention"]>(undefined);

const noSubscription = () => () => {};
const hidden = () => false;

export function useSessionAttentionDock(narratorId: string): {
	open: (() => void) | null;
	visible: boolean;
} {
	const dock = useNarratorDockContext();
	const parent = useContext(ParentAttentionDock);
	const attention = dock?.attention ?? parent;
	const open = useCallback(() => attention?.open(narratorId), [attention, narratorId]);
	const visible = useSyncExternalStore(
		attention?.visibility.subscribe ?? noSubscription,
		() =>
			attention?.visibility.isVisible(attentionPanelId(attention.hostNarratorId, narratorId)) ??
			false,
		hidden,
	);
	return { open: attention ? open : null, visible };
}
