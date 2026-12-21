import { readBoundedBlob } from "@frontend/lib/bounded-blob";
import {
	type AddFileArtifact,
	type Artifact,
	ARTIFACT_CONTENT_BYTES,
	ARTIFACT_FILE_BYTES,
	type ArtifactContent,
	type ArtifactPage,
	type ArtifactPatch,
	type ArtifactQuery,
	type ArtifactShare,
	type CreateArtifactShare,
	type CreatedArtifactShare,
} from "@shared/artifacts";
import { ApiError, authorizedFetch, readFetchError, request } from "./client";

const path = (id: string) => `/artifacts/${encodeURIComponent(id)}`;
const write = (body: unknown, method = "POST") => ({ method, body: JSON.stringify(body) });

export const artifactsApi = {
	listArtifacts: (query: ArtifactQuery, signal?: AbortSignal) => {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(query)) {
			if (value !== undefined && value !== "") params.set(key, String(value));
		}
		return request<ArtifactPage>(`/artifacts?${params}`, { signal });
	},
	addFileArtifact: (input: AddFileArtifact) => request<Artifact>("/artifacts", write(input)),
	updateArtifact: (id: string, input: ArtifactPatch) =>
		request<Artifact>(path(id), write(input, "PATCH")),
	listArtifactShares: (id: string, signal?: AbortSignal) =>
		request<ArtifactShare[]>(`${path(id)}/shares`, { signal }),
	createArtifactShare: (id: string, input: CreateArtifactShare) =>
		request<CreatedArtifactShare>(`${path(id)}/shares`, write(input)),
	revokeArtifactShare: (id: string, shareId: string) =>
		request<{ ok: true }>(`${path(id)}/shares/${encodeURIComponent(shareId)}`, {
			method: "DELETE",
		}),
	continueArtifact: (id: string, narratorId: string) =>
		request<{ handoffId: string }>(`${path(id)}/continue`, write({ narratorId })),
	getArtifactContent: (id: string, signal: AbortSignal) =>
		request<ArtifactContent>(`${path(id)}/content`, {
			signal,
			cache: "no-store",
			redirect: "error",
			maxResponseBytes: ARTIFACT_CONTENT_BYTES,
		}),
	downloadArtifact: async (id: string, signal: AbortSignal, budget = ARTIFACT_FILE_BYTES) => {
		const res = await authorizedFetch(`/api${path(id)}/download`, {
			signal,
			cache: "no-store",
			redirect: "error",
		});
		if (!res.ok) {
			const error = await readFetchError(res);
			throw new ApiError(error.message, res.status, error.data);
		}
		return readBoundedBlob(res, Math.min(budget, ARTIFACT_FILE_BYTES), signal);
	},
};
