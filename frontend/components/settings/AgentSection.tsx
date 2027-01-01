import {
	Accordion,
	ActionIcon,
	Alert,
	Badge,
	Button,
	Group,
	NumberInput,
	Paper,
	SegmentedControl,
	Select,
	Stack,
	Switch,
	Text,
	TextInput,
	Title,
} from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { normalizeCompactRetryLimit } from "@shared/compact-settings";
import type { CustomDangerRule } from "@shared/custom-danger-rules";
import { stripErrorDisplayPrefix } from "@shared/retry-rule-keyword";
import {
	IconAlertTriangle,
	IconEye,
	IconHandStop,
	IconListDetails,
	IconPencilCheck,
	IconPlus,
	IconShield,
	IconShieldOff,
	IconTrash,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
	AutoContinuationMode,
	DangerReflectionLevel,
	DefaultNarratorVisibility,
	DefaultNarratorWriteAudience,
} from "../../hooks/useInstanceSettings";
import { usePlatform, useSettingsFeatureCapability } from "../../hooks/usePlatform";
import { api } from "../../lib/api";
import type {
	CommandBlacklistRuleInput,
	CommandWhitelistRuleInput,
	DirectoryBlacklistRuleInput,
	DirectoryWhitelistRuleInput,
	PathFlavor,
} from "../../lib/api/types";
import { reminderInterval } from "../../lib/draft-number";
import { DraftNumberInput } from "../common/DraftNumberInput";
import { PermissionRuleEditor } from "../permissions/PermissionRuleEditor";
import { CustomDangerRulesModal } from "./CustomDangerRulesModal";
import { SettingsCard } from "./SettingsCard";

export interface AgentSectionProps {
	permissionMode: string;
	setPermissionMode: (v: string) => void;
	maxTurns: number;
	setMaxTurns: (v: number) => void;
	codeMode: boolean;
	setCodeMode: (v: boolean) => void;
	defaultNarratorVisibility: DefaultNarratorVisibility;
	setDefaultNarratorVisibility: (v: DefaultNarratorVisibility) => void;
	defaultNarratorWriteAudience: DefaultNarratorWriteAudience;
	setDefaultNarratorWriteAudience: (v: DefaultNarratorWriteAudience) => void;
	defaultStartInPlanMode: boolean;
	setDefaultStartInPlanMode: (v: boolean) => void;
	defaultRelaxedPlan: boolean;
	setDefaultRelaxedPlan: (v: boolean) => void;
	planModeAllowInlinePlan: boolean;
	setPlanModeAllowInlinePlan: (v: boolean) => void;
	permissionRuleAutoApprove: boolean;
	setPermissionRuleAutoApprove: (v: boolean) => void;
	computerUseEnabled: boolean;
	setComputerUseEnabled: (v: boolean) => void;
	computerUseBinaryPath: string;
	setComputerUseBinaryPath: (v: string) => void;
	isAdmin?: boolean;
	planReflectionAutoApprove: boolean;
	setPlanReflectionAutoApprove: (v: boolean) => void;
	planReflectionAllowAutoCompact: boolean;
	setPlanReflectionAllowAutoCompact: (v: boolean) => void;
	questionReflectionEnabled: boolean;
	setQuestionReflectionEnabled: (v: boolean) => void;
	questionReflectionTimeoutMs: number;
	setQuestionReflectionTimeoutMs: (v: number) => void;
	dangerReflectionLevel: DangerReflectionLevel;
	setDangerReflectionLevel: (v: DangerReflectionLevel) => void;
	/** 自定义危险反思规则：命中即按规则等级与提示参与判定。 */
	dangerReflectionRules: CustomDangerRule[];
	setDangerReflectionRules: (v: CustomDangerRule[]) => void;
	dangerSkipReadOnlyConfirmations: boolean;
	setDangerSkipReadOnlyConfirmations: (v: boolean) => void;
	outlineReplacesSpec: boolean;
	setOutlineReplacesSpec: (v: boolean) => void;
	autoContinuationMode: AutoContinuationMode;
	setAutoContinuationMode: (v: AutoContinuationMode) => void;
	maxTransientRetries: number;
	setMaxTransientRetries: (v: number) => void;
	compactMaxRetries: number;
	setCompactMaxRetries: (v: number) => void;
	maxToolCallsPerResponse: number;
	setMaxToolCallsPerResponse: (v: number) => void;
	silentToolCallThreshold: number;
	setSilentToolCallThreshold: (v: number) => void;
	pipelineUnusedToolCallThreshold: number;
	setPipelineUnusedToolCallThreshold: (v: number) => void;
	behaviorFenceInterval: number;
	setBehaviorFenceInterval: (v: number) => void;
	tasksReminderInterval: number;
	setTasksReminderInterval: (v: number) => void;
	remindEmptyTasks: boolean;
	setRemindEmptyTasks: (v: boolean) => void;
	behaviorFenceAttachTasks: boolean;
	setBehaviorFenceAttachTasks: (v: boolean) => void;
	retryBackoffCeilMs: number;
	setRetryBackoffCeilMs: (v: number) => void;
	firstTokenTimeoutMs: number;
	setFirstTokenTimeoutMs: (v: number) => void;
	customRetryRules: Array<{
		id: string;
		match?: "error" | "output";
		domain?: string;
		statusCode?: number;
		keyword?: string;
		enabled?: boolean;
		note?: string;
	}>;
	setCustomRetryRules: (
		v: Array<{
			id: string;
			match?: "error" | "output";
			domain?: string;
			statusCode?: number;
			keyword?: string;
			enabled?: boolean;
			note?: string;
		}>,
	) => void;
	contextThresholds: {
		standard: { compactStart: number };
		large: { compactStart: number };
	};
	setContextThresholds: (v: {
		standard: { compactStart: number };
		large: { compactStart: number };
	}) => void;
	autoCompactKeepPairs: number;
	setAutoCompactKeepPairs: (v: number) => void;
	compactUsePrimaryModel: boolean;
	setCompactUsePrimaryModel: (v: boolean) => void;
	queueDuringCompaction: boolean;
	setQueueDuringCompaction: (v: boolean) => void;
	liveCompactEnabled: boolean;
	setLiveCompactEnabled: (v: boolean) => void;
	liveCompactLocalCut: boolean;
	setLiveCompactLocalCut: (v: boolean) => void;
	liveCompactStageFold: boolean;
	setLiveCompactStageFold: (v: boolean) => void;
	liveCompactPreset: string;
	setLiveCompactPreset: (v: string) => void;
	liveCompactIngressMinTokens: number;
	setLiveCompactIngressMinTokens: (v: number) => void;
	liveCompactMinTokens: number;
	setLiveCompactMinTokens: (v: number) => void;
	liveCompactKeepRounds: number;
	setLiveCompactKeepRounds: (v: number) => void;
	liveCompactMaxRewriteRatio: number;
	setLiveCompactMaxRewriteRatio: (v: number) => void;
	liveCompactMinResultTokens: number;
	setLiveCompactMinResultTokens: (v: number) => void;
	globalWhitelistDirs: DirectoryWhitelistRuleInput[];
	setGlobalWhitelistDirs: (v: DirectoryWhitelistRuleInput[]) => void;
	globalBlacklistDirs: DirectoryBlacklistRuleInput[];
	setGlobalBlacklistDirs: (v: DirectoryBlacklistRuleInput[]) => void;
	globalCommandWhitelist: CommandWhitelistRuleInput[];
	setGlobalCommandWhitelist: (v: CommandWhitelistRuleInput[]) => void;
	globalCommandBlacklist: CommandBlacklistRuleInput[];
	setGlobalCommandBlacklist: (v: CommandBlacklistRuleInput[]) => void;
}

export function AgentSection(props: AgentSectionProps) {
	const { t } = useTranslation("settings");
	const { t: tn } = useTranslation("narrator");
	const [dangerRulesOpened, dangerRulesHandlers] = useDisclosure(false);
	const settingsFeatureCapability = useSettingsFeatureCapability();
	const platform = usePlatform();
	const serverPathFlavor: PathFlavor = platform === "windows" ? "windows" : "posix";
	const { data: permissionDevices = [] } = useQuery({
		queryKey: ["permission-rule-devices"],
		queryFn: api.listDevices,
		staleTime: 30_000,
	});
	return (
		<Stack>
			<SettingsCard title={t("agentNewChatCard")} description={t("agentNewChatCardDesc")}>
				<Select
					label={t("permissionMode")}
					data={[
						{ value: "default", label: tn("perm_default") },
						{ value: "acceptEdits", label: tn("perm_acceptEdits") },
						{ value: "bypassPermissions", label: tn("perm_bypassPermissions") },
						{ value: "readOnly", label: tn("perm_readOnly") },
						{ value: "dontAsk", label: tn("perm_dontAsk") },
					]}
					leftSection={
						props.permissionMode === "default" ? (
							<IconShield size={14} />
						) : props.permissionMode === "acceptEdits" ? (
							<IconPencilCheck size={14} />
						) : props.permissionMode === "bypassPermissions" ? (
							<IconShieldOff size={14} />
						) : props.permissionMode === "readOnly" ? (
							<IconEye size={14} />
						) : props.permissionMode === "dontAsk" ? (
							<IconHandStop size={14} />
						) : (
							<IconShield size={14} />
						)
					}
					renderOption={({ option, checked }) => {
						const icons: Record<string, React.ReactNode> = {
							default: <IconShield size={14} />,
							acceptEdits: <IconPencilCheck size={14} />,
							bypassPermissions: <IconShieldOff size={14} />,
							readOnly: <IconEye size={14} />,
							dontAsk: <IconHandStop size={14} />,
						};
						return (
							<Group gap="xs" wrap="nowrap">
								{icons[option.value] ?? <IconShield size={14} />}
								<Text size="sm" fw={checked ? 600 : 400}>
									{option.label}
								</Text>
							</Group>
						);
					}}
					value={props.permissionMode}
					allowDeselect={false}
					onChange={(v) => props.setPermissionMode(v ?? "default")}
				/>
				<DraftNumberInput
					label={t("maxTurns")}
					description={t("maxTurnsDesc")}
					value={props.maxTurns}
					onCommit={props.setMaxTurns}
					min={1}
					max={1000}
					allowDecimal={false}
				/>
				<Switch
					label={t("codeMode")}
					description={t("codeModeDesc")}
					checked={props.codeMode}
					onChange={(e) => props.setCodeMode(e.currentTarget.checked)}
				/>
				<Select
					label={t("defaultNarratorVisibility")}
					description={t("defaultNarratorVisibilityDesc")}
					data={[
						{ value: "auto", label: t("defaultNarratorVisibilityAuto") },
						{ value: "private", label: t("defaultNarratorVisibilityPrivate") },
						{ value: "public", label: t("defaultNarratorVisibilityPublic") },
					]}
					value={props.defaultNarratorVisibility}
					allowDeselect={false}
					onChange={(v) =>
						props.setDefaultNarratorVisibility(v === "private" || v === "public" ? v : "auto")
					}
				/>
				<Select
					label={t("defaultNarratorWriteAudience")}
					description={t("defaultNarratorWriteAudienceDesc")}
					data={[
						{ value: "auto", label: t("defaultNarratorWriteAudienceAuto") },
						{ value: "owner", label: t("defaultNarratorWriteAudienceOwner") },
						{ value: "project", label: t("defaultNarratorWriteAudienceProject") },
						{ value: "public", label: t("defaultNarratorWriteAudiencePublic") },
					]}
					value={props.defaultNarratorWriteAudience}
					allowDeselect={false}
					onChange={(v) =>
						props.setDefaultNarratorWriteAudience(
							v === "owner" || v === "project" || v === "public" ? v : "auto",
						)
					}
				/>
				<Switch
					label={t("defaultStartInPlanMode")}
					description={t("defaultStartInPlanModeDesc")}
					checked={props.defaultStartInPlanMode}
					onChange={(e) => props.setDefaultStartInPlanMode(e.currentTarget.checked)}
				/>
				<Switch
					label={t("defaultRelaxedPlan")}
					description={t("defaultRelaxedPlanDesc")}
					checked={props.defaultRelaxedPlan}
					onChange={(e) => props.setDefaultRelaxedPlan(e.currentTarget.checked)}
				/>
			</SettingsCard>
			<SettingsCard title={t("agentSafetyCard")}>
				<Select
					label={t("dangerReflectionLevel")}
					description={t("dangerReflectionLevelDesc")}
					value={props.dangerReflectionLevel}
					allowDeselect={false}
					onChange={(value) => {
						const level = (value ?? "standard") as DangerReflectionLevel;
						props.setDangerReflectionLevel(level);
					}}
					data={[
						{ value: "off", label: t("dangerReflectionLevel_off") },
						{ value: "light", label: t("dangerReflectionLevel_light") },
						{ value: "standard", label: t("dangerReflectionLevel_standard") },
						{ value: "strict", label: t("dangerReflectionLevel_strict") },
					]}
				/>
				<Group>
					<Button
						variant="light"
						size="compact-sm"
						leftSection={<IconListDetails size={14} />}
						onClick={dangerRulesHandlers.open}
					>
						{t("dangerReflectionRulesOpen", { count: props.dangerReflectionRules.length })}
					</Button>
				</Group>
				<CustomDangerRulesModal
					opened={dangerRulesOpened}
					onClose={dangerRulesHandlers.close}
					rules={props.dangerReflectionRules}
					onChange={props.setDangerReflectionRules}
				/>
				<Switch
					label={t("dangerSkipReadOnlyConfirmations")}
					description={t("dangerSkipReadOnlyConfirmationsDesc")}
					checked={props.dangerSkipReadOnlyConfirmations}
					onChange={(e) => props.setDangerSkipReadOnlyConfirmations(e.currentTarget.checked)}
				/>
				<Switch
					label={t("permissionRuleAutoApprove")}
					description={t("permissionRuleAutoApproveDesc")}
					checked={props.permissionRuleAutoApprove}
					disabled={!props.isAdmin}
					onChange={(e) => props.setPermissionRuleAutoApprove(e.currentTarget.checked)}
				/>
				<Switch
					label={t("computerUseEnabled")}
					description={t("computerUseEnabledDesc")}
					checked={props.computerUseEnabled}
					disabled={!props.isAdmin}
					onChange={(e) => props.setComputerUseEnabled(e.currentTarget.checked)}
				/>
				{props.computerUseEnabled && (
					<TextInput
						label={t("computerUseBinaryPath")}
						description={t("computerUseBinaryPathDesc")}
						value={props.computerUseBinaryPath}
						disabled={!props.isAdmin}
						onChange={(e) => props.setComputerUseBinaryPath(e.currentTarget.value)}
					/>
				)}
			</SettingsCard>
			<SettingsCard title={t("agentAccessCard")} description={t("agentAccessCardDesc")}>
				{/* Directory Access Control */}
				<Title order={5} mt="sm">
					{t("globalWhitelistDirs")}
				</Title>
				<Text size="xs" c="dimmed">
					{t("globalWhitelistDirsDesc")}
				</Text>
				<PermissionRuleEditor
					rules={props.globalWhitelistDirs}
					kind="directoryWhitelist"
					devices={permissionDevices}
					serverPathFlavor={serverPathFlavor}
					emptyLabel={t("dirListEmpty")}
					placeholder={t("dirListPlaceholder")}
					onCreate={(rule) =>
						props.setGlobalWhitelistDirs([
							...props.globalWhitelistDirs,
							rule as DirectoryWhitelistRuleInput,
						])
					}
					onUpdate={(index, rule) =>
						props.setGlobalWhitelistDirs(
							props.globalWhitelistDirs.map((item, itemIndex) =>
								itemIndex === index ? (rule as DirectoryWhitelistRuleInput) : item,
							),
						)
					}
					onDelete={(index) =>
						props.setGlobalWhitelistDirs(
							props.globalWhitelistDirs.filter((_, itemIndex) => itemIndex !== index),
						)
					}
				/>
				<Title order={5} mt="sm">
					{t("globalBlacklistDirs")}
				</Title>
				<Text size="xs" c="dimmed">
					{t("globalBlacklistDirsDesc")}
				</Text>
				<PermissionRuleEditor
					rules={props.globalBlacklistDirs}
					kind="directoryBlacklist"
					devices={permissionDevices}
					serverPathFlavor={serverPathFlavor}
					emptyLabel={t("dirListEmpty")}
					placeholder={t("dirListPlaceholder")}
					onCreate={(rule) =>
						props.setGlobalBlacklistDirs([
							...props.globalBlacklistDirs,
							rule as DirectoryBlacklistRuleInput,
						])
					}
					onUpdate={(index, rule) =>
						props.setGlobalBlacklistDirs(
							props.globalBlacklistDirs.map((item, itemIndex) =>
								itemIndex === index ? (rule as DirectoryBlacklistRuleInput) : item,
							),
						)
					}
					onDelete={(index) =>
						props.setGlobalBlacklistDirs(
							props.globalBlacklistDirs.filter((_, itemIndex) => itemIndex !== index),
						)
					}
				/>
				{/* Command Access Control */}
				<Title order={5} mt="sm">
					{t("globalCommandWhitelist")}
				</Title>
				<Text size="xs" c="dimmed">
					{t("globalCommandWhitelistDesc")}
				</Text>
				<PermissionRuleEditor
					rules={props.globalCommandWhitelist}
					kind="commandWhitelist"
					devices={permissionDevices}
					serverPathFlavor={serverPathFlavor}
					emptyLabel={t("cmdListEmpty")}
					placeholder={t("cmdListPlaceholder")}
					onCreate={(rule) =>
						props.setGlobalCommandWhitelist([
							...props.globalCommandWhitelist,
							rule as CommandWhitelistRuleInput,
						])
					}
					onUpdate={(index, rule) =>
						props.setGlobalCommandWhitelist(
							props.globalCommandWhitelist.map((item, itemIndex) =>
								itemIndex === index ? (rule as CommandWhitelistRuleInput) : item,
							),
						)
					}
					onDelete={(index) =>
						props.setGlobalCommandWhitelist(
							props.globalCommandWhitelist.filter((_, itemIndex) => itemIndex !== index),
						)
					}
				/>
				<Title order={5} mt="sm">
					{t("globalCommandBlacklist")}
				</Title>
				<Text size="xs" c="dimmed">
					{t("globalCommandBlacklistDesc")}
				</Text>
				<PermissionRuleEditor
					rules={props.globalCommandBlacklist}
					kind="commandBlacklist"
					devices={permissionDevices}
					serverPathFlavor={serverPathFlavor}
					emptyLabel={t("cmdListEmpty")}
					placeholder={t("cmdListPlaceholder")}
					onCreate={(rule) =>
						props.setGlobalCommandBlacklist([
							...props.globalCommandBlacklist,
							rule as CommandBlacklistRuleInput,
						])
					}
					onUpdate={(index, rule) =>
						props.setGlobalCommandBlacklist(
							props.globalCommandBlacklist.map((item, itemIndex) =>
								itemIndex === index ? (rule as CommandBlacklistRuleInput) : item,
							),
						)
					}
					onDelete={(index) =>
						props.setGlobalCommandBlacklist(
							props.globalCommandBlacklist.filter((_, itemIndex) => itemIndex !== index),
						)
					}
				/>
			</SettingsCard>
			<SettingsCard title={t("agentPlanCard")}>
				<Switch
					label={t("planModeAllowInlinePlan")}
					description={t("planModeAllowInlinePlanDesc")}
					checked={props.planModeAllowInlinePlan}
					onChange={(e) => props.setPlanModeAllowInlinePlan(e.currentTarget.checked)}
				/>
				<Switch
					label={t("planReflectionAutoApprove")}
					description={t("planReflectionAutoApproveDesc")}
					checked={props.planReflectionAutoApprove}
					onChange={(e) => props.setPlanReflectionAutoApprove(e.currentTarget.checked)}
				/>
				<Switch
					label={t("planReflectionAllowAutoCompact")}
					description={t("planReflectionAllowAutoCompactDesc")}
					checked={props.planReflectionAllowAutoCompact}
					disabled={!props.planReflectionAutoApprove}
					onChange={(e) => props.setPlanReflectionAllowAutoCompact(e.currentTarget.checked)}
				/>
				<Switch
					label={t("questionReflectionEnabled")}
					description={t("questionReflectionEnabledDesc")}
					checked={props.questionReflectionEnabled}
					onChange={(e) => props.setQuestionReflectionEnabled(e.currentTarget.checked)}
				/>
				<DraftNumberInput
					label={t("questionReflectionTimeout")}
					description={t("questionReflectionTimeoutDesc")}
					value={props.questionReflectionTimeoutMs / 1000}
					onCommit={(v) => props.setQuestionReflectionTimeoutMs(Math.round(v * 1000))}
					min={10}
					max={3600}
					step={10}
					decimalScale={0}
					suffix="s"
				/>
			</SettingsCard>
			<SettingsCard title={t("agentTaskCard")}>
				<Switch
					label={t("outlineReplacesSpec")}
					description={t("outlineReplacesSpecDesc")}
					checked={props.outlineReplacesSpec}
					onChange={(e) => props.setOutlineReplacesSpec(e.currentTarget.checked)}
				/>
				<Select
					label={t("autoContinuationMode")}
					description={t("autoContinuationModeDesc")}
					value={props.autoContinuationMode}
					allowDeselect={false}
					onChange={(value) => {
						props.setAutoContinuationMode((value ?? "protectedOnly") as AutoContinuationMode);
					}}
					data={[
						{ value: "always", label: t("autoContinuationMode_always") },
						{ value: "blockStop", label: t("autoContinuationMode_blockStop") },
						{ value: "protectedOnly", label: t("autoContinuationMode_protectedOnly") },
						{ value: "off", label: t("autoContinuationMode_off") },
					]}
				/>
			</SettingsCard>
			<SettingsCard
				id="contextThresholds"
				title={t("agentCompactCard")}
				description={t("contextThresholdsDesc")}
			>
				<Text size="sm" fw={500} mt={4}>
					{t("contextThresholdsStandard")}
				</Text>
				<Group grow>
					<DraftNumberInput
						label={t("compactStart")}
						description={t("compactStartDesc")}
						value={props.contextThresholds.standard.compactStart}
						onCommit={(compactStart) =>
							props.setContextThresholds({
								...props.contextThresholds,
								standard: { ...props.contextThresholds.standard, compactStart },
							})
						}
						min={50}
						max={100}
						suffix="%"
					/>
				</Group>
				<Text size="sm" fw={500} mt={4}>
					{t("contextThresholdsLarge")}
				</Text>
				<Group grow>
					<DraftNumberInput
						label={t("compactStart")}
						description={t("compactStartDesc")}
						value={props.contextThresholds.large.compactStart}
						onCommit={(compactStart) =>
							props.setContextThresholds({
								...props.contextThresholds,
								large: { ...props.contextThresholds.large, compactStart },
							})
						}
						min={10}
						max={100}
						suffix="%"
					/>
				</Group>
				<Group grow>
					<DraftNumberInput
						label={t("autoCompactKeepPairs")}
						description={t("autoCompactKeepPairsDesc")}
						value={props.autoCompactKeepPairs}
						onCommit={props.setAutoCompactKeepPairs}
						min={1}
						max={25}
						allowDecimal={false}
					/>
				</Group>
				<Switch
					label={t("compactUsePrimaryModel")}
					description={t("compactUsePrimaryModelDesc")}
					checked={props.compactUsePrimaryModel}
					onChange={(e) => props.setCompactUsePrimaryModel(e.currentTarget.checked)}
				/>
				<Switch
					label={t("queueDuringCompaction")}
					description={t("queueDuringCompactionDesc")}
					checked={props.queueDuringCompaction}
					onChange={(e) => props.setQueueDuringCompaction(e.currentTarget.checked)}
				/>
				<DraftNumberInput
					label={t("compactMaxRetries")}
					description={t("compactMaxRetriesDesc")}
					value={props.compactMaxRetries}
					onCommit={(v) => props.setCompactMaxRetries(normalizeCompactRetryLimit(v))}
					min={-1}
					max={Number.MAX_SAFE_INTEGER}
					allowDecimal={false}
				/>
				<Switch
					label={t("liveCompactEnabled")}
					description={t("liveCompactEnabledDesc")}
					checked={props.liveCompactEnabled}
					onChange={(e) => props.setLiveCompactEnabled(e.currentTarget.checked)}
				/>
				{props.liveCompactEnabled && (
					<>
						<Select
							label={t("liveCompactPreset")}
							description={t("liveCompactPresetDesc")}
							data={[
								{ value: "latest", label: "latest" },
								{ value: "paper-v1", label: "paper-v1" },
								{ value: "experimental", label: "experimental" },
							]}
							value={props.liveCompactPreset}
							onChange={(value) => value && props.setLiveCompactPreset(value)}
							allowDeselect={false}
						/>
						<Switch
							label={t("liveCompactStageFold")}
							description={t("liveCompactStageFoldDesc")}
							checked={props.liveCompactStageFold}
							onChange={(e) => props.setLiveCompactStageFold(e.currentTarget.checked)}
						/>
						<Switch
							label={t("liveCompactLocalCut")}
							description={t("liveCompactLocalCutDesc")}
							checked={props.liveCompactLocalCut}
							onChange={(e) => props.setLiveCompactLocalCut(e.currentTarget.checked)}
						/>
						<Group grow>
							<DraftNumberInput
								label={t("liveCompactIngressMinTokens")}
								description={t("liveCompactIngressMinTokensDesc")}
								value={props.liveCompactIngressMinTokens}
								onCommit={props.setLiveCompactIngressMinTokens}
								min={0}
								max={Number.MAX_SAFE_INTEGER}
								allowDecimal={false}
							/>
							<DraftNumberInput
								label={t("liveCompactMinTokens")}
								description={t("liveCompactMinTokensDesc")}
								value={props.liveCompactMinTokens}
								onCommit={props.setLiveCompactMinTokens}
								min={0}
								max={Number.MAX_SAFE_INTEGER}
								allowDecimal={false}
							/>
						</Group>
						<Group grow>
							<DraftNumberInput
								label={t("liveCompactKeepRounds")}
								description={t("liveCompactKeepRoundsDesc")}
								value={props.liveCompactKeepRounds}
								onCommit={props.setLiveCompactKeepRounds}
								min={0}
								max={50}
								allowDecimal={false}
							/>
							<DraftNumberInput
								label={t("liveCompactMinResultTokens")}
								description={t("liveCompactMinResultTokensDesc")}
								value={props.liveCompactMinResultTokens}
								onCommit={props.setLiveCompactMinResultTokens}
								min={1}
								max={Number.MAX_SAFE_INTEGER}
								allowDecimal={false}
							/>
							<DraftNumberInput
								label={t("liveCompactMaxRewriteRatio")}
								description={t("liveCompactMaxRewriteRatioDesc")}
								value={props.liveCompactMaxRewriteRatio}
								onCommit={props.setLiveCompactMaxRewriteRatio}
								min={0}
								max={1000}
								allowDecimal={false}
							/>
						</Group>
					</>
				)}
			</SettingsCard>
			<Accordion variant="contained" radius="md" keepMounted={false}>
				<Accordion.Item value="advanced">
					<Accordion.Control>
						<Text fw={600}>{t("agentAdvanced")}</Text>
						<Text size="xs" c="dimmed">
							{t("agentAdvancedDesc")}
						</Text>
					</Accordion.Control>
					<Accordion.Panel>
						<Stack>
							<Title order={5}>{t("agentRetryTitle")}</Title>
							<DraftNumberInput
								label={t("maxTransientRetries")}
								description={t("maxTransientRetriesDesc")}
								value={props.maxTransientRetries}
								onCommit={props.setMaxTransientRetries}
								min={-1}
								max={100}
								allowDecimal={false}
							/>
							<DraftNumberInput
								label={t("retryBackoffCeil")}
								description={t("retryBackoffCeilDesc")}
								value={props.retryBackoffCeilMs / 1000}
								onCommit={(v) => props.setRetryBackoffCeilMs(Math.round(v * 1000))}
								min={1}
								max={300}
								step={1}
								decimalScale={0}
								suffix="s"
							/>
							<DraftNumberInput
								label={t("firstTokenTimeout")}
								description={t("firstTokenTimeoutDesc")}
								value={props.firstTokenTimeoutMs / 1000}
								onCommit={(v) => props.setFirstTokenTimeoutMs(Math.round(v * 1000))}
								min={0}
								max={600}
								step={1}
								decimalScale={0}
								suffix="s"
							/>
							{/* Custom Retry Rules */}
							<Title order={5} mt="sm">
								{t("customRetryRules")}
							</Title>
							<Text size="xs" c="dimmed">
								{t("customRetryRulesDesc")}
							</Text>
							{settingsFeatureCapability.retryRules ? (
								<RetryRuleEditor
									rules={props.customRetryRules}
									onChange={props.setCustomRetryRules}
								/>
							) : (
								<Alert color="yellow" icon={<IconAlertTriangle size={16} />} variant="light" py={6}>
									{t("customRetryRulesUnsupported")}
								</Alert>
							)}
							<Title order={5} mt="sm">
								{t("agentRemindersTitle")}
							</Title>
							<DraftNumberInput
								label={t("maxToolCallsPerResponse")}
								description={t("maxToolCallsPerResponseDesc")}
								value={props.maxToolCallsPerResponse}
								onCommit={props.setMaxToolCallsPerResponse}
								min={1}
								max={128}
								step={1}
								decimalScale={0}
								allowDecimal={false}
							/>
							<DraftNumberInput
								label={t("silentToolCallThreshold")}
								description={t("silentToolCallThresholdDesc")}
								value={props.silentToolCallThreshold}
								onCommit={props.setSilentToolCallThreshold}
								min={-1}
								max={1000}
								step={1}
								decimalScale={0}
							/>
							<DraftNumberInput
								label={t("pipelineUnusedToolCallThreshold")}
								description={t("pipelineUnusedToolCallThresholdDesc")}
								value={props.pipelineUnusedToolCallThreshold}
								onCommit={(v) => props.setPipelineUnusedToolCallThreshold(v === 0 ? 1 : v)}
								min={-1}
								max={1000}
								step={1}
								decimalScale={0}
							/>
							<DraftNumberInput
								label={t("behaviorFenceInterval")}
								description={t("behaviorFenceIntervalDesc")}
								value={props.behaviorFenceInterval}
								onCommit={(v) =>
									props.setBehaviorFenceInterval(reminderInterval(v, props.behaviorFenceInterval))
								}
								min={-1}
								max={1000}
								step={1}
								decimalScale={0}
							/>
							<DraftNumberInput
								label={t("tasksReminderInterval")}
								description={t("tasksReminderIntervalDesc")}
								value={props.tasksReminderInterval}
								onCommit={(v) =>
									props.setTasksReminderInterval(reminderInterval(v, props.tasksReminderInterval))
								}
								min={-1}
								max={1000}
								step={1}
								decimalScale={0}
							/>
							<Switch
								label={t("remindEmptyTasks")}
								description={t("remindEmptyTasksDesc")}
								checked={props.remindEmptyTasks}
								onChange={(e) => props.setRemindEmptyTasks(e.currentTarget.checked)}
							/>
							<Switch
								label={t("behaviorFenceAttachTasks")}
								description={t("behaviorFenceAttachTasksDesc")}
								checked={props.behaviorFenceAttachTasks}
								onChange={(e) => props.setBehaviorFenceAttachTasks(e.currentTarget.checked)}
							/>
						</Stack>
					</Accordion.Panel>
				</Accordion.Item>
			</Accordion>
		</Stack>
	);
}

type RetryRule = {
	id: string;
	match?: "error" | "output";
	domain?: string;
	statusCode?: number;
	keyword?: string;
	enabled?: boolean;
	note?: string;
};

function RetryRuleEditor({
	rules,
	onChange,
}: {
	rules: RetryRule[];
	onChange: (v: RetryRule[]) => void;
}) {
	const { t } = useTranslation("settings");
	const [match, setMatch] = useState<"error" | "output">("error");
	const [domain, setDomain] = useState("");
	const [statusCode, setStatusCode] = useState<number | string>("");
	const [keyword, setKeyword] = useState("");
	const [note, setNote] = useState("");
	const isOutputRule = match === "output";

	const handleAdd = () => {
		const id = Math.random().toString(36).slice(2, 10);
		if (isOutputRule) {
			const k = keyword.trim() || undefined;
			if (!k) return;
			onChange([
				...rules,
				{ id, match: "output", keyword: k, note: note.trim() || undefined, enabled: true },
			]);
		} else {
			// Matching runs against the RAW provider message, which has no `Error: ` /
			// `[Error] ` display prefix — strip it so a keyword pasted from an error card
			// can actually fire (see shared/retry-rule-keyword.ts).
			const d = stripErrorDisplayPrefix(domain) || undefined;
			const k = stripErrorDisplayPrefix(keyword) || undefined;
			const sc = typeof statusCode === "number" ? statusCode : undefined;
			if (!d && !sc && !k) return;
			onChange([
				...rules,
				{
					id,
					domain: d,
					statusCode: sc,
					keyword: k,
					note: note.trim() || undefined,
					enabled: true,
				},
			]);
		}
		setDomain("");
		setStatusCode("");
		setKeyword("");
		setNote("");
	};

	const handleRemove = (id: string) => {
		onChange(rules.filter((r) => r.id !== id));
	};

	const handleToggle = (id: string) => {
		onChange(rules.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)));
	};

	return (
		<Stack gap="xs">
			{rules.length === 0 && (
				<Text size="xs" c="dimmed" fs="italic">
					{t("retryRuleEmpty")}
				</Text>
			)}
			{rules.map((rule) => (
				<Paper key={rule.id} p="xs" withBorder>
					<Group gap="xs" wrap="nowrap" align="center">
						<Switch
							size="xs"
							checked={rule.enabled !== false}
							onChange={() => handleToggle(rule.id)}
							style={{ flexShrink: 0 }}
						/>
						<Group gap={4} style={{ flex: 1, minWidth: 0 }} wrap="wrap">
							{rule.match === "output" && (
								<Badge size="xs" variant="light" color="teal">
									{t("retryRuleMatchOutput")}
								</Badge>
							)}
							{rule.domain && (
								<Badge size="xs" variant="light" color="blue">
									{t("retryRuleDomain")}: {rule.domain}
								</Badge>
							)}
							{rule.statusCode && (
								<Badge size="xs" variant="light" color="orange">
									{t("retryRuleStatusCode")}: {rule.statusCode}
								</Badge>
							)}
							{rule.keyword && (
								<Badge size="xs" variant="light" color="grape" style={{ maxWidth: 300 }}>
									<Text size="xs" truncate="end">
										{t("retryRuleKeyword")}: {rule.keyword}
									</Text>
								</Badge>
							)}
							{rule.note && (
								<Text size="xs" c="dimmed" truncate="end" style={{ maxWidth: 200 }}>
									{rule.note}
								</Text>
							)}
						</Group>
						<ActionIcon
							size="xs"
							variant="subtle"
							color="red"
							onClick={() => handleRemove(rule.id)}
						>
							<IconTrash size={14} />
						</ActionIcon>
					</Group>
				</Paper>
			))}
			<Paper p="xs" withBorder>
				<Stack gap="xs">
					<SegmentedControl
						size="xs"
						value={match}
						onChange={(v) => setMatch(v === "output" ? "output" : "error")}
						data={[
							{ label: t("retryRuleMatchError"), value: "error" },
							{ label: t("retryRuleMatchOutput"), value: "output" },
						]}
					/>
					{!isOutputRule && (
						<Group grow>
							<TextInput
								size="xs"
								placeholder={t("retryRuleDomainPlaceholder")}
								value={domain}
								onChange={(e) => setDomain(e.currentTarget.value)}
							/>
							<NumberInput
								size="xs"
								placeholder={t("retryRuleStatusCodePlaceholder")}
								value={statusCode}
								onChange={setStatusCode}
								min={100}
								max={599}
								allowDecimal={false}
							/>
						</Group>
					)}
					<Group grow>
						<TextInput
							size="xs"
							placeholder={
								isOutputRule
									? t("retryRuleOutputKeywordPlaceholder")
									: t("retryRuleKeywordPlaceholder")
							}
							value={keyword}
							onChange={(e) => setKeyword(e.currentTarget.value)}
						/>
						<TextInput
							size="xs"
							placeholder={t("retryRuleNotePlaceholder")}
							value={note}
							onChange={(e) => setNote(e.currentTarget.value)}
						/>
					</Group>
					{isOutputRule && (
						<Text size="xs" c="dimmed">
							{t("retryRuleOutputHint")}
						</Text>
					)}
					<ActionIcon
						variant="light"
						size="sm"
						onClick={handleAdd}
						disabled={
							isOutputRule
								? !keyword.trim()
								: !domain.trim() && !keyword.trim() && typeof statusCode !== "number"
						}
					>
						<IconPlus size={14} />
					</ActionIcon>
				</Stack>
			</Paper>
		</Stack>
	);
}
