import { ArtifactPreviewDialog } from "@frontend/components/artifacts/ArtifactPreviewDialog";
import { ArtifactsPage } from "@frontend/components/artifacts/ArtifactsPage";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/artifacts")({
	// Links in a conversation open here in a new tab. An id is an address, never a grant.
	validateSearch: (search: Record<string, unknown>): { open?: string } =>
		typeof search.open === "string" && /^[\w-]{1,200}$/.test(search.open)
			? { open: search.open }
			: {},
	component: Artifacts,
});

function Artifacts() {
	const { open } = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<>
			<ArtifactsPage />
			{open && (
				<ArtifactPreviewDialog
					key={open}
					id={open}
					onClose={() => void navigate({ search: {}, replace: true })}
				/>
			)}
		</>
	);
}
