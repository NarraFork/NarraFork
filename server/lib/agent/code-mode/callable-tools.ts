import { CANVAS_TOOL_NAME } from "@shared/gen-ui-tool-policy";
import { SCRIPT_TOOL_NAME } from "@shared/nested-tool-call";
import { shouldUseNativeSearch } from "../../search/native";
import { toolRegistry } from "../tool-registry";
import type { AgentConfig, ToolDefinition } from "../types";

/**
 * Tools only the model may call. They ask the person something, show them something, or
 * change what the session itself is while the script would still be running in it.
 */
export const DIRECT_ONLY_TOOLS: readonly string[] = [
	"AskUserQuestion",
	"EnterPlanMode",
	"ExitPlanMode",
	"ExtractPipeline",
	CANVAS_TOOL_NAME,
	"RequestPermissionRule",
	"ShareFile",
	"StartPipeline",
	"SwitchDevice",
	"SwitchWorkingDirectory",
	"ToolSearch",
];

function isLoaded(tool: ToolDefinition, config: AgentConfig): boolean {
	return !config.toolLoading?.managed.has(tool.name) || config.isToolLoaded?.(tool.name) === true;
}

/**
 * Whether a script may call this tool: the model could call it directly right now, and it is
 * not one only the model may call. The executor then checks the call as it checks a direct one.
 */
export function isCallableFromScript(tool: ToolDefinition, config: AgentConfig): boolean {
	return (
		tool.name !== SCRIPT_TOOL_NAME &&
		!DIRECT_ONLY_TOOLS.includes(tool.name) &&
		!tool.reflectionOnly &&
		(!tool.isAvailable || tool.isAvailable()) &&
		(!config.toolFilter || config.toolFilter(tool)) &&
		isLoaded(tool, config) &&
		!(tool.name === "WebSearch" && shouldUseNativeSearch(config.provider, config.model))
	);
}

export function callableFromScript(config: AgentConfig): string[] {
	return toolRegistry
		.all()
		.filter((tool) => isCallableFromScript(tool, config))
		.map((tool) => tool.name)
		.sort();
}
