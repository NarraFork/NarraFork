/**
 * Settings card for per-category default file openers and custom external openers
 * (VS Code, code-insiders, IDEA, …). Stored per account in `fileOpenConfig`.
 */

import { Alert, Badge, Box, Button, Group, Select, Stack, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
	buildFileOpenerCommandPreview,
	DEFAULT_FILE_OPEN_CONFIG,
	FILE_OPEN_CATEGORIES,
	FILE_OPENER_PRESETS,
	type FileOpenCategory,
	type FileOpenConfig,
	INTERNAL_FILE_OPENER_ID,
	normalizeFileOpenConfig,
	SYSTEM_FILE_OPENER_ID,
} from "@shared/file-open";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useUserPreferences } from "../../hooks/useUserPreferences";
import { api } from "../../lib/api";
import {
	addOrUpdateOpener,
	removeCustomOpener,
	validateFileOpenerDraft,
	withCategoryDefault,
} from "./file-open-settings-model";
import { SettingsCard } from "./SettingsCard";

const CATEGORY_LABEL_KEYS: Record<FileOpenCategory, string> = {
	text: "fileOpenCategoryText",
	markdown: "fileOpenCategoryMarkdown",
	image: "fileOpenCategoryImage",
	pdf: "fileOpenCategoryPdf",
	document: "fileOpenCategoryDocument",
	archive: "fileOpenCategoryArchive",
	other: "fileOpenCategoryOther",
};

export function FileOpenSettingsCard() {
	const { t } = useTranslation("settings");
	const { data: userPrefs } = useUserPreferences();
	const [config, setConfig] = useState<FileOpenConfig>(DEFAULT_FILE_OPEN_CONFIG);
	const [saving, setSaving] = useState(false);

	const [editingId, setEditingId] = useState<string | null>(null);
	const [label, setLabel] = useState("");
	const [command, setCommand] = useState("");
	const [args, setArgs] = useState("{path}");
	const [formError, setFormError] = useState<string | null>(null);

	// Sync from the account preference once loaded (and after external updates).
	const loadedKey = JSON.stringify(
		(userPrefs as { fileOpenConfig?: unknown } | undefined)?.fileOpenConfig ?? null,
	);
	useEffect(() => {
		if (userPrefs?.fileOpenConfig !== undefined) {
			setConfig(normalizeFileOpenConfig(userPrefs.fileOpenConfig));
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [loadedKey]);

	const persist = async (next: FileOpenConfig): Promise<boolean> => {
		setSaving(true);
		try {
			await api.updateUIPreferences({ fileOpenConfig: next });
			setConfig(next);
			const { queryClient } = await import("../../lib/query-client");
			await queryClient.invalidateQueries({ queryKey: ["user-preferences"] });
			notifications.show({ color: "teal", message: t("fileOpenSaved") });
			return true;
		} catch (error) {
			notifications.show({
				color: "red",
				title: t("fileOpenSaveFailed"),
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		} finally {
			setSaving(false);
		}
	};

	const selectOptions = [
		{ value: INTERNAL_FILE_OPENER_ID, label: t("fileOpenInternal") },
		{ value: SYSTEM_FILE_OPENER_ID, label: t("fileOpenSystem") },
		...config.openers.map((opener) => ({ value: opener.id, label: opener.label })),
	];

	const resetForm = () => {
		setEditingId(null);
		setLabel("");
		setCommand("");
		setArgs("{path}");
		setFormError(null);
	};

	const applyPreset = (preset: { label: string; command: string; args: string }) => {
		setEditingId(null);
		setLabel(preset.label);
		setCommand(preset.command);
		setArgs(preset.args);
		setFormError(null);
	};

	const submitForm = async () => {
		const errKind = validateFileOpenerDraft(
			{ label, command, args },
			!editingId,
			config.openers.length,
		);
		if (errKind) {
			setFormError(
				errKind === "limit"
					? t("fileOpenEmpty")
					: errKind === "label"
						? t("fileOpenValidationLabel")
						: errKind === "command"
							? t("fileOpenValidationCommand")
							: t("fileOpenValidationArgs"),
			);
			return;
		}
		setFormError(null);
		const next = addOrUpdateOpener(config, { label, command, args }, editingId);
		if ((await persistResult(next)) !== false) resetForm();
	};

	const removeOpener = async (id: string) => {
		if (editingId === id) resetForm();
		await persist(removeCustomOpener(config, id));
	};

	return (
		<SettingsCard
			id="file-open-settings"
			title={t("fileOpenCardTitle")}
			description={t("fileOpenCardDesc")}
		>
			<Stack gap="xs">
				{FILE_OPEN_CATEGORIES.map((category) => (
					<Group key={category} justify="space-between" wrap="nowrap" align="center">
						<Text size="sm">{t(CATEGORY_LABEL_KEYS[category])}</Text>
						<Select
							size="xs"
							w={240}
							maw="60%"
							data-category-select={category}
							aria-label={t(CATEGORY_LABEL_KEYS[category])}
							value={config.defaults[category] ?? INTERNAL_FILE_OPENER_ID}
							data={selectOptions}
							disabled={saving}
							onChange={(value) => {
								if (!value) return;
								void persist(withCategoryDefault(config, category, value));
							}}
						/>
					</Group>
				))}
			</Stack>

			<Stack gap="xs" mt="sm">
				<Text size="sm" fw={600}>
					{t("fileOpenCustomOpenersTitle")}
				</Text>
				<Text size="xs" c="dimmed">
					{t("fileOpenCustomOpenersDesc")}
				</Text>
				<Text size="xs" c="dimmed">
					{t("fileOpenLocalOnlyNote")}
				</Text>

				{config.openers.length === 0 ? (
					<Text size="xs" c="dimmed">
						{t("fileOpenEmpty")}
					</Text>
				) : (
					<Stack gap={6}>
						{config.openers.map((opener) => (
							<Group
								key={opener.id}
								justify="space-between"
								wrap="nowrap"
								py={4}
								px="xs"
								bg="var(--mantine-color-default-hover)"
								style={{ borderRadius: "var(--mantine-radius-xs)" }}
							>
								<Box style={{ minWidth: 0, flex: 1 }}>
									<Group gap="xs">
										<Text size="sm" fw={500}>
											{opener.label}
										</Text>
										<Badge size="xs" variant="light">
											{opener.command}
										</Badge>
									</Group>
									<Text size="xs" c="dimmed" style={{ wordBreak: "break-all" }}>
										{buildFileOpenerCommandPreview(opener)}
									</Text>
								</Box>
								<Group gap="xs" wrap="nowrap">
									<Button
										size="compact-xs"
										variant="subtle"
										disabled={saving}
										onClick={() => {
											setEditingId(opener.id);
											setLabel(opener.label);
											setCommand(opener.command);
											setArgs(opener.args);
											setFormError(null);
										}}
									>
										{t("fileOpenEdit")}
									</Button>
									<Button
										size="compact-xs"
										variant="subtle"
										color="red"
										disabled={saving}
										aria-label={`${t("fileOpenDelete")} ${opener.label}`}
										leftSection={<IconTrash size={12} />}
										onClick={() => void removeOpener(opener.id)}
									>
										{t("fileOpenDelete")}
									</Button>
								</Group>
							</Group>
						))}
					</Stack>
				)}

				<Group gap="xs" wrap="wrap" mt="xs">
					<Text size="xs" c="dimmed">
						{t("fileOpenAddPreset")}
					</Text>
					{FILE_OPENER_PRESETS.map((preset) => (
						<Button
							key={preset.command}
							size="compact-xs"
							variant="light"
							data-preset={preset.command}
							onClick={() => applyPreset(preset)}
						>
							{preset.label}
						</Button>
					))}
				</Group>

				<Stack gap="xs" mt="xs">
					<Text size="sm" fw={500}>
						{editingId ? t("fileOpenFormTitleEdit") : t("fileOpenFormTitleAdd")}
					</Text>
					<Group grow wrap="wrap">
						<TextInput
							size="xs"
							label={t("fileOpenLabel")}
							placeholder={t("fileOpenLabelPlaceholder")}
							value={label}
							onChange={(e) => setLabel(e.currentTarget.value)}
						/>
						<TextInput
							size="xs"
							label={t("fileOpenCommand")}
							placeholder={t("fileOpenCommandPlaceholder")}
							value={command}
							onChange={(e) => setCommand(e.currentTarget.value)}
						/>
					</Group>
					<TextInput
						size="xs"
						label={t("fileOpenArgs")}
						placeholder={t("fileOpenArgsPlaceholder")}
						description={t("fileOpenArgsHelp")}
						value={args}
						onChange={(e) => setArgs(e.currentTarget.value)}
					/>
					<Text size="xs" c="dimmed">
						{t("fileOpenPreviewLabel")}:{" "}
						{buildFileOpenerCommandPreview({ command: command || "code", args })}
					</Text>
					{formError && (
						<Alert color="red" variant="light" py={6}>
							<Text size="xs">{formError}</Text>
						</Alert>
					)}
					<Group justify="flex-end">
						{editingId && (
							<Button size="xs" variant="default" onClick={resetForm}>
								{t("fileOpenCancel")}
							</Button>
						)}
						<Button
							size="xs"
							leftSection={<IconPlus size={14} />}
							loading={saving}
							data-submit-opener
							onClick={() => void submitForm()}
						>
							{editingId ? t("fileOpenSave") : t("fileOpenAdd")}
						</Button>
					</Group>
				</Stack>
			</Stack>
		</SettingsCard>
	);
}
