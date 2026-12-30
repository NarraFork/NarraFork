import { type RefObject, useCallback, useContext, useEffect, useEffectEvent } from "react";
import { IS_MAC } from "../../../lib/app-shortcuts";
import { DockviewSurfaceApiContext } from "../../dockview/surface-api";

type NarratorShortcutKeyEvent = Pick<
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

function primaryModifier(event: NarratorShortcutKeyEvent, isMac: boolean) {
	if (event.defaultPrevented || event.isComposing || event.altKey) return false;
	return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function isFocusComposerShortcut(event: NarratorShortcutKeyEvent, isMac = IS_MAC): boolean {
	return (
		primaryModifier(event, isMac) &&
		event.shiftKey &&
		(event.key.toLowerCase() === "l" || event.code === "KeyL")
	);
}

export function isInterruptNarratorShortcut(
	event: NarratorShortcutKeyEvent,
	isMac = IS_MAC,
): boolean {
	return (
		primaryModifier(event, isMac) &&
		!event.shiftKey &&
		!event.repeat &&
		(event.key === "." || event.code === "Period")
	);
}

/** Tab can move into another visible panel without changing Dockview's active panel. */
export function useNarratorShortcutOwner(panelRootRef: RefObject<HTMLElement | null>) {
	const surface = useContext(DockviewSurfaceApiContext);
	return useCallback(
		(target: Element | null) => {
			const root = panelRootRef.current;
			if (!root) return false;
			const focused = target?.closest?.("[data-narrator-panel]");
			if (focused) return focused === root;
			return !surface || !!surface.current?.activePanel?.view.content.element.contains(root);
		},
		[panelRootRef, surface],
	);
}

export function useNarratorKeyboardShortcuts({
	panelRootRef,
	composerRef,
	canFocusComposer,
	canInterrupt,
	onInterrupt,
	isMac = IS_MAC,
}: {
	panelRootRef: RefObject<HTMLElement | null>;
	composerRef: RefObject<{ focus(): void } | null>;
	canFocusComposer: boolean;
	canInterrupt: boolean;
	onInterrupt: () => void;
	isMac?: boolean;
}) {
	const ownsShortcut = useNarratorShortcutOwner(panelRootRef);
	const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
		const focus = canFocusComposer && isFocusComposerShortcut(event, isMac);
		const interrupt = canInterrupt && isInterruptNarratorShortcut(event, isMac);
		if ((!focus && !interrupt) || event.keyCode === 229) return;
		if (!ownsShortcut(event.target as Element | null)) return;
		if (panelRootRef.current?.ownerDocument.querySelector('[aria-modal="true"]')) return;
		if (focus && !composerRef.current) return;
		event.preventDefault();
		if (interrupt) onInterrupt();
		else composerRef.current?.focus();
	});

	useEffect(() => {
		const listener = (event: KeyboardEvent) => onKeyDown(event);
		window.addEventListener("keydown", listener);
		return () => window.removeEventListener("keydown", listener);
	}, []);
}
