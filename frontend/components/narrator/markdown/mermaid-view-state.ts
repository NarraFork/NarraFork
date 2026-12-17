/**
 * mermaid-view-state.ts — The reader's per-diagram view choice, kept OUTSIDE the
 * diagram component.
 *
 * A diagram's "actual size" toggle is a height change the reader asked for. The
 * exact list then holds the row's taller height as an override. But a list row
 * unmounts when it leaves the window, and a component's own state goes with it: the
 * row came back collapsed while the shell still reserved the tall height, so a row
 * nobody touched changed height (CONTRACT: a committed row moves only on a reader
 * action). The choice therefore lives here, owned by the list shell next to its
 * height overrides and cleared with them, and a remounted diagram starts from it.
 *
 * Deliberately free of mermaid and of the vlist: both the vlist renderer and the
 * lazily loaded diagram read it, and nothing here may pull either into the other.
 */

import { createContext } from "react";

export type MermaidSizeMode = "fit" | "actual";

export interface MermaidViewRecord {
	/** The size mode the reader chose. Only a mode other than the default is kept. */
	mode: MermaidSizeMode;
	/**
	 * Last painted height of the diagram in "actual" mode. A remount that cannot paint
	 * the diagram at once (its render fell out of the render cache, or the lazy chunk
	 * is not loaded yet) holds this height instead of the collapsed box, so the row
	 * does not shrink and then grow back.
	 */
	height?: number;
	/**
	 * Source of the diagram last on screen. While a reply streams, the current source
	 * has usually not rendered yet; a remount shows this one's cached render (the same
	 * stale diagram that was on screen) instead of the source text.
	 */
	shownCode?: string;
}

/** Enough for every diagram a reader could have toggled in one long session. */
const MERMAID_VIEW_MEMORY_LIMIT = 256;

/** A small LRU of view records by diagram identity (see mermaidViewId). */
export class MermaidViewMemory {
	private readonly records = new Map<string, MermaidViewRecord>();

	constructor(private readonly limit = MERMAID_VIEW_MEMORY_LIMIT) {}

	get(id: string): MermaidViewRecord | undefined {
		return this.records.get(id);
	}

	/** Merge into the record. Without a `mode` (in the patch or the record) nothing is kept. */
	update(id: string, patch: Partial<MermaidViewRecord>): void {
		const current = this.records.get(id);
		const mode = patch.mode ?? current?.mode;
		if (!mode) return;
		this.records.delete(id);
		this.records.set(id, { ...current, ...patch, mode });
		while (this.records.size > this.limit) {
			const oldest = this.records.keys().next().value;
			if (oldest === undefined) break;
			this.records.delete(oldest);
		}
	}

	delete(id: string): void {
		this.records.delete(id);
	}

	clear(): void {
		this.records.clear();
	}

	get size(): number {
		return this.records.size;
	}
}

/** The list shell's memory. Absent → diagrams keep their choice in component state only. */
export const MermaidViewMemoryContext = createContext<MermaidViewMemory | null>(null);

/**
 * One list row's scope, provided by the row. `bodyScope` turns a body key (a trace
 * row's body, or none for the row's single body) into the stable identity the row's
 * other reader choices use — the same canonical key a text expansion is stored
 * under — so a live row and the committed row that replaces it share one record.
 */
export interface MermaidViewRowScope {
	memory: MermaidViewMemory;
	bodyScope: (bodyKey?: string) => string;
}

export const MermaidViewRowScopeContext = createContext<MermaidViewRowScope | null>(null);

/** The body key of the markdown body below, when a row hosts several. */
export const MermaidViewBodyKeyContext = createContext<string | undefined>(undefined);

/**
 * The body key of one part inside an enclosing body (a tool card's input and result
 * sections, a subagent's prompt and result). Each part numbers its diagrams from
 * zero, so without its own key the first diagram of every part would share one
 * record. The enclosing key stays in front, so the same part in another card or
 * drill-down stays separate too.
 */
export function composeMermaidBodyKey(outer: string | undefined, part: string): string {
	return JSON.stringify([outer ?? null, part]);
}

/** A diagram's identity: its body scope plus its place among that body's diagrams. */
export function mermaidViewId(bodyScope: string, ordinal: number): string {
	return JSON.stringify([bodyScope, ordinal]);
}

/** The body scope's canonical string, shared by every caller that builds one. */
export function mermaidBodyScope(specKey: string, bodyKey?: string): string {
	return JSON.stringify([specKey, bodyKey ?? null]);
}
