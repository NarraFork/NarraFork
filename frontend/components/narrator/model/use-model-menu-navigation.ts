import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import {
	centerModelMenuSelection,
	revealModelMenuItemBelowHeader,
	shouldAutoFocusModelFilter,
} from "./model-menu-selection";

const choices = "[data-menu-item]:not(:disabled)";

function showChoice(item?: HTMLElement | null) {
	if (!item) return;
	item.focus({ preventScroll: true });
	revealChoice(item);
}

function revealChoice(item: HTMLElement) {
	const list = item.closest<HTMLElement>("[data-model-scroll], [data-model-menu-scroll]");
	if (!list) return;
	const rect = list.getBoundingClientRect();
	const row = item.getBoundingClientRect();
	const header = list.querySelector<HTMLElement>("[data-model-menu-header], [data-channel]");
	const top = rect.top + (header?.offsetHeight ?? 0);
	if (row.top < top) list.scrollTop += row.top - top;
	else if (row.bottom > rect.bottom) list.scrollTop += row.bottom - rect.bottom;
}

function focusPanel(panel: HTMLElement) {
	showChoice(
		panel.querySelector<HTMLElement>(`${choices}[aria-checked=true]`) ??
			panel.querySelector<HTMLElement>(choices) ??
			panel.querySelector("button"),
	);
}

interface NavigationOptions {
	opened: boolean;
	wide: boolean;
	providers: boolean;
	browse?: string;
	editing: boolean;
	root: RefObject<HTMLDivElement | null>;
	panel: RefObject<HTMLDivElement | null>;
	filter: string;
	changeFilter: (next: string) => void;
	back: () => void;
}

export function useModelMenuNavigation({
	opened,
	wide,
	providers,
	browse,
	editing,
	root,
	panel,
	filter,
	changeFilter,
	back,
}: NavigationOptions) {
	const selected = useRef<HTMLButtonElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const header = useRef<HTMLDivElement>(null);
	const composing = useRef(false);
	const previousPage = useRef<string | undefined>(undefined);
	const scroll = useRef<number | undefined>(undefined);
	const inline = !!browse && !wide;

	// The rendered order includes disabled rows. Use the same
	// enabled-item selector for highlight, Enter, Down and Right, never a second ordering.
	useLayoutEffect(() => {
		if (!opened || !filter.trim() || inline) return;
		const first = header.current?.parentElement?.querySelector<HTMLElement>(choices);
		if (!first) return;
		first.setAttribute("data-model-candidate", "");
		return () => first.removeAttribute("data-model-candidate");
	});
	useLayoutEffect(() => {
		const first =
			header.current?.parentElement?.querySelector<HTMLElement>("[data-model-candidate]");
		if (first && filter.trim()) revealChoice(first);
	}, [filter]);

	// A layout switch is a new directory; search and background refresh must not recenter.
	useEffect(() => {
		if (!opened) {
			composing.current = false;
			previousPage.current = undefined;
			scroll.current = undefined;
			return;
		}
		const band = header.current;
		const container = root.current?.closest<HTMLElement>("[data-model-menu-scroll]");
		if (!band || !container) return;
		const syncPadding = () => {
			container.style.scrollPaddingTop = band.offsetHeight > 0 ? `${band.offsetHeight}px` : "";
		};
		const frame = window.requestAnimationFrame(() => {
			syncPadding();
			const item = selected.current;
			if (item && !band.parentElement?.hidden && !input.current?.value) {
				centerModelMenuSelection(container, item, band.offsetHeight ?? 0);
			}
		});
		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(syncPadding) : null;
		observer?.observe(band);
		const focusFirst = () => {
			if (panel.current) focusPanel(panel.current);
			else if (shouldAutoFocusModelFilter()) input.current?.focus({ preventScroll: true });
		};
		const focus = (event: FocusEvent) => {
			const target = event.target;
			// Mantine moves focus to its dropdown placeholder after mounting the children.
			if (target === container) return focusFirst();
			if (
				!(target instanceof HTMLElement) ||
				!band.parentElement?.contains(target) ||
				band.contains(target)
			)
				return;
			revealModelMenuItemBelowHeader(container, target, band.offsetHeight);
		};
		container.addEventListener("focusin", focus);
		const timer = window.setTimeout(focusFirst);
		return () => {
			window.clearTimeout(timer);
			window.cancelAnimationFrame(frame);
			observer?.disconnect();
			container.removeEventListener("focusin", focus);
			container.style.scrollPaddingTop = "";
		};
	}, [opened, providers, root, panel]);

	// Remember list position before React hides the main page, not after the browser
	// has already clamped the scrollTop of a now shorter dropdown.
	useLayoutEffect(() => {
		const list = root.current?.closest<HTMLElement>("[data-model-menu-scroll]");
		if (!opened || !list || inline) return;
		if (scroll.current != null) list.scrollTop = scroll.current;
		const save = () => {
			scroll.current = list.scrollTop;
		};
		list.addEventListener("scroll", save);
		return () => list.removeEventListener("scroll", save);
	}, [opened, root, inline]);
	useLayoutEffect(() => {
		if (!opened) return;
		const previous = previousPage.current;
		previousPage.current = browse;
		if (editing) return;
		if (browse && panel.current) {
			if (inline) {
				const list = root.current?.closest<HTMLElement>("[data-model-menu-scroll]");
				if (list) list.scrollTop = 0;
			}
			if (providers && !inline && input.current === document.activeElement) return;
			focusPanel(panel.current);
		} else if (previous && input.current !== document.activeElement) {
			const entry = Array.from(
				root.current?.querySelectorAll<HTMLElement>("[data-model-row]") ?? [],
			).find((row) => row.dataset.modelRow === previous);
			const target = entry?.matches("button")
				? entry
				: entry?.querySelector<HTMLElement>("button:not(:disabled)");
			target?.focus({ preventScroll: true });
		}
	}, [opened, root, panel, browse, editing, inline, providers]);

	function keyboard(event: KeyboardEvent<HTMLDivElement>) {
		if (editing || event.defaultPrevented) return;
		if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
			event.stopPropagation();
			return;
		}
		if (event.altKey || event.metaKey || event.ctrlKey) return;
		const key = event.key;
		const target = event.target as HTMLElement;
		const searching = target === input.current;
		const side = !!panel.current?.contains(target);
		const list = side ? panel.current : header.current?.parentElement;
		if (!list) return;
		const take = () => {
			event.stopPropagation();
			event.preventDefault();
		};
		if (browse && (key === "Escape" || (key === "ArrowLeft" && !searching))) {
			take();
			back();
			return;
		}
		if (searching && key !== "Escape") event.stopPropagation();
		if (
			key === "ArrowDown" ||
			key === "ArrowUp" ||
			(!searching && (key === "End" || key === "Home"))
		) {
			take();
			const items = Array.from(list.querySelectorAll<HTMLElement>(choices));
			const row = target.closest("[data-model-row]");
			const at = items.findIndex((item) => item === target || row?.contains(item));
			const next =
				key === "Home"
					? 0
					: key === "End"
						? items.length - 1
						: key === "ArrowDown"
							? at + 1
							: at === -1
								? items.length - 1
								: at - 1;
			if (next < 0 && !side) input.current?.focus({ preventScroll: true });
			else showChoice(items[next]);
			return;
		}
		if (key === "ArrowRight" && !side) {
			if (
				searching &&
				input.current &&
				(input.current.selectionEnd !== filter.length ||
					input.current.selectionStart !== filter.length)
			)
				return;
			const item = searching ? list.querySelector<HTMLElement>(choices) : target;
			const origin = item?.closest<HTMLElement>("[data-model-row]");
			const next = origin?.matches("[data-provider]")
				? origin
				: origin?.querySelector<HTMLElement>("[data-model-sources]");
			if (next) {
				take();
				if (providers) showChoice(next);
				next.click();
			}
			return;
		}
		if (key === "ArrowRight" && target.hasAttribute("data-model-auto")) {
			take();
			list.querySelector<HTMLElement>("[data-routing-priority]")?.click();
			return;
		}
		if (key === "Enter" && searching) {
			take();
			// Without a filter nothing is highlighted: the first row (follow default) was not asked for.
			// A repeat is the Enter that opened the menu, still held down.
			if (!filter.trim() || event.repeat) return;
			const first = list.querySelector<HTMLElement>(choices);
			if (providers) showChoice(first);
			first?.click();
			return;
		}
		if (!searching && (key === "Backspace" || (key.length === 1 && key !== " "))) {
			take();
			changeFilter(key === "Backspace" ? filter.slice(0, -1) : filter + key);
			window.requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
		}
	}
	return { selected, header, input, keyboard, composing, scroll, focusPanel };
}
