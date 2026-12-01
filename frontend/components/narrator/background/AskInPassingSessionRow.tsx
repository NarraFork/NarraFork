/**
 * One ask-in-passing session inside the background-tasks panel.
 *
 * Deliberately NOT a background-task row: it reuses the panel's header grid so
 * the list reads as one column of rows, but it owns `data-ask-in-passing`
 * instead of `data-background-task` — nothing that queries tasks should start
 * matching a session, and vice versa.
 *
 * The row has two states and the panel's "finished" section supplies the second:
 * live rows offer archive, archived rows offer restore. Both are one click and
 * reversible, so neither asks for confirmation.
 *
 * Those actions are gated on the session's own `canWrite`, which the server decides
 * with the rule the archive endpoint applies: a question shared with this reader
 * can be listed and opened, but there is no button for an action that would be
 * refused.
 */

import { ActionIcon, Badge, Box, Group, Text, Tooltip } from "@mantine/core";
import type { AskInPassingSession } from "@shared/ask-in-passing-sessions";
import {
	IconArchive,
	IconArchiveOff,
	IconExternalLink,
	IconMessageQuestion,
} from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import classes from "./BackgroundTasksDrawer.module.css";

interface AskInPassingSessionRowProps {
	session: AskInPassingSession;
	archived: boolean;
	/** Archive/restore in flight: the action button is disabled until it settles. */
	busy?: boolean;
	onOpen: (sessionId: string) => void;
	onArchive: (sessionId: string) => void;
	onUnarchive: (sessionId: string) => void;
}

/** Status colours, matching the session list's semantics. */
export function askInPassingStatusColor(status: string): string {
	switch (status) {
		case "working":
			return "blue";
		case "error":
			return "red";
		case "suspended":
			return "yellow";
		case "archived":
			return "gray";
		default:
			return "indigo";
	}
}

/**
 * Status text for a child session.
 *
 * Translated through the shared `status_*` keys; an unknown status falls through
 * to its raw value rather than being relabelled as something it is not.
 */
export function askInPassingStatusLabel(status: string, t: (key: string) => string): string {
	const key = `status_${status}`;
	const label = t(key);
	return label === key ? status : label;
}

/** The label a title-less row shows: the id prefix, which search also matches. */
export function askInPassingSessionLabel(
	session: Pick<AskInPassingSession, "id" | "title">,
): string {
	return session.title?.trim() || `#${session.id.slice(0, 8)}`;
}

export function AskInPassingSessionRow({
	session,
	archived,
	busy = false,
	onOpen,
	onArchive,
	onUnarchive,
}: AskInPassingSessionRowProps) {
	const { t } = useTranslation("narrator");
	const openLabel = t("backgroundTasks.askInPassingOpen");

	return (
		<Box
			data-ask-in-passing={session.id}
			data-ask-in-passing-archived={archived ? "" : undefined}
			p="xs"
			style={{
				border: "1px solid var(--mantine-color-default-border)",
				borderRadius: "var(--mantine-radius-sm)",
			}}
		>
			{/* The whole header opens the session; the action icons below stop
			    propagation so archiving cannot also navigate away. */}
			<Box
				className={classes.header}
				onClick={() => onOpen(session.id)}
				style={{ cursor: "pointer" }}
			>
				<Group gap={6} wrap="nowrap" className={classes.identity}>
					<IconMessageQuestion size={14} />
					<Badge size="xs" variant="light" color="grape">
						{t("backgroundTasks.askInPassingBadge")}
					</Badge>
				</Group>
				<Text
					size="xs"
					fw={500}
					className={classes.summary}
					lineClamp={2}
					data-ask-in-passing-summary
					title={askInPassingSessionLabel(session)}
				>
					{askInPassingSessionLabel(session)}
				</Text>
				<Group gap={4} justify="flex-end" className={classes.actions}>
					<Tooltip label={openLabel}>
						<ActionIcon
							size="xs"
							variant="subtle"
							color="indigo"
							aria-label={openLabel}
							data-ask-in-passing-open
							onClick={(event) => {
								event.stopPropagation();
								onOpen(session.id);
							}}
						>
							<IconExternalLink size={12} />
						</ActionIcon>
					</Tooltip>
					{/* Only when the caller may actually write: a shared read-only question
					    is still listable and openable, but its archive endpoint refuses. */}
					{session.canWrite &&
						(archived ? (
							<Tooltip label={t("backgroundTasks.askInPassingUnarchive")}>
								<ActionIcon
									size="xs"
									variant="subtle"
									color="gray"
									aria-label={t("backgroundTasks.askInPassingUnarchive")}
									data-ask-in-passing-unarchive
									loading={busy}
									onClick={(event) => {
										event.stopPropagation();
										onUnarchive(session.id);
									}}
								>
									<IconArchiveOff size={12} />
								</ActionIcon>
							</Tooltip>
						) : (
							<Tooltip label={t("backgroundTasks.askInPassingArchive")}>
								<ActionIcon
									size="xs"
									variant="subtle"
									color="gray"
									aria-label={t("backgroundTasks.askInPassingArchive")}
									data-ask-in-passing-archive
									loading={busy}
									onClick={(event) => {
										event.stopPropagation();
										onArchive(session.id);
									}}
								>
									<IconArchive size={12} />
								</ActionIcon>
							</Tooltip>
						))}
					{session.substatus.includes("unread") && (
						<Badge size="xs" variant="light" color="green" data-ask-in-passing-unread>
							{t("status_unread")}
						</Badge>
					)}
					<Badge size="xs" variant="light" color={askInPassingStatusColor(session.status)}>
						{askInPassingStatusLabel(session.status, t)}
					</Badge>
				</Group>
			</Box>
		</Box>
	);
}
