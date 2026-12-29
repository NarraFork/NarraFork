import type { RefObject } from "react";
import { useEffect, useRef } from "react";
import type { NarratorComposerHandle } from "../composer/NarratorComposer";

export type NarratorShortcutKeyEvent = Pick<
	KeyboardEvent,
	| "ctrlKey"
	| "metaKey"
	| "altKey"
	| "shiftKey"
	| "key"
	| "code"
	| "isComposing"
	| "defaultPrevented"
	| "repeat"
>;

export function isMacPlatform(
	nav:
		| { userAgentData?: { platform?: string }; platform?: string }
		| undefined = typeof navigator !== "undefined"
		? (navigator as Navigator & { userAgentData?: { platform?: string } })
		: undefined,
): boolean {
	if (!nav) return false;
	const platform = nav.userAgentData?.platform ?? nav.platform ?? "";
	return /mac|iphone|ipad/i.test(platform);
}

const DEFAULT_IS_MAC = isMacPlatform();

/**
 * `Ctrl+Shift+L` (non-Mac) / `Cmd+Shift+L` (Mac) focuses the composer textarea
 * from anywhere in the Narrator session.
 */
export function isFocusComposerShortcut(
	event: NarratorShortcutKeyEvent,
	isMac = DEFAULT_IS_MAC,
): boolean {
	if (event.defaultPrevented || event.isComposing) return false;
	const primaryMod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
	if (!primaryMod || !event.shiftKey || event.altKey) return false;
	return event.key.toLowerCase() === "l" || event.code === "KeyL";
}

/**
 * `Ctrl+.` (non-Mac) / `Cmd+.` (Mac) interrupts the active narrator run.
 * Ignored on key repeat so holding the chord cannot fire multiple interrupts.
 */
export function isInterruptNarratorShortcut(
	event: NarratorShortcutKeyEvent,
	isMac = DEFAULT_IS_MAC,
): boolean {
	if (event.defaultPrevented || event.isComposing || event.repeat) return false;
	const primaryMod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
	if (!primaryMod || event.shiftKey || event.altKey) return false;
	return event.key === "." || event.code === "Period";
}

/**
 * Decide whether this NarratorPanel instance owns a window-level shortcut.
 *
 * - Focus inside this panel -> owns it.
 * - Focus inside a different `[data-narrator-panel]` -> does not steal it.
 * - Focus outside any narrator panel (e.g. body/sidebar/tab bar) -> owns it on
 *   standalone pages, or when inside the active Dockview group (`.dv-active-group`).
 */
export function isPanelShortcutOwner(
	panelEl: HTMLElement | null,
	target: EventTarget | null,
): boolean {
	if (!panelEl) return false;
	if (target && typeof panelEl.contains === "function") {
		try {
			if (panelEl.contains(target as Node)) return true;
		} catch {
			// Target is not a Node (e.g. Window).
		}
	}

	const targetEl =
		target && typeof (target as Element).closest === "function" ? (target as Element) : null;
	const targetPanel = targetEl?.closest("[data-narrator-panel]");
	if (targetPanel && targetPanel !== panelEl) return false;

	if (panelEl.closest(".dv-groupview")) {
		return panelEl.closest(".dv-active-group") !== null;
	}
	return true;
}

export interface UseNarratorKeyboardShortcutsOptions {
	panelRootRef: RefObject<HTMLDivElement | null>;
	composerRef: RefObject<NarratorComposerHandle | null>;
	canFocusComposer: boolean;
	canInterrupt: boolean;
	onInterrupt: () => void;
	/** Override platform detection (primarily for unit tests). */
	isMac?: boolean;
}

/**
 * Core keyboard shortcuts for a Narrator session:
 * - `Ctrl+Shift+L` / `Cmd+Shift+L`: focus the composer textarea.
 * - `Ctrl+.` / `Cmd+.`: interrupt/stop the running narrator.
 */
export function useNarratorKeyboardShortcuts({
	panelRootRef,
	composerRef,
	canFocusComposer,
	canInterrupt,
	onInterrupt,
	isMac = DEFAULT_IS_MAC,
}: UseNarratorKeyboardShortcutsOptions): void {
	const canFocusComposerRef = useRef(canFocusComposer);
	canFocusComposerRef.current = canFocusComposer;
	const canInterruptRef = useRef(canInterrupt);
	canInterruptRef.current = canInterrupt;
	const onInterruptRef = useRef(onInterrupt);
	onInterruptRef.current = onInterrupt;

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!canFocusComposerRef.current && !canInterruptRef.current) return;

			const focusComposer = isFocusComposerShortcut(event, isMac);
			const interrupt = !focusComposer && isInterruptNarratorShortcut(event, isMac);
			if (!focusComposer && !interrupt) return;

			if (document.querySelector('[aria-modal="true"]')) return;
			if (!isPanelShortcutOwner(panelRootRef.current, event.target)) return;

			if (focusComposer && canFocusComposerRef.current) {
				event.preventDefault();
				composerRef.current?.focus();
				return;
			}

			if (interrupt && canInterruptRef.current) {
				event.preventDefault();
				onInterruptRef.current();
			}
		};

		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [panelRootRef, composerRef, isMac]);
}
