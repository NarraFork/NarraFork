import type { ExecutionBackend } from "@server/lib/agent/execution/backend";
import { resolveBackend } from "@server/lib/agent/execution/registry";
import { registerMemoryHolder } from "@server/lib/memory/holders";
import {
	GEN_UI_DIRECTORY,
	GEN_UI_ENTRY,
	GEN_UI_FILE_LIMITS as LIMITS,
	type GenUiPreview,
} from "@shared/gen-ui-files";
import { GEN_UI_KIT_LIMITS as KIT_LIMITS } from "@shared/gen-ui-kit";
import type { WorkspaceContext } from "@shared/workspace-context";
import { compilePreview } from "./compiler";
import {
	assertReferenceWorkspace,
	type AuthorizeFile,
	checkedIdentity,
	collectSources,
	type PreviewReference,
	type SourceFile,
	uiError,
	validateDirectory,
	workspaceKey,
} from "./files";
import { readKit, readKitBundle } from "./kit";

/**
 * A saved card names a directory, not a request to find that name in the active checkout.
 * Recover its original local root and signing identity from v1 metadata. This context is
 * only for locating files; Read always uses the caller's current narrator and policy.
 */
async function previewSourceWorkspace(
	reference: PreviewReference,
	current: WorkspaceContext,
	backend: ExecutionBackend,
	authorize: AuthorizeFile,
	signal: AbortSignal,
): Promise<WorkspaceContext> {
	const { paths } = backend;
	const mismatch = () => uiError("UI belongs to a different execution workspace", 409);
	if (
		backend.deviceId !== current.deviceId ||
		reference.deviceId !== current.deviceId ||
		reference.entry !== GEN_UI_ENTRY
	)
		throw mismatch();
	if (reference.liveRevision !== undefined) {
		assertReferenceWorkspace(reference, current, backend);
		if (current.revision !== reference.liveRevision) throw mismatch();
		return current;
	}
	if (reference.workspaceKey === workspaceKey(current) && paths.equals(reference.cwd, current.cwd))
		return current;

	// Only local Git discovery changes the root/key on init or worktree switch.
	if (backend.kind !== "local" || current.deviceId !== "local" || !current.git) throw mismatch();
	const { directory, cwd } = reference;
	const base = paths.dirname(directory);
	const root = paths.dirname(paths.dirname(base));
	if (
		!paths.isAbsolute(directory) ||
		paths.normalize(directory) !== directory ||
		!paths.isAbsolute(cwd) ||
		paths.normalize(cwd) !== cwd ||
		!paths.equals(base, paths.resolve(root, GEN_UI_DIRECTORY)) ||
		!paths.contains(root, cwd)
	)
		throw mismatch();

	const { localWorkspaceContext } = await import("../workspace-context-service");
	const { gitWorkspaceIdentity, probeLocalGitWorkspace } = await import("../git-workspace");
	const beforeGit = localWorkspaceContext(root, current.revision, undefined, undefined);
	const preGit = paths.equals(cwd, root) && reference.workspaceKey === beforeGit.contextKey;
	if (!preGit && reference.workspaceKey !== gitWorkspaceIdentity(backend, root)) throw mismatch();

	// A pre-Git key identifies a directory, not its relationship to another checkout.
	if (paths.equals(root, current.git.rootPath)) {
		if (preGit) return beforeGit;
		if (reference.workspaceKey !== current.git.workspaceKey) throw mismatch();
		return current;
	}

	// Probe only a readable original checkout, never a client-selected directory. A
	// different repository at the old location is not a worktree of the current one.
	await checkedIdentity(backend, root, signal);
	const entry = await checkedIdentity(backend, paths.resolve(directory, GEN_UI_ENTRY), signal);
	if (!paths.equals(await authorize(entry, signal), entry)) throw mismatch();
	const probe = await probeLocalGitWorkspace(root, signal);
	if (
		probe.state !== "ready" ||
		!probe.rootPath ||
		!paths.equals(probe.rootPath, root) ||
		!probe.repositoryPath ||
		gitWorkspaceIdentity(backend, probe.repositoryPath) !== current.git.repositoryKey
	)
		throw mismatch();
	if (preGit) return beforeGit; // Preserve the signing key for the original kit.
	return localWorkspaceContext(cwd, current.revision, undefined, {
		rootPath: root,
		workspaceKey: reference.workspaceKey,
		repositoryKey: current.git.repositoryKey,
		repositoryPath: probe.repositoryPath,
	});
}
export interface PreviewDependencies {
	workspace(narratorId: string): Promise<WorkspaceContext>;
	backend(deviceId: string): ExecutionBackend;
	authorize(
		narratorId: string,
		userId: string,
		deviceId: string,
		path: string,
		signal: AbortSignal,
	): Promise<string>;
	compile: typeof compilePreview;
	/** The project kit this workspace serves, if any: previews compile against it. */
	kit(
		backend: ExecutionBackend,
		workspace: WorkspaceContext,
		authorize: (path: string, signal: AbortSignal) => Promise<string>,
		signal: AbortSignal,
	): Promise<{ hash: string; components: string[] } | null>;
}
const defaults: PreviewDependencies = {
	async workspace(narratorId) {
		const { workspaceContextService } = await import("@server/services/workspace-context-service");
		return workspaceContextService.get(narratorId);
	},
	backend(deviceId) {
		return resolveBackend({ requested: deviceId });
	},
	async authorize(narratorId, userId, deviceId, path, signal) {
		const { fileReferenceService } = await import("@server/services/file-reference-service");
		const [target] = await fileReferenceService.resolveFileReferences(
			narratorId,
			userId,
			[{ deviceId, path }],
			signal,
		);
		if (!target) throw uiError("File read authorization denied", 403);
		return target.path;
	},
	compile: compilePreview,
	async kit(backend, workspace, authorize, signal) {
		const { status } = await readKit(backend, workspace, authorize, signal);
		return status.hash ? { hash: status.hash, components: status.components } : null;
	},
};

/**
 * Compiled output by content: the same files against the same kit compile to the same
 * bundle, so reopening a preview (or the card mounting again) skips the compiler. Keyed
 * by bytes, not paths or times, so an edit is never served stale. Everything else a
 * build checks (workspace, authorization) still runs on every request.
 */
const COMPILE_CACHE_ENTRIES = 8;
const COMPILE_CACHE_BYTES = 16 * 1024 * 1024;
const compiled = new Map<string, { js: string; css: string; bytes: number }>();
registerMemoryHolder({
	name: "Compiled previews",
	limitBytes: COMPILE_CACHE_BYTES,
	read: () => compiled,
});

export function compileCacheKey(sources: SourceFile[], kitHash: string | undefined): string {
	const hash = new Bun.CryptoHasher("sha256");
	hash.update(`kit:${kitHash ?? ""}\0`);
	for (const source of [...sources].sort((a, b) =>
		a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
	)) {
		hash.update(`${source.path}\0${source.bytes.byteLength}\0`);
		hash.update(source.bytes);
	}
	return hash.digest("hex");
}

/** Multiple readers of a changed canvas can arrive before the cache is populated.
 * Share just the worker job. Each request still checks all of its own permissions
 * before and after compiling, and keeps its own deadline and cancellation. */
const compiling = new Map<
	string,
	{
		controller: AbortController;
		result: ReturnType<typeof compilePreview>;
		readers: number;
	}
>();

async function compileOnce(
	key: string,
	signal: AbortSignal,
	start: (signal: AbortSignal) => ReturnType<typeof compilePreview>,
) {
	signal.throwIfAborted();
	let job = compiling.get(key);
	if (!job) {
		const controller = new AbortController();
		job = { controller, result: start(controller.signal), readers: 0 };
		compiling.set(key, job);
	}
	job.readers++;
	const release = () => {
		if (--job.readers > 0) return;
		compiling.delete(key);
		if (signal.aborted) job.controller.abort(signal.reason);
	};
	signal.addEventListener("abort", release, { once: true });
	try {
		return await job.result;
	} finally {
		signal.removeEventListener("abort", release);
		if (!signal.aborted) release();
	}
}

function remember(key: string, result: { js: string; css: string }): void {
	const bytes = (result.js.length + result.css.length) * 2;
	if (bytes > COMPILE_CACHE_BYTES / 2) return;
	compiled.delete(key);
	compiled.set(key, { ...result, bytes });
	let total = 0;
	for (const entry of compiled.values()) total += entry.bytes;
	while (compiled.size > COMPILE_CACHE_ENTRIES || total > COMPILE_CACHE_BYTES) {
		const [oldest, entry] = compiled.entries().next().value as [string, { bytes: number }];
		compiled.delete(oldest);
		total -= entry.bytes;
	}
}

/** Test seam: cases must not see each other's builds. */
export function resetPreviewCacheForTest(): void {
	compiled.clear();
}

/** Exact authorized inputs for a private editing handoff. Never a property of the HTTP payload. */
const previewSources = new WeakMap<GenUiPreview, SourceFile[]>();
export function getPreviewSources(preview: GenUiPreview): SourceFile[] | undefined {
	return previewSources.get(preview);
}

let activePreviews = 0;
export async function buildGenUiPreview(
	narratorId: string,
	userId: string,
	reference: PreviewReference,
	requestSignal: AbortSignal,
	overrides: Partial<PreviewDependencies> = {},
): Promise<GenUiPreview> {
	if (activePreviews >= LIMITS.concurrentPreviews)
		throw uiError("UI preview is busy; retry shortly", 429);
	activePreviews++;
	const deps = { ...defaults, ...overrides };
	const controller = new AbortController();
	const cancel = () =>
		controller.abort(requestSignal.reason ?? uiError("UI preview cancelled", 408));
	requestSignal.addEventListener("abort", cancel, { once: true });
	const timer = setTimeout(
		() => controller.abort(uiError("UI preview exceeded 15 seconds", 408)),
		LIMITS.timeoutMs,
	);
	const signal = controller.signal;
	let abort: (() => void) | undefined;
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
	});
	try {
		if (requestSignal.aborted) cancel();
		return await Promise.race([
			cancelled,
			(async () => {
				signal.throwIfAborted();
				const workspace = structuredClone(await deps.workspace(narratorId));
				signal.throwIfAborted();
				const backend = deps.backend(workspace.deviceId);
				const generation = backend.runtimeGeneration;
				const checkCurrent = async (stage: string) => {
					const current = await deps.workspace(narratorId);
					signal.throwIfAborted();
					if (
						current.revision !== workspace.revision ||
						current.deviceId !== workspace.deviceId ||
						current.contextKey !== workspace.contextKey ||
						current.git?.repositoryKey !== workspace.git?.repositoryKey ||
						current.git?.rootPath !== workspace.git?.rootPath ||
						workspaceKey(current) !== workspaceKey(workspace) ||
						!backend.paths.equals(current.cwd, workspace.cwd) ||
						deps.backend(workspace.deviceId).runtimeGeneration !== generation
					)
						throw uiError(`Workspace or device changed while ${stage}`, 409);
				};
				const authorize = async (path: string, readSignal: AbortSignal) => {
					const canonical = await deps.authorize(
						narratorId,
						userId,
						workspace.deviceId,
						path,
						readSignal,
					);
					if (!backend.paths.equals(path, canonical))
						throw uiError("UI file identity changed", 409);
					return canonical;
				};
				const sourceWorkspace = await previewSourceWorkspace(
					reference,
					workspace,
					backend,
					authorize,
					signal,
				);
				const { directory, entryPath } = await validateDirectory(
					backend,
					sourceWorkspace,
					reference.directory,
					signal,
					reference.knowledge,
				);
				// Authorize an entry before enumeration, then every file before its bytes cross devices.
				await authorize(entryPath, signal);
				const sources = await collectSources(backend, directory, authorize, signal);
				const historical = workspaceKey(sourceWorkspace) !== workspaceKey(workspace);
				const kitPaths = new Set<string>();
				const authorizeKit = historical
					? async (path: string, readSignal: AbortSignal) => {
							await checkedIdentity(backend, path, readSignal);
							kitPaths.add(path);
							return authorize(path, readSignal);
						}
					: authorize;
				const kit = await deps.kit(backend, sourceWorkspace, authorizeKit, signal);
				const key = compileCacheKey(sources, kit?.hash);
				const hit = compiled.get(key);
				if (hit) {
					// Most recently used last.
					compiled.delete(key);
					compiled.set(key, hit);
				}
				const result = hit
					? { js: hit.js, css: hit.css }
					: await compileOnce(key, signal, (workerSignal) =>
							deps.compile(sources, workerSignal, kit ?? undefined),
						);
				signal.throwIfAborted();
				await checkCurrent("compiling");
				// The ordinary kit URL follows the active workspace. Never use it for a
				// historical build, or cache an old workspace's runtime with compiled JS.
				const bundle =
					historical && kit
						? await readKitBundle(backend, sourceWorkspace, authorizeKit, signal)
						: undefined;
				if (bundle && bundle.hash !== kit?.hash)
					throw uiError("Component kit changed while compiling", 409);
				await validateDirectory(backend, sourceWorkspace, directory, signal, reference.knowledge);
				// Policy revocations during compilation must not release already-read source.
				for (const source of sources)
					await authorize(backend.paths.resolve(directory, source.path), signal);
				for (const path of kitPaths) await authorize(path, signal);
				await checkCurrent("authorizing preview");
				const preview: GenUiPreview = {
					...result,
					directory,
					entry: reference.entry,
					files: sources.map((source) => source.path),
					sourceHash: key,
					...(kit ? { kit: { hash: kit.hash } } : {}),
				};
				if (Buffer.byteLength(JSON.stringify(preview)) > LIMITS.outputBytes)
					throw uiError("UI preview JSON exceeds the 4 MiB output limit", 413);
				if (bundle && preview.kit) {
					// Separate wire budgets: compiled app (above) and the signed /kit/bundle payload.
					const maxBytes = (KIT_LIMITS.bundleJsBytes + KIT_LIMITS.bundleCssBytes) * 2 + 64 * 1024;
					if (Buffer.byteLength(JSON.stringify(bundle)) > maxBytes)
						throw uiError("Component kit exceeds its response limit", 413);
					preview.kit.bundle = bundle;
				}
				// Only a build that passed every check is kept.
				if (!hit) remember(key, result);
				previewSources.set(preview, sources);
				return preview;
			})(),
		]);
	} finally {
		clearTimeout(timer);
		requestSignal.removeEventListener("abort", cancel);
		if (abort) signal.removeEventListener("abort", abort);
		controller.abort();
		activePreviews--;
	}
}
