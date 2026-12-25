import { createExecutionTargetContext } from "@server/services/execution-policy/target-context";
import {
	consumePermissionRuleRequest,
	failPermissionRuleRequest,
	requestPermissionRuleSchema,
} from "@server/services/permission-rule-request-service";
import { isCheckpointStop } from "../../../services/agent-runtime/checkpoint-stop";
import type { ToolDefinition } from "../types";

/**
 * Flat object schema for the tool description sent to the model.
 *
 * `requestPermissionRuleSchema` is a discriminated union, and the Zod→JSON Schema converter
 * emits that as a top-level `anyOf`. Anthropic's Messages API rejects a top-level
 * `oneOf`/`allOf`/`anyOf` with `input_schema does not support oneOf, allOf, or anyOf at the
 * top level`, and it rejects the WHOLE request — one such tool takes every other tool down
 * with it and the agent loop cannot start at all. (The previous `type: "object"` spread on
 * top of the converted union did not help: it produced `{type, anyOf}`, which is exactly
 * the shape the API refuses.)
 *
 * The variants stay distinguishable — `ruleType` keeps its four-value enum — while the
 * per-variant requirement moves into the field descriptions. Validation is untouched: the
 * call still goes through `parameters` (the Zod union) on the way in.
 */
const REQUEST_PERMISSION_RULE_JSON_SCHEMA = {
	type: "object",
	properties: {
		ruleType: {
			type: "string",
			enum: ["directoryWhitelist", "directoryBlacklist", "commandWhitelist", "commandBlacklist"],
		},
		reason: {
			type: "string",
			description: "Why the rule is needed",
		},
		device: {
			type: "string",
			description: "Default: the device this call runs on",
		},
		path: {
			type: "string",
			description: "Required for directory rules",
		},
		accessLevel: {
			type: "string",
			enum: ["readOnly", "readWrite", "full"],
			default: "readOnly",
			description: "directoryWhitelist",
		},
		denyLevel: {
			type: "string",
			enum: ["denyWrite", "denyAll"],
			default: "denyAll",
			description: "directoryBlacklist",
		},
		pattern: {
			type: "string",
			description: "Required for command rules",
		},
		denyPrompt: {
			type: "string",
			description: "commandBlacklist: what a blocked command is told",
		},
	},
	required: ["ruleType", "reason"],
} satisfies Record<string, unknown>;

export const requestPermissionRuleTool: ToolDefinition = {
	name: "RequestPermissionRule",
	executionRouting: {
		kind: "single",
		resolve(input) {
			return {
				key: "primary",
				operation: "write",
				...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				...(typeof input.path === "string" ? { path: input.path } : {}),
			};
		},
	},
	description:
		"Ask for one new permission rule for this session: allow or deny a directory or a command. It cannot change or delete rules or reach other sessions, and no rule overrides inherited denials, protected paths or catastrophic-command checks. A person approves it, unless a review decides because of bypassPermissions with danger reflection or the administrator's permissionRuleAutoApprove. Rules are an application guard, not an OS sandbox.",
	parameters: requestPermissionRuleSchema,
	rawJsonSchema: REQUEST_PERMISSION_RULE_JSON_SCHEMA,
	async execute(args, ctx) {
		if (
			!ctx.toolCallBinding ||
			!ctx.currentToolUseId ||
			!ctx.executionTarget ||
			!ctx.resolveBackend ||
			!ctx.recheckAuthorization
		) {
			return {
				output: "Missing frozen execution binding for permission rule request",
				isError: true,
			};
		}
		try {
			ctx.signal.throwIfAborted();
			await ctx.recheckAuthorization();
			const context = await createExecutionTargetContext({
				backend: ctx.resolveBackend(ctx.executionTarget.deviceId),
				target: ctx.executionTarget,
			});
			const result = await consumePermissionRuleRequest(
				{
					narratorId: ctx.narratorId,
					toolUseId: ctx.currentToolUseId,
					binding: ctx.toolCallBinding,
					actingUserId: ctx.userId,
				},
				args,
				context,
			);
			return { output: JSON.stringify(result), title: `Permission rule ${result.status}` };
		} catch (error) {
			if (isCheckpointStop(error)) throw error;
			try {
				failPermissionRuleRequest(
					`${ctx.toolCallBinding.toolCallId}:${ctx.toolCallBinding.attempt}`,
					error instanceof Error ? error.message : String(error),
					ctx.narratorId,
				);
			} catch {}
			return { output: error instanceof Error ? error.message : String(error), isError: true };
		}
	},
};
