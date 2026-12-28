/**
 * How a running script's tool calls are executed.
 *
 * Each one is an ordinary tool execution: its own ledger row and attempt, permission,
 * frozen target, hooks and final authorization, for the session that runs the script.
 * What differs from a call the model makes is only that the row is not part of the
 * conversation (shared/nested-tool-call.ts) and that the script gets the result.
 */
import {
	beginToolStartAdmission,
	type UpdateExecutionKind,
	type UpdateToolStartGrant,
} from "@server/services/update-coordinator";
import type { ToolExecResult } from "../tool-executor";
import { toolRegistry } from "../tool-registry";
import type { AgentConfig, AgentToolUse, ToolCallBinding, ToolResult } from "../types";
import { isCallableFromScript } from "./callable-tools";

export interface NestedToolCallOutcome {
	/** What the tool's own `execute` returned; absent when the call did not get that far. */
	raw?: ToolResult;
	/** The settled call, as a direct call would report it. */
	result: ToolExecResult;
	toolUseId: string;
}

/** Runs one call through the executor (and the reflections a direct call would meet). */
export type NestedToolExecutor = (
	toolUse: AgentToolUse,
	config: AgentConfig,
	options: {
		toolCallBinding: ToolCallBinding;
		admissionState: {
			toolCallBinding: ToolCallBinding;
			startGrant: UpdateToolStartGrant;
			preAdmissionComplete: boolean;
		};
		nested: true;
		onRawResult: (result: ToolResult) => void;
	},
) => Promise<ToolExecResult>;

export type CallNestedTool = (
	toolName: string,
	input: Record<string, unknown>,
	signal: AbortSignal,
	/** Wraps the wait for a permission decision (the script's clock stops for it). */
	whileAsking?: <T>(ask: () => Promise<T>) => Promise<T>,
) => Promise<NestedToolCallOutcome>;

/**
 * The function a script's calls go through, or undefined where the runtime does not
 * record nested calls (tests, internal loops): then no script can call anything.
 */
export function nestedToolCaller(
	script: { toolUseId: string; binding: ToolCallBinding | undefined },
	config: AgentConfig,
	run: {
		execute: NestedToolExecutor;
		updateKindOf: (toolUse: AgentToolUse) => UpdateExecutionKind;
	},
): CallNestedTool | undefined {
	const { binding } = script;
	const { onNestedCallCreated: create, onNestedCallCompleted: complete } = config;
	const claim = config.onToolExecutionStarting;
	if (!binding || !create || !complete || !claim) return undefined;
	const parent = { toolUseId: script.toolUseId, binding };

	return async (toolName, input, callSignal, whileAsking = (ask) => ask()) => {
		const signal = AbortSignal.any([config.signal, callSignal]);
		signal.throwIfAborted();
		// Again for each call: a tool can be unloaded or disabled while a script runs.
		const tool = toolRegistry.get(toolName);
		if (!tool || !isCallableFromScript(tool, config))
			throw new Error(`${toolName} is not available to scripts in this session`);
		const row = await create(parent, toolName, input);
		const toolUse: AgentToolUse = { name: toolName, toolUseId: row.toolUseId, input };
		let raw: ToolResult | undefined;
		let result: ToolExecResult;
		// Never wait behind the update gate: the script holds an execution lease, and the
		// update would wait for it in turn.
		const admission = beginToolStartAdmission(
			run.updateKindOf(toolUse),
			config.narratorId,
			row.toolUseId,
		);
		try {
			if (admission.status !== "granted") {
				admission.activity.release();
				throw new Error("NarraFork is about to restart; no new tool calls are started");
			}
			result = await run.execute(
				toolUse,
				{
					...config,
					signal,
					// Not the session's own events: those are about calls the model made.
					onEvent: (event) => config.onNestedCallEvent?.(parent, row, event),
					// These replace the session's directory or device under the running script.
					switchWorkingDirectory: undefined,
					setDefaultDevice: undefined,
					permissionHandler: async (name, args, id, options) => {
						signal.throwIfAborted();
						const decision = await whileAsking(() =>
							config.permissionHandler(name, args, id, { ...options, signal }),
						);
						signal.throwIfAborted();
						return decision;
					},
					onToolExecutionStarting: async (...args) => {
						signal.throwIfAborted();
						return claim(...args);
					},
				},
				{
					toolCallBinding: row.binding,
					admissionState: {
						toolCallBinding: row.binding,
						startGrant: admission.grant,
						preAdmissionComplete: true,
					},
					nested: true,
					onRawResult: (value) => {
						raw = value;
					},
				},
			);
		} catch (error) {
			result = {
				output: error instanceof Error ? error.message : String(error),
				isError: true,
				durationMs: 0,
			};
		} finally {
			if (admission.status === "granted") admission.grant.release();
		}
		await complete(parent, { toolUse, binding: row.binding }, result);
		return { raw, result, toolUseId: row.toolUseId };
	};
}
