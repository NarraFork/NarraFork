import { Box, Button, Code, Collapse, Group, Stack, Text, UnstyledButton } from "@mantine/core";
import type { AgentMessageTaskSummary } from "@shared/agent-message-tasks";
import { IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { ContentViewer } from "../content/ContentViewer";
import { countOpenMessageTasks, messageTaskHeadline } from "./message-task-groups";

// Receipt state is a dot and a word in the row's own type scale, not a pill: the
// row already carries its kind and run status, and a second set of capsules
// made message tasks louder than the work they describe.
const OPEN_COLOR = "var(--mantine-color-yellow-5)";
const RESOLVED_COLOR = "var(--mantine-color-green-5)";
const OPEN_TEXT = "var(--mantine-color-yellow-4)";
const RESOLVED_TEXT = "var(--mantine-color-green-4)";

function StatusDot({ open }: { open: boolean }) {
	return (
		<Box
			component="span"
			aria-hidden
			style={{
				width: 6,
				height: 6,
				borderRadius: "50%",
				flexShrink: 0,
				background: open ? OPEN_COLOR : RESOLVED_COLOR,
			}}
		/>
	);
}

function StatusWord({ open }: { open: boolean }) {
	const { t } = useTranslation("narrator");
	return (
		<Text
			component="span"
			size="xs"
			style={{ flexShrink: 0, color: open ? OPEN_TEXT : RESOLVED_TEXT }}
			data-message-task-state={open ? "open" : "resolved"}
		>
			{t(open ? "messageTasks.open" : "messageTasks.resolved")}
		</Text>
	);
}

/** One quiet line: dot, who, the assignment's first line, receipt state. */
function MessageTaskLine({
	label,
	headline,
	open,
	extra,
	expanded,
	onToggle,
	stopPropagation = false,
	...rest
}: {
	label: string;
	headline: string;
	open: boolean;
	extra?: ReactNode;
	expanded: boolean;
	onToggle: () => void;
	stopPropagation?: boolean;
	[data: `data-${string}`]: string | boolean | undefined;
}) {
	return (
		<UnstyledButton
			{...rest}
			onClick={(event) => {
				if (stopPropagation) event.stopPropagation();
				onToggle();
			}}
			aria-expanded={expanded}
			style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", minWidth: 0 }}
		>
			<StatusDot open={open} />
			<Text component="span" size="xs" style={{ flexShrink: 0, maxWidth: "40%" }} truncate>
				{label}
			</Text>
			<Text component="span" size="xs" c="dimmed" truncate style={{ flex: 1, minWidth: 0 }}>
				{headline}
			</Text>
			{extra}
			<StatusWord open={open} />
		</UnstyledButton>
	);
}

/**
 * A subagent's message tasks as a caption line on its row, in the same place and
 * weight as its recent tool lines. With several tasks the line names the one
 * still awaiting a receipt (else the newest) and counts the rest; it unfolds all
 * of them. The row header opens the session, so the caption stops the click.
 */
export function MessageTaskCaption({
	tasks,
	expanded,
	onToggle,
}: {
	tasks: readonly AgentMessageTaskSummary[];
	expanded: boolean;
	onToggle: () => void;
}) {
	const { t } = useTranslation("narrator");
	const lead = tasks.find((task) => task.receiptMessageId === null) ?? tasks[0];
	if (!lead) return null;
	const open = countOpenMessageTasks(tasks) > 0;
	const more = tasks.length - 1;
	return (
		<MessageTaskLine
			data-message-task-caption
			label={t(lead.direction === "received" ? "messageTasks.assignedBy" : "messageTasks.assigned")}
			headline={messageTaskHeadline(lead.text)}
			open={open}
			extra={
				more > 0 ? (
					<Text component="span" size="xs" c="dimmed" style={{ flexShrink: 0 }}>
						{t("messageTasks.more", { count: more })}
					</Text>
				) : null
			}
			expanded={expanded}
			onToggle={onToggle}
			stopPropagation
		/>
	);
}

/** Assignment text in a bounded viewer, receipt state, and the stable source ID. */
export function MessageTaskDetails({
	tasks,
	showLabel,
}: {
	tasks: readonly AgentMessageTaskSummary[];
	/** Repeat who sent what when more than one task shares the block. */
	showLabel: boolean;
}) {
	const { t } = useTranslation("narrator");
	return (
		<Stack gap={8} mt={6} pl={12} data-message-task-details>
			{tasks.map((task) => {
				const open = task.receiptMessageId === null;
				const label = t(
					task.direction === "received" ? "messageTasks.assignedBy" : "messageTasks.assigned",
				);
				return (
					<Stack key={task.sourceMessageId} gap={2} data-message-task={task.sourceMessageId}>
						{showLabel && (
							<Group gap={6} wrap="nowrap">
								<StatusDot open={open} />
								<Text size="xs" c="dimmed" truncate>
									{label}
								</Text>
								<StatusWord open={open} />
							</Group>
						)}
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
	return (
		<Box pl={18} data-other-message-task={task.sourceMessageId}>
			<MessageTaskLine
				label={t(task.direction === "received" ? "messageTasks.from" : "messageTasks.to", {
					peer: task.peerId,
				})}
				headline={messageTaskHeadline(task.text)}
				open={task.receiptMessageId === null}
				expanded={open}
				onToggle={() => setOpen(!open)}
			/>
			<Collapse expanded={open} keepMounted={false}>
				<MessageTaskDetails tasks={[task]} showLabel={false} />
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
	const olderButton = hasNextPage ? (
		<Button
			size="compact-xs"
			variant="subtle"
			onClick={onLoadOlder}
			data-message-tasks-older
			loading={isFetchingNextPage}
		>
			{t("messageTasks.older")}
		</Button>
	) : null;
	// Every loaded task may sit on a subagent row while older pages remain; the
	// button is then the only way to reach them, so it stands alone.
	if (!tasks.length && !isError) return olderButton;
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
					<Text size="sm" fw="var(--mantine-font-weight-medium)">
						{t("messageTasks.otherSection", { count: tasks.length })}
					</Text>
					{open > 0 && (
						<Group gap={4} wrap="nowrap">
							<StatusDot open />
							<Text size="xs" style={{ color: OPEN_TEXT }}>
								{t("messageTasks.openCount", { count: open })}
							</Text>
						</Group>
					)}
				</Group>
			</UnstyledButton>
			{isError && (
				<Text size="xs" c="red">
					{t("messageTasks.error")}
				</Text>
			)}
			<Collapse expanded={!collapsed} keepMounted={false}>
				<Stack gap={4}>
					{tasks.map((task) => (
						<OtherMessageTaskRow key={task.sourceMessageId} task={task} />
					))}
					{olderButton}
				</Stack>
			</Collapse>
		</Stack>
	);
}
