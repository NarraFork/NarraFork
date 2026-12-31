import { type ToolProvider, toolRegistry } from "../tool-registry";
import type { ToolDefinition } from "../types";
import { artifactTool } from "./artifact";
import { askUserQuestionTool } from "./ask-user-question";
import { bashTool } from "./bash";
import { browserTool } from "./browser";
import { computerUseTool } from "./computer-use";
import { contextBriefTool } from "./context-ask";
import { dangerCancelTool, dangerConfirmTool } from "./danger-reflection";
import { editTool } from "./edit";
import {
	exitPlanConfirmAndCompactTool,
	exitPlanConfirmTool,
	exitPlanReviseTool,
	planReviewTool,
} from "./exit-plan-reflection";
import { forkNarratorTool } from "./fork-narrator";
import { canvasTool } from "./gen-ui";
import { globTool } from "./glob";
import { grepTool } from "./grep";
import { hookAdminTool } from "./hook-admin";
import { imageGenTool } from "./image-gen";
import { knowledgeLibraryTool, knowledgeReadTool, knowledgeSearchTool } from "./knowledge";
import { knowledgeAdminTool } from "./knowledge-admin";
import { knowledgeCreateTool, knowledgeEditTool } from "./knowledge-edit";
import { knowledgeReviewTool } from "./knowledge-review";
import { learningGuideTool } from "./learning-guide";
import { liveCompactTool } from "./live-compact";
import { mcpAdminTool } from "./mcp-admin";
import { modelRoutingTool } from "./model-routing";
import { narraforkAdminTool } from "./narrafork-admin";
import { notificationTool } from "./notification";
import { askTool, outlineEditTool, outlineReadTool, outlineSearchTool } from "./outline";
import { packActivateTool, packDeactivateTool, packListTool } from "./pack";
import { extractPipelineTool, startPipelineTool } from "./pipeline";
import { enterPlanModeTool, exitPlanModeTool } from "./plan-mode";
import { pluginInstallTool } from "./plugin-install";
import { questionTool } from "./question";
import { readTool } from "./read";
import { recallTool } from "./recall";
import { requestPermissionRuleTool } from "./request-permission-rule";
import { scheduledTaskTool } from "./scheduled-task";
import { scheduledTaskAdminTool } from "./scheduled-task-admin";
import { scriptTool } from "./script";
import { sendTool } from "./send";
import { shareFileTool } from "./share-file";
import { skillTool } from "./skill";
import { stepsTool } from "./steps";
import { stopTool } from "./stop";
import { structSedTool } from "./struct-sed";
import { structViewTool } from "./struct-view";
import { switchDeviceTool } from "./switch-device";
import { switchWorkingDirectoryTool } from "./switch-working-directory";
import { agentTool } from "./task";
import { taskReflectConfirmTool, taskReflectReviseTool } from "./task-reflection";
import { teamTool } from "./team";
import { teamStatusTool } from "./team-status";
import { terminalTool } from "./terminal";
import { toolSearchTool } from "./tool-search";
import { transferFileTool } from "./transfer-file";
import { watchTool } from "./watch";
import { webFetchTool } from "./web-fetch";
import { webSearchTool } from "./web-search";
import { agentWorktreeTools, worktreeTool } from "./worktree";
import { writeTool } from "./write";

/**
 * Optional tool names — kept separate from tool bindings so circular importers
 * can check membership without touching module-level tool definitions in TDZ.
 */
const OPTIONAL_TOOL_NAMES: ReadonlySet<string> = new Set([
	"Terminal",
	"ShareFile",
	"Canvas",
	"Artifact",
	"ImageGen",
	"Notification",
	"Recall",
	"Browser",
	"ComputerUse",
	"ForkNarrator",
	"ScheduledTask",
	"NarraForkAdmin",
	"ModelRouting",
	"PackList",
	"PackActivate",
	"PackDeactivate",
	"PluginInstall",
	"McpAdmin",
	"HookAdmin",
	"ScheduledTaskAdmin",
	"KnowledgeCreate",
	"KnowledgeEdit",
	"KnowledgeAdmin",
	"KnowledgeReview",
	"OutlineEdit",
	"StartPipeline",
	"ExtractPipeline",
	// Formerly core tools: now discovered through ToolSearch (or the prompt's optional-tool
	// catalogue) and loaded on demand, unless their routine mode is configured to resident.
	"TeamStatus",
	"ContextBrief",
	"RequestPermissionRule",
	"SwitchWorkingDirectory",
	"SwitchDevice",
	"TransferFile",
	"LearningGuide",
	"Question",
	"Stop",
	"WebFetch",
]);

let optionalToolsCache: ReadonlyMap<string, ToolDefinition> | null = null;

function materializeOptionalTools(): ReadonlyMap<string, ToolDefinition> {
	if (optionalToolsCache) return optionalToolsCache;
	optionalToolsCache = new Map<string, ToolDefinition>([
		["Terminal", terminalTool],
		["ShareFile", shareFileTool],
		["Canvas", canvasTool],
		["Artifact", artifactTool],
		["ImageGen", imageGenTool],
		["Notification", notificationTool],
		["Recall", recallTool],
		["Browser", browserTool],
		["ComputerUse", computerUseTool],
		["ForkNarrator", forkNarratorTool],
		["ScheduledTask", scheduledTaskTool],
		["NarraForkAdmin", narraforkAdminTool],
		["ModelRouting", modelRoutingTool],
		["PackList", packListTool],
		["PackActivate", packActivateTool],
		["PackDeactivate", packDeactivateTool],
		["PluginInstall", pluginInstallTool],
		["McpAdmin", mcpAdminTool],
		["HookAdmin", hookAdminTool],
		["ScheduledTaskAdmin", scheduledTaskAdminTool],
		["KnowledgeCreate", knowledgeCreateTool],
		["KnowledgeEdit", knowledgeEditTool],
		["KnowledgeAdmin", knowledgeAdminTool],
		["KnowledgeReview", knowledgeReviewTool],
		["OutlineEdit", outlineEditTool],
		["StartPipeline", startPipelineTool],
		["ExtractPipeline", extractPipelineTool],
		// Formerly core tools: now discovered through ToolSearch (or the prompt's optional-tool
		// catalogue) and loaded on demand, unless their routine mode is configured to resident.
		["TeamStatus", teamStatusTool],
		["ContextBrief", contextBriefTool],
		["RequestPermissionRule", requestPermissionRuleTool],
		["SwitchWorkingDirectory", switchWorkingDirectoryTool],
		["SwitchDevice", switchDeviceTool],
		["TransferFile", transferFileTool],
		["LearningGuide", learningGuideTool],
		["Question", questionTool],
		["Stop", stopTool],
		["WebFetch", webFetchTool],
	]);
	return optionalToolsCache;
}

/**
 * Optional tools — registered in the registry but excluded by default.
 * They are included in a narrator session only when explicitly loaded
 * (via `/load <name>` or when the corresponding routine is enabled).
 *
 * Materialized lazily so re-entrant imports never read tool bindings in TDZ.
 * Map key = tool name as it appears in the registry (e.g. "Terminal").
 */
export const OPTIONAL_TOOLS: ReadonlyMap<string, ToolDefinition> = {
	get size() {
		return OPTIONAL_TOOL_NAMES.size;
	},
	has(key: string) {
		return OPTIONAL_TOOL_NAMES.has(key);
	},
	get(key: string) {
		return materializeOptionalTools().get(key);
	},
	keys() {
		return OPTIONAL_TOOL_NAMES.keys();
	},
	values() {
		return materializeOptionalTools().values();
	},
	entries() {
		return materializeOptionalTools().entries();
	},
	forEach(callbackfn, thisArg) {
		materializeOptionalTools().forEach(callbackfn, thisArg);
	},
	[Symbol.iterator]() {
		return materializeOptionalTools()[Symbol.iterator]();
	},
};

/**
 * Knowledge Steward preload tool names live in a dependency-free leaf module so
 * that narrator-service.ts can import them without pulling in tools/index.ts
 * (which would re-form the circular-import chain). Re-exported here for
 * backward compatibility with existing importers.
 */
export {
	KNOWLEDGE_KIND_DENY_CORE,
	KNOWLEDGE_KIND_PRELOAD_TOOLS,
	KNOWLEDGE_KIND_PRELOAD_TOOLS_ADMIN,
} from "./knowledge-kind";

/** Core tools provider — always-available tools. */
const coreProvider: ToolProvider = {
	name: "core",
	tools() {
		return [
			toolSearchTool,
			bashTool,
			readTool,
			writeTool,
			editTool,
			globTool,
			grepTool,
			structViewTool,
			structSedTool,
			scriptTool,
			liveCompactTool,
			webSearchTool,
			enterPlanModeTool,
			exitPlanModeTool,
			agentTool,
			watchTool,
			sendTool,
			stepsTool,
			teamTool,
			askUserQuestionTool,
			skillTool,
			knowledgeSearchTool,
			knowledgeReadTool,
			knowledgeLibraryTool,
			outlineReadTool,
			outlineSearchTool,
			askTool,
			worktreeTool,
			...agentWorktreeTools,
			dangerConfirmTool,
			dangerCancelTool,
			exitPlanConfirmTool,
			exitPlanConfirmAndCompactTool,
			exitPlanReviseTool,
			planReviewTool,
			taskReflectConfirmTool,
			taskReflectReviseTool,
		];
	},
};

/** Optional tools provider — hidden by default, loaded on demand. */
const optionalProvider: ToolProvider = {
	name: "optional",
	tools() {
		return [...OPTIONAL_TOOLS.values()];
	},
};

/** Register all core tools into the singleton registry */
export function registerCoreTools(): void {
	toolRegistry.registerProvider(coreProvider);
	toolRegistry.registerProvider(optionalProvider);
}

// Register after this module has finished initializing provider constants. Keeping the
// side effect here avoids calling registerCoreTools from a circular importer while
// coreProvider is still in the temporal dead zone.
registerCoreTools();
