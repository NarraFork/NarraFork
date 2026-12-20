import { createContext, type ReactNode, useContext } from "react";

export const PreviewZoom = createContext<number | null>(null);

export const previewFrameStyle = {
	width: "100%",
	height: "100%",
	flex: 1,
	minHeight: 0,
	border: 0,
	display: "block",
};

/** Enlarge without changing the app's breakpoints. Zooming out exposes a wider layout. */
export function PreviewViewport({ children }: { children: ReactNode }) {
	const zoom = useContext(PreviewZoom);
	// Only chat cards omit the wrapper. At 100% keep it so zoom never remounts the iframe.
	if (zoom === null) return children;
	const size = `${Math.max(100, zoom)}%`;
	const viewport = `${10000 / zoom}%`;
	return (
		<div data-preview-viewport style={{ flex: 1, minHeight: 0, minWidth: 0, overflow: "auto" }}>
			<div style={{ width: size, height: size, overflow: "hidden" }}>
				<div
					style={{
						width: viewport,
						height: viewport,
						transform: `scale(${zoom / 100})`,
						transformOrigin: "top left",
					}}
				>
					{children}
				</div>
			</div>
		</div>
	);
}
