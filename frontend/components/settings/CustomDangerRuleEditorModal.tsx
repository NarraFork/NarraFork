/**
 * 单条自定义危险反思规则的编辑/详情弹窗。
 *
 * 由父级用 key 控制重新挂载，所以初始值直接取自 props，不需要状态同步。
 * 保存只把结果交给父级，写回设置草稿仍由设置页底部的保存条统一提交。
 */

import {
	Button,
	Code,
	Group,
	Modal,
	Select,
	Stack,
	Text,
	Textarea,
	TextInput,
} from "@mantine/core";
import {
	CUSTOM_DANGER_RULE_SEVERITIES,
	type CustomDangerRule,
	type CustomDangerRuleSeverity,
	compileCustomDangerPattern,
	MAX_CUSTOM_DANGER_NAME_CHARS,
	MAX_CUSTOM_DANGER_PATTERN_CHARS,
	MAX_CUSTOM_DANGER_PROMPT_CHARS,
} from "@shared/custom-danger-rules";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";

export type CustomDangerRuleEditorMode = "create" | "edit" | "view";

function newRuleId(): string {
	return (
		globalThis.crypto?.randomUUID?.() ?? `rule-${Date.now()}-${Math.random().toString(36).slice(2)}`
	);
}

function DetailField({ label, children }: { label: string; children: ReactNode }) {
	return (
		<Stack gap={2}>
			<Text size="xs" c="dimmed">
				{label}
			</Text>
			{children}
		</Stack>
	);
}

export function CustomDangerRuleEditorModal({
	opened,
	mode,
	rule,
	onClose,
	onSave,
	onEdit,
}: {
	opened: boolean;
	mode: CustomDangerRuleEditorMode;
	/** 详情/编辑时为原规则；新增时为 null。 */
	rule: CustomDangerRule | null;
	onClose: () => void;
	onSave: (rule: CustomDangerRule) => void;
	/** 详情模式下的「编辑」入口，由父级把模式切成 edit。 */
	onEdit: () => void;
}) {
	const { t } = useTranslation("settings");
	const [name, setName] = useState(rule?.name ?? "");
	const [pattern, setPattern] = useState(rule?.pattern ?? "");
	const [severity, setSeverity] = useState<CustomDangerRuleSeverity>(rule?.severity ?? "medium");
	const [prompt, setPrompt] = useState(rule?.prompt ?? "");
	const [attempted, setAttempted] = useState(false);

	const viewing = mode === "view";
	const trimmedPattern = pattern.trim();
	const patternInvalid = !!trimmedPattern && !compileCustomDangerPattern(trimmedPattern);

	const nameError = attempted && !name.trim() ? t("dangerReflectionRuleNameRequired") : null;
	const patternError = patternInvalid
		? t("dangerReflectionRulePatternInvalid")
		: attempted && !trimmedPattern
			? t("dangerReflectionRulePatternRequired")
			: null;
	const promptError = attempted && !prompt.trim() ? t("dangerReflectionRulePromptRequired") : null;

	const submit = () => {
		setAttempted(true);
		if (!name.trim() || !trimmedPattern || patternInvalid || !prompt.trim()) return;
		onSave({
			id: rule?.id ?? newRuleId(),
			name: name.trim(),
			pattern: trimmedPattern,
			severity,
			prompt: prompt.trim(),
			enabled: rule?.enabled ?? true,
		});
	};

	const title = viewing
		? t("dangerReflectionRuleViewTitle")
		: mode === "edit"
			? t("dangerReflectionRuleEditTitle")
			: t("dangerReflectionRuleCreateTitle");

	return (
		<Modal
			opened={opened}
			onClose={onClose}
			title={title}
			size="lg"
			centered
			styles={{ title: { minWidth: 0, wordBreak: "break-word" } }}
		>
			<Stack gap="md">
				{viewing && rule ? (
					<Stack gap="sm">
						<DetailField label={t("dangerReflectionRuleName")}>
							<Text size="sm" style={{ wordBreak: "break-word" }}>
								{rule.name}
							</Text>
						</DetailField>
						<DetailField label={t("dangerReflectionRuleSeverity")}>
							<Text size="sm">{t(`dangerReflectionRuleSeverity_${rule.severity}`)}</Text>
						</DetailField>
						<DetailField label={t("dangerReflectionRulePattern")}>
							<Code block style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
								{rule.pattern}
							</Code>
						</DetailField>
						<DetailField label={t("dangerReflectionRulePrompt")}>
							<Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
								{rule.prompt}
							</Text>
						</DetailField>
					</Stack>
				) : (
					<>
						<TextInput
							label={t("dangerReflectionRuleName")}
							description={t("dangerReflectionRuleNameDesc")}
							placeholder={t("dangerReflectionRuleNamePlaceholder")}
							value={name}
							error={nameError}
							maxLength={MAX_CUSTOM_DANGER_NAME_CHARS}
							onChange={(event) => setName(event.currentTarget.value)}
						/>
						{/* 长正则会整段展开，所以用可自动换行/自增高的多行输入 */}
						<Textarea
							label={t("dangerReflectionRulePattern")}
							description={t("dangerReflectionRulePatternDesc")}
							placeholder="^git (commit|push).*$"
							value={pattern}
							error={patternError}
							maxLength={MAX_CUSTOM_DANGER_PATTERN_CHARS}
							autosize
							minRows={3}
							maxRows={14}
							onChange={(event) => setPattern(event.currentTarget.value)}
							styles={{ input: { fontFamily: "monospace" } }}
						/>
						<Select
							label={t("dangerReflectionRuleSeverity")}
							description={t("dangerReflectionRuleSeverityDesc")}
							value={severity}
							onChange={(value) => setSeverity((value ?? "medium") as CustomDangerRuleSeverity)}
							data={CUSTOM_DANGER_RULE_SEVERITIES.map((value) => ({
								value,
								label: t(`dangerReflectionRuleSeverity_${value}`),
							}))}
							allowDeselect={false}
						/>
						<Textarea
							label={t("dangerReflectionRulePrompt")}
							description={t("dangerReflectionRulePromptDesc")}
							placeholder={t("dangerReflectionRulePromptPlaceholder")}
							value={prompt}
							error={promptError}
							maxLength={MAX_CUSTOM_DANGER_PROMPT_CHARS}
							autosize
							minRows={2}
							onChange={(event) => setPrompt(event.currentTarget.value)}
						/>
					</>
				)}

				<Group justify="flex-end">
					{viewing ? (
						<>
							<Button variant="default" onClick={onClose}>
								{t("close")}
							</Button>
							<Button onClick={onEdit}>{t("dangerReflectionRuleEdit")}</Button>
						</>
					) : (
						<>
							<Button variant="default" onClick={onClose}>
								{t("cancel")}
							</Button>
							<Button onClick={submit}>{t("save")}</Button>
						</>
					)}
				</Group>
			</Stack>
		</Modal>
	);
}
