/**
 * A `render({path})` app has to draw before its tool result exists: the call is what waits
 * for the reader, so the card cannot depend on the result. The browser therefore asks for
 * a preview while the call is still running. Resolve its own argument only on the device
 * and in the cwd frozen for that call, never against a replacement workspace.
 */
import { resolveBackend } from "@server/lib/agent/execution/registry";
import { GEN_UI_ENTRY } from "@shared/gen-ui-files";
import type { WorkspaceContext } from "@shared/workspace-context";
import { type PreviewReference, uiError, validateDirectory, workspaceKey } from "./files";

const TIMEOUT_MS = 10_000;

async function currentWorkspace(narratorId: string, signal: AbortSignal) {
	const { workspaceContextService } = await import("@server/services/workspace-context-service");
	const workspace = structuredClone(await workspaceContextService.get(narratorId));
	signal.throwIfAborted();
	return workspace;
}

function referenceTo(workspace: WorkspaceContext, directory: string, title: string) {
	return {
		version: 1 as const,
		liveRevision: workspace.revision,
		deviceId: workspace.deviceId,
		workspaceKey: workspaceKey(workspace),
		cwd: workspace.cwd,
		directory,
		entry: GEN_UI_ENTRY,
		title,
	};
}

/** A canvas that a knowledge/ text links to: today's files, in the session's own workspace. */
export async function resolveKnowledgeCanvas(options: {
	narratorId: string;
	deviceId: string;
	path: string;
}): Promise<PreviewReference> {
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	const workspace = await currentWorkspace(options.narratorId, signal);
	if (options.deviceId !== workspace.deviceId)
		throw uiError("Canvas belongs to a different execution device", 409);
	const backend = resolveBackend({ requested: workspace.deviceId });
	const { directory } = await validateDirectory(backend, workspace, options.path, signal, true);
	return {
		...referenceTo(workspace, directory, backend.paths.basename(directory)),
		toolUseId: "",
		toolCallId: "",
		previewOnly: true,
		knowledge: true,
	};
}

export async function resolveLiveGenUiReference(options: {
	narratorId: string;
	toolUseId: string;
	toolCallId: string;
	appPath: string;
	executionDeviceId: string;
	executionCwd: string;
}): Promise<PreviewReference> {
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	const workspace = await currentWorkspace(options.narratorId, signal);
	const { executionDeviceId, executionCwd } = options;
	if (executionDeviceId !== workspace.deviceId)
		throw uiError("Workspace execution device changed", 409);
	const backend = resolveBackend({ requested: executionDeviceId });
	if (
		!executionCwd ||
		!backend.paths.isAbsolute(executionCwd) ||
		!backend.paths.equals(executionCwd, workspace.cwd)
	)
		throw uiError("Workspace execution directory changed", 409);
	const { directory } = await validateDirectory(backend, workspace, options.appPath, signal);
	return {
		...referenceTo(workspace, directory, backend.paths.basename(directory)),
		cwd: executionCwd,
		toolUseId: options.toolUseId,
		toolCallId: options.toolCallId,
	};
}
