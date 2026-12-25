import {
	ActionIcon,
	Badge,
	Box,
	Button,
	CloseButton,
	Collapse,
	Divider,
	Drawer,
	Group,
	Indicator,
	Loader,
	Paper,
	Progress,
	Stack,
	Text,
	TextInput,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import { useDisclosure, useLocalStorage } from "@mantine/hooks";
import {
	type AskInPassingSession,
	filterAskInPassingSessions,
} from "@shared/ask-in-passing-sessions";
import type { BackgroundTaskListItem, BackgroundTaskType } from "@shared/background-task-list";
import { isBackgroundTaskActiveStatus } from "@shared/background-task-list";
import { toolBodyId } from "@shared/pretext-layout/tool-detail";
import {
	deriveToolProgress,
	formatProgressBytes,
	formatProgressDuration,
	type ToolProgressPayload,
} from "@shared/tool-progress";
import {
	IconChevronDown,
	IconChevronRight,
	IconExternalLink,
	IconEye,
	IconInfoCircle,
	IconRobot,
	IconSearch,
	IconTerminal2,
	IconTransfer,
	IconX,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMobileDrawerHistory } from "../../../hooks/useMobileDrawerHistory";
import { useNarratorSubagentsCapability } from "../../../hooks/usePlatform";
import { useCanOpenTerminals as useNarratorWriteAccess } from "../../../hooks/useTerminals";
import { api } from "../../../lib/api";
import {
	SAFE_AREA_DEFAULT_DRAWER_HEADER_STYLE,
	SAFE_AREA_PADDED_DRAWER_BODY_STYLE,
} from "../../../lib/safe-area";
import { ActivityToolCallRow } from "../../dashboard/ActivityToolCallRow";
import { useNarratorActivity } from "../../dashboard/useNarratorActivity";
import { ContentViewer } from "../content/ContentViewer";
import { useNarratorDockContext } from "../dock/NarratorDockContext";
import { CreateBackgroundTaskForm } from "../ManualResourceForms";
import { useOpenAskInPassingNarrator } from "../question/AskInPassingCard";
import { ToolCallInspector } from "../tool-call/ToolCallInspector";
import { AgentStepsSection } from "./AgentStepsSection";
import { AskInPassingSessionRow } from "./AskInPassingSessionRow";
import {
	activeWatchesByTarget,
	BACKGROUND_TASK_KIND_FILTERS,
	type BackgroundTaskKindFilter,
	type BackgroundTaskKinds,
	DEFAULT_BACKGROUND_TASK_KINDS,
	isWatchTask,
	splitBackgroundTasks,
	watchTargetKey,
} from "./background-task-filter";
import { finishedTaskEndedAt, mergeFinishedEntries } from "./background-task-finish-order";
import { bashTaskCommandLine, bashTaskDescription } from "./bash-task-summary";
import { groupMessageTasks, matchesMessageTaskQuery } from "./message-task-groups";
import {
	MessageTaskCaption,
	MessageTaskDetails,
	OtherMessageTasksSection,
} from "./MessageTasksSection";
import { useAgentMessageTasks } from "./useAgentMessageTasks";
import { useAgentSteps } from "./useAgentSteps";
import { useAskInPassingSessions } from "./useAskInPassingSessions";
import { useBackgroundTaskList } from "./useBackgroundTaskList";
import { WatchAttachment, WatchTaskRow, type WatchTaskRowTask } from "./WatchTaskRow";
import classes from "./BackgroundTasksDrawer.module.css";

/** Poll interval for the live output tail of a running task. */
const TAIL_POLL_INTERVAL_MS = 1_500;

const KIND_FILTER_STORAGE_KEY = "narrafork.backgroundTasks.kinds";
const FINISHED_COLLAPSED_STORAGE_KEY = "narrafork.backgroundTasks.finishedCollapsed";
const OTHER_MESSAGE_TASKS_COLLAPSED_STORAGE_KEY =
	"narrafork.backgroundTasks.otherMessageTasksCollapsed";

const ROW_KIND = {
	agent: [IconRobot, "backgroundTasks.agentTask"],
	transfer: [IconTransfer, "backgroundTasks.transferTask"],
	service: [IconTerminal2, "backgroundTasks.kindService"],
	task: [IconTerminal2, "backgroundTasks.kindTask"],
} as const;

const KIND_FILTER_ICONS: Record<BackgroundTaskKindFilter, typeof IconRobot> = {
	agent: IconRobot,
	bash: IconTerminal2,
	watch: IconEye,
};

const KIND_FILTER_LABELS: Record<BackgroundTaskKindFilter, string> = {
	agent: "backgroundTasks.filterAgent",
	bash: "backgroundTasks.filterBash",
	watch: "backgroundTasks.filterWatch",
};

/**
 * One row as this panel renders it.
 *
 * The unified/legacy normalization that used to happen here (`toUnifiedTasks`)
 * now happens server-side, so this is a thin projection of the wire shape rather
 * than a merge of two different ones.
 */
interface UnifiedTask {
	id: string;
	kind: BackgroundTaskType;
	backgroundKind: "task" | "service";
	status: string;
	label: string;
	title: string | null;
	command: string | null;
	output: string | null;
	exitCode: number | null;
	toolUseId: string | null;
	subagentNarratorId: string | null;
	activeChildTaskCount: number;
	canCancelActiveWork: boolean;
	startedAt: string;
	/** When the row stopped working; the merged "finished" list orders by this. */
	finishedAt: string;
	isWatch: boolean;
	/** `transfer` rows only: live byte progress, rendered as a real bar. */
	progress?: ToolProgressPayload;
}

export function isBackgroundTaskActive(status: string): boolean {
	return isBackgroundTaskActiveStatus(status);
}

function toUnifiedTask(task: BackgroundTaskListItem): UnifiedTask {
	return {
		id: task.id,
		kind: task.type,
		backgroundKind: task.backgroundKind ?? "task",
		status: task.effectiveStatus || task.status,
		label: task.title || task.alias || task.command || task.subagentType || "Task",
		title: task.title,
		command: task.command,
		output: task.output,
		exitCode: task.exitCode,
		toolUseId: task.toolUseId,
		subagentNarratorId: task.subagentNarratorId,
		activeChildTaskCount: task.activeChildTaskCount,
		canCancelActiveWork: task.canCancelActiveWork,
		startedAt: task.startedAt,
		finishedAt: finishedTaskEndedAt(task),
		isWatch: isWatchTask(task),
		...(task.progress ? { progress: task.progress } : {}),
	};
}

/**
 * The live progress bar for a background transfer row.
 *
 * A real `Progress` element rather than text: it animates while work continues,
 * and an indeterminate transfer (no known total — an upload's sender knows only
 * what it has sent) must be visibly moving instead of frozen at 0%.
 */
function TransferProgressBar({ progress }: { progress: ToolProgressPayload }) {
	const { ratio, percent, ratePerSecond, etaSeconds } = deriveToolProgress(progress);
	const indeterminate = ratio === null;
	const figures = [
		progress.total != null
			? `${formatProgressBytes(progress.completed)} / ${formatProgressBytes(progress.total)}`
			: formatProgressBytes(progress.completed),
		...(ratePerSecond !== null ? [`${formatProgressBytes(ratePerSecond)}/s`] : []),
		...(etaSeconds !== null ? [`ETA ${formatProgressDuration(etaSeconds)}`] : []),
		...(progress.itemsTotal != null && progress.itemsTotal > 1
			? [`${Math.min((progress.itemsDone ?? 0) + 1, progress.itemsTotal)}/${progress.itemsTotal}`]
			: []),
	];
	return (
		<Stack gap={2} mt={4}>
			<Group gap={6} wrap="nowrap" align="center">
				<Progress
					value={indeterminate ? 100 : Math.min(100, Math.max(0, ratio * 100))}
					color="blue"
					size="sm"
					radius="xl"
					striped
					animated
					style={{ flex: 1, minWidth: 0 }}
				/>
				<Text size="xs" ff="monospace" style={{ flexShrink: 0 }}>
					{percent != null ? `${percent}%` : "—"}
				</Text>
			</Group>
			<Text size="xs" ff="monospace" truncate>
				{figures.join("  ·  ")}
			</Text>
		</Stack>
	);
}

function statusColor(status: string): string {
	switch (status) {
		case "running":
		case "continued":
			return "blue";
		case "child_running":
			return "violet";
		case "completed":
			return "green";
		// Yellow, not the failure red: a paused transfer is intact and resumable, and
		// colouring it like an error would push users to discard recoverable work.
		case "paused":
			return "yellow";
		case "cancelled":
			return "orange";
		default:
			return "red";
	}
}

function statusLabel(
	status: string,
	activeChildTaskCount: number,
	t: (key: string, options?: { count?: number }) => string,
): string {
	switch (status) {
		case "running":
			return t("backgroundTasks.statusRunning");
		case "continued":
			return t("backgroundTasks.statusContinued");
		case "child_running":
			return t("backgroundTasks.statusChildRunning", { count: activeChildTaskCount });
		case "completed":
			return t("backgroundTasks.statusCompleted");
		case "paused":
			return t("backgroundTasks.statusPaused");
		case "cancelled":
			return t("backgroundTasks.statusCancelled");
		case "failed":
			return t("backgroundTasks.statusFailed");
		case "timeout":
			return t("backgroundTasks.statusTimeout");
		default:
			return status;
	}
}

/**
 * Lightweight state for the toolbar button (support gate + running count).
 *
 * Reads the server-computed `activeCount` rather than counting loaded rows: the
 * badge must be right even when the panel has only loaded the first page, and
 * loading every page just to count them is what made this surface expensive.
 * Shares the panel's query key, so mounting the badge costs no extra request.
 */
export function useBackgroundTasksButton(
	narratorId: string,
	enabled = true,
): {
	supported: boolean;
	runningCount: number;
	workCount: number;
	serviceCount: number;
	tasks: readonly BackgroundTaskListItem[] | undefined;
	tasksPartial: boolean;
} {
	const subagentsCapability = useNarratorSubagentsCapability();
	const supported = enabled && subagentsCapability.supported && subagentsCapability.background;
	const { activeCount, activeWorkCount, activeServiceCount, tasks, hasNextPage, activeTruncated } =
		useBackgroundTaskList(narratorId, supported);
	return {
		supported,
		// Disabled observers can still see cached pages. Never expose them to cards.
		tasks: supported ? tasks : undefined,
		tasksPartial: hasNextPage || activeTruncated,
		runningCount: activeCount,
		workCount: activeWorkCount,
		serviceCount: activeServiceCount,
	};
}

/**
 * Live output tail for one bash task. Only fetched while the row is expanded, so
 * a collapsed list never polls per-task output. Running tasks are served from the
 * server's in-memory buffer; terminal tasks read a bounded stored tail once.
 */
function useTaskOutputTail(
	narratorId: string,
	taskId: string,
	enabled: boolean,
	isActive: boolean,
) {
	return useQuery({
		queryKey: ["background-task-tail", narratorId, taskId],
		queryFn: () => api.getBackgroundTaskOutputTail(narratorId, taskId),
		enabled,
		refetchInterval: enabled && isActive ? TAIL_POLL_INTERVAL_MS : false,
		gcTime: 30_000,
	});
}

interface BashTaskDetailProps {
	narratorId: string;
	task: UnifiedTask;
	isActive: boolean;
	opened: boolean;
}

/** Expanded body of a bash task row: full command + live output tail. */
function BashTaskDetail({ narratorId, task, isActive, opened }: BashTaskDetailProps) {
	const { t } = useTranslation("narrator");
	const { data, isLoading, isError } = useTaskOutputTail(narratorId, task.id, opened, isActive);
	// While a running task has produced nothing yet, fall back to the list preview
	// so a completed-but-not-yet-fetched row still shows something immediately.
	const tail = data?.tail ?? task.output ?? "";

	return (
		<Stack gap={6} mt={6} data-message-selection-ignore>
			{task.command && (
				<Stack gap={2}>
					<Text size="xs" fw={600}>
						{t("backgroundTasks.commandLabel")}
					</Text>
					<ContentViewer
						bodyId={toolBodyId(task.toolUseId ?? task.id, "input.command")}
						content={task.command}
						title={t("backgroundTasks.commandLabel")}
						language="shellscript"
						style={{ maxHeight: 160, overflow: "auto", fontSize: 11 }}
					/>
				</Stack>
			)}
			<Stack gap={2}>
				<Group gap={6} justify="space-between" wrap="nowrap">
					<Text size="xs" fw={600}>
						{t("backgroundTasks.outputLabel")}
					</Text>
					<Group gap={4} wrap="nowrap">
						{data?.live && (
							<Badge size="xs" variant="light" color="blue">
								{t("backgroundTasks.outputLive")}
							</Badge>
						)}
						{data?.truncated && (
							<Badge size="xs" variant="light" color="gray">
								{t("backgroundTasks.outputTailOnly")}
							</Badge>
						)}
						{isLoading && <Loader size={12} />}
					</Group>
				</Group>
				<ContentViewer
					bodyId={toolBodyId(task.toolUseId ?? task.id, "output.main")}
					content={tail}
					title={t("backgroundTasks.outputLabel")}
					style={{ maxHeight: 320, fontSize: 11 }}
					live={isActive && (data?.live ?? true)}
					truncated={data?.truncated}
					revision={tail}
				/>
				{isError ? (
					<Text size="xs" c="red">
						{t("backgroundTasks.outputLoadFailed")}
					</Text>
				) : !tail ? (
					<Text size="xs">
						{isActive ? t("backgroundTasks.outputWaiting") : t("backgroundTasks.outputEmpty")}
					</Text>
				) : null}
			</Stack>
			{task.exitCode != null && <Text size="xs">exit {task.exitCode}</Text>}
		</Stack>
	);
}

/** Expanded body of a finished Watch row: its stored result, read once. */
function WatchOutputDetail({ narratorId, task }: { narratorId: string; task: WatchTaskRowTask }) {
	const { t } = useTranslation("narrator");
	const { data, isLoading, isError } = useTaskOutputTail(narratorId, task.id, true, false);
	return (
		<Stack gap={2} data-message-selection-ignore>
			<ContentViewer
				bodyId={toolBodyId(task.id, "output.main")}
				content={data?.tail ?? task.output ?? ""}
				title={t("backgroundTasks.outputLabel")}
				style={{ maxHeight: 320, fontSize: 11 }}
				truncated={data?.truncated}
			/>
			{isLoading && <Loader size={12} />}
			{isError && (
				<Text size="xs" c="red">
					{t("backgroundTasks.outputLoadFailed")}
				</Text>
			)}
		</Stack>
	);
}

interface BackgroundTasksPanelProps {
	narratorId: string;
	/**
	 * When true (dock surface), suppress this panel's own chrome — the dock's
	 * ToolPanelShell provides the single header. Also renders the empty/loading
	 * states inline rather than hiding the whole panel.
	 */
	chromeless?: boolean;
	/** Called before navigating to a subagent session (Drawer uses this to close). */
	onOpenSubagent?: () => void;
}

/**
 * Pure background-tasks content panel. Rendered chromeless inside the dock (as a
 * dockview sibling of chat) and inside a Drawer on mobile.
 */
export function BackgroundTasksPanel({
	narratorId,
	chromeless = false,
	onOpenSubagent,
}: BackgroundTasksPanelProps) {
	const { t } = useTranslation("narrator");
	const [inspectedToolUseId, setInspectedToolUseId] = useState<string | null>(null);
	const [expandedTaskIds, setExpandedTaskIds] = useState<ReadonlySet<string>>(() => new Set());
	const navigate = useNavigate();
	// When rendered inside a dock surface (single-narrator page or workspace),
	// open subagent sessions as dockview panels; otherwise fall back to routing.
	const dock = useNarratorDockContext();
	const subagentsCapability = useNarratorSubagentsCapability();
	const backgroundTasksSupported = subagentsCapability.supported && subagentsCapability.background;
	const canCreate = useNarratorWriteAccess(backgroundTasksSupported ? narratorId : "") === true;
	const canOpenSubagentSessions = subagentsCapability.supported;

	const { tasks, isLoading, hasNextPage, isFetchingNextPage, fetchNextPage, refresh } =
		useBackgroundTaskList(narratorId, backgroundTasksSupported);
	// Ask-in-passing sessions share this panel with tasks but not its kind filters:
	// the toggles answer "which kinds of TASK", and a session is neither. Hiding a
	// session when the user hides bash rows would make the list flicker for no
	// reason they could predict.
	const askInPassing = useAskInPassingSessions(narratorId, backgroundTasksSupported);
	// Message tasks (`Send({task})`) are not processes. Each one rides on the row
	// of the subagent it went to or came from; the rest share one folded section.
	const messageTasks = useAgentMessageTasks(narratorId, backgroundTasksSupported);
	const agentSteps = useAgentSteps(narratorId, backgroundTasksSupported).agents;
	const [expandedMessageTaskRows, setExpandedMessageTaskRows] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const openAskInPassing = useOpenAskInPassingNarrator();

	// Kind toggles and the finished section's collapse are remembered per device.
	const [storedKinds, setStoredKinds] = useLocalStorage<Partial<BackgroundTaskKinds>>({
		key: KIND_FILTER_STORAGE_KEY,
		defaultValue: DEFAULT_BACKGROUND_TASK_KINDS,
		getInitialValueInEffect: false,
	});
	const kinds = useMemo(
		() => ({ ...DEFAULT_BACKGROUND_TASK_KINDS, ...storedKinds }),
		[storedKinds],
	);
	const [finishedCollapsed, setFinishedCollapsed] = useLocalStorage<boolean>({
		key: FINISHED_COLLAPSED_STORAGE_KEY,
		defaultValue: false,
		getInitialValueInEffect: false,
	});
	const [otherMessageTasksCollapsed, setOtherMessageTasksCollapsed] = useLocalStorage<boolean>({
		key: OTHER_MESSAGE_TASKS_COLLAPSED_STORAGE_KEY,
		defaultValue: true,
		getInitialValueInEffect: false,
	});
	const [query, setQuery] = useState("");
	const sections = useMemo(() => {
		const { running, finished } = splitBackgroundTasks(tasks, { kinds, query });
		return { running: running.map(toUnifiedTask), finished: finished.map(toUnifiedTask) };
	}, [tasks, kinds, query]);
	// The search box is shared; the kind toggles are not (see `askInPassing` above).
	const activeAskInPassing = useMemo(
		() => filterAskInPassingSessions(askInPassing.active, query),
		[askInPassing.active, query],
	);
	const archivedAskInPassing = useMemo(
		() => filterAskInPassingSessions(askInPassing.archived, query),
		[askInPassing.archived, query],
	);
	// Finished work of both kinds is one list: an archived aside and a completed
	// bash row are both just "something this conversation did, and stopped doing".
	const finishedEntries = useMemo(
		() => mergeFinishedEntries(sections.finished, archivedAskInPassing),
		[sections.finished, archivedAskInPassing],
	);
	const finishedTruncated = hasNextPage || askInPassing.archivedTruncated;
	// Grouped against every loaded agent row, not only the filtered ones: a task
	// whose row the filters hide is hidden with it rather than moved elsewhere.
	const messageTaskGroups = useMemo(() => {
		const agentSessionIds = new Set<string>();
		for (const task of tasks) {
			if (task.type === "agent" && task.subagentNarratorId && !isWatchTask(task)) {
				agentSessionIds.add(task.subagentNarratorId);
			}
		}
		return groupMessageTasks(messageTasks.tasks, agentSessionIds);
	}, [tasks, messageTasks.tasks]);
	const otherMessageTasks = useMemo(
		() => messageTaskGroups.other.filter((task) => matchesMessageTaskQuery(task, query)),
		[messageTaskGroups.other, query],
	);
	const nothingAtAll =
		tasks.length === 0 &&
		!hasNextPage &&
		askInPassing.active.length === 0 &&
		askInPassing.archived.length === 0 &&
		messageTasks.tasks.length === 0 &&
		!messageTasks.isError;
	const allTasks = useMemo(() => [...sections.running, ...sections.finished], [sections]);
	// Watches show on the row they observe even while the Watch filter hides their own rows.
	const watchesByTarget = useMemo(
		() => activeWatchesByTarget(tasks.filter(isWatchTask).map(toUnifiedTask)),
		[tasks],
	);
	// Same activity-level subscription as the dashboard's running cards: one summary
	// line per recent tool call, not the child's message stream.
	const activeAgentIds = useMemo(
		() =>
			allTasks.flatMap((task) =>
				task.kind === "agent" && task.subagentNarratorId && isBackgroundTaskActive(task.status)
					? [task.subagentNarratorId]
					: [],
			),
		[allTasks],
	);
	const agentActivity = useNarratorActivity(activeAgentIds);

	const handleOpenSubagent = useCallback(
		(subagentNarratorId: string) => {
			if (!canOpenSubagentSessions) return;
			onOpenSubagent?.();
			// Gate on the bridge, not on `dock`: a tool panel torn out onto the
			// story-network canvas HAS a dock context but no secondary area to put a
			// session in, so the bridge is absent while its source node is collapsed.
			// Falling through to the standalone page is a real answer there — unlike
			// `dock.openSubagentPanel(...)` through a `?.`, which would look like it
			// worked and do nothing.
			const openInDock = dock?.openSubagentPanel;
			if (openInDock) {
				openInDock(subagentNarratorId);
			} else {
				navigate({ to: "/narrators/$narratorId", params: { narratorId: subagentNarratorId } });
			}
		},
		[canOpenSubagentSessions, navigate, onOpenSubagent, dock],
	);

	/**
	 * Open an ask-in-passing session without leaving the conversation it was asked
	 * in. Same precedence as its transcript card (dock panel, route on mobile);
	 * the drawer closes first so the panel lands beside the chat rather than under
	 * an open drawer.
	 */
	const handleOpenAskInPassing = useCallback(
		(sessionId: string) => {
			onOpenSubagent?.();
			openAskInPassing(sessionId);
		},
		[onOpenSubagent, openAskInPassing],
	);

	const handleToggleExpanded = useCallback((taskId: string) => {
		setExpandedTaskIds((current) => {
			const next = new Set(current);
			if (next.has(taskId)) next.delete(taskId);
			else next.add(taskId);
			return next;
		});
	}, []);

	const handleToggleMessageTasks = useCallback((taskId: string) => {
		setExpandedMessageTaskRows((current) => {
			const next = new Set(current);
			if (next.has(taskId)) next.delete(taskId);
			else next.add(taskId);
			return next;
		});
	}, []);

	const handleLoadOlder = useCallback(() => {
		if (hasNextPage) fetchNextPage();
		if (messageTasks.hasNextPage) messageTasks.fetchNextPage();
	}, [hasNextPage, fetchNextPage, messageTasks]);

	const handleCancel = useCallback(
		async (taskId: string) => {
			if (!backgroundTasksSupported) return;
			try {
				await api.cancelBackgroundTask(narratorId, taskId);
				// A cancel also produces a delta, but that is a race against this
				// response; refreshing here makes the local action feel immediate and the
				// delta then arrives as a no-op (same version already applied).
				refresh();
			} catch {
				// ignore
			}
		},
		[backgroundTasksSupported, narratorId, refresh],
	);

	// When not supported there is nothing to show. In the dock this panel would
	// not normally be openable (the toolbar button is gated too), but guard anyway.
	if (!backgroundTasksSupported) {
		if (chromeless) {
			return (
				<Box p="md">
					<Text size="sm" ta="center">
						{t("backgroundTasks.empty")}
					</Text>
				</Box>
			);
		}
		return null;
	}

	const renderAskInPassing = (session: AskInPassingSession, archived: boolean) => (
		<AskInPassingSessionRow
			key={session.id}
			session={session}
			archived={archived}
			busy={askInPassing.busyIds.has(session.id)}
			onOpen={handleOpenAskInPassing}
			onArchive={askInPassing.archive}
			onUnarchive={askInPassing.unarchive}
		/>
	);

	const renderTask = (task: UnifiedTask) => {
		if (task.isWatch) {
			return (
				<WatchTaskRow
					key={task.id}
					task={task}
					onOpenAgent={canOpenSubagentSessions ? handleOpenSubagent : undefined}
					onCancel={handleCancel}
					renderOutput={(watch) => <WatchOutputDetail narratorId={narratorId} task={watch} />}
				/>
			);
		}
		const isActive = isBackgroundTaskActive(task.status);
		const canOpenSubagent =
			canOpenSubagentSessions && task.kind === "agent" && !!task.subagentNarratorId;
		const canInspect = task.kind === "bash" && !!task.toolUseId;
		// Only bash tasks own their output here; an agent task's real detail
		// lives in its subagent session, which the row already links to.
		const canExpand = task.kind === "bash";
		const expanded = canExpand && expandedTaskIds.has(task.id);
		const watchKey =
			task.kind === "agent" && task.subagentNarratorId
				? watchTargetKey("agent", task.subagentNarratorId)
				: task.kind === "bash"
					? watchTargetKey("bash", task.id)
					: null;
		const watches = (watchKey && watchesByTarget.get(watchKey)) || [];
		const recentTools =
			task.kind === "agent" && task.subagentNarratorId && isActive
				? (agentActivity.get(task.subagentNarratorId)?.tools ?? [])
				: [];
		const rowMessageTasks =
			task.kind === "agent" && task.subagentNarratorId
				? (messageTaskGroups.byAgent.get(task.subagentNarratorId) ?? [])
				: [];
		const messageTasksExpanded = expandedMessageTaskRows.has(task.id);
		const steps = task.subagentNarratorId ? agentSteps.get(task.subagentNarratorId) : undefined;
		const commandLine =
			task.kind === "bash" && task.command ? bashTaskCommandLine(task.command) : null;
		const bashDescription = task.kind === "bash" ? bashTaskDescription(task) : null;
		const [Icon, kindLabel] = ROW_KIND[task.kind === "bash" ? task.backgroundKind : task.kind];
		return (
			<Box key={task.id} data-background-task={task.id} p="xs">
				{/* Only the header row is clickable, so interacting with the
					    expanded output (select, scroll, copy) can't collapse it. */}
				<Box
					className={classes.header}
					onClick={() => {
						if (canOpenSubagent && task.subagentNarratorId) {
							handleOpenSubagent(task.subagentNarratorId);
							return;
						}
						if (canExpand) handleToggleExpanded(task.id);
					}}
					style={{ cursor: canOpenSubagent || canExpand ? "pointer" : "default" }}
				>
					<Group gap={6} wrap="nowrap" className={classes.identity}>
						{canExpand &&
							(expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />)}
						<Icon size={14} />
						<Text size="xs">{t(kindLabel)}</Text>
					</Group>
					{commandLine && !bashDescription ? (
						<code className={`${classes.summary} ${classes.commandLine}`} data-bash-command-line>
							{commandLine}
						</code>
					) : (
						<Text size="sm" fw="var(--mantine-font-weight-medium)" className={classes.summary}>
							{bashDescription ?? task.label}
						</Text>
					)}
					<Group gap={4} className={classes.status}>
						<Badge size="sm" variant="dot" color={statusColor(task.status)}>
							{statusLabel(task.status, task.activeChildTaskCount, t)}
						</Badge>
					</Group>
					<Group gap={4} justify="flex-end" className={classes.actions}>
						{canInspect && (
							<Tooltip label={t("toolCallInspector.inspect")}>
								<ActionIcon
									size="xs"
									variant="subtle"
									color="gray"
									onClick={(event) => {
										event.stopPropagation();
										setInspectedToolUseId(task.toolUseId);
									}}
								>
									<IconInfoCircle size={12} />
								</ActionIcon>
							</Tooltip>
						)}
						{canOpenSubagent && task.subagentNarratorId && (
							<Tooltip label={t("backgroundTasks.openAgent")}>
								<ActionIcon
									size="xs"
									variant="subtle"
									color="indigo"
									onClick={(event) => {
										event.stopPropagation();
										handleOpenSubagent(task.subagentNarratorId as string);
									}}
								>
									<IconExternalLink size={12} />
								</ActionIcon>
							</Tooltip>
						)}
						{task.canCancelActiveWork && (
							<ActionIcon
								size="xs"
								variant="subtle"
								color="red"
								onClick={(event) => {
									event.stopPropagation();
									handleCancel(task.id);
								}}
								title={
									task.status === "continued"
										? t("backgroundTasks.cancelContinuation")
										: task.status === "child_running"
											? t("backgroundTasks.cancelChildren")
											: t("backgroundTasks.cancel")
								}
							>
								<IconX size={12} />
							</ActionIcon>
						)}
					</Group>
				</Box>
				{/* Same place and type as a subagent row's tool lines. Expanding the row
					    shows the whole command, so the one-line version steps aside. */}
				{commandLine && bashDescription && !expanded && (
					<Text
						size="xs"
						c="dimmed"
						ff="monospace"
						mt={4}
						className={classes.commandLine}
						style={{ cursor: "pointer" }}
						onClick={() => handleToggleExpanded(task.id)}
						data-bash-command-line
					>
						{commandLine}
					</Text>
				)}
				{recentTools.length > 0 && (
					<Stack gap={2} mt={4} data-agent-recent-tools>
						{recentTools.map((tool) => (
							<ActivityToolCallRow key={tool.toolUseId} tool={tool} />
						))}
					</Stack>
				)}
				{rowMessageTasks.length > 0 && (
					<Box mt={4} data-agent-message-tasks>
						<MessageTaskCaption
							tasks={rowMessageTasks}
							expanded={messageTasksExpanded}
							onToggle={() => handleToggleMessageTasks(task.id)}
						/>
						<Collapse expanded={messageTasksExpanded} keepMounted={false}>
							<MessageTaskDetails tasks={rowMessageTasks} showLabel={rowMessageTasks.length > 1} />
						</Collapse>
					</Box>
				)}
				{steps && <AgentStepsSection agent={steps} onOpen={handleOpenSubagent} />}
				<WatchAttachment watches={watches} />
				{/* Always shown while it exists — a transfer's bar is the row's whole
					    point, and it must not be hidden behind expanding the row. */}
				{task.progress && <TransferProgressBar progress={task.progress} />}
				{/* A paused transfer's `output` holds the reason it stopped (e.g. a
					    restart), which is exactly what the user needs to decide whether
					    to resume. The `!isActive` gate below would hide it, since paused
					    counts as active. */}
				{task.status === "paused" && task.output && (
					<Text size="xs" mt={4} lineClamp={2} className={classes.preview}>
						{task.output.slice(0, 200)}
					</Text>
				)}
				{!expanded && !isActive && task.output && (
					<Text size="xs" mt={4} lineClamp={2} className={classes.preview}>
						{task.output.slice(0, 200)}
					</Text>
				)}
				{!expanded && !isActive && task.exitCode != null && (
					<Text size="xs" mt={4}>
						exit {task.exitCode}
					</Text>
				)}
				{canExpand && (
					<Collapse expanded={expanded} keepMounted={false}>
						<BashTaskDetail
							narratorId={narratorId}
							task={task}
							isActive={isActive}
							opened={expanded}
						/>
					</Collapse>
				)}
			</Box>
		);
	};

	return (
		<>
			<Stack gap="sm" p={chromeless ? "md" : undefined} className={classes.panel}>
				{canCreate && (
					<CreateBackgroundTaskForm
						key={narratorId}
						create={async (data) => {
							await api.createBackgroundTask(narratorId, data);
							refresh();
						}}
					/>
				)}
				<Group gap={6} wrap="nowrap" data-background-task-filters>
					<TextInput
						size="xs"
						style={{ flex: 1, minWidth: 0 }}
						placeholder={t("backgroundTasks.searchPlaceholder")}
						aria-label={t("backgroundTasks.searchPlaceholder")}
						leftSection={<IconSearch size={12} />}
						value={query}
						onChange={(event) => setQuery(event.currentTarget.value)}
						rightSection={
							query ? (
								<CloseButton
									size="xs"
									aria-label={t("backgroundTasks.searchClear")}
									onClick={() => setQuery("")}
								/>
							) : null
						}
						data-background-task-search
					/>
					<Group gap={2} wrap="nowrap" style={{ flexShrink: 0 }}>
						{BACKGROUND_TASK_KIND_FILTERS.map((kind) => {
							const KindIcon = KIND_FILTER_ICONS[kind];
							const enabled = kinds[kind];
							const label = t(KIND_FILTER_LABELS[kind]);
							return (
								<Tooltip key={kind} label={label}>
									<ActionIcon
										size="md"
										variant={enabled ? "light" : "subtle"}
										color={enabled ? "indigo" : "gray"}
										aria-label={label}
										aria-pressed={enabled}
										data-kind-filter={kind}
										onClick={() => setStoredKinds({ ...kinds, [kind]: !enabled })}
									>
										<KindIcon size={14} />
									</ActionIcon>
								</Tooltip>
							);
						})}
					</Group>
				</Group>

				{!isLoading && !askInPassing.isLoading && nothingAtAll ? (
					<Text size="sm" ta="center" py="md">
						{t("backgroundTasks.empty")}
					</Text>
				) : (
					<>
						<Text size="sm" fw="var(--mantine-font-weight-medium)" data-task-section="running">
							{t("backgroundTasks.sectionRunning", { count: sections.running.length })}
						</Text>
						{sections.running.length > 0 && (
							<Paper withBorder className={classes.rows}>
								{sections.running.map(renderTask)}
							</Paper>
						)}
						{!isLoading && sections.running.length === 0 && (
							<Text size="xs" ta="center">
								{t("backgroundTasks.runningEmpty")}
							</Text>
						)}
						{/* Registered after running work and before the finished divider: an
						    aside is live work of this conversation. The whole section is
						    omitted when there is nothing to list, so an empty session list
						    adds no heading (and no placeholder) to the panel. */}
						{activeAskInPassing.length > 0 && (
							<>
								<Text size="sm" fw="var(--mantine-font-weight-medium)" data-ask-in-passing-section>
									{t(
										askInPassing.activeTruncated
											? "backgroundTasks.askInPassingSectionMore"
											: "backgroundTasks.askInPassingSection",
										{ count: activeAskInPassing.length },
									)}
								</Text>
								<Paper withBorder className={classes.rows}>
									{activeAskInPassing.map((session) => renderAskInPassing(session, false))}
								</Paper>
								{askInPassing.activeTruncated && (
									<Text size="xs" ta="center">
										{t("backgroundTasks.askInPassingTruncated", {
											count: activeAskInPassing.length,
										})}
									</Text>
								)}
							</>
						)}
						<OtherMessageTasksSection
							tasks={otherMessageTasks}
							isError={messageTasks.isError}
							collapsed={otherMessageTasksCollapsed}
							onToggleCollapsed={() => setOtherMessageTasksCollapsed(!otherMessageTasksCollapsed)}
							hasNextPage={messageTasks.hasNextPage}
							isFetchingNextPage={messageTasks.isFetchingNextPage}
							onLoadOlder={messageTasks.fetchNextPage}
						/>
						<Divider
							labelPosition="left"
							data-task-section="finished"
							label={
								<UnstyledButton
									onClick={() => setFinishedCollapsed(!finishedCollapsed)}
									aria-expanded={!finishedCollapsed}
									data-finished-toggle
								>
									<Group gap={4} wrap="nowrap">
										{finishedCollapsed ? (
											<IconChevronRight size={12} />
										) : (
											<IconChevronDown size={12} />
										)}
										<Text size="sm" fw="var(--mantine-font-weight-medium)">
											{t(
												finishedTruncated
													? "backgroundTasks.sectionFinishedMore"
													: "backgroundTasks.sectionFinished",
												{ count: finishedEntries.length },
											)}
										</Text>
									</Group>
								</UnstyledButton>
							}
						/>
						{!finishedCollapsed && (
							<>
								{finishedEntries.length > 0 && (
									<Paper withBorder className={classes.rows}>
										{finishedEntries.map((entry) =>
											entry.kind === "task"
												? renderTask(entry.task)
												: renderAskInPassing(entry.session, true),
										)}
									</Paper>
								)}
								{!isLoading && finishedEntries.length === 0 && !finishedTruncated && (
									<Text size="xs" ta="center">
										{t("backgroundTasks.finishedEmpty")}
									</Text>
								)}
								{askInPassing.archivedTruncated && (
									<Text size="xs" ta="center">
										{t("backgroundTasks.askInPassingTruncated", {
											count: archivedAskInPassing.length,
										})}
									</Text>
								)}
								{/* Explicit control rather than scroll-driven auto-paging: older
								    tasks are history, and a user scrolling to read one row should
								    not pull in pages they did not ask for. */}
								{/* Older message tasks ride along, but only finished tasks decide
								    whether the button shows: the other section has its own. */}
								{hasNextPage && (
									<Button
										variant="subtle"
										size="xs"
										onClick={handleLoadOlder}
										loading={isFetchingNextPage}
										fullWidth
									>
										{t("backgroundTasks.loadOlder")}
									</Button>
								)}
							</>
						)}
					</>
				)}

				{isLoading && (
					<Group justify="center" py="md">
						<Loader size="sm" />
					</Group>
				)}
			</Stack>
			<ToolCallInspector
				narratorId={narratorId}
				toolUseId={inspectedToolUseId}
				opened={!!inspectedToolUseId}
				onClose={() => setInspectedToolUseId(null)}
			/>
		</>
	);
}

/**
 * Off-dock host for the background-tasks panel, with open state owned by the
 * CALLER.
 *
 * The self-managed `BackgroundTasksDrawer` below bundles its own trigger button,
 * which the registry-driven header cannot use: the header decides which entries
 * are surfaced and in what order, so an entry that paints its own button would
 * escape both the ordering and the overflow menu. This variant is the drawer
 * without the button.
 */
export function BackgroundTasksDrawerHost({
	narratorId,
	opened,
	onClose,
}: {
	narratorId: string;
	opened: boolean;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrator");
	const { runningCount } = useBackgroundTasksButton(narratorId, opened);
	useMobileDrawerHistory(opened, onClose);

	return (
		<Drawer
			opened={opened}
			onClose={onClose}
			title={
				<Group gap="xs">
					<Text fw="var(--mantine-font-weight-bold)" c="var(--mantine-color-bright)">
						{t("backgroundTasks.title")}
					</Text>
					{runningCount > 0 && (
						<Badge size="sm" variant="default">
							{runningCount}
						</Badge>
					)}
				</Group>
			}
			position="right"
			size="sm"
			padding="md"
			styles={{
				header: SAFE_AREA_DEFAULT_DRAWER_HEADER_STYLE,
				body: SAFE_AREA_PADDED_DRAWER_BODY_STYLE,
			}}
		>
			<BackgroundTasksPanel narratorId={narratorId} onOpenSubagent={onClose} />
		</Drawer>
	);
}

interface BackgroundTasksDrawerProps {
	narratorId: string;
}

/**
 * Mobile / non-dock fallback: a self-managed right Drawer with a toolbar toggle.
 * On desktop the tasks panel is a dockview sibling instead (see the `tasks`
 * panel type + NarratorPanel's toolbar button).
 */
export function BackgroundTasksDrawer({ narratorId }: BackgroundTasksDrawerProps) {
	const { t } = useTranslation("narrator");
	const [opened, { open, close }] = useDisclosure(false);
	const { supported, runningCount, workCount, serviceCount } = useBackgroundTasksButton(narratorId);
	useMobileDrawerHistory(opened, close);

	if (!supported) return null;

	return (
		<>
			<Tooltip
				label={t("backgroundTasks.activeKinds", { work: workCount, services: serviceCount })}
			>
				<Indicator
					inline
					size={workCount > 0 ? 8 : 14}
					color={workCount > 0 ? "blue" : "teal"}
					label={workCount > 0 ? undefined : serviceCount}
					processing={workCount > 0}
					disabled={runningCount === 0}
					offset={3}
					zIndex={1}
					style={{ height: "var(--ai-size-sm)", display: "flex", alignItems: "center" }}
				>
					<ActionIcon
						size="sm"
						variant={opened ? "light" : "subtle"}
						color={opened ? "indigo" : "gray"}
						onClick={open}
					>
						<IconRobot size={16} />
					</ActionIcon>
				</Indicator>
			</Tooltip>

			<Drawer
				opened={opened}
				onClose={close}
				title={
					<Group gap="xs">
						<Text fw="var(--mantine-font-weight-bold)" c="var(--mantine-color-bright)">
							{t("backgroundTasks.title")}
						</Text>
						{runningCount > 0 && (
							<Badge size="sm" variant="default">
								{runningCount}
							</Badge>
						)}
					</Group>
				}
				position="right"
				size="sm"
				padding="md"
				styles={{
					header: SAFE_AREA_DEFAULT_DRAWER_HEADER_STYLE,
					body: SAFE_AREA_PADDED_DRAWER_BODY_STYLE,
				}}
			>
				<BackgroundTasksPanel narratorId={narratorId} onOpenSubagent={close} />
			</Drawer>
		</>
	);
}
