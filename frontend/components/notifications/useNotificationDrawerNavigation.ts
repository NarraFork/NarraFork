import { type KeyboardEvent, useRef } from "react";
import { useMobileDrawerHistory } from "../../hooks/useMobileDrawerHistory";

/** Both the lazy bell and direct drawer use a single mobile history entry, not one per card. */
export function useNotificationDrawerNavigation(opened: boolean, onClose: () => void) {
	const backRef = useRef<(() => void) | null>(null);
	useMobileDrawerHistory(opened, () => {
		if (!backRef.current) return onClose();
		backRef.current();
		return false;
	});
	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		if (["Enter", "ArrowLeft", "ArrowRight"].includes(event.key)) event.stopPropagation();
		if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
		// A portal owned by a nested editor handles its own Escape first.
		if (!event.currentTarget.contains(event.target as Node)) return;
		event.stopPropagation();
		if (!event.repeat) (backRef.current ?? onClose)();
	}
	return { backRef, onKeyDown };
}
