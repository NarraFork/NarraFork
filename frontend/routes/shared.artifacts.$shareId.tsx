import { PublicArtifactPage } from "@frontend/components/artifacts/PublicArtifactPage";
import { readPublicShareToken } from "@frontend/lib/public-share-api";
import { createFileRoute, useLocation } from "@tanstack/react-router";

export const Route = createFileRoute("/shared/artifacts/$shareId")({
	component: PublicArtifactRoute,
});

function PublicArtifactRoute() {
	const { shareId } = Route.useParams();
	const hash = useLocation({ select: (location) => location.hash });
	const token = readPublicShareToken(hash);
	return <PublicArtifactPage key={`${shareId}:${token}`} shareId={shareId} token={token} />;
}
