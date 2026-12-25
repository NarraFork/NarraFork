import {
	RUNTIME_WATCH_TARGETS,
	runtimePolicyForContext,
	runtimeWatchTargets,
} from "@server/services/agent-runtime/policy";
import { SUBAGENT_AGENT_AWAIT_FORBIDDEN_ERROR } from "@server/services/subagent-communication-policy";
import { MAX_WATCH_PATTERN_CHARS } from "@server/services/terminal-watch-service";
import { DEFAULT_WATCH_TIMEOUT_MS, MAX_WATCH_TIMEOUT_MS } from "@server/services/watch-observation";
import { watchTask } from "@server/services/watch-service";
import { z } from "zod/v4";
import type { ToolDefinition, ToolResult } from "../types";
import { looseNumber, normalizeNumber } from "./number-param";
import { watchTerminal } from "./terminal";

const parameters = z.object({
	type: z.enum(RUNTIME_WATCH_TARGETS).describe("The kind of target to observe."),
	id: z.string().trim().min(1).describe("Terminal ID/name or owned Bash task ID/alias."),
	pattern: z
		.string()
		.min(1)
		.max(MAX_WATCH_PATTERN_CHARS)
		.optional()
		.describe("Exact text to wait for; without it, waits for exit"),
	timeout: looseNumber("Milliseconds; default 600000, maximum 86400000"),
	start_at: z
		.enum(["last_observation", "now"])
		.optional()
		.describe("Terminal: from your last read (default) or only new output"),
});

export const watchTool: ToolDefinition = {
	name: "Watch",
	description: `Observe a terminal or your own background Bash task without waiting. It returns a handle at once, and a text match, completion or the deadline arrives later as a message. Background tasks already notify you when they end, so use this for output you want to catch earlier.

- id is the terminal or task, not a watch handle. A finished target returns its result immediately.
- The deadline ends only the watch, never the target. Stop({ type: "bash", id: <handle> }) cancels the watch.
- To send input and watch for its result, use Terminal write with notify_on.`,
	parameters,
	async execute(args, ctx): Promise<ToolResult> {
		// Frozen tool declarations can still send the historical agent variant.
		if (args.type === "agent")
			return { output: SUBAGENT_AGENT_AWAIT_FORBIDDEN_ERROR, isError: true };
		const parsed = parameters.safeParse(args);
		if (!parsed.success)
			return { output: `Invalid Watch parameters: ${parsed.error.message}`, isError: true };
		const input = parsed.data;
		if (!runtimeWatchTargets(runtimePolicyForContext(ctx)).includes(input.type)) {
			return {
				output: `Watch does not permit ${input.type} observations in this session.`,
				isError: true,
			};
		}
		if (input.type !== "terminal" && input.start_at !== undefined) {
			return { output: "start_at applies only to terminal observations.", isError: true };
		}
		const timeout =
			normalizeNumber(input.timeout, { min: 1000, max: MAX_WATCH_TIMEOUT_MS }) ??
			DEFAULT_WATCH_TIMEOUT_MS;
		try {
			if (ctx.signal.aborted)
				return { output: "Watch registration interrupted. The target was not stopped." };
			if (input.type === "terminal") {
				return await watchTerminal(input.id, ctx, input.pattern, timeout, input.start_at);
			}
			return await watchTask({ ...input, type: input.type, timeout }, ctx);
		} catch (error) {
			return {
				output: `Watch could not be registered: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
				metadata: {
					kind: "watch",
					type: input.type,
					targetId: input.id,
					status: "failed",
				},
			};
		}
	},
};
