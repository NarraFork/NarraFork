import { api } from "@frontend/lib/api";
import {
	DISK_SAFETY_MAX_MB,
	DISK_SAFETY_MODES,
	type DiskSafetyDraft,
	type DiskSafetyMode,
	type DiskSafetyProblem,
	type DiskSafetyThreshold,
	type DiskSafetyValues,
	formatDiskSize,
	resolveDiskSafetyDraft,
} from "@frontend/lib/disk-safety-form";
import { Alert, Button, Group, NumberInput, Paper, Radio, Stack, Text } from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";

/**
 * What NarraFork does when the data disk is nearly full (`settings.diskSafety`). Edits stay local
 * until Save; Save sends only the fields that differ from the stored values.
 */
export function DiskSafetyCard() {
	const { t } = useTranslation("settings");
	const client = useQueryClient();
	const [draft, setDraft] = useState<DiskSafetyDraft>({});
	const settings = useQuery({
		queryKey: ["settings"],
		queryFn: ({ signal }) => api.getSettings({ signal }),
	});
	const disk = useQuery({
		queryKey: ["storage", "disk-space"],
		queryFn: ({ signal }) => api.getStorageDiskSpace(signal),
	});
	const save = useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: (patch: Partial<DiskSafetyValues>) => api.updateSettings({ diskSafety: patch }),
		onMutate: () => client.cancelQueries({ queryKey: ["settings"] }),
		onSuccess: (data) => {
			client.setQueryData(["settings"], data);
			setDraft({});
		},
	});
	const current = settings.data?.diskSafety as DiskSafetyValues | undefined;
	const space = disk.data?.space;

	const form = current && resolveDiskSafetyDraft(current, draft);

	const problemText = (problem: DiskSafetyProblem, stored: DiskSafetyValues) => {
		switch (problem) {
			case "range":
				return t("diskSafetyRange", { max: DISK_SAFETY_MAX_MB });
			case "belowCritical":
				return t("diskSafetyBlockTooLow", { critical: stored.criticalFreeMb });
			case "belowBlock":
				return t("diskSafetyWarningTooLow", { block: draft.blockFreeMb ?? stored.blockFreeMb });
		}
	};

	const threshold = (field: DiskSafetyThreshold, label: string, hints: string[]) => {
		if (!current || !form) return null;
		const mb = form.values[field];
		const problem = form.problems[field];
		return (
			<Group justify="space-between" align="flex-start" wrap="nowrap" data-disk-threshold={field}>
				<div>
					<Text size="sm">{label}</Text>
					{hints.map((hint) => (
						<Text key={hint} size="xs" c="dimmed">
							{hint}
						</Text>
					))}
				</div>
				<Stack gap={2} align="flex-end">
					<Group gap={6} wrap="nowrap">
						<NumberInput
							aria-label={label}
							size="xs"
							w={110}
							min={0}
							max={DISK_SAFETY_MAX_MB}
							allowDecimal={false}
							allowNegative={false}
							clampBehavior="none"
							value={mb}
							disabled={save.isPending}
							error={!!problem}
							onChange={(next) => setDraft((previous) => ({ ...previous, [field]: next }))}
						/>
						<Text size="xs" c="dimmed">
							MB
						</Text>
					</Group>
					{problem ? (
						<Text size="xs" c="red" ta="right">
							{problemText(problem, current)}
						</Text>
					) : (
						Number(mb) >= 1024 && (
							<Text size="xs" c="dimmed">
								= {formatDiskSize(Number(mb) * 1024 * 1024)}
							</Text>
						)
					)}
				</Stack>
			</Group>
		);
	};

	return (
		<Paper p="sm" withBorder radius="sm" data-disk-safety>
			<Stack gap="sm">
				<div>
					<Text fw={500} size="sm">
						{t("diskSafetyTitle")}
					</Text>
					<Text size="xs" c="dimmed">
						{t("diskSafetyDescription")}
					</Text>
				</div>
				{disk.data && (
					<Text size="sm" c={space ? undefined : "orange"} data-disk-free>
						{space
							? t("diskSafetyFree", {
									free: formatDiskSize(space.freeBytes),
									total: formatDiskSize(space.totalBytes),
								})
							: t("diskSafetyFreeUnknown")}
					</Text>
				)}
				{disk.error && (
					<Text size="xs" c="red">
						{disk.error.message}
					</Text>
				)}
				{current && form && (
					<>
						<Radio.Group
							label={t("diskSafetyMode")}
							size="sm"
							value={form.mode}
							onChange={(next) =>
								setDraft((previous) => ({ ...previous, mode: next as DiskSafetyMode }))
							}
						>
							<Stack gap={6} mt={6}>
								{DISK_SAFETY_MODES.map((option) => (
									<Radio
										key={option}
										size="xs"
										value={option}
										label={t(`diskSafetyMode_${option}`)}
										disabled={save.isPending}
									/>
								))}
							</Stack>
						</Radio.Group>
						{form.mode === "off" && (
							<Alert color="orange" p="xs">
								{t("diskSafetyOffRisk")}
							</Alert>
						)}
						{form.mode !== "off" &&
							threshold("warningFreeMb", t("diskSafetyWarning"), [
								t("diskSafetyWarningHint"),
								...(current.warningFreePercent > 0
									? [t("diskSafetyWarningPercent", { percent: current.warningFreePercent })]
									: []),
							])}
						{form.mode === "enforce" &&
							threshold("blockFreeMb", t("diskSafetyBlock"), [
								t("diskSafetyBlockHint", { critical: current.criticalFreeMb }),
							])}
						<Group gap="xs">
							<Button
								size="xs"
								disabled={!form.canSave}
								loading={save.isPending}
								onClick={() => save.mutate(form.patch)}
							>
								{t("save")}
							</Button>
							{Object.keys(draft).length > 0 && !save.isPending && (
								<Button size="xs" variant="subtle" color="gray" onClick={() => setDraft({})}>
									{t("unsavedDiscard")}
								</Button>
							)}
						</Group>
					</>
				)}
				{save.error && (
					<Text size="xs" c="red">
						{save.error.message}
					</Text>
				)}
				{settings.isError && (
					<Group gap="xs">
						<Text size="xs" c="red">
							{t("diskSafetyLoadFailed")}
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
