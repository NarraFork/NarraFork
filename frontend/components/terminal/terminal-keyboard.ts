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

/**
 * Global application shortcuts that xterm must not swallow so window-level
 * keydown listeners receive them:
 * - Ctrl+K / Cmd+K (search)
 * - Ctrl+` (new session)
 * - Ctrl+ArrowUp / Ctrl+ArrowDown (navigation)
 */
export function isTerminalPassthroughShortcut(e: KeyboardEvent): boolean {
	if (e.shiftKey || e.altKey) return false;
	if ((e.ctrlKey || e.metaKey) && !(e.ctrlKey && e.metaKey) && e.key.toLowerCase() === "k") {
		return true;
	}
	if (e.ctrlKey && !e.metaKey) {
		if (e.code === "Backquote" || e.key === "`") return true;
		if (e.key === "ArrowUp" || e.key === "ArrowDown") return true;
	}
	return false;
}

function isFocusableCandidate(el: Element, boundary: Element): el is HTMLElement {
	if (el === boundary || boundary.contains(el)) return false;
	if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return false;
	return typeof (el as HTMLElement).focus === "function";
}

/**
 * Blur xterm and move keyboard focus out of the terminal to the enclosing
 * dockview tab (if present) or the nearest focusable element outside xterm.
 * Falls back to `term.blur()` alone when no external focusable target exists.
 */
export function escapeTerminalFocus(
	term: Pick<TerminalKeyHandlerTarget, "blur" | "element">,
	container?: HTMLElement | null,
): HTMLElement | null {
	term.blur();
	const boundary = term.element ?? container ?? null;
	if (!boundary) return null;

	const groupView = boundary.closest(".dv-groupview");
	if (groupView) {
		const tab =
			groupView.querySelector(".dv-tab.dv-active-tab") ?? groupView.querySelector(".dv-tab");
		if (tab && isFocusableCandidate(tab, boundary)) {
			tab.focus();
			return tab;
		}
	}

	let ancestor = boundary.parentElement;
	while (ancestor) {
		for (const candidate of ancestor.querySelectorAll(FOCUSABLE_SELECTOR)) {
			if (isFocusableCandidate(candidate, boundary)) {
				candidate.focus();
				return candidate;
			}
		}
		ancestor = ancestor.parentElement;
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
	container,
	onCopySelection,
	onOpenPastePopover,
}: {
	term: TerminalKeyHandlerTarget;
	container?: HTMLElement | null;
	onCopySelection: (selection: string) => void;
	onOpenPastePopover: (pos: { top: number; left: number }) => void;
}): (e: KeyboardEvent) => boolean {
	return (e) => {
		if (e.type !== "keydown") return true;

		if (isTerminalEscapeFocusShortcut(e)) {
			e.preventDefault();
			escapeTerminalFocus(term, container);
			return false;
		}

		if (isTerminalPassthroughShortcut(e)) {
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
