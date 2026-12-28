import { useEditorPanelVisible } from "@frontend/components/narrator/narrator-panel-visibility";
import { type RefObject, useLayoutEffect, useState } from "react";

/** The panel is shown, the page is in front, and the view is scrolled into sight. */
export function useOnScreen(view: RefObject<HTMLElement | null>): boolean {
	const shown = useEditorPanelVisible();
	const [intersecting, setIntersecting] = useState(typeof IntersectionObserver === "undefined");
	useLayoutEffect(() => {
		if (!view.current || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver((entries) =>
			setIntersecting(entries.at(-1)?.isIntersecting === true),
		);
		observer.observe(view.current);
		return () => observer.disconnect();
	}, [view]);
	return shown && intersecting;
}
