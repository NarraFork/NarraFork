import { createContext, type ReactNode, useContext } from "react";

/** Layout only; the decision owner still controls authorization and submission. */
export interface SessionAttentionPresentation {
	surface: "bar" | "panel";
	expanded: boolean;
	setExpanded: (value: boolean) => void;
	markEditing: () => void;
	onUncertain: () => void;
	/** Combine navigation with the editor's existing decision menu. */
	menuItems?: ReactNode;
}

export const SessionAttentionContext = createContext<SessionAttentionPresentation | null>(null);
export function useSessionAttentionPresentation() {
	return useContext(SessionAttentionContext);
}
