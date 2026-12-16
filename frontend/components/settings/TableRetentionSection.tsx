import { api } from "@frontend/lib/api";
import { Button, Group, Loader, NumberInput, Paper, Stack, Text } from "@mantine/core";
import {
	isValidTableRetentionValue,
	TABLE_RETENTION_SETTING_BOUNDS,
	TABLE_RETENTION_SETTING_FIELDS,
	type TableRetentionSettingField,
	type TableRetentionSettings,
} from "@shared/table-retention";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";

type Draft = Partial<Record<TableRetentionSettingField, number | string>>;

const unitOf = (field: TableRetentionSettingField) =>
	field === "scheduledTaskRunsKeepLatest" ? "Runs" : "Days";

/**
 * Windows of the background cleanup of append-only tables (`settings.tableRetention`). Edits stay
 * local until Save; Save sends only the fields that differ from the stored values.
 */
export function TableRetentionSection() {
	const { t } = useTranslation("settings");
	const client = useQueryClient();
	const [draft, setDraft] = useState<Draft>({});
	const settings = useQuery({
		queryKey: ["settings"],
		queryFn: ({ signal }) => api.getSettings({ signal }),
	});
	const current = settings.data?.tableRetention as TableRetentionSettings | undefined;
	const defaults = settings.data?.tableRetentionDefaults as TableRetentionSettings | undefined;
	const save = useMutation({
		scope: { id: "table-retention-settings" },
		mutationFn: (patch: Partial<TableRetentionSettings>) =>
			api.updateSettings({ tableRetention: patch }),
		onMutate: () => client.cancelQueries({ queryKey: ["settings"] }),
		onSuccess: (data) => {
			client.setQueryData(["settings"], data);
			setDraft({});
		},
	});
	// On PostgreSQL the cleanup job does not run, so the windows would be stored but never applied.
	const inactive = settings.data?.tableRetentionActive === false;
	const unavailable = !current || !defaults || inactive;

	const shown = (field: TableRetentionSettingField) => draft[field] ?? current?.[field] ?? "";
	const invalid = TABLE_RETENTION_SETTING_FIELDS.filter(
		(field) => field in draft && !isValidTableRetentionValue(field, draft[field]),
	);
	const patch: Partial<TableRetentionSettings> = {};
	for (const field of TABLE_RETENTION_SETTING_FIELDS) {
		const value = draft[field];
		if (current && typeof value === "number" && value !== current[field]) patch[field] = value;
	}
	const dirty = Object.keys(patch).length > 0;
	const atDefaults =
		!!defaults && TABLE_RETENTION_SETTING_FIELDS.every((field) => shown(field) === defaults[field]);

	return (
		<Paper p="sm" withBorder radius="sm" data-table-retention>
			<Stack gap="sm">
				<div>
					<Text fw={500} size="sm">
						{t("tableRetentionTitle")}
					</Text>
					<Text size="xs" c="dimmed">
						{t("tableRetentionDescription")}
					</Text>
					{inactive && (
						<Text size="xs" c="orange" data-table-retention-inactive>
							{t("tableRetentionInactive")}
						</Text>
					)}
				</div>
				{TABLE_RETENTION_SETTING_FIELDS.map((field) => {
					const { min, max } = TABLE_RETENTION_SETTING_BOUNDS[field];
					const unit = unitOf(field);
					return (
						<Group
							key={field}
							justify="space-between"
							align="flex-start"
							wrap="nowrap"
							data-table-retention-field={field}
						>
							<div>
								<Text size="sm">{t(`tableRetentionField_${field}`)}</Text>
								<Text size="xs" c="dimmed">
									{t(`tableRetentionFieldDescription_${field}`)}
								</Text>
								{defaults && (
									<Text size="xs" c="dimmed" data-table-retention-default>
										{t(`tableRetentionDefault${unit}`, { value: defaults[field] })}
									</Text>
								)}
							</div>
							<Group gap={6} wrap="nowrap" align="center">
								<NumberInput
									aria-label={t(`tableRetentionField_${field}`)}
									size="xs"
									w={100}
									min={min}
									max={max}
									allowDecimal={false}
									allowNegative={false}
									clampBehavior="none"
									value={shown(field)}
									disabled={unavailable || save.isPending}
									error={
										invalid.includes(field) ? t("tableRetentionRange", { min, max }) : undefined
									}
									onChange={(value) => setDraft((previous) => ({ ...previous, [field]: value }))}
								/>
								<Text size="xs" c="dimmed" w={32}>
									{t(`tableRetentionUnit${unit}`)}
								</Text>
							</Group>
						</Group>
					);
				})}
				<Group gap="xs">
					<Button
						size="xs"
						disabled={unavailable || !dirty || invalid.length > 0}
						loading={save.isPending}
						onClick={() => save.mutate(patch)}
					>
						{t("tableRetentionSave")}
					</Button>
					<Button
						size="xs"
						variant="subtle"
						disabled={unavailable || save.isPending || atDefaults}
						onClick={() => defaults && setDraft({ ...defaults })}
					>
						{t("tableRetentionReset")}
					</Button>
					{Object.keys(draft).length > 0 && !save.isPending && !inactive && (
						<Button size="xs" variant="subtle" color="gray" onClick={() => setDraft({})}>
							{t("tableRetentionDiscard")}
						</Button>
					)}
					{save.isPending && <Loader size={12} />}
				</Group>
				{save.error && (
					<Text size="xs" c="red">
						{save.error.message}
					</Text>
				)}
				{settings.isError && (
					<Group gap="xs">
						<Text size="xs" c="red">
							{t("tableRetentionLoadFailed")}
						</Text>
						<Button size="compact-xs" variant="subtle" onClick={() => void settings.refetch()}>
							{t("storageHealthRetry")}
						</Button>
					</Group>
				)}
			</Stack>
		</Paper>
	);
}
