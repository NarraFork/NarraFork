import { getToolBackend } from "@server/lib/agent/execution/tool-backend";
import type { ToolContext } from "@server/lib/agent/types";
import { AppError } from "@server/lib/errors";
import { createExecutionTargetContext } from "@server/services/execution-policy/target-context";

/**
 * Freeze the workspace, device and call a tool was admitted for, and hand back the checks that
 * must pass again after every wait and right before its result becomes visible. Shared by the
 * tools that publish something other people can open (Canvas, Artifact).
 */
export function freezeToolWorkspace(
	live: ToolContext,
	{ label, code, timeoutMs }: { label: string; code: string; timeoutMs?: number },
) {
	const workspace = live.workspaceContext ? structuredClone(live.workspaceContext) : undefined;
	if (
		!live.userId ||
		!workspace ||
		!live.executionTarget ||
		!live.currentToolUseId ||
		!live.toolCallBinding
	)
		throw new AppError(
			`${label} requires a frozen workspace and persistent tool identity`,
			409,
			code,
		);
	const { userId, narratorId, currentToolUseId: toolUseId } = live;
	const backend = getToolBackend(live);
	const target = Object.freeze({ ...live.executionTarget });
	const binding = Object.freeze({ ...live.toolCallBinding });
	const ctx: ToolContext = {
		...live,
		toolCallBinding: binding,
		executionTarget: target,
		workspaceContext: workspace,
		signal: timeoutMs
			? AbortSignal.any([live.signal, AbortSignal.timeout(timeoutMs)])
			: live.signal,
	};
	const assertCurrent = () => {
		ctx.signal.throwIfAborted();
		ctx.assertWorkspaceCurrent?.();
		if (live.workspaceContext?.revision !== workspace.revision)
			throw new AppError(`Workspace changed during ${label} tool execution`, 409, code);
		ctx.assertFinalExecutionPermission?.();
	};
	const check = async () => {
		ctx.signal.throwIfAborted();
		ctx.assertWorkspaceCurrent?.();
		await ctx.recheckAuthorization?.();
		await createExecutionTargetContext({ backend, target });
		assertCurrent();
	};
	return {
		ctx,
		workspace,
		backend,
		target,
		binding,
		toolUseId,
		userId,
		narratorId,
		assertCurrent,
		check,
	};
}
