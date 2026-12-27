import {
	ActionIcon,
	Anchor,
	Badge,
	Button,
	Container,
	Group,
	Paper,
	Stack,
	Table,
	Text,
	Title,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import { hasScheduledTaskEnded } from "@shared/scheduled-task-limits";
import { IconArrowLeft, IconClock, IconExternalLink, IconPlayerPlay } from "@tabler/icons-react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { RunStatusBadge } from "../../components/scheduled-tasks/RunStatusBadge";
import { ScheduleText } from "../../components/scheduled-tasks/ScheduleText";
import { useNarrator } from "../../hooks/useNarrator";
import {
	RUNNING_POLL_MS,
	useRunScheduledTask,
	useScheduledTask,
	useScheduledTaskRuns,
} from "../../hooks/useScheduledTasks";
import { useNarratorCurrentTask } from "../../hooks/useTaskBoard";
import { useWorkspaceDevices } from "../../hooks/useWorkspaceContext";
import type { ScheduledTaskRun } from "../../lib/api";
import { REMOTE_BUILD } from "../../lib/build-target";
import { formatDurationText } from "../../lib/format";
import { formatLocaleDateTime } from "../../lib/intl-format";

export const Route = createFileRoute("/scheduled-tasks/$taskId")({
	component: ScheduledTaskDetailPage,
});

function ScheduledTaskDetailPage() {
	const { taskId } = Route.useParams();
	const { t } = useTranslation("scheduledTasks");
	const navigate = useNavigate();

	const { data: task, isLoading } = useScheduledTask(taskId);
	// Device names come from the same list the editor's picker uses; a device that has
	// since been deleted still shows its id rather than an empty row.
	const { data: devicesData } = useWorkspaceDevices(
		task?.projectId ?? null,
		!!task && !REMOTE_BUILD,
	);
	const {
		data: runsData,
		isLoading: runsLoading,
		fetchNextPage,
		hasNextPage,
		isFetchingNextPage,
	} = useScheduledTaskRuns(taskId);
	const runMutation = useRunScheduledTask();

	const runs: ScheduledTaskRun[] = runsData?.pages.flatMap((p) => p.runs) ?? [];

	const goBack = () => navigate({ to: "/scheduled-tasks" });

	if (isLoading) {
		return (
			<Container size="lg" py="lg">
				<Text c="dimmed">{t("loading")}</Text>
			</Container>
		);
	}

	if (!task) {
		return (
			<Container size="lg" py="lg">
				<Stack>
					<Button
						variant="subtle"
						leftSection={<IconArrowLeft size={16} />}
						onClick={goBack}
						w="fit-content"
					>
						{t("backToList")}
					</Button>
					<Text c="dimmed">{t("notFound")}</Text>
				</Stack>
			</Container>
		);
	}

	const nextRun = task.nextRunAt ? formatLocaleDateTime(task.nextRunAt) : "—";
	const lastRun = task.lastRunAt ? formatLocaleDateTime(task.lastRunAt) : "—";
	const deviceName = task.deviceId
		? (devicesData?.devices.find((device) => device.id === task.deviceId)?.name ?? task.deviceId)
		: t("executionDeviceLocal");

	return (
		<Container size="lg" py="lg">
			<Group justify="space-between" mb="md" align="flex-start" wrap="nowrap">
				<Stack gap={4} style={{ minWidth: 0 }}>
					<Button
						variant="subtle"
						size="compact-sm"
						leftSection={<IconArrowLeft size={14} />}
						onClick={goBack}
						w="fit-content"
						px={4}
					>
						{t("backToList")}
					</Button>
					<Group gap="xs">
						<IconClock size={22} />
						<Title order={2} style={{ wordBreak: "break-word" }}>
							{task.name}
						</Title>
						<Badge size="sm" variant="light" color={task.enabled ? "teal" : "gray"}>
							{t(
								hasScheduledTaskEnded(task)
									? "statusEnded"
									: task.enabled
										? "statusEnabled"
										: "statusDisabled",
							)}
						</Badge>
					</Group>
				</Stack>
				<Button
					leftSection={<IconPlayerPlay size={16} />}
					onClick={() => runMutation.mutate(task.id)}
					loading={runMutation.isPending}
				>
					{t("runNow")}
				</Button>
			</Group>

			{/* Config summary */}
			<Paper withBorder p="md" mb="md">
				<Stack gap="xs">
					<SummaryRow label={t("schedule")}>
						<Text size="sm" ff="monospace">
							<ScheduleText task={task} />
						</Text>
					</SummaryRow>
					{task.narratorMode === "existing" ? (
						<SummaryRow label={t("chosenNarrator")}>
							<ChosenSession narratorId={task.reuseNarratorId} />
						</SummaryRow>
					) : (
						<>
							<SummaryRow label={t("runContext")}>
								<Badge size="sm" variant="outline" color="indigo">
									{task.runContext === "standalone" ? t("ctxStandalone") : t("ctxProject")}
								</Badge>
							</SummaryRow>
							<SummaryRow label={t("executionDevice")}>
								<Text size="sm">{deviceName}</Text>
							</SummaryRow>
							<SummaryRow label={t("cwd")}>
								<Text size="sm" style={{ wordBreak: "break-word" }}>
									{task.cwd || t("cwdDefault")}
								</Text>
							</SummaryRow>
							<SummaryRow label={t("model")}>
								<Text size="sm">{task.model || t("modelFollowDefault")}</Text>
							</SummaryRow>
							<SummaryRow label={t("permissionMode")}>
								<Text size="sm">{task.permissionMode}</Text>
							</SummaryRow>
						</>
					)}
					<SummaryRow label={t("nextRun")}>
						<Text size="sm">{nextRun}</Text>
					</SummaryRow>
					<SummaryRow label={t("lastRun")}>
						<Text size="sm" style={{ wordBreak: "break-word" }}>
							{lastRun}
							{/* For a paused task, why it was paused. */}
							{!task.enabled && task.lastError ? ` · ${task.lastError}` : ""}
						</Text>
					</SummaryRow>
				</Stack>
			</Paper>

			{/* Run history */}
			<Title order={4} mb="sm">
				{t("runHistory")}
			</Title>
			{runsLoading ? (
				<Text c="dimmed">{t("loading")}</Text>
			) : runs.length === 0 ? (
				<Paper withBorder p="xl" ta="center">
					<Text c="dimmed">{t("noRuns")}</Text>
				</Paper>
			) : (
				<>
					<Paper withBorder>
						<Table.ScrollContainer minWidth={640}>
							<Table striped highlightOnHover>
								<Table.Thead>
									<Table.Tr>
										<Table.Th>{t("runTime")}</Table.Th>
										<Table.Th>{t("runTrigger")}</Table.Th>
										<Table.Th>{t("runStatus")}</Table.Th>
										<Table.Th>{t("runNarrator")}</Table.Th>
										<Table.Th>{t("runDuration")}</Table.Th>
										<Table.Th>{t("runResult")}</Table.Th>
									</Table.Tr>
								</Table.Thead>
								<Table.Tbody>
									{runs.map((run) => (
										<RunRow key={run.id} run={run} />
									))}
								</Table.Tbody>
							</Table>
						</Table.ScrollContainer>
					</Paper>
					{hasNextPage && (
						<Group justify="center" mt="md">
							<Button variant="light" onClick={() => fetchNextPage()} loading={isFetchingNextPage}>
								{t("loadMore")}
							</Button>
						</Group>
					)}
				</>
			)}
		</Container>
	);
}

function SummaryRow({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<Group gap="sm" wrap="nowrap" align="flex-start">
			<Text size="sm" c="dimmed" w={110} style={{ flexShrink: 0 }}>
				{label}
			</Text>
			{children}
		</Group>
	);
}

/** What a run came to: its receipt, why there is none, or how far its session is. */
function RunOutcome({ run }: { run: ScheduledTaskRun }) {
	const [open, setOpen] = useState(false);
	// Still in the queue of its session: `error` says so.
	if (run.status === "running" && run.startedAt && run.narratorId)
		return <RunProgress narratorId={run.narratorId} />;
	const text = run.result ?? run.error;
	if (!text)
		return (
			<Text size="sm" c="dimmed">
				—
			</Text>
		);
	return (
		<UnstyledButton onClick={() => setOpen(!open)} aria-expanded={open}>
			<Text
				size="xs"
				c={run.status === "failed" ? "red" : undefined}
				lineClamp={open ? undefined : 2}
				style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}
			>
				{text}
			</Text>
		</UnstyledButton>
	);
}

function RunProgress({ narratorId }: { narratorId: string }) {
	const { data } = useNarratorCurrentTask(narratorId, true, RUNNING_POLL_MS);
	return (
		<Text size="xs" c="dimmed" lineClamp={2}>
			{data?.current?.text ?? "—"}
		</Text>
	);
}

/** The session a person chose; it runs the task as it is set up itself. */
function ChosenSession({ narratorId }: { narratorId: string | null }) {
	const { data } = useNarrator(narratorId ?? "");
	if (!narratorId) return <Text size="sm">—</Text>;
	return (
		<Anchor component={Link} to={`/narrators/${narratorId}`} size="sm">
			{data?.title || narratorId}
		</Anchor>
	);
}

function RunRow({ run }: { run: ScheduledTaskRun }) {
	const { t } = useTranslation("scheduledTasks");
	const navigate = useNavigate();
	const when = run.createdAt ? formatLocaleDateTime(run.createdAt) : "—";

	return (
		<Table.Tr>
			<Table.Td>
				<Text size="sm" style={{ whiteSpace: "nowrap" }}>
					{when}
				</Text>
			</Table.Td>
			<Table.Td>
				<Badge size="sm" variant="light" color={run.manual ? "grape" : "gray"}>
					{run.manual ? t("triggerManual") : t("triggerScheduled")}
				</Badge>
			</Table.Td>
			<Table.Td>
				<RunStatusBadge status={run.status} />
			</Table.Td>
			<Table.Td>
				{run.narratorId ? (
					<Tooltip label={t("openNarrator")}>
						<ActionIcon
							variant="subtle"
							size="sm"
							onClick={() =>
								navigate({
									to: "/narrators/$narratorId",
									params: { narratorId: run.narratorId as string },
								})
							}
							aria-label={t("openNarrator")}
						>
							<IconExternalLink size={16} />
						</ActionIcon>
					</Tooltip>
				) : (
					<Text size="sm" c="dimmed">
						—
					</Text>
				)}
			</Table.Td>
			<Table.Td>
				<Text size="sm">
					{formatDurationText(run.durationMs, { style: "precise", fallback: "—" })}
				</Text>
			</Table.Td>
			<Table.Td>
				<RunOutcome run={run} />
			</Table.Td>
		</Table.Tr>
	);
}
