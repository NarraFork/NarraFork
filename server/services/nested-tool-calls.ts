import { encodeToolOutput } from "@shared/agent-protocol/tool-output";
import type { AgentConfig, ToolCallBinding } from "../lib/agent/types";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { truncateToolIO } from "./narrator-messages";
import { narratorPersistence } from "./narrator-persistence";

/** The script had the whole result; the record keeps enough to see what a call did. */
const STORED_OUTPUT_CHARS = 16_000;

function storedOutput(output: string): string {
	return output.length > STORED_OUTPUT_CHARS
		? `${output.slice(0, STORED_OUTPUT_CHARS)}\n… (${output.length - STORED_OUTPUT_CHARS} more characters)`
		: output;
}

/**
 * How a session records the calls its scripts make: a row before the call runs, which its
 * approval and execution bind to, and the result after it.
 */
export function nestedCallHooks(
	narratorId: string,
	/** What the session does after a direct call and must do after these too. */
	onSettled?: (toolName: string, toolUseId: string, input: Record<string, unknown>) => void,
): Pick<AgentConfig, "onNestedCallCreated" | "onNestedCallEvent" | "onNestedCallCompleted"> {
	type Call = { toolUseId: string; binding: ToolCallBinding };
	/** Open pages show the call in its script's place as it happens. */
	const show = (script: Call, call: Call, fields: Record<string, unknown>) =>
		broadcastToNarrator(narratorId, {
			type: "script_call",
			narratorId,
			scriptToolCallId: script.binding.toolCallId,
			scriptToolUseId: script.toolUseId,
			call: { ...fields, id: call.binding.toolCallId, toolUseId: call.toolUseId },
		});
	/** Input and output cut as a page read cuts them. */
	const cut = (row: { toolName: string; inputJson: unknown; outputJson?: unknown }) =>
		truncateToolIO([{ toolCalls: [row] }])[0].toolCalls[0] as Record<string, unknown>;
	return {
		onNestedCallCreated: async (script, toolName, input) => {
			const call = await narratorPersistence.createNestedCall(narratorId, script, toolName, input);
			show(script, call, {
				...cut({ toolName, inputJson: input }),
				status: "initializing",
				executionAttempt: call.binding.attempt,
				createdAt: call.createdAt,
			});
			return call;
		},
		onNestedCallEvent: (script, call, event) => {
			if (event.type === "tool_executing")
				show(script, call, {
					status: "running",
					executionStartedAt: event.executionStartedAt,
				});
			else if (event.type === "tool_output") show(script, call, { _streamingOutput: event.output });
			else if (event.type === "tool_structured_progress")
				show(script, call, { _structuredProgress: event.progress });
		},
		onNestedCallCompleted: async (script, { toolUse, binding }, result) => {
			const output = storedOutput(result.output);
			const input = result.updatedInput ?? toolUse.input;
			const encoded = encodeToolOutput(output, { metadata: result.metadata });
			const errorMessage = result.isError ? output : undefined;
			const timing = {
				durationMs: result.durationMs,
				permissionStartedAt: result.permissionStartedAt,
				executionStartedAt: result.executionStartedAt,
				completedAt: result.completedAt,
			};
			await narratorPersistence.completeNestedCall(narratorId, toolUse.toolUseId, binding, {
				output: encoded,
				isError: result.isError === true,
				errorMessage,
				...timing,
				input,
			});
			show(
				script,
				{ toolUseId: toolUse.toolUseId, binding },
				{
					...cut({ toolName: toolUse.name, inputJson: input, outputJson: encoded }),
					status: result.isError ? "fail" : "success",
					errorMessage,
					...timing,
					// The live view of a call that has ended.
					_streamingOutput: null,
					_structuredProgress: null,
				},
			);
			onSettled?.(toolUse.name, toolUse.toolUseId, input);
		},
	};
}
