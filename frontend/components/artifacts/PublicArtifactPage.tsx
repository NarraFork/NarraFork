import { publicArtifactReader } from "@frontend/lib/public-artifact-api";
import { useMemo } from "react";
import { ArtifactPreview } from "./ArtifactPreview";

export function PublicArtifactPage({ shareId, token }: { shareId: string; token: string }) {
	const reader = useMemo(() => publicArtifactReader(shareId, token), [shareId, token]);
	return <ArtifactPreview reader={reader} standalone />;
}
