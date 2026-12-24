import {
	gitWorkspaceTarget,
	useGitLineStats,
	useGitStatus,
	useGitWorkspace,
} from "@frontend/hooks/useGit";
import { useWorkspaceContext } from "@frontend/hooks/useWorkspaceContext";
import { gitWorkspaceDenialMessage } from "@frontend/lib/git-workspace-denial";
import { ActionIcon, Badge, Group, Skeleton, Text, Tooltip } from "@mantine/core";
import { IconFolder, IconGitBranch, IconRefresh } from "@tabler/icons-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { GitLineStatsSummary } from "../../git/GitLineStatsSummary";
import { isActivationKey, isTextSelectionGesture } from "./git-bar-trigger";
import { NarratorWorktreeControls } from "./NarratorWorktreeControls";

/**
 * Git strip for a narrator's workspace.
 *
 * Every workspace reserves 30px immediately: skeleton, ordinary cwd or Git facts
 * replace each other in place. A cached non-Git result must not permanently hide
 * Git features after git init or a directory switch.
 */
export function NarratorGitBar({
	narratorId,
	onOpenGitPanel,
	onRequirement,
}: {
	narratorId: string;
	onOpenGitPanel: () => void;
	onRequirement?: (text: string) => void;
}) {
	const { t } = useTranslation("git");
	const workspace = useGitWorkspace(narratorId);
	const { data: executionContext } = useWorkspaceContext(narratorId);
	const target = !workspace.isError ? gitWorkspaceTarget(narratorId, workspace.data) : null;
	const status = useGitStatus(target, "summary");
	const lineStats = useGitLineStats(target, "summary");
	const workspaceState = workspace.data?.state;
	const authorizationState = workspace.authorizationState;
	const authorizationLabel =
		authorizationState === "paused" || authorizationState === "workspace_changed"
			? "recovering"
			: authorizationState === "refresh_required"
				? "refresh_required"
				: authorizationState === "denied"
					? "access_denied"
					: !workspace.data && authorizationState === "waiting"
						? "loading"
						: undefined;
	useEffect(() => {
		if (status.data) workspace.rememberCounts?.(status.data);
	}, [status.data, workspace.rememberCounts]);
	const counts = status.data ?? workspace.displayCounts;
	const denialMessage =
		authorizationState === "denied"
			? gitWorkspaceDenialMessage(t, workspace.accessDenial)
			: undefined;
	// The panel is the only place with room to explain a refusal and lead to the blocking rule.
	const canOpen = !!target || !!denialMessage;
	const WorkspaceIcon = workspaceState === "not_git" ? IconFolder : IconGitBranch;
	return (
		<Group
			px="md"
			py={4}
			gap={6}
			wrap="nowrap"
			data-git-slot
			role={canOpen ? "button" : undefined}
			tabIndex={canOpen ? 0 : undefined}
			aria-label={t("panel.title")}
			style={{
				height: 30,
				flexShrink: 0,
				overflow: "hidden",
				cursor: canOpen ? "pointer" : undefined,
				userSelect: "text",
			}}
			onClick={(event) => {
				// Portal events bubble through React, even when outside this DOM row.
				if (!canOpen || !event.currentTarget.contains(event.target as Node)) return;
				if (!isTextSelectionGesture(window.getSelection())) onOpenGitPanel();
			}}
			onKeyDown={(event) => {
				if (!canOpen || !event.currentTarget.contains(event.target as Node)) return;
				if (isActivationKey(event.key)) {
					event.preventDefault();
					onOpenGitPanel();
				}
			}}
		>
			<Group gap={6} wrap="nowrap">
				<WorkspaceIcon size={14} color="var(--mantine-color-dimmed)" aria-hidden="true" />
				{workspace.isPending && !workspace.data ? (
					<Skeleton height={12} width={140} radius="sm" />
				) : (
					<Tooltip label={denialMessage} disabled={!denialMessage} multiline w={340}>
						<Text
							size="xs"
							c="dimmed"
							ff="monospace"
							truncate
							title={
								executionContext
									? `${executionContext.deviceId}: ${executionContext.cwd}`
									: undefined
							}
						>
							{workspaceState === "not_git"
								? executionContext?.cwd
								: workspaceState === "ready"
									? status.data?.branch || workspace.data?.branch || t("workspace.ready")
									: t(
											`workspace.${authorizationLabel ?? (workspace.isError ? "error" : (workspaceState ?? "error"))}`,
										)}
						</Text>
					</Tooltip>
				)}
			</Group>
			{counts && (
				<Tooltip label={t("panel.changes")}>
					<Badge size="xs" variant="light">
						<Group gap={5} wrap="nowrap">
							<Text span size="xs" fw={600}>
								{counts.totalFilesExact === false ||
								(counts.totalFilesExact === undefined && counts.truncated)
									? t("workspace.atLeastFiles", { count: counts.totalFiles })
									: counts.totalFiles}
							</Text>
							{target && <GitLineStatsSummary {...lineStats} compact />}
						</Group>
					</Badge>
				</Tooltip>
			)}
			{/* A denial stays retryable: a project, global or parent rule changes without an event. */}
			{(authorizationState === "refresh_required" || authorizationState === "denied") && (
				<ActionIcon
					size="xs"
					variant="subtle"
					aria-label={t("workspace.retry")}
					onClick={(event) => {
						event.stopPropagation();
						workspace.refreshAuthorization();
					}}
				>
					<IconRefresh size={13} />
				</ActionIcon>
			)}
			<NarratorWorktreeControls
				key={narratorId}
				narratorId={narratorId}
				onRequirement={onRequirement}
				canCreateWorktree={
					!!target &&
					workspace.authorizationState === "authorized" &&
					workspace.data?.capabilities.write === true
				}
			/>
			{target && !workspace.data?.capabilities.write && (
				<Text size="xs" c="dimmed">
					{t("workspace.readOnly")}
				</Text>
			)}
		</Group>
	);
}
