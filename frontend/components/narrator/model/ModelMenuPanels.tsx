import { type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from "react";
import classes from "./ModelMenuItems.module.css";

const gap = 8;
const minSideWidth = 246;

function viewport() {
	const view = window.visualViewport;
	return {
		x: view?.offsetLeft ?? 0,
		y: view?.offsetTop ?? 0,
		width: view?.width ?? window.innerWidth,
		height: view?.height ?? window.innerHeight,
	};
}

function observePlacement(root: HTMLElement, panel: HTMLElement | null, place: () => void) {
	place();
	const resize = typeof ResizeObserver === "function" ? new ResizeObserver(place) : undefined;
	resize?.observe(root);
	if (panel) resize?.observe(panel);
	// Floating UI may flip the menu or move it without changing its dimensions.
	const observer = typeof MutationObserver === "function" ? new MutationObserver(place) : undefined;
	observer?.observe(root, { attributes: true, attributeFilter: ["style"] });
	window.addEventListener("resize", place);
	window.visualViewport?.addEventListener("resize", place);
	window.visualViewport?.addEventListener("scroll", place);
	root.addEventListener("scroll", place);
	return () => {
		resize?.disconnect();
		observer?.disconnect();
		window.removeEventListener("resize", place);
		window.visualViewport?.removeEventListener("resize", place);
		window.visualViewport?.removeEventListener("scroll", place);
		root.removeEventListener("scroll", place);
	};
}

/** Keep the second surface inside the Menu DOM for outside press, Escape and focus.
 * A fixed descendant escapes the scrolling list without a portal. */
export function useModelMenuPlacement(
	root: RefObject<HTMLElement | null>,
	panel: RefObject<HTMLElement | null>,
	opened: boolean,
	browse: string | undefined,
	providers: boolean,
) {
	const [wide, setWide] = useState(false);
	useLayoutEffect(() => {
		const menu = root.current?.closest<HTMLElement>("[data-model-menu-scroll]");
		if (!opened || !menu) return;
		const side = panel.current;
		const stop = observePlacement(menu, side, () => {
			const view = viewport();
			const rect = menu.getBoundingClientRect();
			const room = view.width - rect.width - gap * 3;
			const enough = room >= minSideWidth;
			setWide(enough);
			if (!side || !enough) {
				if (menu.style.marginLeft) menu.style.marginLeft = "";
				return;
			}
			const width = Math.min(providers ? 342 : 312, room);
			const applied = Number.parseFloat(menu.style.marginLeft) || 0;
			const right = rect.right - applied;
			// At a right-aligned trigger, reserve just enough space for the second pane.
			let offset = Math.min(0, view.x + view.width - width - gap * 2 - right);
			// This write is observed too. Layout rounds a fractional margin (page zoom makes the
			// viewport fractional), so chasing the exact value never settles and hangs the page.
			if (Math.abs(offset - applied) < 1) offset = applied;
			else {
				offset = Math.round(offset);
				menu.style.marginLeft = offset ? `${offset}px` : "";
			}
			const anchor = root.current?.querySelector<HTMLElement>("[data-open]");
			const top = providers ? rect.top : (anchor?.getBoundingClientRect().top ?? rect.top) - 4;
			Object.assign(side.style, {
				left: `${right + offset + gap}px`,
				width: `${width}px`,
				top: `${Math.max(view.y + gap, Math.min(top, view.y + view.height - side.offsetHeight - gap))}px`,
				maxHeight: `min(60vh, ${view.height - gap * 2}px)`,
			});
		});
		return () => {
			stop();
			menu.style.marginLeft = "";
		};
	}, [root, panel, opened, browse, providers, wide]);
	return wide;
}

export function ModelQuickOverlay({
	origin,
	onDismiss,
	children,
}: {
	origin: HTMLElement;
	onDismiss: () => void;
	children: ReactNode;
}) {
	const panel = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const parent = origin.closest<HTMLElement>("[data-model-menu-aside], [data-model-menu-scroll]");
		const element = panel.current;
		if (!parent || !element) return;
		return observePlacement(parent, element, () => {
			const view = viewport();
			const rect = parent.getBoundingClientRect();
			const width = Math.min(298, view.width - 2 * gap);
			const right = rect.right + gap;
			const left = rect.left - width - gap;
			const x =
				right + width <= view.x + view.width - gap
					? right
					: left >= view.x + gap
						? left
						: view.x + (view.width - width) / 2;
			const y =
				view.width < 540
					? view.y + (view.height - element.offsetHeight) / 2
					: origin.getBoundingClientRect().top - 4;
			Object.assign(element.style, {
				left: `${x}px`,
				width: `${width}px`,
				top: `${Math.max(view.y + gap, Math.min(y, view.y + view.height - element.offsetHeight - gap))}px`,
				maxHeight: `${view.height - gap * 2}px`,
			});
		});
	}, [origin]);
	return (
		<div
			className={classes.shield}
			onClick={(event) => {
				if (event.target === event.currentTarget) onDismiss();
			}}
			onContextMenu={(event) => event.preventDefault()}
		>
			<div className={classes.card} ref={panel}>
				{children}
			</div>
		</div>
	);
}
