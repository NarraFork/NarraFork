import { type ToolProvider, toolRegistry } from "../tool-registry";
import type { ToolDefinition } from "../types";
import { askUserQuestionTool } from "./ask-user-question";
import { bashTool } from "./bash";
import { browserTool } from "./browser";
import { contextBriefTool } from "./context-ask";
import { dangerCancelTool, dangerConfirmTool } from "./danger-reflection";
import { drawioTool } from "./drawio";
import { editTool } from "./edit";
import { evalTool } from "./eval";
import {
	exitPlanConfirmAndCompactTool,
	exitPlanConfirmTool,
	exitPlanReviseTool,
	planReviewTool,
} from "./exit-plan-reflection";
import { forkNarratorTool } from "./fork-narrator";
import { genUiTool } from "./gen-ui";
import { globTool } from "./glob";
import { grepTool } from "./grep";
import { hookAdminTool } from "./hook-admin";
import { imageGenTool } from "./image-gen";
import { knowledgeLibraryTool, knowledgeReadTool, knowledgeSearchTool } from "./knowledge";
import { knowledgeAdminTool } from "./knowledge-admin";
import { knowledgeCreateTool, knowledgeEditTool } from "./knowledge-edit";
import { knowledgeReviewTool } from "./knowledge-review";
import { learningGuideTool } from "./learning-guide";
import { mcpAdminTool } from "./mcp-admin";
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
import { sendTool } from "./send";
import { shareFileTool } from "./share-file";
import { skillTool } from "./skill";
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
 * Optional tools — registered in the registry but excluded by default.
 * They are included in a narrator session only when explicitly loaded
 * (via `/load <name>` or when the corresponding routine is enabled).
 *
 * Map key = tool name as it appears in the registry (e.g. "Terminal").
 */
export const OPTIONAL_TOOLS: ReadonlyMap<string, ToolDefinition> = new Map([
	["Eval", evalTool],
	["Terminal", terminalTool],
	["ShareFile", shareFileTool],
	["GenUI", genUiTool],
	["ImageGen", imageGenTool],
	["Notification", notificationTool],
	["Recall", recallTool],
	["Browser", browserTool],
	["Drawio", drawioTool],
	["ForkNarrator", forkNarratorTool],
	["ScheduledTask", scheduledTaskTool],
	["NarraForkAdmin", narraforkAdminTool],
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

/**
 * Knowledge Steward preload tool names live in a dependency-free leaf module so
 * that narrator-service.ts can import them without pulling in tools/index.ts
 * (which would re-form the circular-import chain). Re-exported here for
 * backward compatibility with existing importers.
 */
export {
	KNOWLEDGE_KIND_PRELOAD_TOOLS,
	KNOWLEDGE_KIND_PRELOAD_TOOLS_ADMIN,
} from "./knowledge-kind";

/**
 * Core tools a Knowledge Steward narrator does NOT need — denied in toolFilter for this kind.
 * MUST contain ONLY clearly-unrelated content tools. NEVER include planning/reflection
 * control tools (plan mode, pipeline, danger/exit-plan/task reflection, Task), or the agent
 * loop would stall. A knowledge steward works against the local knowledge base, not the live
 * web, so web search/fetch are dropped.
 */
export const KNOWLEDGE_KIND_DENY_CORE: ReadonlySet<string> = new Set<string>([
	"WebSearch",
	"WebFetch",
]);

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
			webSearchTool,
			enterPlanModeTool,
			exitPlanModeTool,
			agentTool,
			watchTool,
			sendTool,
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
