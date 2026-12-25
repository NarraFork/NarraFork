import { lazy, type ReactNode, Suspense, useCallback, useState } from "react";
import { ArtifactLinkContext } from "./artifact-links";

const ArtifactPreviewDialog = lazy(() =>
	import("./ArtifactPreviewDialog").then((module) => ({ default: module.ArtifactPreviewDialog })),
);

/** Holds the open preview above the message list, whose rows unmount while scrolling. */
export function ArtifactLinkHost({ enabled, children }: { enabled: boolean; children: ReactNode }) {
	const [selected, setSelected] = useState<{ id: string } | null>(null);
	const open = useCallback((id: string) => setSelected({ id }), []);
	const close = useCallback(() => setSelected(null), []);
	return (
		<ArtifactLinkContext.Provider value={enabled ? open : null}>
			{children}
			{selected && (
				<Suspense fallback={null}>
					<ArtifactPreviewDialog key={selected.id} id={selected.id} onClose={close} />
				</Suspense>
			)}
		</ArtifactLinkContext.Provider>
	);
}
