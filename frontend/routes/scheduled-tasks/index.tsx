import { MobileNavButton } from "@frontend/components/nav/MobileNavButton";
import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Chip,
	Container,
	Group,
	Modal,
	NumberInput,
	Paper,
	SegmentedControl,
	Select,
	Stack,
	Switch,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import { DatePickerInput, DateTimePicker } from "@mantine/dates";
import { useDisclosure } from "@mantine/hooks";
import { type Locale, LOCALE_OPTIONS } from "@shared/i18n-locales";
import {
	hasScheduledTaskEnded,
	isOnceSchedule,
	SCHEDULED_RUNS_LEFT_MAX,
} from "@shared/scheduled-task-limits";
import {
	IconAlertTriangle,
	IconBrush,
	IconChevronRight,
	IconClock,
	IconFolder,
	IconFolderOpen,
	IconHistory,
	IconMessage,
	IconPencil,
	IconPlayerPlay,
	IconPlus,
	IconTrash,
} from "@tabler/icons-react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SessionSelect } from "../../components/artifacts/ArtifactSelectors";
import { deviceSelectData, LOCAL_DEVICE } from "../../components/common/device-directory-options";
import { DeviceDirectoryModal } from "../../components/common/DeviceDirectoryPicker";
import { DirectoryPicker } from "../../components/common/DirectoryPicker";
import { RunStatusBadge } from "../../components/scheduled-tasks/RunStatusBadge";
import { ScheduleText } from "../../components/scheduled-tasks/ScheduleText";
import { useAllModels } from "../../hooks/useModels";
import { useNarrator } from "../../hooks/useNarrator";
import { useProjects } from "../../hooks/useProjects";
import {
	useCleanupScheduledTask,
	useCreateScheduledTask,
	useDeleteScheduledTask,
	useRunScheduledTask,
	useScheduledTasks,
	useToggleScheduledTask,
	useUpdateScheduledTask,
} from "../../hooks/useScheduledTasks";
import { useWorkspaceDevices } from "../../hooks/useWorkspaceContext";
import { api, type ScheduledTask, type ScheduledTaskInput } from "../../lib/api";
import { REMOTE_BUILD } from "../../lib/build-target";
import { FOLLOW_DEFAULT_MODEL } from "../../lib/constants";
import {
	type CronPresetState,
	cronToPreset,
	DEFAULT_CRON_PRESET,
	presetToCron,
} from "../../lib/cron-presets";
import { formatRelativeTime } from "../../lib/format";
import { formatLocaleDateTime } from "../../lib/intl-format";

const MODEL_SELECT_OPTION_LIMIT = 100;

export const Route = createFileRoute("/scheduled-tasks/")({
	component: ScheduledTasksPage,
});

interface TaskDraft {
	name: string;
	prompt: string;
	systemPrompt: string;
	model: string;
	permissionMode: string;
	locale: Locale;
	runContext: "standalone" | "project";
	/** Execution device id; `LOCAL_DEVICE` means this server. */
	deviceId: string;
	cwd: string;
	projectId: string;
	narratorMode: ScheduledTask["narratorMode"];
	/** The chosen session, for `existing`. */
	narratorId: string | null;
	cleanupMode: "none" | "keepLatestN" | "olderThanDays";
	cleanupValue: number;
	enabled: boolean;
	timezone: string;
	/** "": no limit */
	runsLeft: number | "";
	endsOn: string | null;
}

const EMPTY_DRAFT: TaskDraft = {
	name: "",
	prompt: "",
	systemPrompt: "",
	model: "",
	permissionMode: "bypassPermissions",
	locale: "zh-CN",
	runContext: "standalone",
	deviceId: LOCAL_DEVICE,
	cwd: "",
	projectId: "",
	narratorMode: "new",
	narratorId: null,
	cleanupMode: "none",
	cleanupValue: 20,
	enabled: true,
	timezone: "",
	runsLeft: "",
	endsOn: null,
};

function draftFromTask(task: ScheduledTask): TaskDraft {
	return {
		name: task.name,
		prompt: task.prompt,
		systemPrompt: task.systemPrompt ?? "",
		model: task.model ?? "",
		permissionMode: task.permissionMode,
		locale: task.locale,
		// The server reads legacy chapter tasks as project tasks.
		runContext: task.runContext === "standalone" ? "standalone" : "project",
		deviceId: task.deviceId ?? LOCAL_DEVICE,
		cwd: task.cwd ?? "",
		projectId: task.projectId ?? "",
		narratorMode: task.narratorMode,
		narratorId: task.narratorMode === "existing" ? task.reuseNarratorId : null,
		cleanupMode: task.cleanupPolicy?.mode ?? "none",
		cleanupValue:
			task.cleanupPolicy?.mode === "keepLatestN"
				? task.cleanupPolicy.keepLatestN
				: task.cleanupPolicy?.mode === "olderThanDays"
					? task.cleanupPolicy.olderThanDays
					: 20,
		enabled: task.enabled,
		timezone: task.timezone ?? "",
		// An ended task has none left: the field is empty again, for a new round. A task that runs
		// once has no count of its own.
		runsLeft: isOnceSchedule(task.cronExpr) ? "" : task.runsLeft || "",
		endsOn: task.endsOn,
	};
}

/** What a save changes about when the task runs. The rest stays out: a run may have moved it. */
function scheduleInput(
	input: ScheduledTaskInput,
	task: ScheduledTask,
): Partial<ScheduledTaskInput> {
	const { cronExpr, timezone, runsLeft, endsOn, enabled, ...rest } = input;
	const cronChanged = cronExpr !== task.cronExpr || timezone !== task.timezone;
	const runsChanged = runsLeft !== (task.runsLeft || null);
	const endChanged = endsOn !== task.endsOn;
	const restarts = hasScheduledTaskEnded(task) && (cronChanged || runsChanged || endChanged);
	return {
		...rest,
		...(cronChanged && { cronExpr, timezone }),
		...(runsChanged && { runsLeft }),
		...(endChanged && { endsOn }),
		...((restarts || enabled !== task.enabled) && { enabled: restarts || enabled }),
	};
}

function ScheduledTasksPage() {
	const { t } = useTranslation("scheduledTasks");
	const { t: tc } = useTranslation("common");
	const navigate = useNavigate();
	const { data: tasks = [], isLoading } = useScheduledTasks();

	const createMutation = useCreateScheduledTask();
	const updateMutation = useUpdateScheduledTask();
	const toggleMutation = useToggleScheduledTask();
	const runMutation = useRunScheduledTask();
	const deleteMutation = useDeleteScheduledTask();
	const cleanupMutation = useCleanupScheduledTask();
	const [cleanupTask, setCleanupTask] = useState<ScheduledTask | null>(null);

	const [editOpened, { open: openEdit, close: closeEdit }] = useDisclosure(false);
	const [deleteOpened, { open: openDelete, close: closeDelete }] = useDisclosure(false);
	const [editingTask, setEditingTask] = useState<ScheduledTask | null>(null);
	const [deletingTask, setDeletingTask] = useState<ScheduledTask | null>(null);
	const [draft, setDraft] = useState<TaskDraft>(EMPTY_DRAFT);
	const [preset, setPreset] = useState<CronPresetState>(DEFAULT_CRON_PRESET);

	const cronExpr = useMemo(() => presetToCron(preset), [preset]);

	const startCreate = useCallback(() => {
		setEditingTask(null);
		setDraft(EMPTY_DRAFT);
		setPreset(DEFAULT_CRON_PRESET);
		openEdit();
	}, [openEdit]);

	const startEdit = useCallback(
		(task: ScheduledTask) => {
			setEditingTask(task);
			setDraft(draftFromTask(task));
			setPreset(cronToPreset(task.cronExpr));
			openEdit();
		},
		[openEdit],
	);

	const buildInput = useCallback((): ScheduledTaskInput => {
		const isProject = draft.runContext === "project";
		return {
			name: draft.name.trim(),
			cronExpr,
			timezone: draft.timezone.trim() || null,
			prompt: draft.prompt,
			systemPrompt: draft.systemPrompt.trim() || null,
			model: draft.model.trim() || null,
			permissionMode: draft.permissionMode,
			locale: draft.locale,
			runContext: draft.runContext,
			// Null, not "local": the server keeps one representation for this server.
			deviceId: draft.deviceId === LOCAL_DEVICE ? null : draft.deviceId,
			cwd: draft.cwd.trim() || null,
			projectId: isProject ? draft.projectId || null : null,
			narratorMode: draft.narratorMode,
			cleanupPolicy:
				draft.cleanupMode === "none"
					? { mode: "none" }
					: draft.cleanupMode === "keepLatestN"
						? { mode: "keepLatestN", keepLatestN: draft.cleanupValue }
						: { mode: "olderThanDays", olderThanDays: draft.cleanupValue },
			enabled: draft.enabled,
			// A task that runs once needs neither.
			runsLeft: preset.kind === "once" ? null : draft.runsLeft || null,
			endsOn: preset.kind === "once" ? null : draft.endsOn,
			// The chosen session has a directory and a history of its own.
			...(draft.narratorMode === "existing" && {
				narratorId: draft.narratorId ?? undefined,
				runContext: "standalone",
				projectId: null,
				deviceId: null,
				cwd: null,
				cleanupPolicy: { mode: "none" },
			}),
		};
	}, [draft, cronExpr, preset.kind]);

	const handleSave = useCallback(() => {
		const input = buildInput();
		if (editingTask) {
			updateMutation.mutate(
				{ id: editingTask.id, data: scheduleInput(input, editingTask) },
				{ onSuccess: closeEdit },
			);
		} else {
			createMutation.mutate(input, { onSuccess: closeEdit });
		}
	}, [buildInput, editingTask, updateMutation, createMutation, closeEdit]);

	const confirmDelete = useCallback(() => {
		if (!deletingTask) return;
		deleteMutation.mutate(deletingTask.id, { onSuccess: closeDelete });
	}, [deletingTask, deleteMutation, closeDelete]);

	const projectModeValid = draft.runContext !== "project" || !!draft.projectId;
	// A remote run has no honest default directory: this server's paths do not exist there.
	const deviceTargetValid = draft.deviceId === LOCAL_DEVICE || !!draft.cwd.trim();
	const saveDisabled =
		!draft.name.trim() ||
		!draft.prompt.trim() ||
		!cronExpr ||
		(draft.narratorMode === "existing"
			? !draft.narratorId
			: !projectModeValid || !deviceTargetValid);

	// Device names for the task rows. Same source as the pickers, resolved once per page.
	const devicesQuery = useWorkspaceDevices(null, !REMOTE_BUILD);
	const deviceNames = useMemo(
		() => new Map((devicesQuery.data?.devices ?? []).map((device) => [device.id, device.name])),
		[devicesQuery.data],
	);

	return (
		<Container size="md" py="lg">
			<style>
				{`.scheduled-task-row-open{padding:6px 8px;margin:-6px -8px;transition:background-color 120ms ease;}
				.scheduled-task-row-open:hover{background-color:var(--mantine-color-default-hover);}`}
			</style>
			<Group justify="space-between" mb="md" align="flex-start">
				<Stack gap={4}>
					<Group gap="xs" wrap="nowrap">
						<MobileNavButton />
						<IconClock size={22} />
						<Title order={2}>{t("title")}</Title>
					</Group>
					<Text size="sm" c="dimmed">
						{t("subtitle")}
					</Text>
				</Stack>
				<Button leftSection={<IconPlus size={16} />} onClick={startCreate}>
					{t("createTask")}
				</Button>
			</Group>

			{isLoading ? (
				<Text c="dimmed">{t("loading")}</Text>
			) : tasks.length === 0 ? (
				<Paper withBorder p="xl" ta="center">
					<Text c="dimmed">{t("empty")}</Text>
				</Paper>
			) : (
				<Stack gap="sm">
					{tasks.map((task) => (
						<TaskRow
							key={task.id}
							task={task}
							deviceName={
								task.deviceId ? (deviceNames.get(task.deviceId) ?? task.deviceId) : undefined
							}
							onEdit={() => startEdit(task)}
							onDelete={() => {
								setDeletingTask(task);
								openDelete();
							}}
							onToggle={(enabled) => toggleMutation.mutate({ id: task.id, enabled })}
							onRun={() => runMutation.mutate(task.id)}
							onCleanup={() => {
								cleanupMutation.reset();
								setCleanupTask(task);
							}}
							onDetails={() =>
								navigate({ to: "/scheduled-tasks/$taskId", params: { taskId: task.id } })
							}
							onOpenNarrator={(narratorId) =>
								navigate({ to: "/narrators/$narratorId", params: { narratorId } })
							}
							running={runMutation.isPending && runMutation.variables === task.id}
						/>
					))}
				</Stack>
			)}

			<Modal
				opened={!!cleanupTask}
				onClose={() => setCleanupTask(null)}
				title={t("cleanupNow")}
				centered
			>
				<Stack>
					<Alert color="orange">{t("cleanupWarning")}</Alert>
					<Text size="sm">{t("cleanupConfirm", { name: cleanupTask?.name })}</Text>
					{cleanupTask?.cleanupPolicy?.mode === "none" && (
						<Text size="sm">{t("cleanupDisabled")}</Text>
					)}
					{cleanupMutation.data && (
						<Text size="sm">{t("cleanupResult", { ...cleanupMutation.data })}</Text>
					)}
					{cleanupMutation.error && (
						<Text c="red" size="sm">
							{cleanupMutation.error.message}
						</Text>
					)}
					<Button
						color="orange"
						loading={cleanupMutation.isPending}
						disabled={!cleanupTask || cleanupTask.cleanupPolicy?.mode === "none"}
						onClick={() => cleanupTask && cleanupMutation.mutate(cleanupTask.id)}
					>
						{t("cleanupNow")}
					</Button>
				</Stack>
			</Modal>

			<TaskFormModal
				opened={editOpened}
				onClose={closeEdit}
				editingTask={editingTask}
				draft={draft}
				setDraft={setDraft}
				preset={preset}
				setPreset={setPreset}
				cronExpr={cronExpr}
				onSave={handleSave}
				saveDisabled={saveDisabled}
				saving={createMutation.isPending || updateMutation.isPending}
			/>

			<Modal
				opened={deleteOpened}
				onClose={closeDelete}
				title={t("deleteTitle")}
				size="sm"
				centered
			>
				<Stack>
					<Text size="sm">{t("deleteConfirm", { name: deletingTask?.name ?? "" })}</Text>
					<Group justify="flex-end" gap="xs">
						<Button variant="subtle" onClick={closeDelete}>
							{tc("cancel")}
						</Button>
						<Button color="red" onClick={confirmDelete} loading={deleteMutation.isPending}>
							{tc("delete")}
						</Button>
					</Group>
				</Stack>
			</Modal>
		</Container>
	);
}

function TaskRow({
	task,
	deviceName,
	onEdit,
	onDelete,
	onToggle,
	onRun,
	onCleanup,
	onDetails,
	onOpenNarrator,
	running,
}: {
	task: ScheduledTask;
	/** Resolved execution-device name; undefined when the task runs on this server. */
	deviceName?: string;
	onEdit: () => void;
	onDelete: () => void;
	onToggle: (enabled: boolean) => void;
	onRun: () => void;
	onCleanup: () => void;
	onDetails: () => void;
	onOpenNarrator: (narratorId: string) => void;
	running: boolean;
}) {
	const { t } = useTranslation("scheduledTasks");
	const ended = hasScheduledTaskEnded(task);
	const nextRun = task.nextRunAt ? formatLocaleDateTime(task.nextRunAt) : "—";
	const lastRunAbs = task.lastRunAt ? formatLocaleDateTime(task.lastRunAt) : null;
	const lastRunRel = task.lastRunAt ? formatRelativeTime(task.lastRunAt) : null;

	// Switch + 5 ActionIcons is ~230px wide and cannot shrink. On narrow screens it
	// would starve the info column down to one character per line, so the same
	// actions are rendered twice: beside the info on ≥sm, on their own row below sm.
	const actions = (
		<>
			{/* An ended task starts again by editing when it runs. */}
			{!ended && (
				<Switch
					checked={task.enabled}
					onChange={(e) => onToggle(e.currentTarget.checked)}
					size="sm"
				/>
			)}
			{task.lastNarratorId && (
				<Tooltip label={t("openLastNarrator")}>
					<ActionIcon
						variant="subtle"
						onClick={() => onOpenNarrator(task.lastNarratorId as string)}
						aria-label={t("openLastNarrator")}
					>
						<IconMessage size={16} />
					</ActionIcon>
				</Tooltip>
			)}
			<Tooltip label={t("runNow")}>
				<ActionIcon variant="subtle" onClick={onRun} loading={running} aria-label={t("runNow")}>
					<IconPlayerPlay size={16} />
				</ActionIcon>
			</Tooltip>
			<Tooltip label={t("cleanupNow")}>
				<ActionIcon
					variant="subtle"
					color="orange"
					onClick={onCleanup}
					aria-label={t("cleanupNow")}
				>
					<IconBrush size={16} />
				</ActionIcon>
			</Tooltip>
			<Tooltip label={t("edit")}>
				<ActionIcon variant="subtle" onClick={onEdit} aria-label={t("edit")}>
					<IconPencil size={16} />
				</ActionIcon>
			</Tooltip>
			<Tooltip label={t("delete")}>
				<ActionIcon variant="subtle" color="red" onClick={onDelete} aria-label={t("delete")}>
					<IconTrash size={16} />
				</ActionIcon>
			</Tooltip>
		</>
	);

	return (
		<Paper withBorder p="md">
			<Group justify="space-between" wrap="nowrap" align="flex-start">
				{/* Whole info area is a single large click target into the detail page. */}
				<UnstyledButton
					onClick={onDetails}
					title={t("viewDetails")}
					style={{ minWidth: 0, flex: 1, borderRadius: 8 }}
					className="scheduled-task-row-open"
				>
					<Group gap="sm" wrap="nowrap" align="flex-start">
						<Stack gap={6} style={{ minWidth: 0, flex: 1 }}>
							<Group gap="xs">
								<Text fw={600} truncate>
									{task.name}
								</Text>
								<Badge size="sm" variant="light" color={task.enabled ? "teal" : "gray"}>
									{t(ended ? "statusEnded" : task.enabled ? "statusEnabled" : "statusDisabled")}
								</Badge>
								<Badge size="sm" variant="outline" color="indigo">
									{t(
										task.narratorMode === "existing"
											? "ctxExisting"
											: task.runContext === "standalone"
												? "ctxStandalone"
												: "ctxProject",
									)}
								</Badge>
								{deviceName ? (
									<Badge size="sm" variant="outline" color="grape">
										{deviceName}
									</Badge>
								) : null}
							</Group>
							<Text size="xs" c="dimmed" ff="monospace">
								<ScheduleText task={task} />
							</Text>
							<Text size="xs" c="dimmed">
								{t("nextRun")}: {nextRun}
							</Text>

							{/* Last-run summary: status + when + error, with a direct link to its narrator. */}
							<Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
								<Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
									{t("lastRun")}:
								</Text>
								{task.lastStatus ? (
									<>
										<RunStatusBadge status={task.lastStatus} />
										{lastRunRel && (
											<Text
												size="xs"
												c="dimmed"
												style={{ flexShrink: 0 }}
												title={lastRunAbs ?? undefined}
											>
												{lastRunRel}
											</Text>
										)}
										{task.lastError && (
											<Text
												size="xs"
												c={task.lastStatus === "failed" ? "red" : "dimmed"}
												truncate
												title={task.lastError}
											>
												{task.lastError}
											</Text>
										)}
									</>
								) : (
									<Text size="xs" c="dimmed">
										{t("neverRun")}
									</Text>
								)}
							</Group>

							<Group gap={4} wrap="nowrap" c="indigo">
								<IconHistory size={14} />
								<Text size="xs" fw={500}>
									{t("viewRunHistory")}
								</Text>
								<IconChevronRight size={14} />
							</Group>
						</Stack>
					</Group>
				</UnstyledButton>
				<Group gap="xs" wrap="nowrap" visibleFrom="sm">
					{actions}
				</Group>
			</Group>
			<Group gap="xs" wrap="nowrap" hiddenFrom="sm" mt="sm" justify="flex-end">
				{actions}
			</Group>
		</Paper>
	);
}

function TaskFormModal({
	opened,
	onClose,
	editingTask,
	draft,
	setDraft,
	preset,
	setPreset,
	cronExpr,
	onSave,
	saveDisabled,
	saving,
}: {
	opened: boolean;
	onClose: () => void;
	editingTask: ScheduledTask | null;
	draft: TaskDraft;
	setDraft: React.Dispatch<React.SetStateAction<TaskDraft>>;
	preset: CronPresetState;
	setPreset: React.Dispatch<React.SetStateAction<CronPresetState>>;
	cronExpr: string;
	onSave: () => void;
	saveDisabled: boolean;
	saving: boolean;
}) {
	const { t } = useTranslation("scheduledTasks");
	const { t: tc } = useTranslation("common");
	const { data: projects = [] } = useProjects();
	const { groupedModels, modelOptionsFilter } = useAllModels();
	const [remoteBrowserOpen, setRemoteBrowserOpen] = useState(false);

	// Device list is scoped to the project when the run belongs to one: a project device
	// is only routable from sessions in that project, so it must not be offered otherwise.
	const deviceProjectId = draft.runContext === "project" ? draft.projectId || null : null;
	const devicesQuery = useWorkspaceDevices(deviceProjectId, opened && !REMOTE_BUILD);
	const remoteDevices = (devicesQuery.data?.devices ?? []).filter(
		(device) => device.id !== LOCAL_DEVICE,
	);
	const selectedDevice = remoteDevices.find((device) => device.id === draft.deviceId);
	const isRemoteDevice = draft.deviceId !== LOCAL_DEVICE;

	const patch = useCallback(
		(p: Partial<TaskDraft>) => setDraft((d) => ({ ...d, ...p })),
		[setDraft],
	);
	const patchPreset = useCallback(
		(p: Partial<CronPresetState>) => setPreset((s) => ({ ...s, ...p })),
		[setPreset],
	);

	/**
	 * Switching the device resets the directory.
	 *
	 * A local path does not exist on another machine and a remote path does not exist
	 * here, so carrying the value across the switch would save a target the run must then
	 * skip on every tick.
	 */
	const handleDeviceChange = useCallback(
		(nextDeviceId: string) => {
			if (nextDeviceId === LOCAL_DEVICE) {
				patch({ deviceId: nextDeviceId, cwd: "" });
				return;
			}
			const device = remoteDevices.find((entry) => entry.id === nextDeviceId);
			patch({ deviceId: nextDeviceId, cwd: device?.defaultCwd?.trim() ?? "" });
		},
		[patch, remoteDevices],
	);

	const existing = draft.narratorMode === "existing";
	const chosen = useNarrator((existing && draft.narratorId) || "");

	const weekdayOptions = [
		{ value: "1", label: t("mon") },
		{ value: "2", label: t("tue") },
		{ value: "3", label: t("wed") },
		{ value: "4", label: t("thu") },
		{ value: "5", label: t("fri") },
		{ value: "6", label: t("sat") },
		{ value: "0", label: t("sun") },
	];

	return (
		<Modal
			opened={opened}
			onClose={onClose}
			title={editingTask ? t("editTask") : t("createTask")}
			size="lg"
		>
			<Stack>
				<TextInput
					label={t("name")}
					placeholder={t("namePlaceholder")}
					required
					value={draft.name}
					onChange={(e) => {
						const v = e.currentTarget.value;
						patch({ name: v });
					}}
				/>

				<Textarea
					label={t("prompt")}
					description={t("promptDesc")}
					placeholder={t("promptPlaceholder")}
					required
					autosize
					minRows={3}
					maxRows={10}
					value={draft.prompt}
					onChange={(e) => {
						const v = e.currentTarget.value;
						patch({ prompt: v });
					}}
				/>

				{/* Schedule */}
				<Stack gap="xs">
					<Text size="sm" fw={500}>
						{t("schedule")}
					</Text>
					<SegmentedControl
						fullWidth
						size="xs"
						value={preset.kind}
						onChange={(v) => patchPreset({ kind: v as CronPresetState["kind"] })}
						data={[
							{ value: "once", label: t("presetOnce") },
							{ value: "everyNMinutes", label: t("presetEveryN") },
							{ value: "hourly", label: t("presetHourly") },
							{ value: "daily", label: t("presetDaily") },
							{ value: "weekly", label: t("presetWeekly") },
							{ value: "custom", label: t("presetCustom") },
						]}
					/>

					{preset.kind === "once" && (
						<DateTimePicker
							label={t("onceAtLabel")}
							placeholder={t("onceAtPlaceholder")}
							valueFormat="YYYY-MM-DD HH:mm"
							defaultTimeValue="09:00"
							value={preset.onceAt || null}
							onChange={(v) => patchPreset({ onceAt: v ?? "" })}
							popoverProps={{ zIndex: 320 }}
						/>
					)}
					{preset.kind === "everyNMinutes" && (
						<NumberInput
							label={t("everyNLabel")}
							min={1}
							max={59}
							value={preset.minutes}
							onChange={(v) => patchPreset({ minutes: Number(v) || 1 })}
						/>
					)}
					{preset.kind === "hourly" && (
						<NumberInput
							label={t("hourlyMinuteLabel")}
							min={0}
							max={59}
							value={preset.hourlyMinute}
							onChange={(v) => patchPreset({ hourlyMinute: Number(v) || 0 })}
						/>
					)}
					{preset.kind === "weekly" && (
						<Stack gap={4}>
							<Text size="sm">{t("weekday")}</Text>
							<Chip.Group
								multiple
								value={preset.weekdays.map(String)}
								onChange={(vals) => {
									const days = vals.map(Number);
									patchPreset({ weekdays: days.length > 0 ? days : [1] });
								}}
							>
								<Group gap="xs">
									{weekdayOptions.map((opt) => (
										<Chip key={opt.value} value={opt.value} size="xs">
											{opt.label}
										</Chip>
									))}
								</Group>
							</Chip.Group>
						</Stack>
					)}
					{(preset.kind === "daily" || preset.kind === "weekly") && (
						<Group grow>
							<NumberInput
								label={t("hour")}
								min={0}
								max={23}
								value={preset.hour}
								onChange={(v) => patchPreset({ hour: Number(v) || 0 })}
							/>
							<NumberInput
								label={t("minute")}
								min={0}
								max={59}
								value={preset.minute}
								onChange={(v) => patchPreset({ minute: Number(v) || 0 })}
							/>
						</Group>
					)}
					{preset.kind === "custom" && (
						<TextInput
							label={t("cronExpr")}
							description={t("cronExprDesc")}
							placeholder="0 9 * * 1"
							value={preset.custom}
							onChange={(e) => {
								const v = e.currentTarget.value;
								patchPreset({ custom: v });
							}}
						/>
					)}
					{preset.kind !== "once" && (
						<Group grow align="flex-start">
							<NumberInput
								label={t(editingTask ? "runsLeftLabel" : "runsTotalLabel")}
								description={t("limitDesc")}
								min={1}
								max={SCHEDULED_RUNS_LEFT_MAX}
								allowDecimal={false}
								value={draft.runsLeft}
								onChange={(v) => patch({ runsLeft: typeof v === "number" ? v : "" })}
							/>
							<DatePickerInput
								label={t("endsOnLabel")}
								description={t("limitDesc")}
								valueFormat="YYYY-MM-DD"
								clearable
								value={draft.endsOn}
								onChange={(v) => patch({ endsOn: v })}
								popoverProps={{ zIndex: 320 }}
							/>
						</Group>
					)}
					{preset.kind !== "once" && (
						<Text size="xs" c="dimmed">
							{t("compiledCron")}:{" "}
							<span style={{ fontFamily: "monospace" }}>{cronExpr || "—"}</span>
						</Text>
					)}
					<TextInput
						label={t("timezone")}
						description={t("timezoneDesc")}
						placeholder="Asia/Shanghai"
						value={draft.timezone}
						onChange={(e) => {
							const v = e.currentTarget.value;
							patch({ timezone: v });
						}}
					/>
				</Stack>

				{/* Who does it. The rest is what a session of its own is set up with. */}
				<Select
					label={t("narratorMode")}
					description={t(existing ? "modeExistingDesc" : "narratorModeDesc")}
					data={[
						{ value: "new", label: t("modeNew") },
						{ value: "reuse", label: t("modeReuse") },
						{ value: "existing", label: t("modeExisting") },
					]}
					allowDeselect={false}
					value={draft.narratorMode}
					onChange={(v) => patch({ narratorMode: (v as TaskDraft["narratorMode"]) ?? "new" })}
				/>
				{existing && (
					<SessionSelect
						label={t("chosenNarrator")}
						required
						value={draft.narratorId}
						onChange={(v) => patch({ narratorId: v })}
						sources={
							chosen.data
								? [{ narratorId: chosen.data.id, narratorTitle: chosen.data.title ?? undefined }]
								: []
						}
						comboboxProps={{ withinPortal: true, position: "bottom-start", zIndex: 320 }}
					/>
				)}

				{!existing && (
					<Stack gap="xs">
						<Text size="sm" fw={500}>
							{t("runContext")}
						</Text>
						<SegmentedControl
							fullWidth
							size="xs"
							value={draft.runContext}
							onChange={(v) => patch({ runContext: v as TaskDraft["runContext"] })}
							data={[
								{ value: "standalone", label: t("ctxStandalone") },
								{ value: "project", label: t("ctxProject") },
							]}
						/>
						{draft.runContext === "project" && (
							<Select
								label={t("project")}
								description={projects.length === 0 ? t("noProjectsAvailable") : t("projectDesc")}
								placeholder={t("selectProject")}
								data={projects.map((p) => ({ value: p.id, label: p.name }))}
								value={draft.projectId || null}
								onChange={(v) => patch({ projectId: v ?? "" })}
								searchable
								// With no readable project, a project task cannot be built at all.
								// Disabling with a reason beats an empty dropdown that looks broken —
								// the user needs project access, not a retry.
								disabled={projects.length === 0}
							/>
						)}
						{/* Device first: it decides what the directory below even means. A remote
					    build cannot reach a device picker, so it keeps the local field only. */}
						{!REMOTE_BUILD && (
							<Select
								label={t("executionDevice")}
								description={t("executionDeviceHint")}
								data={deviceSelectData(remoteDevices, {
									local: t("executionDeviceLocal"),
									offline: t("executionDeviceOffline"),
								})}
								value={draft.deviceId}
								onChange={(v) => handleDeviceChange(v ?? LOCAL_DEVICE)}
								allowDeselect={false}
								comboboxProps={{ withinPortal: true, position: "bottom-start", zIndex: 320 }}
							/>
						)}
						{isRemoteDevice ? (
							<Stack gap={6}>
								<TextInput
									label={t("cwd")}
									description={t("cwdRemoteHint", {
										device: selectedDevice?.name ?? draft.deviceId,
									})}
									placeholder={selectedDevice?.defaultCwd ?? t("cwdPlaceholder")}
									leftSection={<IconFolder size={16} />}
									value={draft.cwd}
									onChange={(e) => {
										const v = e.currentTarget.value;
										patch({ cwd: v });
									}}
									error={draft.cwd.trim() ? undefined : t("cwdRemoteRequired")}
								/>
								<Group gap="xs">
									<Button
										size="compact-xs"
										variant="light"
										leftSection={<IconFolderOpen size={14} />}
										onClick={() => setRemoteBrowserOpen(true)}
									>
										{t("browseRemoteDirectory")}
									</Button>
									{selectedDevice?.defaultCwd ? (
										<Button
											size="compact-xs"
											variant="subtle"
											onClick={() => patch({ cwd: selectedDevice.defaultCwd ?? "" })}
										>
											{t("useDeviceDefaultDirectory")}
										</Button>
									) : null}
								</Group>
							</Stack>
						) : (
							<DirectoryPicker
								label={t("cwd")}
								description={t(draft.runContext === "project" ? "cwdProjectDesc" : "cwdDesc")}
								placeholder={t("cwdPlaceholder")}
								leftSection={<IconFolder size={16} />}
								value={draft.cwd}
								onChange={(v) => patch({ cwd: v })}
							/>
						)}
					</Stack>
				)}

				<Select
					label={t("locale")}
					data={LOCALE_OPTIONS}
					value={draft.locale}
					onChange={(v) => patch({ locale: (v as TaskDraft["locale"]) ?? "en" })}
				/>

				{!existing && (
					<>
						<Stack gap="xs">
							<Select
								label={t("cleanupPolicy")}
								value={draft.cleanupMode}
								data={[
									{ value: "none", label: t("cleanupNone") },
									{ value: "keepLatestN", label: t("cleanupKeepLatestN") },
									{ value: "olderThanDays", label: t("cleanupOlderThanDays") },
								]}
								onChange={(v) => patch({ cleanupMode: (v as TaskDraft["cleanupMode"]) ?? "none" })}
							/>
							{draft.cleanupMode !== "none" && (
								<NumberInput
									label={t(
										draft.cleanupMode === "keepLatestN" ? "cleanupKeepCount" : "cleanupDays",
									)}
									value={draft.cleanupValue}
									min={1}
									max={draft.cleanupMode === "keepLatestN" ? 1000 : 3650}
									allowDecimal={false}
									allowNegative={false}
									onChange={(v) => patch({ cleanupValue: typeof v === "number" ? v : 1 })}
								/>
							)}
							<Text size="xs" c="dimmed">
								{t("cleanupWarning")}
							</Text>
						</Stack>

						<Select
							label={t("model")}
							description={t("modelDesc")}
							data={groupedModels}
							searchable
							filter={modelOptionsFilter}
							limit={MODEL_SELECT_OPTION_LIMIT}
							value={draft.model || FOLLOW_DEFAULT_MODEL}
							onChange={(v) => patch({ model: v && v !== FOLLOW_DEFAULT_MODEL ? v : "" })}
							maxDropdownHeight={320}
							comboboxProps={{ withinPortal: true, position: "bottom-start", zIndex: 320 }}
						/>

						<Select
							label={t("permissionMode")}
							description={t("permissionModeDesc")}
							data={[
								{ value: "bypassPermissions", label: t("permBypass") },
								{ value: "acceptEdits", label: t("permAcceptEdits") },
								{ value: "default", label: t("permDefault") },
								{ value: "readOnly", label: t("permReadOnly") },
								{ value: "dontAsk", label: t("permDontAsk") },
							]}
							value={draft.permissionMode}
							onChange={(v) => patch({ permissionMode: v ?? "bypassPermissions" })}
						/>

						{draft.permissionMode === "bypassPermissions" && (
							<Alert color="orange" icon={<IconAlertTriangle size={16} />} p="xs">
								<Text size="xs">{t("bypassWarning")}</Text>
							</Alert>
						)}
					</>
				)}

				<Switch
					label={t("enabled")}
					checked={draft.enabled}
					onChange={(e) => {
						const v = e.currentTarget.checked;
						patch({ enabled: v });
					}}
				/>

				<Group justify="flex-end" gap="xs" mt="xs">
					<Button variant="subtle" onClick={onClose}>
						{tc("cancel")}
					</Button>
					<Button onClick={onSave} disabled={saveDisabled} loading={saving}>
						{tc("save")}
					</Button>
				</Group>
			</Stack>

			{/* The shared device browser — the same component the new-session dialog uses,
			    so the remote listing behaves identically here. */}
			{isRemoteDevice ? (
				<DeviceDirectoryModal
					opened={remoteBrowserOpen}
					onClose={() => setRemoteBrowserOpen(false)}
					title={t("browseRemoteDirectoryTitle", {
						device: selectedDevice?.name ?? draft.deviceId,
					})}
					deviceId={draft.deviceId}
					deviceLabel={selectedDevice?.name ?? draft.deviceId}
					initialPath={draft.cwd.trim() || undefined}
					listDirectory={(path, opts) =>
						api.browseWorkspaceDirectory(draft.deviceId, path, {
							showHidden: opts.showHidden,
							projectId: deviceProjectId,
						})
					}
					queryKey={["scheduledTaskDeviceBrowse", draft.deviceId, deviceProjectId]}
					onSelect={(path) => {
						patch({ cwd: path });
						setRemoteBrowserOpen(false);
					}}
					onCancel={() => setRemoteBrowserOpen(false)}
				/>
			) : null}
		</Modal>
	);
}
