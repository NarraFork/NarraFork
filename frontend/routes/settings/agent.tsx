import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { AgentSection } from "../../components/settings/AgentSection";
import { useCurrentUser } from "../../hooks/useAuth";
import { useInstanceSettingsContext } from "../../hooks/useInstanceSettings";

export const Route = createFileRoute("/settings/agent")({
	component: SettingsAgentPage,
});

function SettingsAgentPage() {
	const { t } = useTranslation("settings");
	const is = useInstanceSettingsContext();
	const { data: currentUser } = useCurrentUser();

	return (
		<Stack>
			<Title order={3}>{t("agentSection")}</Title>
			<AgentSection
				isAdmin={currentUser?.role === "admin"}
				permissionRuleAutoApprove={is.permissionRuleAutoApprove}
				setPermissionRuleAutoApprove={is.setPermissionRuleAutoApprove}
				computerUseEnabled={is.computerUseEnabled}
				setComputerUseEnabled={is.setComputerUseEnabled}
				computerUseBinaryPath={is.computerUseBinaryPath}
				setComputerUseBinaryPath={is.setComputerUseBinaryPath}
				permissionMode={is.permissionMode}
				setPermissionMode={is.setPermissionMode}
				maxTurns={is.maxTurns}
				setMaxTurns={is.setMaxTurns}
				codeMode={is.codeMode}
				setCodeMode={is.setCodeMode}
				defaultNarratorVisibility={is.defaultNarratorVisibility}
				setDefaultNarratorVisibility={is.setDefaultNarratorVisibility}
				defaultNarratorWriteAudience={is.defaultNarratorWriteAudience}
				setDefaultNarratorWriteAudience={is.setDefaultNarratorWriteAudience}
				defaultStartInPlanMode={is.defaultStartInPlanMode}
				setDefaultStartInPlanMode={is.setDefaultStartInPlanMode}
				defaultRelaxedPlan={is.defaultRelaxedPlan}
				setDefaultRelaxedPlan={is.setDefaultRelaxedPlan}
				planModeAllowInlinePlan={is.planModeAllowInlinePlan}
				setPlanModeAllowInlinePlan={is.setPlanModeAllowInlinePlan}
				planReflectionAutoApprove={is.planReflectionAutoApprove}
				setPlanReflectionAutoApprove={is.setPlanReflectionAutoApprove}
				planReflectionAllowAutoCompact={is.planReflectionAllowAutoCompact}
				setPlanReflectionAllowAutoCompact={is.setPlanReflectionAllowAutoCompact}
				questionReflectionEnabled={is.questionReflectionEnabled}
				setQuestionReflectionEnabled={is.setQuestionReflectionEnabled}
				questionReflectionTimeoutMs={is.questionReflectionTimeoutMs}
				setQuestionReflectionTimeoutMs={is.setQuestionReflectionTimeoutMs}
				dangerReflectionLevel={is.dangerReflectionLevel}
				setDangerReflectionLevel={is.setDangerReflectionLevel}
				dangerReflectionRules={is.dangerReflectionRules}
				setDangerReflectionRules={is.setDangerReflectionRules}
				dangerSkipReadOnlyConfirmations={is.dangerSkipReadOnlyConfirmations}
				setDangerSkipReadOnlyConfirmations={is.setDangerSkipReadOnlyConfirmations}
				outlineReplacesSpec={is.outlineReplacesSpec}
				setOutlineReplacesSpec={is.setOutlineReplacesSpec}
				autoContinuationMode={is.autoContinuationMode}
				setAutoContinuationMode={is.setAutoContinuationMode}
				maxTransientRetries={is.maxTransientRetries}
				setMaxTransientRetries={is.setMaxTransientRetries}
				compactMaxRetries={is.compactMaxRetries}
				setCompactMaxRetries={is.setCompactMaxRetries}
				maxToolCallsPerResponse={is.maxToolCallsPerResponse}
				setMaxToolCallsPerResponse={is.setMaxToolCallsPerResponse}
				silentToolCallThreshold={is.silentToolCallThreshold}
				setSilentToolCallThreshold={is.setSilentToolCallThreshold}
				pipelineUnusedToolCallThreshold={is.pipelineUnusedToolCallThreshold}
				setPipelineUnusedToolCallThreshold={is.setPipelineUnusedToolCallThreshold}
				behaviorFenceInterval={is.behaviorFenceInterval}
				setBehaviorFenceInterval={is.setBehaviorFenceInterval}
				tasksReminderInterval={is.tasksReminderInterval}
				setTasksReminderInterval={is.setTasksReminderInterval}
				remindEmptyTasks={is.remindEmptyTasks}
				setRemindEmptyTasks={is.setRemindEmptyTasks}
				behaviorFenceAttachTasks={is.behaviorFenceAttachTasks}
				setBehaviorFenceAttachTasks={is.setBehaviorFenceAttachTasks}
				retryBackoffCeilMs={is.retryBackoffCeilMs}
				setRetryBackoffCeilMs={is.setRetryBackoffCeilMs}
				firstTokenTimeoutMs={is.firstTokenTimeoutMs}
				setFirstTokenTimeoutMs={is.setFirstTokenTimeoutMs}
				customRetryRules={is.customRetryRules}
				setCustomRetryRules={is.setCustomRetryRules}
				contextThresholds={is.contextThresholds}
				setContextThresholds={is.setContextThresholds}
				autoCompactKeepPairs={is.autoCompactKeepPairs}
				setAutoCompactKeepPairs={is.setAutoCompactKeepPairs}
				compactUsePrimaryModel={is.compactUsePrimaryModel}
				setCompactUsePrimaryModel={is.setCompactUsePrimaryModel}
				queueDuringCompaction={is.queueDuringCompaction}
				setQueueDuringCompaction={is.setQueueDuringCompaction}
				liveCompactEnabled={is.liveCompactEnabled}
				setLiveCompactEnabled={is.setLiveCompactEnabled}
				liveCompactLocalCut={is.liveCompactLocalCut}
				setLiveCompactLocalCut={is.setLiveCompactLocalCut}
				liveCompactStageFold={is.liveCompactStageFold}
				setLiveCompactStageFold={is.setLiveCompactStageFold}
				liveCompactPreset={is.liveCompactPreset}
				setLiveCompactPreset={is.setLiveCompactPreset}
				liveCompactIngressMinTokens={is.liveCompactIngressMinTokens}
				setLiveCompactIngressMinTokens={is.setLiveCompactIngressMinTokens}
				liveCompactMinTokens={is.liveCompactMinTokens}
				setLiveCompactMinTokens={is.setLiveCompactMinTokens}
				liveCompactKeepRounds={is.liveCompactKeepRounds}
				setLiveCompactKeepRounds={is.setLiveCompactKeepRounds}
				liveCompactMaxRewriteRatio={is.liveCompactMaxRewriteRatio}
				setLiveCompactMaxRewriteRatio={is.setLiveCompactMaxRewriteRatio}
				liveCompactMinResultTokens={is.liveCompactMinResultTokens}
				setLiveCompactMinResultTokens={is.setLiveCompactMinResultTokens}
				globalWhitelistDirs={is.globalWhitelistDirs}
				setGlobalWhitelistDirs={is.setGlobalWhitelistDirs}
				globalBlacklistDirs={is.globalBlacklistDirs}
				setGlobalBlacklistDirs={is.setGlobalBlacklistDirs}
				globalCommandWhitelist={is.globalCommandWhitelist}
				setGlobalCommandWhitelist={is.setGlobalCommandWhitelist}
				globalCommandBlacklist={is.globalCommandBlacklist}
				setGlobalCommandBlacklist={is.setGlobalCommandBlacklist}
			/>
		</Stack>
	);
}
