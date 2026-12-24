import { ArtifactsPage } from "@frontend/components/artifacts/ArtifactsPage";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/artifacts")({ component: ArtifactsPage });
