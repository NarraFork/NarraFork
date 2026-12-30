import type { DockviewApi } from "dockview-react";
import { type RefObject, useEffect } from "react";
import { listenForAppShortcut } from "../../../lib/app-shortcuts";

export type DockviewPanelSwitchIntent =
	{ kind: "cycle"; delta: -1 | 1 } | { kind: "index"; index: number };

export type DockviewPanelSwitchKeyEvent = Pick<
	KeyboardEvent,
	| "ctrlKey"
	| "altKey"
	| "metaKey"
	| "shiftKey"
	| "key"
	| "code"
	| "isComposing"
	| "defaultPrevented"
>;

const DIGIT_CODE_RE = /^Digit([1-9])$/;

export function parseDockviewPanelSwitchIntent(
	event: DockviewPanelSwitchKeyEvent,
): DockviewPanelSwitchIntent | null {
	if (event.defaultPrevented || event.isComposing) return null;
	if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) return null;

	if (event.key === "ArrowRight" || event.code === "ArrowRight") {
		return { kind: "cycle", delta: 1 };
	}
	if (event.key === "ArrowLeft" || event.code === "ArrowLeft") {
		return { kind: "cycle", delta: -1 };
	}

	const digitMatch = DIGIT_CODE_RE.exec(event.code);
	if (digitMatch) {
		return { kind: "index", index: Number(digitMatch[1]) - 1 };
	}

	return null;
}

/**
 * Resolve which panel should become active for a given switch intent, wrapping
 * around for prev/next cycling and ignoring out-of-range numeric indices.
 */
export function resolveDockviewSwitchTarget<TPanel extends { api: { id: string } }>(
	panels: readonly TPanel[],
	activePanelId: string | null | undefined,
	intent: DockviewPanelSwitchIntent,
): TPanel | null {
	if (panels.length === 0) return null;

	if (intent.kind === "index") {
		if (intent.index < 0 || intent.index >= panels.length) return null;
		return panels[intent.index] ?? null;
	}

	if (panels.length === 1) return panels[0] ?? null;

	const currentIndex = activePanelId
		? panels.findIndex((panel) => panel.api.id === activePanelId)
		: -1;
	if (currentIndex < 0) {
		return intent.delta > 0 ? (panels[0] ?? null) : (panels[panels.length - 1] ?? null);
	}

	const nextIndex = (currentIndex + intent.delta + panels.length) % panels.length;
	return panels[nextIndex] ?? null;
}

export function useDockviewPanelKeyboardSwitch(
	apiRef: RefObject<DockviewApi | null>,
	enabled = true,
): void {
	useEffect(() => {
		if (!enabled) return;
		const onKeyDown = (event: KeyboardEvent) => {
			const intent = parseDockviewPanelSwitchIntent(event);
			if (!intent) return;
			if (event.getModifierState?.("AltGraph")) return;
			if (document.querySelector('[aria-modal="true"]')) return;

			const api = apiRef.current;
			if (!api) return;

			const target = resolveDockviewSwitchTarget(api.panels, api.activePanel?.api.id, intent);
			if (!target) return;

			event.preventDefault();
			target.api.setActive();
			const tab = target.view.tab.element.closest<HTMLElement>(".dv-tab");
			tab?.focus();
			if (!tab || tab.ownerDocument.activeElement !== tab) {
				const content = target.view.content.element;
				content.tabIndex = -1;
				content.focus();
			}
		};

		return listenForAppShortcut(onKeyDown);
	}, [apiRef, enabled]);
}
