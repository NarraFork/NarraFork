/**
 * A gzip copy of a cached executor binary, for downloads whose client accepts
 * gzip: the program is roughly 9 MB and compresses to about 3.6 MB. Made once per
 * binary next to it in the helper cache, by Node's zlib streams (which compress
 * on the thread pool, not this thread), and renamed into place only when whole.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { constants, createGzip } from "node:zlib";
import { logger } from "./logger";

export interface GzipArtifact {
	path: string;
	size: number;
}

const inflight = new Map<string, Promise<GzipArtifact | null>>();

/** The gzip file for the binary at `path` with digest `sha256`. */
export function executorGzipPath(path: string, sha256: string): string {
	return `${path}.${sha256.slice(0, 16)}.gz`;
}

/**
 * The gzip copy of the binary at `path`, made on first use; null when it cannot be
 * made, and the caller serves the binary as it is. The digest in its name ties the
 * copy to the binary it was made from.
 */
export function ensureExecutorGzip(path: string, sha256: string): Promise<GzipArtifact | null> {
	const target = executorGzipPath(path, sha256);
	let pending = inflight.get(target);
	if (!pending) {
		pending = make(path, target).finally(() => inflight.delete(target));
		inflight.set(target, pending);
	}
	return pending;
}

async function make(source: string, target: string): Promise<GzipArtifact | null> {
	const existing = await stat(target).catch(() => null);
	if (existing?.isFile() && existing.size > 0) return { path: target, size: existing.size };
	const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
	try {
		await pipeline(
			createReadStream(source),
			createGzip({ level: constants.Z_BEST_COMPRESSION }),
			createWriteStream(temporary, { mode: 0o644 }),
		);
		await rename(temporary, target);
		return { path: target, size: (await stat(target)).size };
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		logger.warn("Could not compress the executor binary; serving it uncompressed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/** Whether an Accept-Encoding header accepts gzip (not refused with q=0). */
export function acceptsGzip(header: string | null | undefined): boolean {
	if (!header) return false;
	for (const part of header.split(",")) {
		const [name, ...params] = part.trim().toLowerCase().split(";");
		if (name.trim() !== "gzip" && name.trim() !== "x-gzip" && name.trim() !== "*") continue;
		const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
		if (q && Number(q.slice(2)) === 0) {
			if (name.trim() !== "*") return false;
			continue;
		}
		return true;
	}
	return false;
}
