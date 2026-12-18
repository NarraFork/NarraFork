/**
 * MermaidBodyPart.tsx — Names one markdown part inside a row for the reader's
 * per-diagram size choices (see markdown/mermaid-view-state).
 *
 * A row can paint several markdown bodies side by side, such as a tool card's input
 * and result sections. Wrap each in its own part so a diagram enlarged in one does
 * not come back enlarged in the other after the row remounts.
 */

import { type ReactNode, useContext } from "react";
import {
	composeMermaidBodyKey,
	MermaidViewBodyKeyContext,
} from "../../markdown/mermaid-view-state";

/**
 * The part name of one tool detail section. A pending Send renders its message as the
 * `input.message` section of an approval card; once the call is decided the same row
 * becomes a communication bubble that names its body with this same part, so a
 * diagram the reader enlarged on the card stays enlarged in the bubble.
 */
export function toolSectionMermaidPart(
	toolUseId: string | null | undefined,
	sectionKey: string,
): string {
	return JSON.stringify(["tool", toolUseId ?? null, sectionKey]);
}

export function MermaidBodyPart({ part, children }: { part: string; children: ReactNode }) {
	const outer = useContext(MermaidViewBodyKeyContext);
	return (
		<MermaidViewBodyKeyContext.Provider value={composeMermaidBodyKey(outer, part)}>
			{children}
		</MermaidViewBodyKeyContext.Provider>
	);
}
