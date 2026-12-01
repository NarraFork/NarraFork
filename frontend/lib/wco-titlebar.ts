/**
 * Window Controls Overlay: let a page's own top row be the title bar.
 *
 * By default a page sits below `.nf-wco-main-strip`, an empty drag strip as tall as the
 * overlay (styles/wco.css). Pages whose top edge is already a row of headers (the session
 * page: its chat header, tool panel headers and dockview tab strips) opt out with
 * `data-nf-wco-titlebar` on their root and call this hook. It marks every header that
 * touches the root's top edge:
 *
 *   - `data-nf-titlebar-row`: the header is in the title bar; its blank area drags the
 *     window, its controls stay clickable (CSS in wco.css);
 *   - `data-nf-titlebar-end`: it also reaches the right edge, so it pads itself clear of
 *     the window buttons there;
 *   - `data-nf-titlebar-start`: it reaches the left edge (macOS buttons over a collapsed
 *     sidebar).
 *
 * Panels move, split and resize, so the marks are recomputed (once per frame at most)
 * on layout changes inside the root. Everything is inert without the overlay.
 *
 * A root that also carries `data-nf-wco-titlebar-fit` (/messages, the bot page) only joins the
 * title bar while every row's controls fit beside the window buttons. A column too narrow for
 * that (a 130 px room column under a 138 px button inset beside a wide sidebar) would put them
 * under the buttons, so instead the hook marks the root `data-nf-wco-titlebar-below`: its rows
 * stay ordinary headers below a band of the title bar's height that drags the window (wco.css),
 * as they sat below the shell's strip before the page joined the title bar. The decision comes
 * from measured geometry (`titlebarRowFits`): the buttons' span, each row's box, and what its
 * contents need (`data-nf-titlebar-shrink` on a growing child, the title, names its floor).
 *
 * While such a root is mounted the hook also sets `data-nf-wco-titlebar-page` on <html>,
 * which hides the shell's own drag strips (wco.css). A `.nf-app-shell:has(...)` selector
 * did that before, but Chrome then re-matched it on every node inserted anywhere in the
 * shell and recalculated the style of the whole page each time the session list scrolled.
 */

import { useEffect, useState } from "react";
import { WCO_ATTRIBUTE, type WcoControlsSide } from "./wco";

/**
 * Rows that can sit in the title bar: chat/panel headers, dockview tab strips, and any
 * page row that opts in with `data-nf-titlebar-candidate` (the workspace toolbar).
 */
export const WCO_TITLEBAR_ROW_SELECTOR =
	"[data-narrator-header-layout], .nf-panel-header, .dv-tabs-and-actions-container, [data-nf-titlebar-candidate]";

export const WCO_BELOW_CONTROLS_ATTRIBUTE = "data-nf-wco-below-controls";

export const WCO_TITLEBAR_ROOT_ATTRIBUTE = "data-nf-wco-titlebar";
/** On <html> while a mounted page root carries `data-nf-wco-titlebar`. */
export const WCO_TITLEBAR_PAGE_ATTRIBUTE = "data-nf-wco-titlebar-page";
/** On a title-bar root: its rows join the title bar only while they fit beside the buttons. */
export const WCO_TITLEBAR_FIT_ATTRIBUTE = "data-nf-wco-titlebar-fit";
/** Set by the hook on a fit root whose rows do not fit: they sit below a drag band instead. */
export const WCO_TITLEBAR_BELOW_ATTRIBUTE = "data-nf-wco-titlebar-below";
/**
 * On a row's growing child (its title): the least width, in px, it needs beside the window
 * buttons. Children without it count at their drawn width.
 */
export const WCO_TITLEBAR_SHRINK_ATTRIBUTE = "data-nf-titlebar-shrink";
/** The narrowest a row's title may become beside the window buttons (a few characters). */
export const WCO_TITLEBAR_TITLE_MIN_WIDTH = 56;

const titlebarPages = new Set<HTMLElement>();

function syncTitlebarPageAttribute(): void {
	document.documentElement.toggleAttribute(WCO_TITLEBAR_PAGE_ATTRIBUTE, titlebarPages.size > 0);
}

const MARKS = ["data-nf-titlebar-row", "data-nf-titlebar-end", "data-nf-titlebar-start"] as const;
/** Sub-pixel layout tolerance. */
const EDGE_EPSILON_PX = 1;
/** The gap wco.css keeps between an edge row's contents and the window buttons. */
const CONTROLS_GUTTER_PX = 8;

interface Rect {
	top: number;
	left: number;
	right: number;
}

/** Which marks a row gets, from its rect and the root's. Pure, for tests. */
export function titlebarMarksFor(
	row: Rect,
	root: Rect,
): { row: boolean; end: boolean; start: boolean } {
	const atTop = Math.abs(row.top - root.top) <= EDGE_EPSILON_PX;
	return {
		row: atTop,
		end: atTop && row.right >= root.right - EDGE_EPSILON_PX,
		start: atTop && row.left <= root.left + EDGE_EPSILON_PX,
	};
}

/** The window buttons: which side, and how wide a span of the window they cover. */
export interface TitlebarControls {
	side: WcoControlsSide;
	inset: number;
	windowWidth: number;
}

/**
 * Whether a title-bar row's contents stay clear of the window buttons. Pure, for tests.
 *
 *   - `contentLeft`/`contentRight`: where the row's drawn children start and end;
 *   - `padStart`/`padEnd`: the row's own padding on the side away from the buttons (wco.css
 *     replaces the padding on the buttons' side of an edge row);
 *   - `needed`: what the children need side by side, the title at its floor.
 *
 * An edge row (the end row for buttons on the right, the start row for buttons on the left) pads
 * itself clear of the buttons, so it fits when the room left beside them holds `needed`. Any other
 * row is not padded: it fits only when its contents already end before the buttons.
 */
export function titlebarRowFits(
	row: {
		left: number;
		right: number;
		contentLeft: number;
		contentRight: number;
		padStart: number;
		padEnd: number;
		needed: number;
	},
	marks: { end: boolean; start: boolean },
	controls: TitlebarControls,
): boolean {
	if (controls.inset <= 0) return true;
	if (controls.side === "right") {
		const controlsLeft = controls.windowWidth - controls.inset;
		if (!marks.end) return row.contentRight <= controlsLeft + EDGE_EPSILON_PX;
		const room = controlsLeft - CONTROLS_GUTTER_PX - (row.left + row.padStart);
		return room + EDGE_EPSILON_PX >= row.needed;
	}
	const controlsRight = controls.inset;
	if (!marks.start) return row.contentLeft >= controlsRight - EDGE_EPSILON_PX;
	const room = row.right - row.padEnd - (Math.max(row.left, controlsRight) + CONTROLS_GUTTER_PX);
	return room + EDGE_EPSILON_PX >= row.needed;
}

let insetProbe: HTMLElement | null = null;

/**
 * The window buttons' side and width, resolved from the same variables wco.css pads rows with
 * (`env(titlebar-area-*)` in the app, set directly by the browser fixtures), through a hidden
 * probe outside every page root. Null without the overlay. Also read by the docks
 * (`components/dockview/dock-wco.ts`).
 */
export function readTitlebarControls(doc: Document = document): TitlebarControls | null {
	const side = doc.documentElement.getAttribute(WCO_ATTRIBUTE);
	const view = doc.defaultView;
	if ((side !== "left" && side !== "right") || !view || !doc.body) return null;
	if (!insetProbe?.isConnected || insetProbe.ownerDocument !== doc) {
		insetProbe = doc.createElement("div");
		insetProbe.setAttribute("aria-hidden", "true");
		insetProbe.style.cssText =
			"position:fixed;top:0;left:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;box-sizing:content-box;padding:0;padding-left:var(--nf-wco-inset-left, 0px);width:var(--nf-wco-inset-right, 0px)";
		doc.body.appendChild(insetProbe);
	}
	const style = view.getComputedStyle(insetProbe);
	const inset = Number.parseFloat(side === "right" ? style.width : style.paddingLeft) || 0;
	return { side, inset, windowWidth: view.innerWidth };
}

/** Where a row's drawn children start and end, and what they need side by side. */
function measureRow(row: HTMLElement, rect: DOMRect) {
	const style = getComputedStyle(row);
	let contentLeft = Number.POSITIVE_INFINITY;
	let contentRight = Number.NEGATIVE_INFINITY;
	let needed = 0;
	let count = 0;
	for (const child of row.children) {
		const childStyle = getComputedStyle(child);
		if (childStyle.display === "none" || /^(absolute|fixed)$/.test(childStyle.position)) continue;
		const box = child.getBoundingClientRect();
		const floor = child.getAttribute(WCO_TITLEBAR_SHRINK_ATTRIBUTE);
		count++;
		needed +=
			(floor === null ? box.width : Number(floor) || 0) +
			(Number.parseFloat(childStyle.marginLeft) || 0) +
			(Number.parseFloat(childStyle.marginRight) || 0);
		if (box.width > 0) {
			contentLeft = Math.min(contentLeft, box.left);
			contentRight = Math.max(contentRight, box.right);
		}
	}
	needed += (Number.parseFloat(style.columnGap) || 0) * Math.max(0, count - 1);
	return {
		left: rect.left,
		right: rect.right,
		contentLeft: Number.isFinite(contentLeft) ? contentLeft : rect.right,
		contentRight: Number.isFinite(contentRight) ? contentRight : rect.left,
		padStart: Number.parseFloat(style.paddingLeft) || 0,
		padEnd: Number.parseFloat(style.paddingRight) || 0,
		needed,
	};
}

/** Recompute the marks; whether any attribute changed (their CSS can move what was measured). */
function apply(root: HTMLElement): boolean {
	const rootRect = root.getBoundingClientRect();
	const fit = root.hasAttribute(WCO_TITLEBAR_FIT_ATTRIBUTE);
	// Below the buttons the rows start under the band (the root's top padding), and are measured
	// from there, so the decision does not flip back and forth with its own band.
	const top = fit
		? rootRect.top +
			(Number.parseFloat(getComputedStyle(root).paddingTop) || 0) +
			(Number.parseFloat(getComputedStyle(root).borderTopWidth) || 0)
		: rootRect.top;
	const edges = { top, left: rootRect.left, right: rootRect.right };
	const rows = [...root.querySelectorAll<HTMLElement>(WCO_TITLEBAR_ROW_SELECTOR)].map((el) => {
		// A tab strip nested in a hidden group, or a header of a parked panel.
		const rect = el.getBoundingClientRect();
		const marks =
			rect.height > 0 && !el.closest(`[${WCO_BELOW_CONTROLS_ATTRIBUTE}]`)
				? titlebarMarksFor(rect, edges)
				: { row: false, end: false, start: false };
		return { el, rect, marks };
	});
	let below = false;
	if (fit) {
		const controls = readTitlebarControls();
		below =
			!!controls &&
			rows.some(
				({ el, rect, marks }) =>
					marks.row && !titlebarRowFits(measureRow(el, rect), marks, controls),
			);
	}
	let changed = root.hasAttribute(WCO_TITLEBAR_BELOW_ATTRIBUTE) !== below;
	root.toggleAttribute(WCO_TITLEBAR_BELOW_ATTRIBUTE, below);
	for (const { el, marks } of rows) {
		const next = below ? { row: false, end: false, start: false } : marks;
		for (const [mark, on] of [
			["data-nf-titlebar-row", next.row],
			["data-nf-titlebar-end", next.end],
			["data-nf-titlebar-start", next.start],
		] as const) {
			if (el.hasAttribute(mark) !== on) changed = true;
			el.toggleAttribute(mark, on);
		}
	}
	return changed;
}

function clear(root: HTMLElement): void {
	root.removeAttribute(WCO_TITLEBAR_BELOW_ATTRIBUTE);
	for (const mark of MARKS) {
		for (const el of root.querySelectorAll(`[${mark}]`)) el.removeAttribute(mark);
	}
}

/**
 * Passes in a row after one that changed a mark: the marks' CSS (an edge row's padding, the
 * band) moves what the next pass measures. Marks follow geometry, so this settles within one
 * or two; the bound only guards against a layout that never does.
 */
const MAX_SETTLE_PASSES = 2;

/**
 * Mark `root`'s title-bar rows while `enabled`; returns the ref callback for the root.
 *
 * A ref callback, not a ref object: the session page remounts its root on every switch
 * to another session (its provider is keyed by session), and an effect watching a ref
 * object's `.current` never sees the new element. It kept observing the detached old
 * root, so after the first switch no header was in the title bar any more. Tracking the
 * element in state rebinds to each new root.
 */
export function useWcoTitlebarRows(enabled: boolean): (el: HTMLElement | null) => void {
	const [root, setRoot] = useState<HTMLElement | null>(null);
	// `enabled` re-runs this after a page toggles the root attribute (the workspace's chrome).
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	useEffect(() => {
		if (!root?.hasAttribute(WCO_TITLEBAR_ROOT_ATTRIBUTE) || typeof document === "undefined") return;
		titlebarPages.add(root);
		syncTitlebarPageAttribute();
		return () => {
			titlebarPages.delete(root);
			syncTitlebarPageAttribute();
		};
	}, [root, enabled]);
	useEffect(() => {
		if (!enabled || !root || typeof window === "undefined") return;
		const html = document.documentElement;
		let frame: number | null = null;
		let settling = 0;
		const schedule = () => {
			if (frame !== null) return;
			frame = requestAnimationFrame(() => {
				frame = null;
				if (!html.hasAttribute(WCO_ATTRIBUTE)) {
					clear(root);
					return;
				}
				// Observer callbacks of the marks' own changes land in this same pass's wake; only
				// the settle count decides whether another pass follows.
				const changed = apply(root);
				settling = changed && settling < MAX_SETTLE_PASSES ? settling + 1 : 0;
				if (settling > 0) schedule();
			});
		};
		const observed = () => {
			settling = 0;
			schedule();
		};
		schedule();

		const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(observed);
		resize?.observe(root);
		// Panels mount, split and move without the root resizing.
		const mutations = new MutationObserver(observed);
		mutations.observe(root, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: [WCO_BELOW_CONTROLS_ATTRIBUTE],
		});
		// The overlay turning on or off (fullscreen, display-mode change).
		const overlay = new MutationObserver(observed);
		overlay.observe(html, { attributes: true, attributeFilter: [WCO_ATTRIBUTE] });
		window.addEventListener("resize", observed);
		return () => {
			if (frame !== null) cancelAnimationFrame(frame);
			resize?.disconnect();
			mutations.disconnect();
			overlay.disconnect();
			window.removeEventListener("resize", observed);
			clear(root);
		};
	}, [root, enabled]);
	return setRoot;
}
