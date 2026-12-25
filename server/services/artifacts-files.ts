import { constants } from "node:fs";
import { copyFile, link, mkdir, open, opendir, readdir, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExecutionBackend } from "@server/lib/agent/execution/backend";
import { guardDiskWrite } from "@server/lib/disk-safety";
import { AppError } from "@server/lib/errors";
import { hotSafe } from "@server/lib/hot-safe";
import { generateId } from "@server/lib/id";
import { getNarraforkPath } from "@server/lib/narrafork-home";
import { ARTIFACT_FILE_BYTES } from "@shared/artifacts";
import { ArtifactAdmission } from "./artifacts-admission";

/**
 * Files too big for database chunks live here, one per published revision:
 * `<home>/artifacts/<artifact id>/<revision>`. The database stays the only authority. A file no
 * artifact or fixed share points at is garbage, whatever its name says.
 */
type Revision = { artifactId: string; revision: string };
const SAFE_ID = /^[\w-]{1,200}$/;
const STAGING = ".staging";
/** One round trip to a remote device, and the most a copy keeps in memory. */
const PAGE_BYTES = 4 * 1024 * 1024;
const COPY_TIMEOUT_MS = 10 * 60_000;
/** Longer than any copy, so a sweep never takes a file that is still being published. */
const GRACE_MS = 60 * 60_000;

const root = () => getNarraforkPath("artifacts");
const unavailable = () => new AppError("Artifact unavailable", 404, "ARTIFACT_UNAVAILABLE");
/** Copies wait for each other, never for a canvas preview, which has its own admission. */
const copies = hotSafe("artifact.copy-admission", () => new ArtifactAdmission(60_000, 2, 16));

/** Derived from the size alone, so the same file is always looked up in the same place. */
export function isLargeArtifactFile(bytes: number) {
	return bytes > ARTIFACT_FILE_BYTES;
}

function revisionPath({ artifactId, revision }: Revision) {
	// Both ids are generated here, but a row can come from an imported archive.
	if (!SAFE_ID.test(artifactId) || !SAFE_ID.test(revision)) throw unavailable();
	return join(root(), artifactId, revision);
}

export interface StagedFile {
	path: string;
	bytes: number;
}
/** Copy page by page from the workspace device, before a publication slot is taken. */
export async function stageLargeFile(
	source: { backend: ExecutionBackend; path: string; bytes: number },
	owner: string,
	request?: AbortSignal,
): Promise<StagedFile> {
	const timeout = AbortSignal.timeout(COPY_TIMEOUT_MS);
	const signal = request ? AbortSignal.any([request, timeout]) : timeout;
	const { backend, path, bytes } = source;
	const changed = () =>
		new AppError("File changed while it was being saved; try again", 409, "ARTIFACT_CHANGED");
	return copies.run(owner, signal, async () => {
		const target = join(root(), STAGING, generateId());
		await mkdir(dirname(target), { recursive: true, mode: 0o700 });
		await guardDiskWrite(target, bytes);
		const file = await open(target, "wx", 0o600);
		try {
			for (let offset = 0; offset < bytes;) {
				const page = await backend.readFileBytes(path, {
					offset,
					maxBytes: Math.min(PAGE_BYTES, bytes - offset),
					expectedResolvedPath: path,
					signal,
					timeoutMs: 30_000,
				});
				if (!page.bytes.byteLength || page.totalSize !== bytes) throw changed();
				await file.writeFile(page.bytes);
				offset += page.bytes.byteLength;
			}
			await file.sync();
		} catch (error) {
			await file.close();
			await discardStagedFile({ path: target });
			throw error;
		}
		await file.close();
		return { path: target, bytes };
	});
}
export async function discardStagedFile({ path }: Pick<StagedFile, "path">) {
	await rm(path, { force: true }).catch(() => {});
}
/**
 * Give one publication attempt its own name for the staged bytes. A database retry publishes
 * the same staged file under a new revision while the failed one is being removed, so the staged
 * name has to stay. A link is instant; the copy is for file systems without links.
 */
export async function adoptStagedFile(staged: StagedFile, revision: Revision) {
	const target = revisionPath(revision);
	await mkdir(dirname(target), { recursive: true, mode: 0o700 });
	await link(staged.path, target).catch(async () => {
		await guardDiskWrite(target, staged.bytes);
		await copyFile(staged.path, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
	});
}

/** The path to serve, once it is known to be the complete file the database describes. */
export async function largeFilePath(revision: Revision, bytes: number): Promise<string> {
	const path = revisionPath(revision);
	const info = await stat(path).catch(() => null);
	if (!info?.isFile() || info.size !== bytes) throw unavailable();
	return path;
}
export async function readLargeFile(
	revision: Revision,
	bytes: number,
	{ offset, length }: { offset: number; length: number },
): Promise<Buffer> {
	const path = await largeFilePath(revision, bytes);
	return Buffer.from(
		await Bun.file(path)
			.slice(offset, offset + length)
			.arrayBuffer(),
	);
}

/** Callers have already checked that nothing points at this revision any more. */
export async function removeLargeFile(revision: Revision) {
	const path = revisionPath(revision);
	await rm(path, { force: true });
	// Only succeeds for the last revision; a directory that still holds one stays.
	await rmdir(dirname(path)).catch(() => {});
}

let sweepAfter = 0;
/**
 * Files left behind by a crash before a commit, or by clearing the database. At
 * most hourly, started by ordinary use of the library, never by startup. Lists directories only.
 */
export async function sweepLargeFiles(isPinned: (revision: Revision) => boolean, now = Date.now()) {
	if (now < sweepAfter) return 0;
	sweepAfter = now + GRACE_MS;
	let removed = 0;
	const directory = await opendir(root()).catch(() => null);
	if (!directory) return 0;
	for await (const entry of directory) {
		if (!entry.isDirectory() || (entry.name !== STAGING && !SAFE_ID.test(entry.name))) continue;
		const parent = join(root(), entry.name);
		for (const name of await readdir(parent)) {
			if (!SAFE_ID.test(name)) continue;
			const path = join(parent, name);
			const info = await stat(path).catch(() => null);
			if (!info?.isFile() || now - info.mtimeMs < GRACE_MS) continue;
			if (entry.name !== STAGING && isPinned({ artifactId: entry.name, revision: name })) continue;
			await rm(path, { force: true });
			removed++;
		}
		if (entry.name !== STAGING) await rmdir(parent).catch(() => {});
	}
	return removed;
}
/** Test seam: the hourly limit is process-wide. */
export function resetLargeFileSweep() {
	sweepAfter = 0;
}
