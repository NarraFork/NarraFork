/**
 * Window Controls Overlay for a dock whose top tab strips are the window's title bar: the page
 * root is a title-bar page (`lib/wco-titlebar.ts:useWcoTitlebarRows`), so the strips that touch
 * its top edge become title-bar rows. Shared by every dock that fills a title-bar page: the
 * session page (`narrator/dock/NarratorDock.tsx`, the chat panel primary) and the Outline page
 * (`outline-dock/OutlinePageDock.tsx`, the page's main panel primary).
 *
 * The primary panel's group stays in the title bar: its strip (or header) is a title-bar row, and
 * at the window's right edge it pads itself clear of the window buttons (wco.css). The groups to
 * its right that reach the title bar's height drop below it instead (`data-nf-wco-below-controls`,
 * a drag band as tall as the title bar above their own tabs): their strips are not title-bar rows,
 * so no tab, close button or overflow menu sits under the window buttons. Groups left of the
 * primary or below the title bar are left as they are. Inert without the overlay, on narrow
 * windows and in fullscreen.
 *
 * The primary group drops below too when its tab strip cannot hold its controls beside the
 * window buttons (`primaryStripFits`): squeezed against the right edge (a side panel dragged to
 * its left, the group narrowed to Dockview's minimum and remembered so), the strip's end padding
 * would leave its tab and overflow menu under the buttons. Widened again, it rejoins the title
 * bar. A primary whose strip is hidden (the session's chat alone in its group) keeps its own
 * header in the title bar.
 *
 * A tab strip joining or leaving the title bar changes height (the overlay's height plus one, or
 * the ordinary panel header's), which Dockview does not see: its group is laid out again next
 * frame so the always-rendered content layers, positioned outside the group, follow the strip.
 */
import type { DockviewApi, DockviewGroupPanel } from "dockview-react";
import { WCO_ATTRIBUTE, type WcoControlsSide } from "../../lib/wco";
import {
	readTitlebarControls,
	titlebarRowFits,
	WCO_BELOW_CONTROLS_ATTRIBUTE,
} from "../../lib/wco-titlebar";

const INSET_PROPERTY = "--nf-dock-wco-inset";
/** Set by `useWcoTitlebarRows` on a tab strip in the title bar (its height changes with it). */
const TITLEBAR_ROW_ATTRIBUTE = "data-nf-titlebar-row";
const TAB_STRIP_CLASS = "dv-tabs-and-actions-container";
const EDGE_EPSILON_PX = 1;
/**
 * Room kept for the tab-overflow button in a strip with more than one tab, measured or not: it only
 * appears once the tabs overflow, so counting it only then would flip the decision with it.
 */
export const DOCK_OVERFLOW_RESERVE_PX = 40;

/**
 * Whether a group's visible tab strip holds its controls in the title bar beside the window
 * buttons: the active tab at its full width, the overflow button's reserve when there are other
 * tabs, and the strip's own actions (`titlebarRowFits`, the rule title-bar pages use). Measured
 * from the group's box, which dropping below does not change, so the decision does not flip with
 * it. A hidden strip, or no overlay, fits.
 */
export function primaryStripFits(group: DockviewGroupPanel, rect: DOMRect): boolean {
	const document = group.element.ownerDocument;
	const strip = group.element.querySelector<HTMLElement>(`.${TAB_STRIP_CLASS}`);
	const view = document.defaultView;
	if (!strip || !view || strip.getBoundingClientRect().height <= 0) return true;
	const controls = readTitlebarControls(document);
	if (!controls) return true;
	const active = strip.querySelector<HTMLElement>(".dv-tab.dv-active-tab");
	let needed = active ? Math.max(active.offsetWidth, active.scrollWidth) : 0;
	if (group.panels.length > 1) needed += DOCK_OVERFLOW_RESERVE_PX;
	for (const actions of strip.querySelectorAll<HTMLElement>(
		":scope > .dv-pre-actions-container, :scope > .dv-left-actions-container, :scope > .dv-right-actions-container",
	)) {
		for (const child of actions.children) {
			if (child.classList.contains("dv-tabs-overflow-dropdown-root")) continue;
			needed += child.getBoundingClientRect().width;
		}
	}
	const style = view.getComputedStyle(strip);
	const padStart = Number.parseFloat(style.paddingLeft) || 0;
	return titlebarRowFits(
		{
			left: rect.left,
			right: rect.right,
			contentLeft: rect.left + padStart,
			contentRight: rect.left + padStart + needed,
			padStart,
			padEnd: 0,
			needed,
		},
		{ end: rect.right >= controls.windowWidth - EDGE_EPSILON_PX, start: false },
		controls,
	);
}
const measurements = new WeakMap<Window, { side: WcoControlsSide; bottom: number }>();

interface OverlayGeometry {
	visible: boolean;
	getTitlebarAreaRect(): { x: number; y: number; height: number };
	addEventListener?(type: string, listener: () => void): void;
	removeEventListener?(type: string, listener: () => void): void;
}

/** Drop the groups right of `primaryPanelId`'s group below the title bar; returns the unbinding. */
export function bindDockWcoControls(api: DockviewApi, primaryPanelId: string): { dispose(): void } {
	const document = api.getPanel(primaryPanelId)?.group.element.ownerDocument;
	const window = document?.defaultView;
	if (!document || !window) return { dispose() {} };

	const html = document.documentElement;
	const overlay = (window.navigator as Navigator & { windowControlsOverlay?: OverlayGeometry })
		.windowControlsOverlay;
	const mode = window.matchMedia("(display-mode: window-controls-overlay)");
	const desktop = window.matchMedia("(min-width: 48em)");
	const fullscreen = window.matchMedia("(display-mode: fullscreen)");
	const groups = new Map<HTMLElement, DockviewGroupPanel>();
	const contents = new Set<HTMLElement>();
	const previous = measurements.get(window);
	let lastSide: WcoControlsSide | null = previous?.side ?? null;
	let titlebarBottom = previous?.bottom ?? 40;
	let frame: number | null = null;
	let disposed = false;

	const update = () => {
		const visible = overlay?.visible === true;
		if (visible) {
			try {
				const rect = overlay.getTitlebarAreaRect();
				// 切换标签期间几何可能暂时为零，跨会话重挂载也沿用有效测量。
				if (Number.isFinite(rect.height) && rect.height > 0) {
					lastSide = rect.x > 0 ? "left" : "right";
					titlebarBottom = Math.max(0, rect.y || 0) + rect.height;
					measurements.set(window, { side: lastSide, bottom: titlebarBottom });
				}
			} catch {
				lastSide ??= "right";
			}
		}
		const side = lastSide ?? html.getAttribute(WCO_ATTRIBUTE) ?? "right";
		const enabled =
			desktop.matches &&
			!fullscreen.matches &&
			!document.fullscreenElement &&
			side === "right" &&
			(visible || mode.matches || html.getAttribute(WCO_ATTRIBUTE) === "right");
		const primary = api.getPanel(primaryPanelId)?.group;
		// Ordinary browser tabs still receive Dockview layout events. Do not force
		// a geometry read there; the empty inset map below still clears old marks.
		const primaryRect = enabled ? primary?.element.getBoundingClientRect() : undefined;
		const insets = new Map<DockviewGroupPanel, number>();
		if (enabled && primaryRect) {
			for (const group of api.groups) {
				if (group === primary || group.api.location.type !== "grid") continue;
				const rect = group.element.getBoundingClientRect();
				if (
					rect.width > 0 &&
					rect.left >= primaryRect.right - EDGE_EPSILON_PX &&
					rect.top < titlebarBottom + 1 &&
					rect.bottom > titlebarBottom
				) {
					// 以视口坐标计算，不能假定组的 top 为零。
					insets.set(group, titlebarBottom + 1 - rect.top);
				}
			}
			if (
				primary &&
				primary.api.location.type === "grid" &&
				primaryRect.width > 0 &&
				primaryRect.top < titlebarBottom + 1 &&
				primaryRect.bottom > titlebarBottom &&
				!primaryStripFits(primary, primaryRect)
			) {
				insets.set(primary, titlebarBottom + 1 - primaryRect.top);
			}
		}

		const changed = new Set<DockviewGroupPanel>();
		for (const [element, group] of groups) {
			if (insets.has(group)) continue;
			element.removeAttribute(WCO_BELOW_CONTROLS_ATTRIBUTE);
			element.style.removeProperty(INSET_PROPERTY);
			groups.delete(element);
			if (api.groups.includes(group)) changed.add(group);
		}
		const nextContents = new Set<HTMLElement>();
		for (const [group, inset] of insets) {
			const element = group.element;
			const value = `${inset}px`;
			if (element.style.getPropertyValue(INSET_PROPERTY) !== value || !groups.has(element)) {
				element.style.setProperty(INSET_PROPERTY, value);
				element.setAttribute(WCO_BELOW_CONTROLS_ATTRIBUTE, "");
				groups.set(element, group);
				changed.add(group);
			}
			// always-rendered 内容不在 group 内，须独立排除标题栏横向避让。
			for (const panel of group.panels) {
				const content = panel.view.content.element.closest<HTMLElement>(".dv-render-overlay");
				if (!content) continue;
				nextContents.add(content);
				if (!contents.has(content)) content.setAttribute(WCO_BELOW_CONTROLS_ATTRIBUTE, "");
			}
		}
		for (const content of contents) {
			if (!nextContents.has(content)) content.removeAttribute(WCO_BELOW_CONTROLS_ATTRIBUTE);
		}
		contents.clear();
		for (const content of nextContents) contents.add(content);
		// Dockview 根据内容锚点重定位独立 overlay，只重新布局受影响的工具组。
		for (const group of changed) group.layout(group.api.width, group.api.height);
	};

	const schedule = () => {
		if (disposed || frame !== null) return;
		frame = window.requestAnimationFrame(() => {
			frame = null;
			update();
		});
	};
	const subscriptions = [api.onDidLayoutChange(schedule), api.onDidActivePanelChange(schedule)];
	const mutations = new window.MutationObserver(schedule);
	mutations.observe(html, { attributes: true, attributeFilter: [WCO_ATTRIBUTE] });
	// Strips whose title-bar mark changed: their groups are laid out again on the next frame, after
	// the mark's CSS has resized the strip.
	const resized = new Set<DockviewGroupPanel>();
	let relayoutFrame: number | null = null;
	const relayout = () => {
		relayoutFrame = null;
		for (const group of resized) {
			if (group.element.isConnected && api.groups.includes(group)) {
				group.layout(group.api.width, group.api.height);
			}
		}
		resized.clear();
	};
	const rows = new window.MutationObserver((records) => {
		for (const record of records) {
			const strip = record.target as HTMLElement;
			if (!strip.classList?.contains(TAB_STRIP_CLASS)) continue;
			const group = api.groups.find((candidate) => candidate.element.contains(strip));
			if (group) resized.add(group);
		}
		if (resized.size > 0 && relayoutFrame === null && !disposed)
			relayoutFrame = window.requestAnimationFrame(relayout);
	});
	const surface =
		api.getPanel(primaryPanelId)?.group.element.closest(".dv-dockview") ?? document.body;
	rows.observe(surface, {
		attributes: true,
		subtree: true,
		attributeFilter: [TITLEBAR_ROW_ATTRIBUTE],
	});
	overlay?.addEventListener?.("geometrychange", schedule);
	for (const media of [mode, desktop, fullscreen]) media.addEventListener("change", schedule);
	window.addEventListener("resize", schedule);
	document.addEventListener("fullscreenchange", schedule);
	update();

	return {
		dispose() {
			if (disposed) return;
			disposed = true;
			if (frame !== null) window.cancelAnimationFrame(frame);
			if (relayoutFrame !== null) window.cancelAnimationFrame(relayoutFrame);
			resized.clear();
			for (const subscription of subscriptions) subscription.dispose();
			mutations.disconnect();
			rows.disconnect();
			overlay?.removeEventListener?.("geometrychange", schedule);
			for (const media of [mode, desktop, fullscreen])
				media.removeEventListener("change", schedule);
			window.removeEventListener("resize", schedule);
			document.removeEventListener("fullscreenchange", schedule);
			for (const element of groups.keys()) {
				element.removeAttribute(WCO_BELOW_CONTROLS_ATTRIBUTE);
				element.style.removeProperty(INSET_PROPERTY);
			}
			for (const content of contents) content.removeAttribute(WCO_BELOW_CONTROLS_ATTRIBUTE);
			// Clearing the exclusion also lets useWcoTitlebarRows restore the header
			// height next frame. Relayout then: Dockview measures its content anchor
			// in the following frame, after both CSS changes have settled.
			const restored = [...groups.values()];
			if (restored.length > 0) {
				window.requestAnimationFrame(() => {
					for (const group of restored) {
						// The surface may have been unmounted or disposed in the meantime.
						if (group.element.isConnected && api.groups.includes(group)) {
							group.layout(group.api.width, group.api.height);
						}
					}
				});
			}
			groups.clear();
			contents.clear();
		},
	};
}
