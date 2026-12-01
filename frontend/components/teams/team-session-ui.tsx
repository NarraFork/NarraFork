/**
 * Pieces of a team's top bar shared by the old team page's header (`TeamHeader`) and the
 * coordinator session's team badge popover (`TeamBadgePopover`): the status sentence, the
 * members' avatars and "pause all" with its confirmation.
 */
import { usePauseTeam, useTeamMembers } from "@frontend/hooks/useTeams";
import {
	ActionIcon,
	Avatar,
	Button,
	Group,
	Modal,
	Stack,
	Text,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconUsers } from "@tabler/icons-react";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { UserAvatar } from "../UserAvatar";
import { pauseNotice, type StatusPart, type StatusTone } from "./team-page-model";
import { ATTENTION_TEXT, StatusDot, statusTone, TABULAR } from "./team-page-ui";

/** Avatars shown before +N. */
const AVATARS_SHOWN = 3;

/** 「3 项进行中 · 1 项等你」 with its dot; the waiting part in amber. */
export function StatusSentence({
	tone,
	parts,
	wrap = false,
}: {
	tone: StatusTone;
	parts: StatusPart[];
	/** Wrap instead of truncating (the badge popover's narrow column). */
	wrap?: boolean;
}) {
	const { t } = useTranslation("projects");
	return (
		<Group gap={6} wrap="nowrap" style={{ minWidth: 0 }} data-testid="team-status" data-tone={tone}>
			<StatusDot tone={statusTone(tone)} />
			<Text size="sm" c="dimmed" truncate={!wrap} style={TABULAR}>
				{parts.map((part, index) => (
					<Fragment key={part.key}>
						{index > 0 && " · "}
						<Text
							component="span"
							inherit
							fw={part.key === "waitingYou" ? 600 : undefined}
							style={part.key === "waitingYou" ? { color: ATTENTION_TEXT } : undefined}
							data-part={part.key}
						>
							{t(`teams.page.status.${part.key}`, { count: part.count ?? 0 })}
						</Text>
					</Fragment>
				))}
			</Text>
		</Group>
	);
}

/** The team's people: at most three avatars, then +N; a click opens the members list. */
export function MemberAvatars({
	projectId,
	teamId,
	onOpen,
}: {
	projectId: string;
	teamId: string;
	onOpen: () => void;
}) {
	const { t } = useTranslation("projects");
	const members = useTeamMembers(projectId, teamId, true);
	const people = members.data?.members ?? [];
	const shown = people.slice(0, AVATARS_SHOWN);
	const extra = people.length - shown.length + (members.data?.more ? 1 : 0);
	return (
		<Tooltip label={t("teams.page.header.members")} withinPortal>
			<UnstyledButton
				onClick={onOpen}
				aria-label={t("teams.page.header.members")}
				data-testid="team-members-button"
				style={{ display: "inline-flex", flexShrink: 0 }}
			>
				{shown.length === 0 ? (
					<ActionIcon component="span" size={28} variant="subtle" color="gray">
						<IconUsers size={16} aria-hidden />
					</ActionIcon>
				) : (
					<Avatar.Group spacing={8}>
						{shown.map((member) => (
							<UserAvatar
								key={member.userId}
								username={member.username}
								avatarColor={member.avatarColor}
								avatarImageId={member.avatarImageId}
								userId={member.userId}
								size={26}
								showTooltip={false}
							/>
						))}
						{extra > 0 && (
							<Avatar size={26} style={TABULAR}>
								{t("teams.page.header.moreMembers", { count: extra })}
							</Avatar>
						)}
					</Avatar.Group>
				)}
			</UnstyledButton>
		</Tooltip>
	);
}

/**
 * "Pause all"'s confirmation: stops every running session of the tree, coordinator first, then
 * says how many were stopped (members only; the caller decides who may).
 */
export function PauseAllConfirm({
	projectId,
	teamId,
	opened,
	onClose,
}: {
	projectId: string;
	teamId: string;
	opened: boolean;
	onClose: () => void;
}) {
	const { t } = useTranslation("projects");
	const pause = usePauseTeam(projectId, teamId);
	const pauseAll = () => {
		pause.mutate(undefined, {
			onSuccess: (outcome) => {
				onClose();
				const notice = pauseNotice(outcome);
				notifications.show({
					color: notice.color,
					message: t(`teams.top.${notice.key}`, {
						count: outcome.stopped,
						stopped: outcome.stopped,
						failed: outcome.failed,
						idle: outcome.alreadyIdle,
					}),
				});
			},
			onError: () => notifications.show({ color: "red", message: t("teams.top.pauseError") }),
		});
	};
	return (
		<Modal opened={opened} onClose={onClose} title={t("teams.top.pauseConfirmTitle")} size="sm">
			<Stack>
				<Text size="sm">{t("teams.top.pauseConfirm")}</Text>
				<Group justify="flex-end" gap="xs">
					<Button variant="default" onClick={onClose}>
						{t("teams.create.cancel")}
					</Button>
					<Button loading={pause.isPending} onClick={pauseAll} data-testid="team-pause-confirm">
						{t("teams.top.pauseConfirmButton")}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}
