import { ApiError } from "./api";

/** 设置在接口里的路径 → 设置页上的名称（settings 命名空间的 key）。 */
export const SETTINGS_FIELD_LABELS: Record<string, string> = {
	"server.port": "serverPort",
	"server.host": "serverHost",
	"server.openBrowser": "openBrowser",
	"server.tls": "tlsEnabled",
	"server.tls.certFile": "tlsCertFile",
	"server.tls.keyFile": "tlsKeyFile",
	"server.tls.passphrase": "tlsPassphrase",
	"server.tls.caFile": "tlsCaFile",
	"paths.defaultProjectDir": "defaultProjectDir",
	"secrets.encrypt": "encryptSecrets",
	"branding.name": "brandName",
	"branding.iconColor": "brandIconColor",
	"update.source": "updateSource",
	"update.githubRepository": "updateGithubRepository",
	"update.serverUrl": "updateServerUrl",
	"update.channel": "updateChannel",
	"agent.defaultPermissionMode": "permissionMode",
	"agent.defaultModel": "defaultModel",
	"agent.summaryModel": "summaryModel",
	"agent.translationModel": "translationModel",
	"agent.promptOptimizeModel": "promptOptimizeModel",
	"agent.promptOptimizeContextMaxMessages": "promptOptimizeContextMaxMessages",
	"agent.maxTurns": "maxTurns",
	"agent.subagentModels": "subagentModels",
	"agent.subagentAllowedModels": "subagentAllowedModels",
	"agent.subagentModelReasoningEfforts": "subagentAllowedModels",
	"agent.reasoningEffortBlocklist": "reasoningEffortBlocklist",
	"agent.questionReflectionTimeoutMs": "questionReflectionTimeout",
	"agent.dangerReflectionLevel": "dangerReflectionLevel",
	"agent.dangerReflectionRules": "dangerReflectionRulesTitle",
	"agent.computerUse.binaryPath": "computerUseBinaryPath",
	"agent.autoContinuationMode": "autoContinuationMode",
	"agent.maxTransientRetries": "maxTransientRetries",
	"agent.compactMaxRetries": "compactMaxRetries",
	"agent.maxToolCallsPerResponse": "maxToolCallsPerResponse",
	"agent.silentToolCallThreshold": "silentToolCallThreshold",
	"agent.pipelineUnusedToolCallThreshold": "pipelineUnusedToolCallThreshold",
	"agent.behaviorFenceInterval": "behaviorFenceInterval",
	"agent.tasksReminderInterval": "tasksReminderInterval",
	"agent.remindEmptyTasks": "remindEmptyTasks",
	"agent.retryBackoffCeilMs": "retryBackoffCeil",
	"agent.firstTokenTimeoutMs": "firstTokenTimeout",
	"agent.customRetryRules": "customRetryRules",
	"agent.contextThresholds": "contextThresholds",
	"agent.autoCompactKeepPairs": "autoCompactKeepPairs",
	"agent.whitelistDirs": "globalWhitelistDirs",
	"agent.blacklistDirs": "globalBlacklistDirs",
	"agent.commandWhitelist": "globalCommandWhitelist",
	"agent.commandBlacklist": "globalCommandBlacklist",
	"requestEvidence.ringRequestBytes": "requestEvidenceRequestCapacity",
	"requestEvidence.ringResponseBytes": "requestEvidenceResponseCapacity",
};

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** 逐级去掉末段查名称（列表项的错误落到整个列表上），都没有时返回路径本身。 */
export function settingsFieldLabel(path: string, t: Translate): string {
	const segments = path.split(".");
	for (let end = segments.length; end > 0; end--) {
		const key = SETTINGS_FIELD_LABELS[segments.slice(0, end).join(".")];
		if (key) return t(key);
	}
	return path;
}

function rejectedFields(error: unknown): Array<{ path: string; message: string }> {
	if (!(error instanceof ApiError)) return [];
	const issues = (error.data?.details as { issues?: unknown } | undefined)?.issues;
	if (!Array.isArray(issues)) return [];
	return issues.filter(
		(issue): issue is { path: string; message: string } =>
			typeof issue?.path === "string" && issue.path !== "" && typeof issue.message === "string",
	);
}

/** 保存被拒时说清是哪一项、为什么；不是字段校验错误时返回 null，走通用提示。 */
export function settingsRejectionMessage(error: unknown, t: Translate): string | null {
	const fields = rejectedFields(error);
	if (fields.length === 0) return null;
	return t("settingsRejected", {
		problems: fields
			.map(({ path, message }) =>
				t("settingsRejectedField", { field: settingsFieldLabel(path, t), reason: message }),
			)
			.join(t("settingsRejectedSeparator")),
	});
}
