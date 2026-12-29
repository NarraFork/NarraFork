/**
 * The frontend files built into a compiled binary.
 *
 * The build packs the large trees (`scripts/lib/build-materials.ts`): `embeddedGzipAssets` maps a
 * URL path to a gzip file, `embeddedAssets` maps the rest to plain files. Read both through here,
 * so nobody serves or parses packed bytes as if they were the file.
 */
import { acceptsGzip } from "./executor-binary-gzip";

/** URL path to the file inside the binary, and whether that file is gzip. */
export type EmbeddedFrontend = ReadonlyMap<string, { path: string; gzip: boolean }>;

/** Throws when this build has no embedded frontend (a source run, a bare compiled probe). */
export async function loadEmbeddedFrontend(): Promise<EmbeddedFrontend> {
	// Dynamic: the generated module does not exist in a source checkout that was never built.
	const generated = (await import("@server/generated/embedded-frontend")) as {
		embeddedAssets?: Record<string, string>;
		embeddedGzipAssets?: Record<string, string>;
	};
	if (!generated.embeddedAssets) {
		throw new Error("Embedded frontend asset map is unavailable in this build");
	}
	const assets = new Map<string, { path: string; gzip: boolean }>();
	for (const [files, gzip] of [
		[generated.embeddedAssets, false],
		[generated.embeddedGzipAssets ?? {}, true],
	] as const) {
		// A build on Windows can leave backslashes in the keys; browsers ask with slashes.
		for (const [url, path] of Object.entries(files)) {
			assets.set(url.replaceAll("\\", "/"), { path, gzip });
		}
	}
	return assets;
}

/** The file's own bytes as a stream. Unpacking happens in chunks, off this thread. */
export function embeddedAssetStream(asset: {
	path: string;
	gzip: boolean;
}): ReadableStream<Uint8Array> {
	const stream = Bun.file(asset.path).stream();
	return asset.gzip ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
}

/** Packed files go out as they are to clients that accept gzip, unpacked to the others. */
export function embeddedAssetResponse(
	asset: { path: string; gzip: boolean },
	acceptEncoding: string | undefined,
	headers: Record<string, string>,
): Response {
	if (!asset.gzip) return new Response(Bun.file(asset.path), { headers });
	if (!acceptsGzip(acceptEncoding)) {
		return new Response(embeddedAssetStream(asset), {
			headers: { ...headers, Vary: "Accept-Encoding" },
		});
	}
	return new Response(Bun.file(asset.path), {
		headers: { ...headers, Vary: "Accept-Encoding", "Content-Encoding": "gzip" },
	});
}
