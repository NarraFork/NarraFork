/**
 * A `render({path})` app has to draw before its tool result exists: the call is what waits
 * for the reader, so the card cannot depend on the result. The browser therefore asks for
 * a preview while the call is still running. Resolve its own argument only on the device
 * and in the cwd frozen for that call, never against a replacement workspace.
 */
import { resolveBackend } from "@server/lib/agent/execution/registry";
import { GEN_UI_ENTRY } from "@shared/gen-ui-files";
import { type PreviewReference, uiError, validateDirectory, workspaceKey } from "./files";

const TIMEOUT_MS = 10_000;

export async function resolveLiveGenUiReference(options: {
	narratorId: string;
	toolUseId: string;
	toolCallId: string;
	appPath: string;
	executionDeviceId: string;
	executionCwd: string;
}): Promise<PreviewReference> {
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	const { workspaceContextService } = await import("@server/services/workspace-context-service");
	const workspace = structuredClone(await workspaceContextService.get(options.narratorId));
	signal.throwIfAborted();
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
		version: 1,
		liveRevision: workspace.revision,
		toolUseId: options.toolUseId,
		toolCallId: options.toolCallId,
		deviceId: executionDeviceId,
		workspaceKey: workspaceKey(workspace),
		cwd: executionCwd,
		directory,
		entry: GEN_UI_ENTRY,
		title: backend.paths.basename(directory),
	};
}
