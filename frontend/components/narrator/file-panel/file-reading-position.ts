import { useLayoutEffect, useMemo } from "react";
import type { EditorMode } from "../file-editor/editor-mode-prefs";
import { MONACO_LINE_HEIGHT } from "../file-editor/monaco-profile";

const STORAGE_KEY = "narrafork_file_reading_positions_v1";
const MAX_POSITIONS = 100;

// Rendered previews reflow by fraction. For source, retain the pixel fallback for older records.
type SourceAnchor = { line: number; column: number; inset: number; wrap?: boolean };
type Position = {
	key: string;
	mode: EditorMode;
	offset: number;
	source?: SourceAnchor;
	wrap?: boolean;
};

function validSource(source: SourceAnchor) {
	return (
		Number.isSafeInteger(source.line) &&
		source.line > 0 &&
		Number.isSafeInteger(source.column) &&
		source.column > 0 &&
		Number.isFinite(source.inset) &&
		Math.abs(source.inset) < MONACO_LINE_HEIGHT
	);
}

function readPositions(): Position[] {
	try {
		const entries = JSON.parse(globalThis.sessionStorage.getItem(STORAGE_KEY) ?? "[]");
		if (!Array.isArray(entries)) return [];
		return entries
			.slice(-MAX_POSITIONS)
			.filter(
				(entry) =>
					typeof entry?.key === "string" &&
					Number.isFinite(entry.offset) &&
					entry.offset >= 0 &&
					(entry.mode === "raw"
						? entry.source === undefined || (entry.source && validSource(entry.source))
						: ["preview", "node", "split"].includes(entry.mode) && entry.offset <= 1),
			);
	} catch {
		return [];
	}
}

export function useFileReadingPosition(
	narratorId: string | undefined,
	deviceId: string,
	filePath: string,
	visible: boolean,
) {
	const position = useMemo(() => {
		const key = JSON.stringify([narratorId, deviceId, filePath]);
		let current = narratorId ? readPositions().find((entry) => entry.key === key) : undefined;
		let changed = false;
		return {
			get current() {
				return current;
			},
			// Wrapping is a per-file preference, independent of scrolling and preview mode.
			rememberWrap(mode: EditorMode, wrap: boolean, top: number) {
				if (!narratorId) return;
				current =
					current?.mode === mode
						? { ...current, wrap }
						: { key, mode, wrap, offset: mode === "raw" ? top : 0 };
				changed = true;
			},
			remember(mode: EditorMode, offset: number, source?: SourceAnchor) {
				if (!narratorId || !Number.isFinite(offset)) return;
				current = {
					key,
					mode,
					source,
					wrap: current?.wrap ?? current?.source?.wrap,
					offset: Math.max(0, mode === "raw" ? offset : Math.min(1, offset)),
				};
				changed = true;
			},
			flush() {
				if (!changed || !current) return;
				try {
					const entries = readPositions().filter((entry) => entry.key !== key);
					entries.push(current);
					globalThis.sessionStorage.setItem(
						STORAGE_KEY,
						JSON.stringify(entries.slice(-MAX_POSITIONS)),
					);
					changed = false;
				} catch {
					// A disabled or full store must not interrupt the preview.
				}
			},
		};
	}, [narratorId, deviceId, filePath]);
	// Use the last visible scroll event, not geometry after the dock removed its children.
	useLayoutEffect(() => {
		if (!visible) return;
		window.addEventListener("pagehide", position.flush);
		return () => {
			window.removeEventListener("pagehide", position.flush);
			position.flush();
		};
	}, [position, visible]);
	return position;
}

/** Suspense can still be showing a loader when the file text becomes available. */
export function restoreWhenScrollable(el: HTMLElement, restore: () => void) {
	const ready = () => el.clientHeight > 0 && el.scrollHeight > el.clientHeight;
	if (ready()) {
		restore();
		return;
	}
	// Observe only until the first usable layout. A fixed timeout can expire before
	// a lazy renderer or document request completes, or race with the first gesture.
	const apply = () => {
		if (!ready()) return;
		cleanup();
		restore();
	};
	const mutations = typeof MutationObserver === "undefined" ? null : new MutationObserver(apply);
	const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(apply);
	const cleanup = () => {
		mutations?.disconnect();
		resize?.disconnect();
		el.removeEventListener("load", apply, true);
	};
	mutations?.observe(el, { childList: true, subtree: true, characterData: true });
	resize?.observe(el);
	el.addEventListener("load", apply, true);
	return cleanup;
}
