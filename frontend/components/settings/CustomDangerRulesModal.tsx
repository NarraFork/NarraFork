/**
 * 自定义危险反思规则的列表弹窗（设置 → 智能体行为 → 权限与安全）。
 *
 * 列表只外显名称，其余字段与增删改都在编辑/详情弹窗里完成。改动直接写回设置草稿，
 * 由设置页底部的保存条统一提交，所以这里没有自己的保存按钮，关掉对话框不会丢东西。
 */

import { ActionIcon, Alert, Button, Group, Modal, Stack, Switch, Text } from "@mantine/core";
import { type CustomDangerRule, MAX_CUSTOM_DANGER_RULES } from "@shared/custom-danger-rules";
import { IconEye, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
	CustomDangerRuleEditorModal,
	type CustomDangerRuleEditorMode,
} from "./CustomDangerRuleEditorModal";

type EditorState = {
	mode: CustomDangerRuleEditorMode;
	rule: CustomDangerRule | null;
	/** 每次打开自增，用来重新挂载编辑器、拿到干净的初始值。 */
	seq: number;
};

export function CustomDangerRulesModal({
	opened,
	onClose,
	rules,
	onChange,
}: {
	opened: boolean;
	onClose: () => void;
	rules: CustomDangerRule[];
	onChange: (rules: CustomDangerRule[]) => void;
}) {
	const { t } = useTranslation("settings");
	const [editor, setEditor] = useState<EditorState | null>(null);
	const [editorOpened, setEditorOpened] = useState(false);

	const atLimit = rules.length >= MAX_CUSTOM_DANGER_RULES;

	const openEditor = (mode: CustomDangerRuleEditorMode, rule: CustomDangerRule | null) => {
		setEditor((prev) => ({ mode, rule, seq: (prev?.seq ?? 0) + 1 }));
		setEditorOpened(true);
	};

	const saveRule = (next: CustomDangerRule) => {
		const exists = rules.some((rule) => rule.id === next.id);
		onChange(exists ? rules.map((rule) => (rule.id === next.id ? next : rule)) : [...rules, next]);
		setEditorOpened(false);
	};

	const toggleRule = (id: string, enabled: boolean) => {
		onChange(rules.map((rule) => (rule.id === id ? { ...rule, enabled } : rule)));
	};

	const removeRule = (id: string) => {
		onChange(rules.filter((rule) => rule.id !== id));
	};

	return (
		<Modal
			opened={opened}
			onClose={onClose}
			title={t("dangerReflectionRulesTitle")}
			size="lg"
			centered
		>
			<Stack gap="md">
				<Text size="sm" c="dimmed">
					{t("dangerReflectionRulesDesc")}
				</Text>

				{rules.length === 0 ? (
					<Text size="sm" c="dimmed">
						{t("dangerReflectionRulesEmpty")}
					</Text>
				) : (
					<Stack gap={4}>
						{rules.map((rule) => (
							<Group key={rule.id} gap="xs" wrap="nowrap">
								<Switch
									size="sm"
									checked={rule.enabled}
									onChange={(event) => toggleRule(rule.id, event.currentTarget.checked)}
									aria-label={t("dangerReflectionRuleEnabled")}
								/>
								<Text
									size="sm"
									fw={500}
									truncate
									title={rule.name}
									c={rule.enabled ? undefined : "dimmed"}
									onClick={() => openEditor("view", rule)}
									style={{ flex: 1, minWidth: 0, cursor: "pointer" }}
								>
									{rule.name}
								</Text>
								<Group gap={2} wrap="nowrap">
									<ActionIcon
										variant="subtle"
										size="sm"
										color="gray"
										onClick={() => openEditor("view", rule)}
										aria-label={t("dangerReflectionRuleView")}
									>
										<IconEye size={14} />
									</ActionIcon>
									<ActionIcon
										variant="subtle"
										size="sm"
										onClick={() => openEditor("edit", rule)}
										aria-label={t("dangerReflectionRuleEdit")}
									>
										<IconPencil size={14} />
									</ActionIcon>
									<ActionIcon
										variant="subtle"
										size="sm"
										color="red"
										onClick={() => removeRule(rule.id)}
										aria-label={t("delete")}
									>
										<IconTrash size={14} />
									</ActionIcon>
								</Group>
							</Group>
						))}
					</Stack>
				)}

				<Alert color={atLimit ? "yellow" : "blue"} variant="light">
					{atLimit
						? t("dangerReflectionRuleLimit", { max: MAX_CUSTOM_DANGER_RULES })
						: t("dangerReflectionRuleHint")}
				</Alert>

				<Group justify="space-between">
					<Button
						variant="light"
						leftSection={<IconPlus size={14} />}
						onClick={() => openEditor("create", null)}
						disabled={atLimit}
					>
						{t("dangerReflectionRuleAdd")}
					</Button>
					<Button variant="default" onClick={onClose}>
						{t("close")}
					</Button>
				</Group>
			</Stack>

			{editor && (
				<CustomDangerRuleEditorModal
					key={editor.seq}
					opened={editorOpened}
					mode={editor.mode}
					rule={editor.rule}
					onClose={() => setEditorOpened(false)}
					onSave={saveRule}
					onEdit={() => openEditor("edit", editor.rule)}
				/>
			)}
		</Modal>
	);
}
