import { readBoundedBlob } from "@frontend/lib/bounded-blob";
import { artifactStreamUrl } from "@frontend/lib/public-artifact-api";
import {
	type AddFileArtifact,
	type Artifact,
	ARTIFACT_CONTENT_BYTES,
	ARTIFACT_FILE_BYTES,
	ARTIFACT_THUMBNAIL_BYTES,
	type ArtifactContent,
	type ArtifactPage,
	type ArtifactPatch,
	type ArtifactQuery,
	type ArtifactShare,
	type ArtifactStream,
	type CreateArtifactShare,
	type CreatedArtifactShare,
	isArtifactThumbnailMime,
} from "@shared/artifacts";
import {
	ApiError,
	authorizedFetch,
	clearTokenOnSessionFailure,
	readFetchError,
	request,
} from "./client";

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
	getArtifactThumbnail: async (id: string, revision: string, signal: AbortSignal) => {
		const res = await authorizedFetch(
			`/api${path(id)}/thumbnail?${new URLSearchParams({ revision })}`,
			{
				signal,
				cache: "no-store",
				redirect: "error",
			},
		);
		if (res.status !== 200) {
			if (res.status === 401) await clearTokenOnSessionFailure(res);
			else void res.body?.cancel().catch(() => {});
			if (res.status === 404 || res.status === 413) return null;
			throw new ApiError("Thumbnail unavailable", res.status);
		}
		if (!isArtifactThumbnailMime(res.headers.get("content-type") ?? "")) {
			void res.body?.cancel().catch(() => {});
			throw new Error("INVALID_THUMBNAIL_TYPE");
		}
		const blob = await readBoundedBlob(res, ARTIFACT_THUMBNAIL_BYTES, signal);
		if (!blob.size) throw new Error("EMPTY_THUMBNAIL");
		return blob;
	},
	/** Files over the download limit: an address with its own short-lived credential. */
	openArtifactStream: async (id: string, signal: AbortSignal) =>
		artifactStreamUrl(
			await request<ArtifactStream>(`${path(id)}/stream`, {
				method: "POST",
				signal,
				cache: "no-store",
				redirect: "error",
				maxResponseBytes: 4096,
			}),
		),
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
