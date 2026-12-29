import { ActionIcon, Badge, Box, Group, Stack, Text, Tooltip } from "@mantine/core";
import { IconExternalLink, IconRobot, IconX } from "@tabler/icons-react";
import type { ComponentType, ReactNode } from "react";
import classes from "./BackgroundTasksDrawer.module.css";

/**
 * The pieces of a background-task row, shared by the panel and by `canvas.Agent`, which draws the
 * same row inside a canvas. They take finished text: the canvas frame has neither i18next nor the
 * app's stores, so nothing here may import them.
 */
export const AgentKindIcon = IconRobot;

export function TaskRowHeader({
	icon: Icon,
	kind,
	disclosure,
	summary,
	status,
	actions,
	onClick,
	role,
}: {
	icon: ComponentType<{ size?: number }>;
	kind: string;
	disclosure?: ReactNode;
	/** Text gets the row's own title style. */
	summary: ReactNode;
	status?: { color: string; label: string };
	actions?: ReactNode;
	onClick?: () => void;
	/** A canvas only lets a press on something marked as a button act. */
	role?: "button";
}) {
	return (
		<Box
			role={role}
			className={classes.header}
			onClick={onClick}
			style={{ cursor: onClick ? "pointer" : "default" }}
		>
			<Group gap={6} wrap="nowrap" className={classes.identity}>
				{disclosure}
				<Icon size={14} />
				<Text size="xs">{kind}</Text>
			</Group>
			{typeof summary === "string" ? (
				<Text size="sm" fw="var(--mantine-font-weight-medium)" className={classes.summary}>
					{summary}
				</Text>
			) : (
				summary
			)}
			<Group gap={4} className={classes.status}>
				{status && (
					<Badge size="sm" variant="dot" color={status.color}>
						{status.label}
					</Badge>
				)}
			</Group>
			<Group gap={4} justify="flex-end" className={classes.actions}>
				{actions}
			</Group>
		</Box>
	);
}

/** Inside a header that is itself clickable, so a press must not reach it as well. */
export function OpenAgentButton({ label, onOpen }: { label: string; onOpen: () => void }) {
	return (
		<Tooltip label={label}>
			<ActionIcon
				size="xs"
				variant="subtle"
				color="indigo"
				aria-label={label}
				onClick={(event) => {
					event.stopPropagation();
					onOpen();
				}}
			>
				<IconExternalLink size={12} />
			</ActionIcon>
		</Tooltip>
	);
}

export function StopTaskButton({ label, onStop }: { label: string; onStop: () => void }) {
	return (
		<ActionIcon
			size="xs"
			variant="subtle"
			color="red"
			onClick={(event) => {
				event.stopPropagation();
				onStop();
			}}
			title={label}
		>
			<IconX size={12} />
		</ActionIcon>
	);
}

/** One line per recent tool call. */
export function RecentToolRows({ children }: { children: ReactNode }) {
	return (
		<Stack gap={2} mt={4} data-agent-recent-tools>
			{children}
		</Stack>
	);
}
