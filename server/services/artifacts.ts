import { basename, dirname, isAbsolute, resolve } from "node:path";
import { activeDatabaseBackend, db } from "@server/db";
import { artifactChunks, artifacts, narratorQuestions } from "@server/db/schema";
import { type ExecutionBackend, LOCAL_DEVICE_ID } from "@server/lib/agent/execution/backend";
import { resolveBackend } from "@server/lib/agent/execution/registry";
import { encodeBase64 } from "@server/lib/base64";
import { withDbRetry } from "@server/lib/db-resilience";
import { AppError } from "@server/lib/errors";
import { generateId } from "@server/lib/id";
import { logger } from "@server/lib/logger";
import { getUploadsDir } from "@server/lib/uploads";
import {
	type AddFileArtifact,
	type Artifact,
	ARTIFACT_FILE_BYTES,
	ARTIFACT_LARGE_FILE_BYTES,
	type ArtifactFormat,
	type ArtifactPatch,
} from "@shared/artifacts";
import { type CanvasRef, isCanvasRef } from "@shared/canvas";
import { GEN_UI_DIRECTORY, type GenUiFileReference, type GenUiPreview } from "@shared/gen-ui-files";
import { UI_MARKUP_LIMITS } from "@shared/gen-ui-markup";
import { classifySharePreview } from "@shared/share-preview";
import type { WorkspaceContext } from "@shared/workspace-context";
import { and, eq, or, sql } from "drizzle-orm";
import { artifactPublications } from "./artifacts-admission";
import {
	discardStagedFile,
	isLargeArtifactFile,
	type StagedFile,
	stageLargeFile,
} from "./artifacts-files";
import { assertArtifactHandoff } from "./artifacts-handoff";
import {
	accessArtifact,
	busy,
	finishStaging,
	principalFor,
	projectArtifact,
	type Publication,
	releaseSnapshot,
	sourceFor,
	stageSnapshot,
	type StoredArtifact,
	unavailable,
} from "./artifacts-store";
import {
	canvasResourceKey,
	markupResourceKey,
	resolveCanvasArtifact,
} from "./gen-ui/canvas-identity";
import { checkedIdentity, workspaceRoot } from "./gen-ui/files";
import { kitService } from "./gen-ui/kit-service";
import { buildGenUiPreview, getPreviewSources } from "./gen-ui/preview";
import { isArtifactStorageError } from "./gen-ui/publication-error";
import type { NarratorPrincipal } from "./narrator-acl";

export { listArtifacts, searchSessionArtifacts } from "./artifacts-store";
export { createArtifactHandoff, readArtifactHandoff } from "./artifacts-handoff";

type Author = { userId: string; narratorId: string; signal?: AbortSignal };
type Origin = Author & ArtifactPatch;
type Source = ReturnType<typeof sourceFor>;
type Enrollment = Origin & { artifactId?: string; handoffId?: string; assertCurrent?: () => void };
type CanvasInput = Enrollment &
	CanvasRef &
	({ source: string } | { reference: GenUiFileReference });
const changed = () =>
	new AppError("Artifact or workspace changed; try again", 409, "ARTIFACT_CHANGED");
const requestOpen = () =>
	new AppError(
		"Answer or withdraw the open request before moving this canvas",
		409,
		"ARTIFACT_REQUEST_OPEN",
	);
function resourceKey(...parts: string[]) {
	return new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex");
}
function byKey(key: string) {
	return db.select().from(artifacts).where(eq(artifacts.resourceKey, key)).limit(1).get();
}
function fields(input: ArtifactPatch): ArtifactPatch {
	const { title, description, usage } = input;
	return { title, description, usage };
}
function update(id: string, patch: ArtifactPatch) {
	db.update(artifacts)
		.set({ ...fields(patch), updatedAt: new Date().toISOString() })
		.where(eq(artifacts.id, id))
		.run();
}
export function updateArtifact(actor: NarratorPrincipal, id: string, patch: ArtifactPatch) {
	accessArtifact(actor, id, true);
	update(id, patch);
	return projectArtifact(accessArtifact(actor, id));
}
export async function updateAgentArtifact(
	input: Origin & { artifactId: string },
): Promise<Artifact> {
	input.signal?.throwIfAborted();
	const actor = principalFor(input.userId);
	const { rootId } = sourceFor(input.narratorId, actor);
	const row = accessArtifact(actor, input.artifactId);
	// A public writer can still deliver work, but cannot manage an unowned resource.
	// Even an admin's tool can only act inside its own session family.
	if (
		row.rootId !== rootId ||
		!row.writable ||
		row.shareId ||
		(row.ownerUserId === null && !actor.isAdmin)
	)
		throw unavailable();
	update(row.id, input);
	return projectArtifact(accessArtifact(actor, row.id));
}

/** Normal enrollment never selects an id. Only a still-valid editing handoff can move
 * a resource to a different key. Repeat these checks inside the pointer transaction. */
function targetFor(input: Enrollment, key: string, format: ArtifactFormat, app = false) {
	const { artifactId, handoffId, userId, narratorId } = input;
	const target = byKey(key);
	if (artifactId === undefined && handoffId === undefined) return target;
	if (!artifactId || !handoffId) throw unavailable();
	const expected = assertArtifactHandoff({ userId, narratorId, artifactId, handoffId });
	if (target && target.id !== expected.artifactId)
		throw new AppError(
			"This location already belongs to another artifact. Choose an unused location.",
			409,
			"ARTIFACT_TARGET_IN_USE",
		);
	const previous =
		target ??
		db.select().from(artifacts).where(eq(artifacts.id, expected.artifactId)).limit(1).get();
	if (!previous || previous.revision !== expected.revision) throw changed();
	// Files, file apps and markup have different delivery and editing contracts.
	const wasApp =
		previous.format === "canvas" &&
		Boolean(
			db
				.select({ part: artifactChunks.part })
				.from(artifactChunks)
				.where(
					and(
						eq(artifactChunks.artifactId, previous.id),
						eq(artifactChunks.revision, previous.revision),
						eq(artifactChunks.kind, "sources"),
						eq(artifactChunks.part, 0),
					),
				)
				.limit(1)
				.get(),
		);
	if (previous.format !== format || wasApp !== app)
		throw new AppError(
			"Use the same delivery format as the original artifact",
			409,
			"ARTIFACT_FORMAT_CHANGED",
		);
	if (
		wasApp &&
		key !== previous.resourceKey &&
		db
			.select({ id: narratorQuestions.id })
			.from(narratorQuestions)
			.where(
				and(
					sql`${narratorQuestions.status} = 'open'`,
					or(
						eq(narratorQuestions.canvasId, previous.id),
						previous.toolCallId
							? eq(narratorQuestions.canvasToolCallId, previous.toolCallId)
							: undefined,
					),
				),
			)
			.limit(1)
			.get()
	)
		throw requestOpen();
	return previous;
}

interface Delivery {
	input: Enrollment;
	source: Source;
	signal: AbortSignal;
	key: string;
	previous?: StoredArtifact;
	body: () => Publication | Promise<Publication>;
	format: ArtifactFormat;
	defaultTitle: string;
	canvas?: CanvasRef;
	sourceHash?: string;
}
async function deliver({
	input,
	source,
	signal,
	key,
	previous,
	body,
	format,
	defaultTitle,
	canvas,
	sourceHash,
}: Delivery) {
	const id = previous?.id ?? generateId();
	const assertCurrent = () => {
		try {
			input.assertCurrent?.();
		} catch {
			throw new AppError(
				"Authorization changed; retry the operation",
				403,
				"ARTIFACT_PERMISSION_CHANGED",
			);
		}
	};
	const commit = (revision: string, kitHash: string | null) => {
		signal.throwIfAborted();
		assertCurrent();
		const actor = principalFor(input.userId);
		const live = sourceFor(input.narratorId, actor);
		if (
			live.rootId !== source.rootId ||
			live.ownerUserId !== source.ownerUserId ||
			live.revision !== source.revision
		)
			throw changed();
		const current = targetFor(input, key, format, "reference" in input);
		if (
			current?.id !== previous?.id ||
			current?.revision !== previous?.revision ||
			current?.resourceKey !== previous?.resourceKey ||
			(current && !input.handoffId && current.rootId !== live.rootId)
		)
			throw changed();
		const now = new Date().toISOString();
		const version = { revision, kitHash, sourceHash: sourceHash ?? null, updatedAt: now, format };
		const origin = {
			resourceKey: key,
			rootId: source.rootId,
			ownerUserId: source.ownerUserId,
			narratorId: input.narratorId,
			toolCallId: canvas?.toolCallId ?? null,
			toolUseId: canvas?.toolUseId ?? null,
		};
		if (current) {
			// A preview can advance content, never the source receipt or user metadata.
			const row = accessArtifact(actor, id);
			if (!row.canManage && (!row.writable || row.shareId)) throw unavailable();
			db.update(artifacts)
				.set({
					...version,
					...(canvas || format !== "canvas" ? { ...fields(input), ...origin } : {}),
				})
				.where(eq(artifacts.id, id))
				.run();
		} else {
			db.insert(artifacts)
				.values({
					id,
					...origin,
					creatorId: actor.userId,
					title: input.title ?? defaultTitle.slice(0, 160),
					description: input.description ?? "",
					usage: input.usage ?? "temporary",
					createdAt: now,
					...version,
				})
				.run();
		}
		return projectArtifact(accessArtifact(actor, id));
	};
	// A re-show may point at a new receipt without changing content. A move, on the
	// other hand, must invalidate outstanding edit grants even for identical bytes.
	const same = previous?.resourceKey === key && sourceHash && previous.sourceHash === sourceHash;
	const snapshot = same ? undefined : await body();
	try {
		const result = await withDbRetry(
			async () => {
				assertCurrent();
				const { revision, kitHash } = snapshot
					? await stageSnapshot(id, snapshot, signal, `user:${input.userId}`)
					: previous!;
				try {
					return db.transaction(() => commit(revision, kitHash));
				} catch (error) {
					// A failed pointer swap owns only this attempt's newly staged chunks.
					if (snapshot) releaseSnapshot({ artifactId: id, revision });
					throw error;
				} finally {
					if (snapshot) finishStaging(revision);
				}
			},
			{ label: "artifact.publish", signal, maxAttempts: 3 },
		);
		if (previous && snapshot) releaseSnapshot({ artifactId: id, revision: previous.revision });
		return result;
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof AppError) throw error;
		logger.warn("Could not publish artifact snapshot", {
			artifactId: id,
			narratorId: input.narratorId,
			error,
		});
		throw new AppError(
			"Could not publish the artifact snapshot. Retry the preview or show it again.",
			503,
			"ARTIFACT_PUBLISH_FAILED",
		);
	}
}

/** Serialize before reading files, not after compiling. Pending readers do not
 * consume build slots and the same deadline covers both waiting and actual work. */
function publishFor<T>(
	userId: string,
	key: string | undefined,
	request: AbortSignal | undefined,
	work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const timeout = AbortSignal.timeout(30_000);
	const signal = request ? AbortSignal.any([request, timeout]) : timeout;
	return artifactPublications.run(`user:${userId}`, signal, () => work(signal), key);
}
async function appBody(
	input: Author,
	preview: GenUiPreview,
	signal: AbortSignal,
): Promise<Publication> {
	const sources = getPreviewSources(preview);
	if (!sources || !preview.sourceHash) throw unavailable();
	const kit = preview.kit
		? (preview.kit.bundle ?? (await kitService.bundle(input.narratorId, input.userId, signal)))
		: undefined;
	if (kit?.hash !== preview.kit?.hash) throw changed();
	// Do not serialize preview itself: it contains the private directory and file listing.
	return {
		content: { kind: "app", js: preview.js, css: preview.css, kit },
		sources: sources.map(({ path, bytes }) => ({
			path,
			data: encodeBase64(bytes),
		})),
	};
}
export async function recordCanvasArtifact(
	input: CanvasInput,
): Promise<Artifact & { sourceHash: string }> {
	if (!isCanvasRef(input) || input.canvasId !== undefined) throw unavailable();
	if ("reference" in input && "source" in input) throw unavailable();
	const { userId, narratorId, toolCallId, toolUseId } = input;
	const source = sourceFor(narratorId, principalFor(userId));
	const ref = "reference" in input ? input.reference : undefined;
	if (
		ref &&
		(ref.canvasId !== undefined || ref.toolCallId !== toolCallId || ref.toolUseId !== toolUseId)
	)
		throw unavailable();
	const key = ref
		? canvasResourceKey(source.rootId, ref)
		: markupResourceKey(source.rootId, narratorId, toolCallId);
	return publishFor(userId, key, input.signal, async (signal) => {
		const previous = targetFor(input, key, "canvas", Boolean(ref));
		// A pre-ID decision can point to an even earlier show. Only legacy rows need
		// the worker lookup; newly created requests are checked by id in commit().
		if (
			ref &&
			previous?.rootId &&
			previous.resourceKey !== key &&
			activeDatabaseBackend === "sqlite"
		) {
			const { legacyRequest } = await import("./gen-ui/input-request");
			const { id, resourceKey, rootId } = previous;
			if (await legacyRequest({ id, resourceKey, rootId }, signal)) throw requestOpen();
		}
		const publish = async (sourceHash: string, body: Delivery["body"]) => {
			const artifact = await deliver({
				input,
				source,
				signal,
				key,
				previous,
				format: "canvas",
				defaultTitle: ref?.title ?? "Canvas",
				canvas: input,
				sourceHash,
				body,
			});
			return { ...artifact, sourceHash };
		};
		if ("source" in input) {
			if (!input.source || input.source.length > UI_MARKUP_LIMITS.sourceChars) throw unavailable();
			const { status } = await kitService.overview(narratorId, userId, signal);
			return publish(resourceKey("markup", input.source, status.hash ?? ""), async () => {
				const kit = status.hash ? await kitService.bundle(narratorId, userId, signal) : undefined;
				if (kit?.hash !== status.hash) throw changed();
				return { content: { kind: "markup", source: input.source, kit } };
			});
		}
		const preview = await buildGenUiPreview(narratorId, userId, input.reference, signal);
		if (!preview.sourceHash) throw unavailable();
		return publish(preview.sourceHash, () => appBody(input, preview, signal));
	});
}

/** Merge only pending reads of the same private receipt by the same principal. Once
 * source collection starts, later arrivals must schedule a fresh read behind it. */
const pendingPreviews = new Map<
	string,
	{
		controller: AbortController;
		result: Promise<GenUiPreview>;
		readers: number;
	}
>();
export async function refreshCanvasArtifact({
	narratorId,
	userId,
	reference,
	signal: request,
}: Author & {
	reference: GenUiFileReference;
}): Promise<GenUiPreview> {
	request?.throwIfAborted();
	const source = sourceFor(narratorId, principalFor(userId));
	const key = canvasResourceKey(source.rootId, reference);
	const group = JSON.stringify([key, userId, narratorId, source.revision, reference]);
	let job = pendingPreviews.get(group);
	if (!job) {
		const controller = new AbortController();
		const clear = () => {
			if (pendingPreviews.get(group)?.controller === controller) pendingPreviews.delete(group);
		};
		const result = publishFor(userId, key, controller.signal, async (signal) => {
			clear();
			const previous = resolveCanvasArtifact(source, reference);
			// An old receipt is not permission to republish a moved or replaced resource.
			if (reference.canvasId && !previous) throw unavailable();
			const preview = await buildGenUiPreview(narratorId, userId, reference, signal);
			if (!preview.sourceHash) throw unavailable();
			// Legacy previews with no registered artifact remain private and read-only.
			if (previous?.sourceHash === preview.sourceHash) {
				// A handoff to another key can run during this build, even if nothing
				// changed on disk. Don't confirm an obsolete binding with a 304.
				if (resolveCanvasArtifact(source, reference)?.revision !== previous.revision)
					throw changed();
			} else if (previous) {
				const input = { narratorId, userId };
				try {
					await deliver({
						input,
						source,
						signal,
						key,
						previous,
						format: "canvas",
						defaultTitle: previous.title,
						sourceHash: preview.sourceHash,
						body: () => appBody(input, preview, signal),
					});
				} catch (error) {
					signal.throwIfAborted();
					if (!isArtifactStorageError(error)) throw error;
					// A live view is usable even if snapshot storage is busy. Do not
					// advertise success or allow a 304 to hide the pending publication.
					const latest = sourceFor(narratorId, principalFor(userId));
					if (
						latest.revision !== source.revision ||
						resolveCanvasArtifact(latest, reference)?.revision !== previous.revision
					)
						throw changed();
					return { ...preview, canvasId: previous.id, publicationPending: true };
				}
			}
			// Attach after compilation: the source cache can serve different private resources.
			return previous ? { ...preview, canvasId: previous.id } : preview;
		}).finally(clear);
		job = { controller, result, readers: 0 };
		pendingPreviews.set(group, job);
	}
	if (job.readers >= 32) throw busy();
	job.readers++;
	const { result, controller } = job;
	const aborted = Promise.withResolvers<never>();
	const cancel = () => aborted.reject(request?.reason);
	request?.addEventListener("abort", cancel, { once: true });
	try {
		return await Promise.race([result, aborted.promise]);
	} finally {
		request?.removeEventListener("abort", cancel);
		if (--job.readers === 0 && request?.aborted) {
			if (pendingPreviews.get(group) === job) pendingPreviews.delete(group);
			controller.abort(request.reason);
		}
	}
}

export function filePresentation(name: string): { format: ArtifactFormat; mime: string } {
	const { kind, mime } = classifySharePreview(name);
	if (kind === "image" || kind === "video" || kind === "audio")
		return { format: kind, mime: mime === "image/svg+xml" ? "application/octet-stream" : mime };
	if (/\.(csv|tsv)$/i.test(name)) return { format: "spreadsheet", mime: "text/csv" };
	if (/\.(xls[xm]?|ods|numbers)$/i.test(name)) return { format: "spreadsheet", mime };
	if (/\.(zip|tar|gz|bz2|xz|7z|rar|zst)$/i.test(name)) return { format: "archive", mime };
	if (kind === "text" || kind === "html") return { format: "document", mime: "text/plain" };
	if (kind !== "unsupported" || /\.(docx?|pptx?|odt|rtf)$/i.test(name))
		return { format: "document", mime };
	return { format: "other", mime };
}
type FileSource = {
	backend: ExecutionBackend;
	deviceId: string;
	/** Canonical; every read is pinned to it. */
	path: string;
	authorize(signal: AbortSignal): Promise<void>;
};
/** The session workspace is the only place a path can name a deliverable. */
async function workspaceFile(
	input: Author & { path: string },
	workspace: WorkspaceContext,
	signal: AbortSignal,
): Promise<FileSource> {
	const { fileReferenceService } = await import("./file-reference-service");
	const { deviceId } = workspace;
	const backend = resolveBackend({ requested: deviceId });
	const { paths } = backend;
	const root = await workspaceRoot(backend, workspace, signal);
	const path = paths.resolve(workspace.cwd, input.path);
	const relative = paths.relative(root, path).replaceAll("\\", "/");
	// Do not turn a generic file mark into a read of a credential or internal canvas directory.
	if (
		!paths.contains(root, path) ||
		paths.equals(root, path) ||
		paths.contains(paths.resolve(root, GEN_UI_DIRECTORY), path) ||
		/(^|\/)(?:\.git|\.narrafork|\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.ssh|\.aws)(\/|$)|\.(?:key|pem|p12|pfx)$/i.test(
			relative,
		)
	)
		throw new AppError("Choose a deliverable inside the session workspace", 403, "ARTIFACT_PATH");
	return {
		backend,
		deviceId,
		path,
		async authorize(signal) {
			const [target] = await fileReferenceService.resolveFileReferences(
				input.narratorId,
				input.userId,
				[{ deviceId, path }],
				signal,
			);
			if (!target || !paths.equals(target.path, path)) throw changed();
			await checkedIdentity(backend, path, signal);
		},
	};
}
/**
 * ImageGen stores its results in the uploads of the session that asked, outside any workspace.
 * Accept exactly that shape, and only from the same session family; null for any other path.
 */
async function generatedImage(
	input: Author & { path: string },
	rootId: string,
	signal: AbortSignal,
): Promise<FileSource | null> {
	if (!isAbsolute(input.path)) return null;
	const directory = dirname(resolve(input.path));
	const name = basename(input.path);
	if (
		dirname(directory) !== resolve(getUploadsDir()) ||
		!/^[\w-]+_\d+\.(?:png|jpe?g|webp|gif|avif|bmp)$/i.test(name)
	)
		return null;
	const assertOwner = () => {
		const owner = sourceFor(basename(directory), principalFor(input.userId));
		if (owner.rootId !== rootId) throw unavailable();
	};
	assertOwner();
	const backend = resolveBackend({ requested: LOCAL_DEVICE_ID });
	const parent = await backend.resolvePathIdentity(directory, { signal, timeoutMs: 10_000 });
	const path = backend.paths.resolve(parent.canonicalPath, name);
	return {
		backend,
		deviceId: LOCAL_DEVICE_ID,
		path,
		async authorize(signal) {
			assertOwner();
			await checkedIdentity(backend, path, signal);
		},
	};
}
export async function addFileArtifact(
	input: Enrollment &
		AddFileArtifact & {
			/** Agents may also save what ImageGen made in their own session family. */
			generatedImages?: boolean;
		},
): Promise<Artifact> {
	const first = await publishFile(input);
	if (!("copy" in first)) return first;
	// Copying can take minutes and a publication slot lasts 30 seconds, so copy in between.
	// Everything is authorized again on the second pass.
	const staged = await stageLargeFile(first.copy, `user:${input.userId}`, input.signal);
	try {
		const result = await publishFile(input, staged);
		if ("copy" in result) throw changed();
		return result;
	} finally {
		await discardStagedFile(staged);
	}
}
function publishFile(
	input: Parameters<typeof addFileArtifact>[0],
	staged?: StagedFile,
): Promise<Artifact | { copy: { backend: ExecutionBackend; path: string; bytes: number } }> {
	return publishFor(input.userId, undefined, input.signal, async (signal) => {
		const { narratorId, userId } = input;
		const source = sourceFor(narratorId, principalFor(userId));
		const { workspaceContextService } = await import("./workspace-context-service");
		const workspace = structuredClone(await workspaceContextService.get(narratorId));
		const { backend, deviceId, path, authorize } =
			(input.generatedImages && (await generatedImage(input, source.rootId, signal))) ||
			(await workspaceFile(input, workspace, signal));
		const { paths } = backend;
		const generation = backend.runtimeGeneration;
		await authorize(signal);
		const key = resourceKey("file", source.rootId, deviceId, paths.identityKey(path));
		const name = paths.basename(path);
		if (!name || name.length > 255 || /[\p{C}\\/]/u.test(name)) throw unavailable();
		const { format, mime } = filePresentation(name);
		const previous = targetFor(input, key, format);
		const stat = await backend.statFile(path, { signal, timeoutMs: 10_000 });
		if (!stat?.isFile) throw unavailable();
		const bytes = stat.size;
		if (bytes > ARTIFACT_LARGE_FILE_BYTES)
			throw new AppError("File exceeds 500 MiB", 413, "ARTIFACT_TOO_LARGE");
		if (staged && staged.bytes !== bytes) throw changed();
		if (!staged && isLargeArtifactFile(bytes)) return { copy: { backend, path, bytes } };
		const file = staged
			? undefined
			: await backend.readFileBytes(path, {
					signal,
					timeoutMs: 15_000,
					expectedResolvedPath: path,
					maxBytes: ARTIFACT_FILE_BYTES,
				});
		if (
			file &&
			(file.truncated ||
				!file.resolvedPath ||
				!paths.equals(path, file.resolvedPath) ||
				file.bytes.byteLength !== bytes)
		)
			throw changed();
		await authorize(signal);
		if (
			resolveBackend({ requested: deviceId }).runtimeGeneration !== generation ||
			(await workspaceContextService.get(narratorId)).contextKey !== workspace.contextKey
		)
			throw changed();
		return deliver({
			input,
			source,
			signal,
			key,
			previous,
			format,
			defaultTitle: name,
			body: () => ({
				content: { kind: "file", name, mime, bytes },
				download: file?.bytes,
				file: staged,
			}),
		});
	});
}
