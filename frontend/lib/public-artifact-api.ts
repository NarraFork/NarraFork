import { boundedText } from "@frontend/components/gen-ui/builtin-runtime";
import {
	ARTIFACT_CONTENT_BYTES,
	ARTIFACT_FILE_BYTES,
	type ArtifactContent,
	type ArtifactStream,
} from "@shared/artifacts";
import { apiUrl, assetUrl } from "./base-path";
import { readBoundedBlob } from "./bounded-blob";
import { PublicShareError } from "./public-share-api";

const ID = /^[\w-]{1,128}$/;
const TOKEN = /^[\w-]{32,256}$/;

export function publicArtifactUrl(id: string, token: string, page: string): string {
	if (!ID.test(id) || !TOKEN.test(token)) throw new PublicShareError(400);
	const url = new URL(assetUrl(`shared/artifacts/${id}`), page);
	url.hash = new URLSearchParams({ token }).toString();
	return url.href;
}

export function artifactStreamUrl({ ticket }: ArtifactStream): string {
	if (!TOKEN.test(ticket)) throw new Error("Invalid artifact stream");
	return apiUrl(`public/artifact-files/${ticket}`);
}

/** A fragment credential is valid only for this share. Never follow a redirect or attach login state. */
export function publicArtifactReader(id: string, token: string) {
	async function get(resource: "content" | "download" | "stream", signal: AbortSignal) {
		if (!ID.test(id) || !TOKEN.test(token)) throw new PublicShareError(404);
		const response = await fetch(apiUrl(`public/artifacts/${id}/${resource}`), {
			signal,
			method: resource === "stream" ? "POST" : "GET",
			headers: { Authorization: `Share ${token}` },
			credentials: "omit",
			referrerPolicy: "no-referrer",
			cache: "no-store",
			redirect: "error",
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new PublicShareError(response.status);
		}
		return response;
	}
	return {
		async content(signal: AbortSignal): Promise<ArtifactContent> {
			return JSON.parse(await boundedText(await get("content", signal), ARTIFACT_CONTENT_BYTES));
		},
		async stream(signal: AbortSignal) {
			return artifactStreamUrl(JSON.parse(await boundedText(await get("stream", signal), 4096)));
		},
		async download(signal: AbortSignal, budget = ARTIFACT_FILE_BYTES) {
			return readBoundedBlob(
				await get("download", signal),
				Math.min(budget, ARTIFACT_FILE_BYTES),
				signal,
			);
		},
	};
}
