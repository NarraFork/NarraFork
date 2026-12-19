import type { ExecutionBackend } from "@server/lib/agent/execution/backend";
import { AppError } from "@server/lib/errors";
import {
	GEN_UI_DIRECTORY,
	GEN_UI_ENTRY,
	type GenUiFileReference,
	GEN_UI_FILE_LIMITS as LIMITS,
} from "@shared/gen-ui-files";
import type { WorkspaceContext } from "@shared/workspace-context";

export function uiError(message: string, status = 422): AppError {
	return new AppError(message, status, "GEN_UI_ERROR");
}
export function workspaceKey(workspace: WorkspaceContext): string {
	return workspace.git?.workspaceKey ?? workspace.contextKey;
}
export async function workspaceRoot(
	backend: ExecutionBackend,
	workspace: WorkspaceContext,
	signal: AbortSignal,
): Promise<string> {
	signal.throwIfAborted();
	if (backend.deviceId !== workspace.deviceId)
		throw uiError("Workspace execution device changed", 409);
	const root = await backend.resolvePathIdentity(workspace.git?.rootPath ?? workspace.cwd, {
		signal,
		timeoutMs: LIMITS.timeoutMs,
	});
	if (!root.exists) throw uiError("Workspace no longer exists", 409);
	return root.canonicalPath;
}
/** Reject aliases at every boundary; descendants may never escape their canonical workspace. */
export async function checkedIdentity(
	backend: ExecutionBackend,
	path: string,
	signal: AbortSignal,
): Promise<string> {
	signal.throwIfAborted();
	const identity = await backend.resolvePathIdentity(path, { signal, timeoutMs: LIMITS.timeoutMs });
	if (!backend.paths.equals(path, identity.canonicalPath))
		throw uiError("UI paths must not traverse symbolic links or junctions", 403);
	return identity.canonicalPath;
}
export async function validateDirectory(
	backend: ExecutionBackend,
	workspace: WorkspaceContext,
	input: string,
	signal: AbortSignal,
): Promise<{ directory: string; entryPath: string }> {
	const root = await workspaceRoot(backend, workspace, signal);
	const base = backend.paths.resolve(root, GEN_UI_DIRECTORY);
	const resolved = backend.paths.resolve(workspace.cwd, input);
	const directory =
		backend.paths.basename(resolved) === GEN_UI_ENTRY ? backend.paths.dirname(resolved) : resolved;
	if (!backend.paths.equals(backend.paths.dirname(directory), base))
		throw uiError(
			"UI directory must be directly inside the current workspace's .narrafork/gen_ui",
			403,
		);
	await checkedIdentity(backend, directory, signal);
	const entryPath = backend.paths.resolve(directory, GEN_UI_ENTRY);
	await checkedIdentity(backend, entryPath, signal);
	const [dir, entry] = await Promise.all([
		backend.statFile(directory, { signal, timeoutMs: LIMITS.timeoutMs }),
		backend.statFile(entryPath, { signal, timeoutMs: LIMITS.timeoutMs }),
	]);
	if (!dir?.isDirectory || !entry?.isFile)
		throw uiError("UI directory must contain a regular App.tsx file", 404);
	if (entry.size > LIMITS.fileBytes) throw uiError("App.tsx exceeds the 512 KiB file limit", 413);
	return { directory, entryPath };
}
export function assertReferenceWorkspace(
	reference: GenUiFileReference,
	workspace: WorkspaceContext,
	backend: ExecutionBackend,
): void {
	if (
		reference.deviceId !== workspace.deviceId ||
		reference.workspaceKey !== workspaceKey(workspace) ||
		!backend.paths.equals(reference.cwd, workspace.cwd) ||
		reference.entry !== GEN_UI_ENTRY
	)
		throw uiError(
			"UI belongs to a different execution workspace; show it again in this workspace",
			409,
		);
}
/** Only an in-flight render carries this fence. The persisted v1 parser never accepts it. */
export type PreviewReference = GenUiFileReference & { liveRevision?: number };

/**
 * A saved card names a directory, not a request to find that name in the active checkout.
 * Recover its original local root and signing identity from v1 metadata. This context is
 * only for locating files; Read always uses the caller's current narrator and policy.
 */
export async function previewSourceWorkspace(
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

export interface SourceFile {
	path: string;
	bytes: Uint8Array;
}
export type AuthorizeFile = (path: string, signal: AbortSignal) => Promise<string>;
const SOURCE_EXTENSION = /\.(?:tsx?|jsx?|json|css|png|jpe?g|gif|webp|svg|avif|ico)$/i;

export async function collectSources(
	backend: ExecutionBackend,
	directory: string,
	authorize: AuthorizeFile,
	signal: AbortSignal,
): Promise<SourceFile[]> {
	const matches = await backend.glob("**/*", {
		cwd: directory,
		dot: true,
		maxResults: LIMITS.files + 1,
		maxBytes: 64 * 1024,
		timeoutMs: LIMITS.timeoutMs,
		signal,
	});
	if (matches.truncated || matches.length > LIMITS.files)
		throw uiError("UI exceeds the 128-file limit", 413);
	const sources: SourceFile[] = [];
	let total = 0;
	for (const name of matches.sort()) {
		signal.throwIfAborted();
		const path = backend.paths.resolve(directory, name);
		if (!backend.paths.contains(directory, path) || backend.paths.equals(directory, path))
			throw uiError("UI file escapes its directory", 403);
		if (!SOURCE_EXTENSION.test(path)) continue;
		await checkedIdentity(backend, path, signal);
		const canonical = await authorize(path, signal);
		if (!backend.paths.equals(canonical, path))
			throw uiError("UI file authorization identity changed", 409);
		const stat = await backend.statFile(path, { signal, timeoutMs: LIMITS.timeoutMs });
		if (!stat?.isFile || stat.size > LIMITS.fileBytes)
			throw uiError("UI files must be regular files no larger than 512 KiB", 413);
		const read = await backend.readFileBytes(path, {
			maxBytes: Math.min(LIMITS.fileBytes, LIMITS.sourceBytes - total),
			expectedResolvedPath: canonical,
			timeoutMs: LIMITS.timeoutMs,
			signal,
		});
		if (read.truncated || !read.resolvedPath || !backend.paths.equals(read.resolvedPath, canonical))
			throw uiError("UI source limit or canonical identity changed", 413);
		total += read.bytes.byteLength;
		if (total > LIMITS.sourceBytes) throw uiError("UI exceeds the 2 MiB source limit", 413);
		sources.push({
			path: backend.paths.relative(directory, path).replaceAll("\\", "/"),
			bytes: read.bytes,
		});
	}
	if (!sources.some((source) => source.path === GEN_UI_ENTRY))
		throw uiError("App.tsx is missing", 404);
	return sources;
}
