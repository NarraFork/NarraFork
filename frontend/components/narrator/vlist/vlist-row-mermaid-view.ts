/**
 * vlist-row-mermaid-view.ts — A list row's scope for the reader's per-diagram size
 * choices (see markdown/mermaid-view-state).
 *
 * A body is named by the same canonical key its text expansion is stored under
 * (`resolveTextExpansionPreference`): the live reply's row and the committed row that
 * replaces it have different spec keys but one lifecycle, so a diagram the reader
 * enlarged while it streamed is still enlarged after the hand-off.
 */

import {
	type MermaidViewMemory,
	type MermaidViewRowScope,
	mermaidBodyScope,
} from "../markdown/mermaid-view-state";
import { type ElementSpec, resolveTextExpansionPreference } from "./segment-adapter";

type ScopeSpec = Pick<ElementSpec, "key" | "lifecycleId" | "textBodyPreferences">;

/**
 * `readSpec` is read when a diagram asks, not when the scope is built: the scope is
 * memoized per row, and the spec it names must be the one the row last rendered.
 */
export function createMermaidViewRowScope(
	memory: MermaidViewMemory,
	readSpec: () => ScopeSpec,
): MermaidViewRowScope {
	return {
		memory,
		bodyScope: (bodyKey?: string) => {
			const preference = resolveTextExpansionPreference(readSpec(), bodyKey);
			return mermaidBodyScope(preference.specKey, preference.bodyKey);
		},
	};
}
