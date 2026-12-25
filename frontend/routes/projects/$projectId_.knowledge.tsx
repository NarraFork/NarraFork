/**
 * The project's knowledge files `/projects/$projectId/knowledge?path=knowledge/git/index.md&view=map`:
 * the project page's 「…」 menu opens it. Not nested under the project page (`$projectId_`), like the
 * settings page. The place and the view are in the address, so back, forward and a shared link work.
 */

import { Loader } from "@mantine/core";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

const ProjectKnowledgePage = lazy(() =>
	import("../../components/project/ProjectKnowledgePage").then((m) => ({
		default: m.ProjectKnowledgePage,
	})),
);

export const Route = createFileRoute("/projects/$projectId_/knowledge")({
	component: ProjectKnowledgeRoute,
	validateSearch: (
		search: Record<string, unknown>,
	): { path?: string; view?: "map" | "document" } => ({
		...(typeof search.path === "string" && search.path ? { path: search.path } : {}),
		...(search.view === "map" || search.view === "document" ? { view: search.view } : {}),
	}),
});

function ProjectKnowledgeRoute() {
	const { projectId } = Route.useParams();
	const { path, view } = Route.useSearch();
	const navigate = useNavigate();
	return (
		<Suspense fallback={<Loader size="sm" />}>
			<ProjectKnowledgePage
				projectId={projectId}
				path={path}
				view={view}
				onOpen={(next, nextView) =>
					void navigate({
						to: "/projects/$projectId/knowledge",
						params: { projectId },
						search: {
							...(next ? { path: next } : {}),
							...(nextView === "outline" ? {} : { view: nextView }),
						},
					})
				}
			/>
		</Suspense>
	);
}
