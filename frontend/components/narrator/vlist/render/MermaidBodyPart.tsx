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

export function MermaidBodyPart({ part, children }: { part: string; children: ReactNode }) {
	const outer = useContext(MermaidViewBodyKeyContext);
	return (
		<MermaidViewBodyKeyContext.Provider value={composeMermaidBodyKey(outer, part)}>
			{children}
		</MermaidViewBodyKeyContext.Provider>
	);
}
