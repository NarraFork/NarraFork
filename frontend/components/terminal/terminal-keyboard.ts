const FOCUSABLE_SELECTOR = [
	"button:not([disabled])",
	"a[href]",
	"input:not([disabled])",
	"select:not([disabled])",
	"textarea:not([disabled])",
	'[tabindex]:not([tabindex="-1"])',
].join(", ");

export interface TerminalKeyHandlerTarget {
	blur: () => void;
	element?: HTMLElement | null;
	getSelection: () => string;
	clearSelection: () => void;
	cols: number;
	rows: number;
	buffer: {
		active: {
			cursorX: number;
			cursorY: number;
		};
	};
}

/**
 * Shift+Escape exits the xterm focus trap without sending Escape to the PTY.
 */
export function isTerminalEscapeFocusShortcut(e: KeyboardEvent): boolean {
	return e.key === "Escape" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
}

type FindDockTab = (element: HTMLElement) => HTMLElement | null | undefined;

function tryFocusOutsideTerminal(el: HTMLElement): boolean {
	if (el.closest('.xterm, [hidden], [inert], [aria-hidden="true"]')) return false;
	el.focus();
	return el.ownerDocument.activeElement === el;
}

/** Prefer the terminal's own tab, then a nearby control outside every PTY. */
export function escapeTerminalFocus(
	term: Pick<TerminalKeyHandlerTarget, "blur" | "element">,
	findDockTab?: FindDockTab,
): HTMLElement | null {
	const boundary = term.element;
	term.blur();
	if (!boundary) return null;

	const tab =
		findDockTab?.(boundary) ??
		boundary.closest(".dv-groupview")?.querySelector<HTMLElement>(".dv-tab.dv-active-tab");
	if (tab && tryFocusOutsideTerminal(tab)) return tab;

	for (let branch = boundary; branch.parentElement; branch = branch.parentElement) {
		for (const candidate of branch.parentElement.querySelectorAll<HTMLElement>(
			FOCUSABLE_SELECTOR,
		)) {
			if (!branch.contains(candidate) && tryFocusOutsideTerminal(candidate)) return candidate;
		}
	}
	return null;
}

/**
 * Custom key event handler for xterm's `attachCustomKeyEventHandler`.
 * Returning `false` tells xterm not to process the event (letting browser/app
 * handlers run or preventing PTY input).
 */
export function createTerminalKeyEventHandler({
	term,
	findDockTab,
	onCopySelection,
	onOpenPastePopover,
}: {
	term: TerminalKeyHandlerTarget;
	findDockTab?: FindDockTab;
	onCopySelection: (selection: string) => void;
	onOpenPastePopover: (pos: { top: number; left: number }) => void;
}): (e: KeyboardEvent) => boolean {
	return (e) => {
		if (e.type !== "keydown") return true;
		// Capture handlers claim app shortcuts only when they can perform the action.
		if (e.defaultPrevented) return false;

		if (isTerminalEscapeFocusShortcut(e)) {
			e.preventDefault();
			escapeTerminalFocus(term, findDockTab);
			return false;
		}

		if (e.shiftKey || e.altKey || e.metaKey || !e.ctrlKey) return true;

		if (e.key === "c") {
			const sel = term.getSelection();
			if (sel) {
				onCopySelection(sel);
				term.clearSelection();
				return false;
			}
		}

		if (e.key === "v") {
			e.preventDefault();
			// Position popover near the cursor in the terminal
			const screenEl = term.element?.querySelector(".xterm-screen");
			if (screenEl) {
				const rect = screenEl.getBoundingClientRect();
				const cellW = rect.width / term.cols;
				const cellH = rect.height / term.rows;
				const cursorX = term.buffer.active.cursorX;
				const cursorY = term.buffer.active.cursorY;
				onOpenPastePopover({
					top: rect.top + cursorY * cellH,
					left: rect.left + cursorX * cellW,
				});
			}
			return false;
		}

		return true;
	};
}
