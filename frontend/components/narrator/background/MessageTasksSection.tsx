import {
	Badge,
	Box,
	Button,
	Code,
	Collapse,
	Group,
	Stack,
	Text,
	UnstyledButton,
} from "@mantine/core";
import type { AgentMessageTaskSummary } from "@shared/agent-message-tasks";
import { IconChevronDown, IconChevronRight, IconMail } from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ContentViewer } from "../content/ContentViewer";
import { countOpenMessageTasks, messageTaskHeadline } from "./message-task-groups";

/**
 * Receipt state of a subagent's message tasks, shown on its row. The row header
 * opens the session, so the assignment text toggles from here instead.
 */
export function MessageTaskChip({
	tasks,
	expanded,
	onToggle,
}: {
	tasks: readonly AgentMessageTaskSummary[];
	expanded: boolean;
	onToggle: () => void;
}) {
	const { t } = useTranslation("narrator");
	const open = countOpenMessageTasks(tasks);
	const label =
		open > 0
			? t("messageTasks.chipOpen", { count: open })
			: t("messageTasks.chipResolved", { count: tasks.length });
	const Chevron = expanded ? IconChevronDown : IconChevronRight;
	return (
		<UnstyledButton
			onClick={(event) => {
				event.stopPropagation();
				onToggle();
			}}
			aria-expanded={expanded}
			data-message-task-chip
		>
			<Badge
				size="xs"
				variant="light"
				color={open > 0 ? "yellow" : "green"}
				leftSection={<IconMail size={10} />}
				rightSection={<Chevron size={10} />}
				style={{ cursor: "pointer", textTransform: "none" }}
			>
				{label}
			</Badge>
		</UnstyledButton>
	);
}

/** Assignment text in a bounded viewer, receipt state, and the stable source ID. */
export function MessageTaskDetails({
	tasks,
	showPeer,
}: {
	tasks: readonly AgentMessageTaskSummary[];
	/** On a subagent row the peer is the row itself; elsewhere it must be named. */
	showPeer: boolean;
}) {
	const { t } = useTranslation("narrator");
	return (
		<Stack gap={8} mt={6} data-message-task-details>
			{tasks.map((task) => {
				const label = showPeer
					? t(task.direction === "received" ? "messageTasks.from" : "messageTasks.to", {
							peer: task.peerId,
						})
					: t(task.direction === "received" ? "messageTasks.assignedBy" : "messageTasks.assigned");
				return (
					<Stack key={task.sourceMessageId} gap={2} data-message-task={task.sourceMessageId}>
						<Group gap={6} wrap="nowrap">
							<Text size="xs" c="dimmed" fw={600} truncate>
								{label}
							</Text>
							<Badge
								size="xs"
								variant="light"
								color={task.receiptMessageId ? "green" : "yellow"}
								style={{ flexShrink: 0, textTransform: "none" }}
							>
								{t(task.receiptMessageId ? "messageTasks.resolved" : "messageTasks.open")}
							</Badge>
						</Group>
						<ContentViewer
							bodyId={`message-task:${task.sourceMessageId}`}
							content={task.text}
							title={label}
							markdown
							contentType="markdown"
							truncated={task.textTruncated}
							style={{ maxHeight: 120, overflow: "auto", fontSize: 12 }}
						/>
						<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
							{t("messageTasks.sourceId")}: <Code>{task.sourceMessageId}</Code>
						</Text>
					</Stack>
				);
			})}
		</Stack>
	);
}

function OtherMessageTaskRow({ task }: { task: AgentMessageTaskSummary }) {
	const { t } = useTranslation("narrator");
	const [open, setOpen] = useState(false);
	const Chevron = open ? IconChevronDown : IconChevronRight;
	return (
		<Box
			px="xs"
			py={6}
			style={{
				border: "1px solid var(--mantine-color-default-border)",
				borderRadius: "var(--mantine-radius-sm)",
			}}
			data-other-message-task={task.sourceMessageId}
		>
			<UnstyledButton
				onClick={() => setOpen(!open)}
				aria-expanded={open}
				style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", minWidth: 0 }}
			>
				<Chevron size={12} style={{ flexShrink: 0 }} />
				<Text size="xs" fw={600} truncate style={{ flexShrink: 0, maxWidth: "40%" }}>
					{t(task.direction === "received" ? "messageTasks.from" : "messageTasks.to", {
						peer: task.peerId,
					})}
				</Text>
				<Text size="xs" c="dimmed" truncate style={{ flex: 1, minWidth: 0 }}>
					{messageTaskHeadline(task.text)}
				</Text>
				<Badge
					size="xs"
					variant="light"
					color={task.receiptMessageId ? "green" : "yellow"}
					style={{ flexShrink: 0, textTransform: "none" }}
				>
					{t(task.receiptMessageId ? "messageTasks.resolved" : "messageTasks.open")}
				</Badge>
			</UnstyledButton>
			<Collapse expanded={open} keepMounted={false}>
				<MessageTaskDetails tasks={[task]} showPeer={false} />
			</Collapse>
		</Box>
	);
}

/**
 * Message tasks with no subagent row in the panel: work from the parent or a
 * sibling, or for a subagent whose row is not loaded. Collapsed by default, the
 * header keeps the count still awaiting a receipt in view.
 */
export function OtherMessageTasksSection({
	tasks,
	isError,
	collapsed,
	onToggleCollapsed,
	hasNextPage,
	isFetchingNextPage,
	onLoadOlder,
}: {
	tasks: readonly AgentMessageTaskSummary[];
	isError: boolean;
	collapsed: boolean;
	onToggleCollapsed: () => void;
	hasNextPage: boolean;
	isFetchingNextPage: boolean;
	onLoadOlder: () => void;
}) {
	const { t } = useTranslation("narrator");
	if (!tasks.length && !isError) return null;
	const open = countOpenMessageTasks(tasks);
	return (
		<Stack gap={6} data-message-tasks>
			<UnstyledButton
				onClick={onToggleCollapsed}
				aria-expanded={!collapsed}
				data-message-tasks-toggle
			>
				<Group gap={6} wrap="nowrap">
					{collapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
					<IconMail size={12} />
					<Text size="xs" c="dimmed" fw={600}>
						{t("messageTasks.otherSection", { count: tasks.length })}
					</Text>
					{open > 0 && (
						<Badge size="xs" variant="light" color="yellow" style={{ textTransform: "none" }}>
							{t("messageTasks.openCount", { count: open })}
						</Badge>
					)}
				</Group>
			</UnstyledButton>
			{isError && (
				<Text size="xs" c="red">
					{t("messageTasks.error")}
				</Text>
			)}
			<Collapse expanded={!collapsed} keepMounted={false}>
				<Stack gap={6}>
					{tasks.map((task) => (
						<OtherMessageTaskRow key={task.sourceMessageId} task={task} />
					))}
					{hasNextPage && (
						<Button
							size="compact-xs"
							variant="subtle"
							onClick={onLoadOlder}
							data-message-tasks-older
							loading={isFetchingNextPage}
						>
							{t("messageTasks.older")}
						</Button>
					)}
				</Stack>
			</Collapse>
		</Stack>
	);
}
