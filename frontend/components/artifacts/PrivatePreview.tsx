import { api } from "@frontend/lib/api";
import { useMemo } from "react";
import { ArtifactPreview } from "./ArtifactPreview";

/** The signed-in reader's own access. Private kits are still refused by the server for grants. */
export function PrivatePreview({
	id,
	allowProjectKit = true,
	onLoad,
}: {
	id: string;
	allowProjectKit?: boolean;
	onLoad?: (title: string) => void;
}) {
	const reader = useMemo(
		() => ({
			content: (signal: AbortSignal) => api.getArtifactContent(id, signal),
			download: (signal: AbortSignal, budget?: number) => api.downloadArtifact(id, signal, budget),
			stream: (signal: AbortSignal) => api.openArtifactStream(id, signal),
		}),
		[id],
	);
	return <ArtifactPreview reader={reader} allowProjectKit={allowProjectKit} onLoad={onLoad} />;
}
