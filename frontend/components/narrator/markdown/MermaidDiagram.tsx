import { ActionIcon, Code, Group, Text, Tooltip } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import {
	MERMAID_COLLAPSED_HEIGHT,
	MERMAID_COLLAPSED_PADDING,
	MERMAID_FIT_MAX_HEIGHT,
} from "@shared/pretext-layout/mermaid-geometry";
import {
	IconArrowsDiagonal,
	IconArrowsMaximize,
	IconArrowsMinimize,
	IconDownload,
} from "@tabler/icons-react";
import {
	type CSSProperties,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { PANZOOM_TOOLTIP_Z, PanZoomStage } from "../../common/PanZoomStage";
import classes from "./MarkdownContent.module.css";
import type { MermaidSizeMode, MermaidViewMemory } from "./mermaid-view-state";

/**
 * Lazily-loaded mermaid renderer. mermaid is a large dependency (~500KB+), so it
 * is only imported the first time a diagram actually needs to render — keeping it
 * out of the first-paint bundle. Modeled on MarkdownContent's loadMathPlugins.
 */

type MermaidApi = {
	initialize: (config: Record<string, unknown>) => void;
	render: (id: string, code: string, svgContainingElement?: Element) => Promise<{ svg: string }>;
};

let mermaidPromise: Promise<MermaidApi | null> | null = null;

function loadMermaid(): Promise<MermaidApi | null> {
	if (!mermaidPromise) {
		mermaidPromise = import("mermaid")
			.then((mod) => {
				const mermaid = mod.default as unknown as MermaidApi;
				// startOnLoad:false — we render programmatically. securityLevel:"strict"
				// escapes any HTML/JS embedded in the diagram source before producing SVG.
				mermaid.initialize({
					startOnLoad: false,
					theme: "dark",
					securityLevel: "strict",
				});
				return mermaid;
			})
			.catch(() => {
				mermaidPromise = null;
				return null;
			});
	}
	return mermaidPromise;
}

/**
 * A shared off-screen sandbox passed to `mermaid.render` as its
 * `svgContainingElement`. Without it, mermaid appends its temporary measuring
 * <div><svg width="100%"> straight to `document.body` in normal flow, which
 * briefly inflates page height and flashes the window scrollbar on every render.
 * Anchoring the temp elements inside this fixed, zero-size, hidden container
 * keeps all measurement work out of the document layout.
 */
let mermaidSandbox: HTMLDivElement | null = null;

function getMermaidSandbox(): HTMLDivElement {
	if (!mermaidSandbox?.isConnected) {
		const el = document.createElement("div");
		el.setAttribute("aria-hidden", "true");
		el.style.position = "fixed";
		el.style.top = "0";
		el.style.left = "0";
		el.style.width = "0";
		el.style.height = "0";
		el.style.overflow = "hidden";
		el.style.visibility = "hidden";
		el.style.pointerEvents = "none";
		document.body.appendChild(el);
		mermaidSandbox = el;
	}
	return mermaidSandbox;
}

/** Diagrams larger than this are not rendered (rendering would be slow/janky). */
const MERMAID_MAX_CHARS = 20_000;

/**
 * Timing of a still-streaming (provisional) diagram. Mutable only so tests can
 * shorten it; production never writes it.
 */
export const mermaidStreamingTimings = {
	/**
	 * Minimum gap between two renders of a streaming source. Every chunk changes
	 * the source, and each mermaid.render blocks the UI thread; with no gap a fast
	 * stream queued a render per token and painted them long after they were stale.
	 * Renders are also coalesced (one in flight, then the newest source).
	 */
	renderIntervalMs: 200,
	/**
	 * A provisional source that fails and then stops changing for this long is
	 * treated as final after all: a reply cut off mid-fence never gets its closing
	 * line, and must not say "generating" forever.
	 */
	stalledSourceMs: 4_000,
};

class MermaidUnavailableError extends Error {}

/**
 * Finished renders by source. A diagram row remounts whenever it scrolls back into
 * the list window, and the live reply's rows are replaced by the committed
 * message's when the stream ends; without this, each remount painted "rendering"
 * for a diagram that had just been on screen. Parse failures are kept too, so a
 * remounted broken diagram goes straight to its fallback.
 */
type CachedRender = { kind: "svg"; svg: string; renderId: string } | { kind: "error" };

const RENDER_CACHE_LIMIT = 48;
/** An entry larger than this is not kept (a few such SVGs would dominate memory). */
const RENDER_CACHE_MAX_SVG_CHARS = 1_000_000;
const renderCache = new Map<string, CachedRender>();

function readRenderCache(code: string): CachedRender | undefined {
	const entry = renderCache.get(code);
	if (entry) {
		// Refresh recency (Map iteration order is insertion order).
		renderCache.delete(code);
		renderCache.set(code, entry);
	}
	return entry;
}

function writeRenderCache(code: string, entry: CachedRender): void {
	if (entry.kind === "svg" && entry.svg.length > RENDER_CACHE_MAX_SVG_CHARS) return;
	renderCache.delete(code);
	renderCache.set(code, entry);
	while (renderCache.size > RENDER_CACHE_LIMIT) {
		const oldest = renderCache.keys().next().value;
		if (oldest === undefined) break;
		renderCache.delete(oldest);
	}
}

/** Test hook: forget every cached render. */
export function resetMermaidRenderCache(): void {
	renderCache.clear();
}

/**
 * Every render attempt, and every reuse of a cached SVG, gets a DOM id of its own.
 * mermaid looks its target <svg> up by id in the whole document (strict security
 * level), so reusing the id of a diagram still on screen made it draw into that
 * visible SVG while serializing the empty sandbox copy: the result was a blank
 * diagram, and a failed render could paint its error over the good one.
 */
let renderAttemptSeq = 0;

function nextRenderId(): string {
	renderAttemptSeq += 1;
	return `nf-mermaid-${renderAttemptSeq}`;
}

/**
 * A cached SVG carries the DOM ids of the attempt that rendered it (the root
 * <svg id>, its scoped <style>, marker references). Two diagrams on screen must
 * not share ids, so a reused SVG is rewritten to a fresh id.
 */
function adoptCachedSvg(entry: { svg: string; renderId: string }, renderId: string): string {
	if (entry.renderId === renderId) return entry.svg;
	const escaped = entry.renderId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return entry.svg.replace(new RegExp(`${escaped}(?![A-Za-z0-9])`, "g"), renderId);
}

/** PNG export renders at this pixel scale for crisp output on hi-dpi screens. */
const PNG_EXPORT_SCALE = 2;

/**
 * Read a mermaid <svg>'s intrinsic size from its viewBox (mermaid always emits a
 * viewBox). Falls back to width/height attributes if viewBox is missing.
 */
function readSvgIntrinsicSize(svg: SVGSVGElement): { width: number; height: number } | null {
	const vb = svg.viewBox?.baseVal;
	if (vb && vb.width > 0 && vb.height > 0) return { width: vb.width, height: vb.height };
	const w = Number.parseFloat(svg.getAttribute("width") ?? "");
	const h = Number.parseFloat(svg.getAttribute("height") ?? "");
	if (w > 0 && h > 0) return { width: w, height: h };
	return null;
}

/**
 * Imperatively size the injected <svg> per mode, overriding mermaid's own inline
 * `style="max-width:<natural>px"`. CSS can't reliably beat that inline style, so
 * we rewrite the element's inline width/height/max-* directly.
 *
 * Both modes fill the container width (so no diagram ever renders tiny — the
 * complaint that motivated this). The toggle is purely a HEIGHT control:
 * - "fit": full width, height capped at MERMAID_FIT_MAX_HEIGHT, centred in a box
 *   that is always exactly MERMAID_COLLAPSED_HEIGHT tall (compact scrollback).
 * - "actual": full width, height uncapped (the whole diagram, however tall).
 * For finer inspection the user opens the fullscreen pan/zoom view.
 */
function applySvgSize(host: HTMLDivElement | null, mode: SizeMode): void {
	const svg = host?.querySelector("svg") as SVGSVGElement | null;
	if (!svg) return;
	// mermaid emits width="100%" + inline `max-width:<naturalWidth>px`, which pins
	// the diagram to its intrinsic width (small for sparse/wide flowcharts). We
	// clear that px cap so `width:100%` truly fills the container and the diagram
	// scales UP to use the full bubble width.
	svg.style.width = "100%";
	svg.style.maxWidth = "none";
	svg.style.height = "auto";
	svg.style.maxHeight = mode === "fit" ? `${MERMAID_FIT_MAX_HEIGHT}px` : "none";
}

const containerStyle: CSSProperties = {
	position: "relative",
	width: "100%",
	maxWidth: "100%",
	overflowX: "auto",
	display: "flex",
	justifyContent: "center",
	boxSizing: "border-box",
	// Fixed px, not a theme spacing token: the collapsed box height below is a
	// px constant the exact list reserves, so the padding inside it must not scale.
	padding: MERMAID_COLLAPSED_PADDING,
};

/**
 * Every collapsed state paints inside this box: loading, rendering, the fit-mode
 * diagram and the raw-source fallback. Its height is the exact vlist reservation
 * (mermaid-geometry), so finishing a load never resizes the row. Content that
 * would be taller scrolls (source) or is capped (diagram) INSIDE it.
 */
const collapsedBoxStyle: CSSProperties = {
	...containerStyle,
	height: MERMAID_COLLAPSED_HEIGHT,
	// Longhands only: the base style sets overflowX, and React warns when a
	// toggle swaps a shorthand against its own longhand.
	overflowX: "hidden",
	overflowY: "hidden",
	alignItems: "center",
};

const fallbackBoxStyle: CSSProperties = {
	...collapsedBoxStyle,
	flexDirection: "column",
	alignItems: "stretch",
	justifyContent: "flex-start",
	gap: 4,
};

/**
 * The source area of the neutral still-streaming state. It sits in the same fixed
 * box as the fallback, but clips from the TOP so the lines being written stay in
 * view under the label.
 */
const streamingSourceTailStyle: CSSProperties = {
	flex: "1 1 auto",
	minHeight: 0,
	overflow: "hidden",
	display: "flex",
	flexDirection: "column",
	justifyContent: "flex-end",
};

const fallbackCodeStyle: CSSProperties = {
	maxWidth: "100%",
	whiteSpace: "pre-wrap",
	wordBreak: "break-word",
	overflowWrap: "break-word",
};

/** Inside the fixed fallback box the source takes the rest and scrolls. */
const boxedFallbackCodeStyle: CSSProperties = {
	...fallbackCodeStyle,
	flex: "1 1 auto",
	minHeight: 0,
	overflow: "auto",
};

const toolbarStyle: CSSProperties = {
	position: "absolute",
	top: 4,
	right: 4,
	zIndex: 1,
};

type SizeMode = MermaidSizeMode;

/**
 * Build a standalone PNG data blob from a rendered <svg> element.
 * The SVG is cloned, given an explicit size + background, serialized, drawn to a
 * scaled canvas, and exported as image/png. Returns null on failure.
 */
async function svgElementToPngBlob(svg: SVGSVGElement, background: string): Promise<Blob | null> {
	// Prefer the intrinsic viewBox size so the export is stable regardless of any
	// ancestor CSS transform (e.g. the fullscreen zoom) or fit-mode scaling.
	const viewBox = svg.viewBox?.baseVal;
	let width = viewBox?.width ? viewBox.width : 0;
	let height = viewBox?.height ? viewBox.height : 0;
	if (!width || !height) {
		const rect = svg.getBoundingClientRect();
		width = rect.width || svg.clientWidth || 0;
		height = rect.height || svg.clientHeight || 0;
	}
	width = Math.max(1, Math.ceil(width));
	height = Math.max(1, Math.ceil(height));

	const clone = svg.cloneNode(true) as SVGSVGElement;
	clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
	clone.setAttribute("width", String(width));
	clone.setAttribute("height", String(height));

	const serialized = new XMLSerializer().serializeToString(clone);
	const svgBlob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
	const url = URL.createObjectURL(svgBlob);

	try {
		const image = new Image();
		image.decoding = "async";
		await new Promise<void>((resolve, reject) => {
			image.onload = () => resolve();
			image.onerror = () => reject(new Error("svg image load failed"));
			image.src = url;
		});

		const canvas = document.createElement("canvas");
		canvas.width = width * PNG_EXPORT_SCALE;
		canvas.height = height * PNG_EXPORT_SCALE;
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.scale(PNG_EXPORT_SCALE, PNG_EXPORT_SCALE);
		ctx.fillStyle = background;
		ctx.fillRect(0, 0, width, height);
		ctx.drawImage(image, 0, 0, width, height);

		return await new Promise<Blob | null>((resolve) => {
			canvas.toBlob((blob) => resolve(blob), "image/png");
		});
	} finally {
		URL.revokeObjectURL(url);
	}
}

interface MermaidDiagramProps {
	code: string;
	/** Initial size mode. Live-streamed diagrams pass "actual"; history passes "fit". */
	defaultSizeMode?: SizeMode;
	/**
	 * The source is still being streamed (its fence has no closing line yet), so it
	 * is usually a syntactically incomplete prefix of the final diagram. A failed
	 * render is then not shown: the last good diagram stays up, or — before any
	 * render succeeded — the source is shown in a neutral "generating" state. The
	 * failure only surfaces once the source is final (or stops changing).
	 */
	provisional?: boolean;
	/**
	 * Where the reader's size choice outlives this component (see mermaid-view-state):
	 * the exact list unmounts a row that leaves its window, and a diagram the reader
	 * set to "actual size" must come back at that size, or the row the shell still
	 * holds at the tall height would shrink with nobody touching it. Both or neither.
	 */
	viewMemory?: MermaidViewMemory;
	viewId?: string;
}

type Shown = { code: string; svg: string };

export const MermaidDiagram = memo(function MermaidDiagram({
	code,
	defaultSizeMode = "fit",
	provisional = false,
	viewMemory,
	viewId,
}: MermaidDiagramProps) {
	const { t } = useTranslation("common");
	const source = code.trim();
	const tooLarge = code.length > MERMAID_MAX_CHARS;
	// A remount of a diagram rendered moments ago (scrolled back into the window,
	// or the live row swapped for the committed one) paints its result at once.
	// A diagram the reader resized comes back at that size (see `viewMemory`).
	const [initial] = useState(() => {
		const record = viewMemory && viewId ? viewMemory.get(viewId) : undefined;
		const cached = !tooLarge && source ? readRenderCache(source) : undefined;
		let shown: Shown | null =
			cached?.kind === "svg" ? { code: source, svg: adoptCachedSvg(cached, nextRenderId()) } : null;
		// Mid-stream the newest source has usually not rendered yet: show the diagram
		// that was on screen before the remount (marked stale) while it does.
		if (!cached && !tooLarge && record?.shownCode && record.shownCode !== source) {
			const previous = readRenderCache(record.shownCode);
			if (previous?.kind === "svg") {
				shown = { code: record.shownCode, svg: adoptCachedSvg(previous, nextRenderId()) };
			}
		}
		const sizeMode = record?.mode ?? defaultSizeMode;
		return {
			shown,
			failedCode: cached?.kind === "error" ? source : null,
			settledCode: cached ? source : null,
			sizeMode,
			reservedHeight: sizeMode === "actual" ? record?.height : undefined,
		};
	});
	/** The newest successful render. Kept up while a newer source renders or fails provisionally. */
	const [shown, setShown] = useState<Shown | null>(initial.shown);
	/** Source of the newest failed render. */
	const [failedCode, setFailedCode] = useState<string | null>(initial.failedCode);
	/** Source of the newest render that finished, either way. */
	const [settledCode, setSettledCode] = useState<string | null>(initial.settledCode);
	/** A provisional source that failed and then stopped changing (see mermaidStreamingTimings). */
	const [stalledCode, setStalledCode] = useState<string | null>(null);
	const svg = shown?.svg ?? null;
	const [sizeMode, setSizeMode] = useState<SizeMode>(initial.sizeMode);
	const [exportError, setExportError] = useState(false);
	const [fullscreen, { open: openFullscreen, close: closeFullscreen }] = useDisclosure(false);
	const svgHostRef = useRef<HTMLDivElement>(null);
	const fullscreenHostRef = useRef<HTMLDivElement>(null);
	const exportErrorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	/**
	 * Stable `dangerouslySetInnerHTML` payload.
	 *
	 * React compares this prop BY OBJECT IDENTITY, so a fresh `{__html: svg}`
	 * literal made it re-write `innerHTML` on every re-render — replacing the <svg>
	 * node and wiping the inline width/height `applySvgSize` had written. The
	 * visible symptom was that clicking the diagram (which opens fullscreen, hence
	 * a re-render) ALSO dropped the height cap, so the inline diagram jumped to its
	 * full size as if the size toggle had been pressed. Memoizing keeps the node —
	 * and its sizing — alive across re-renders.
	 */
	const svgHtml = useMemo(() => (svg ? { __html: svg } : null), [svg]);

	// Render scheduling. At most one render is in flight; when it finishes, the
	// NEWEST source renders next and every intermediate one is skipped. Results land
	// even if the source has moved on since: a stale success is still the latest good
	// diagram, which is what a streaming diagram keeps showing.
	const wantedRef = useRef(initial.settledCode ?? "");
	const attemptedRef = useRef(initial.settledCode ?? "");
	const inFlightRef = useRef(false);
	const lastStartRef = useRef(0);
	const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const aliveRef = useRef(true);
	const provisionalRef = useRef(provisional);
	provisionalRef.current = provisional;

	const settle = useCallback((target: string, result: CachedRender | null) => {
		if (result?.kind === "svg") {
			setShown({ code: target, svg: result.svg });
		} else {
			setFailedCode(target);
		}
		setSettledCode(target);
	}, []);

	const pump = useCallback(() => {
		if (!aliveRef.current || inFlightRef.current || retryTimerRef.current) return;
		const target = wantedRef.current;
		if (!target || target === attemptedRef.current) return;
		const cached = readRenderCache(target);
		if (cached) {
			attemptedRef.current = target;
			if (cached.kind === "svg") {
				const renderId = nextRenderId();
				settle(target, { kind: "svg", svg: adoptCachedSvg(cached, renderId), renderId });
			} else {
				settle(target, cached);
			}
			return;
		}
		if (provisionalRef.current) {
			const wait = lastStartRef.current + mermaidStreamingTimings.renderIntervalMs - Date.now();
			if (wait > 0) {
				retryTimerRef.current = setTimeout(() => {
					retryTimerRef.current = null;
					pump();
				}, wait);
				return;
			}
		}
		attemptedRef.current = target;
		inFlightRef.current = true;
		const renderId = nextRenderId();
		lastStartRef.current = Date.now();
		loadMermaid()
			.then((mermaid) => {
				if (!mermaid) throw new MermaidUnavailableError("mermaid unavailable");
				// Pass an off-screen sandbox so mermaid's temporary measuring
				// elements never touch the document flow (avoids scrollbar flash).
				return mermaid.render(renderId, target, getMermaidSandbox());
			})
			.then(
				({ svg: rendered }): CachedRender => {
					const entry: CachedRender = { kind: "svg", svg: rendered, renderId };
					writeRenderCache(target, entry);
					return entry;
				},
				(error: unknown): null => {
					// A failed chunk load is transient; only a real parse/render error is
					// a property of the source worth remembering.
					if (!(error instanceof MermaidUnavailableError))
						writeRenderCache(target, { kind: "error" });
					return null;
				},
			)
			.then((result) => {
				inFlightRef.current = false;
				if (!aliveRef.current) return;
				settle(target, result);
				pump();
			});
	}, [settle]);

	useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
			if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
			retryTimerRef.current = null;
		};
	}, []);

	useEffect(() => {
		if (tooLarge || !source) return;
		wantedRef.current = source;
		pump();
	}, [source, tooLarge, pump]);

	// A provisional source that failed and then stopped growing is final after all.
	useEffect(() => {
		if (!provisional || failedCode !== source || stalledCode === source) return;
		const timer = setTimeout(() => setStalledCode(source), mermaidStreamingTimings.stalledSourceMs);
		return () => clearTimeout(timer);
	}, [provisional, failedCode, source, stalledCode]);

	const failed = !tooLarge && failedCode === source && (!provisional || stalledCode === source);
	/** The diagram on screen was rendered from an older source than the current one. */
	const stale = shown !== null && (shown.code !== source || settledCode !== source);

	// After the SVG is injected (or the mode toggles), rewrite its inline size so
	// mermaid's own `max-width` doesn't pin narrow diagrams tiny or break "actual".
	//
	// This only stays correct because `svgHtml` is memoized on `svg`: React re-applies
	// `dangerouslySetInnerHTML` whenever that prop object changes IDENTITY, replacing
	// the <svg> node and discarding the sizing written here. With a fresh literal the
	// node was rebuilt on re-renders this effect does not observe, so the sizing was
	// silently lost. `[svg, sizeMode]` covers every case in which the node can change.
	//
	// A layout effect, not a passive one: a diagram remounted in "actual" mode must be
	// at its full height before the first paint and before the row's height reporter
	// reads it, or the row would report the capped height and then grow back.
	useLayoutEffect(() => {
		if (!svg) return;
		applySvgSize(svgHostRef.current, sizeMode);
	}, [svg, sizeMode]);

	// Keep the reader's choice where the next mount of this diagram finds it. Only a
	// mode other than the default is a choice; going back to it forgets the record.
	useLayoutEffect(() => {
		if (!viewMemory || !viewId) return;
		if (sizeMode === defaultSizeMode) viewMemory.delete(viewId);
		else viewMemory.update(viewId, { mode: sizeMode });
	}, [viewMemory, viewId, sizeMode, defaultSizeMode]);

	const shownCode = shown?.code;
	useLayoutEffect(() => {
		if (!viewMemory || !viewId || sizeMode === defaultSizeMode || !shownCode) return;
		viewMemory.update(viewId, { shownCode });
	}, [viewMemory, viewId, sizeMode, defaultSizeMode, shownCode]);

	// The painted height in "actual" mode, for a remount that cannot paint at once.
	const recordHeight = useCallback(
		(node: HTMLDivElement | null) => {
			if (!node || !viewMemory || !viewId || sizeMode !== "actual") return;
			const write = () => {
				const height = node.offsetHeight;
				if (height > 0) viewMemory.update(viewId, { height });
			};
			write();
			if (typeof ResizeObserver === "undefined") return;
			const observer = new ResizeObserver(write);
			observer.observe(node);
			return () => observer.disconnect();
		},
		[viewMemory, viewId, sizeMode],
	);

	// Size the fullscreen SVG to contain within the viewport as a starting point;
	// PanZoomStage then handles wheel/drag/pinch zoom from there. We MUST give the
	// svg explicit intrinsic pixel dimensions (from its viewBox): a mermaid svg has
	// only a viewBox, and `width:auto` inside a shrink-to-fit flex parent collapses
	// to 0 (blank screen). With explicit px + max-width/height the svg's aspect
	// ratio scales it down to fit the viewport.
	useEffect(() => {
		if (!fullscreen || !svg) return;
		const el = fullscreenHostRef.current?.querySelector("svg") as SVGSVGElement | null;
		if (!el) return;
		const size = readSvgIntrinsicSize(el);
		el.style.maxWidth = "92vw";
		el.style.maxHeight = "92vh";
		if (size) {
			el.style.width = `${Math.round(size.width)}px`;
			el.style.height = `${Math.round(size.height)}px`;
		}
	}, [fullscreen, svg]);

	// Flip the inline height cap. The new height is picked up by the host's own
	// ResizeObserver (the vlist's onUnknownHeight path), so no explicit
	// notification is needed — the diagram just has to actually change size.
	const toggleSizeMode = useCallback(() => {
		setSizeMode((mode) => (mode === "fit" ? "actual" : "fit"));
	}, []);

	const handleExportPng = useCallback(async () => {
		// Prefer the fullscreen SVG when the fullscreen view is mounted, else the
		// inline one. querySelector on a live host reflects the current transform-
		// free intrinsic size, which is what we want for export.
		const host = fullscreenHostRef.current ?? svgHostRef.current;
		const svgEl = host?.querySelector("svg");
		if (!svgEl) return;
		try {
			const background =
				getComputedStyle(document.documentElement).getPropertyValue("--mantine-color-body") ||
				"#1a1b1e";
			const blob = await svgElementToPngBlob(svgEl as SVGSVGElement, background.trim());
			if (!blob) throw new Error("png encode failed");
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = `diagram-${Date.now()}.png`;
			document.body.appendChild(a);
			a.click();
			a.remove();
			URL.revokeObjectURL(url);
		} catch {
			// Non-fatal: show a transient export-error message WITHOUT tearing down
			// the rendered diagram (setFailed would collapse it to raw source).
			setExportError(true);
			if (exportErrorTimer.current) clearTimeout(exportErrorTimer.current);
			exportErrorTimer.current = setTimeout(() => setExportError(false), 2500);
		}
	}, []);

	// Clear any pending export-error timer on unmount.
	useEffect(() => {
		return () => {
			if (exportErrorTimer.current) clearTimeout(exportErrorTimer.current);
		};
	}, []);

	// Empty / whitespace-only source → render nothing (avoids a stuck "rendering"
	// placeholder, since there is no diagram to produce and svg stays null).
	if (!code.trim()) return null;

	// Oversized or failed → fall back to the raw source as a plain code block.
	// Collapsed, it keeps the diagram's fixed box and scrolls inside it; only a
	// diagram already in "actual" mode (a live-streamed one) lets the source
	// decide its own height.
	if (tooLarge || failed) {
		const boxed = sizeMode === "fit";
		return (
			<div
				ref={recordHeight}
				data-nf-mermaid-state="fallback"
				style={boxed ? fallbackBoxStyle : undefined}
			>
				{failed && (
					<Text size="xs" c="red" mb={boxed ? 0 : 4} style={{ flex: "none" }}>
						{t("mermaidRenderFailed")}
					</Text>
				)}
				{/* Boxed, the source is a scroll area: give it a focus stop so keyboard
				    users can scroll it (Safari does not make scrollers focusable). */}
				<Code
					block
					fz="xs"
					style={boxed ? boxedFallbackCodeStyle : fallbackCodeStyle}
					tabIndex={boxed ? 0 : undefined}
				>
					{code}
				</Code>
			</div>
		);
	}

	// Nothing rendered yet. A provisional source shows itself, dimmed, under a
	// neutral "generating" label: it is still being written, so it is neither a
	// failure nor a render that is about to finish. The newest lines stay in view.
	if (!svg || !svgHtml) {
		if (provisional) {
			const boxed = sizeMode === "fit";
			return (
				<div
					ref={recordHeight}
					data-nf-mermaid-state="streaming"
					style={
						boxed
							? fallbackBoxStyle
							: // Remounted in "actual" mode: never shorter than it last was.
								initial.reservedHeight
								? { minHeight: initial.reservedHeight }
								: undefined
					}
				>
					<Text size="xs" c="dimmed" fs="italic" mb={boxed ? 0 : 4} style={{ flex: "none" }}>
						{t("mermaidStreaming")}
					</Text>
					<div style={boxed ? streamingSourceTailStyle : undefined}>
						<Code block fz="xs" c="dimmed" style={fallbackCodeStyle}>
							{code}
						</Code>
					</div>
				</div>
			);
		}
		return (
			<div
				ref={recordHeight}
				data-nf-mermaid-state="rendering"
				style={
					sizeMode === "actual" && initial.reservedHeight
						? // Remounted in "actual" mode with no render to paint yet: hold the
							// height it last had, so the row neither shrinks nor grows back.
							{ ...collapsedBoxStyle, height: initial.reservedHeight }
						: collapsedBoxStyle
				}
			>
				<Text size="xs" c="dimmed" fs="italic">
					{t("mermaidRendering")}
				</Text>
			</div>
		);
	}

	// Sizing is applied inline via applySvgSize; the host class only carries
	// layout (centering + no text selection).
	const hostClassName = `nf-mermaid ${classes.mermaidSvgHost}`;

	return (
		<>
			<div
				ref={recordHeight}
				className={classes.mermaidContainer}
				data-nf-mermaid-state={sizeMode}
				data-nf-mermaid-stale={stale ? "" : undefined}
				style={sizeMode === "fit" ? collapsedBoxStyle : containerStyle}
			>
				<Group gap={4} className={classes.mermaidToolbar} style={toolbarStyle}>
					<Tooltip
						label={sizeMode === "fit" ? t("mermaidSwitchToActual") : t("mermaidSwitchToFit")}
						withArrow
						position="bottom"
					>
						<ActionIcon
							size="sm"
							variant="filled"
							color="gray"
							data-nf-mermaid-size-toggle
							onClick={toggleSizeMode}
							aria-label={sizeMode === "fit" ? t("mermaidSwitchToActual") : t("mermaidSwitchToFit")}
						>
							{/* Icon reflects the ACTION: fit → maximize (grow to actual),
							    actual → minimize (shrink to fit). This makes the button's
							    current-vs-target state unambiguous. */}
							{sizeMode === "fit" ? (
								<IconArrowsMaximize size={14} />
							) : (
								<IconArrowsMinimize size={14} />
							)}
						</ActionIcon>
					</Tooltip>
					<Tooltip label={t("mermaidFullscreen")} withArrow position="bottom">
						<ActionIcon
							size="sm"
							variant="filled"
							color="gray"
							onClick={openFullscreen}
							aria-label={t("mermaidFullscreen")}
						>
							<IconArrowsDiagonal size={14} />
						</ActionIcon>
					</Tooltip>
					<Tooltip label={t("mermaidExportPng")} withArrow position="bottom">
						<ActionIcon
							size="sm"
							variant="filled"
							color="gray"
							onClick={handleExportPng}
							aria-label={t("mermaidExportPng")}
						>
							<IconDownload size={14} />
						</ActionIcon>
					</Tooltip>
				</Group>
				{exportError && (
					<Text size="xs" c="red" className={classes.mermaidExportError}>
						{t("mermaidExportFailed")}
					</Text>
				)}
				{/* Click anywhere on the diagram opens the fullscreen pan/zoom view.
				    Keyboard/a11y access is provided by the dedicated fullscreen
				    toolbar button above, so this div is a mouse/touch shortcut only. */}
				{/* biome-ignore lint/a11y/noStaticElementInteractions: mouse/touch shortcut; keyboard path is the fullscreen toolbar button */}
				{/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard access is provided by the fullscreen toolbar button */}
				<div
					ref={svgHostRef}
					className={hostClassName}
					data-nf-mermaid-body
					style={{ cursor: "zoom-in" }}
					onClick={openFullscreen}
					// biome-ignore lint/security/noDangerouslySetInnerHtml: SVG produced by mermaid with securityLevel "strict"
					dangerouslySetInnerHTML={svgHtml}
				/>
			</div>

			{fullscreen &&
				createPortal(
					<PanZoomStage
						onClose={closeFullscreen}
						closeOnBackdropClick
						renderToolbarExtra={() => (
							<Tooltip label={t("mermaidExportPng")} withinPortal zIndex={PANZOOM_TOOLTIP_Z}>
								<ActionIcon
									variant="subtle"
									color="gray"
									onClick={handleExportPng}
									aria-label={t("mermaidExportPng")}
								>
									<IconDownload size={18} />
								</ActionIcon>
							</Tooltip>
						)}
					>
						<div
							ref={fullscreenHostRef}
							className="nf-mermaid"
							data-nf-mermaid-fullscreen
							style={{ display: "flex" }}
							// biome-ignore lint/security/noDangerouslySetInnerHtml: SVG produced by mermaid with securityLevel "strict"
							dangerouslySetInnerHTML={svgHtml}
						/>
					</PanZoomStage>,
					document.body,
				)}
		</>
	);
});
