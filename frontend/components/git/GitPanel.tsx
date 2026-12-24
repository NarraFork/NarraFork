import { Alert, Box, Button, Group, Loader, Stack, Text } from "@mantine/core";
import type { GitWorkspaceDenial } from "@shared/git-workspace";
import { IconRefresh } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useAuth";
import {
	type GitTarget,
	gitWorkspaceTarget,
	invalidateWorkspaceQueries,
	useGitWorkspace,
	useGitWorkspaceSubscription,
} from "../../hooks/useGit";
import { describeApiError } from "../../lib/api-error";
import { gitTargetKey } from "../../lib/api/git";
import { gitWorkspaceDenialMessage } from "../../lib/git-workspace-denial";
import { ConfirmDialogProvider } from "../common/ConfirmDialogProvider";
import { PathRulesPopover } from "../narrator/interaction/PathRulesPopover";
import { GitBranchBar } from "./GitBranchBar";
import { GitChangesTab } from "./GitChangesTab";
import { GitCommitGraph } from "./GitCommitGraph";

/** Every narrator host resolves its own workspace capability. */
export function GitPanel({ narratorId }: { narratorId?: string }) {
	// Undefined until first asked for. The dialog lives here, not beside the refusal that opens
	// it: Git recovers as soon as the blocking rule changes, while its editor is still in use.
	const [rulesOpened, setRulesOpened] = useState<boolean>();
	if (!narratorId) return null;
	return (
		<>
			<NarratorGitPanel narratorId={narratorId} onOpenRules={() => setRulesOpened(true)} />
			{rulesOpened !== undefined && (
				<PathRulesDialog
					narratorId={narratorId}
					opened={rulesOpened}
					onClose={() => setRulesOpened(false)}
				/>
			)}
		</>
	);
}

function PathRulesDialog({
	narratorId,
	...controlled
}: {
	narratorId: string;
	opened: boolean;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrator");
	return <PathRulesPopover narratorId={narratorId} t={t} controlled={controlled} />;
}

/** The way to the place where the blocking rule can be changed, when this reader can get there. */
function DenialAction({
	denial,
	onOpenRules,
}: {
	denial: GitWorkspaceDenial;
	onOpenRules: () => void;
}) {
	const { t } = useTranslation("git");
	const { data: user } = useCurrentUser();
	const link = { textDecoration: "none", alignSelf: "flex-start" };
	if (denial.source === "narrator")
		return (
			<Button
				size="compact-xs"
				variant="light"
				style={{ alignSelf: "flex-start" }}
				onClick={onOpenRules}
			>
				{t("workspace.openRules")}
			</Button>
		);
	if (denial.source === "project" && denial.projectId)
		return (
			<Link
				to="/projects/$projectId/settings"
				params={{ projectId: denial.projectId }}
				style={link}
			>
				<Button component="span" size="compact-xs" variant="light">
					{t("workspace.openProjectSettings")}
				</Button>
			</Link>
		);
	// The page itself redirects everyone but an administrator.
	if (denial.source === "global" && user?.role === "admin")
		return (
			<Link to="/settings/agent" style={link}>
				<Button component="span" size="compact-xs" variant="light">
					{t("workspace.openGlobalSettings")}
				</Button>
			</Link>
		);
	return null;
}

function NarratorGitPanel({
	narratorId,
	onOpenRules,
}: {
	narratorId: string;
	onOpenRules: () => void;
}) {
	const { t } = useTranslation(["git", "errors"]);
	const qc = useQueryClient();
	const workspaceQuery = useGitWorkspace(narratorId);
	const workspace = workspaceQuery.data;
	const target = useMemo(
		() => (!workspaceQuery.isError ? gitWorkspaceTarget(narratorId, workspace) : null),
		[narratorId, workspace, workspaceQuery.isError],
	);

	const retainedTarget = useRef<GitTarget | null>(null);
	if (target || retainedTarget.current?.narratorId !== narratorId)
		retainedTarget.current = target
			? {
					narratorId: target.narratorId,
					workspaceKey: target.workspaceKey,
					repositoryKey: target.repositoryKey,
					canWrite: false,
				}
			: null;
	const subscriptionTarget = target ?? retainedTarget.current;
	// This owner remains mounted when private content is replaced by the recovery state.
	const subscriptions = useGitWorkspaceSubscription(subscriptionTarget);
	const state = subscriptionTarget ? subscriptions.getState(subscriptionTarget) : "waiting";
	const suspended = !!subscriptionTarget && !subscriptions.canRead(subscriptionTarget);
	const described = describeApiError(workspaceQuery.error, t);
	const accessDenied = workspaceQuery.accessDenied || state === "denied";
	const denialMessage = gitWorkspaceDenialMessage(t, workspaceQuery.accessDenial);

	// A refusal withholds `data` and may drop the query entirely; explain it rather than spin or
	// render nothing. No workspace facts are shown, only the refusal and a retry.
	if (workspaceQuery.isPending && !workspaceQuery.accessDenied) return <Loader size="sm" />;

	return (
		<Stack gap={4} style={{ height: "100%", minHeight: 0 }}>
			{!target || workspaceQuery.accessDenied || suspended ? (
				<Stack gap={4} p="xs">
					<Group justify="flex-end">
						<Button
							size="compact-xs"
							variant="subtle"
							leftSection={<IconRefresh size={13} />}
							loading={workspaceQuery.isFetching}
							onClick={() => {
								if (subscriptionTarget && suspended && state !== "workspace_changed")
									subscriptions.refresh(subscriptionTarget);
								else void workspaceQuery.refetch();
							}}
						>
							{t("workspace.retry")}
						</Button>
					</Group>
					<Alert
						color="yellow"
						title={t(
							`workspace.${
								accessDenied
									? "access_denied"
									: suspended
										? state === "refresh_required"
											? "refresh_required"
											: state === "waiting"
												? "loading"
												: "recovering"
										: workspaceQuery.isError
											? "error"
											: (workspace?.state ?? "error")
							}`,
						)}
					>
						{accessDenied ? (
							denialMessage ? (
								<Stack gap="xs">
									<Text size="sm">{denialMessage}</Text>
									{workspaceQuery.accessDenial && (
										<DenialAction denial={workspaceQuery.accessDenial} onOpenRules={onOpenRules} />
									)}
								</Stack>
							) : null
						) : suspended ? null : workspaceQuery.error ? (
							described.status === 503 && !described.localized ? (
								t("workspace.refresh_required")
							) : (
								described.message
							)
						) : (
							workspace?.reason
						)}
					</Alert>
				</Stack>
			) : (
				<ConfirmDialogProvider
					key={`${narratorId}:${gitTargetKey(target)}:${workspace?.cwd}:${workspace?.capabilities.write}`}
				>
					<GitPanelContent
						target={target}
						onRefresh={() => invalidateWorkspaceQueries(qc, target)}
						readOnly={!workspace?.capabilities.write}
					/>
				</ConfirmDialogProvider>
			)}
		</Stack>
	);
}

/** The panel for an already-resolved target; exported for tests. */
export function GitPanelContent({
	target,
	onRefresh,
	readOnly = false,
}: {
	target: GitTarget;
	onRefresh?: () => void;
	readOnly?: boolean;
}) {
	const { t } = useTranslation("git");
	const qc = useQueryClient();
	const subscriptions = useGitWorkspaceSubscription(target);
	const state = subscriptions.getState(target);

	const refresh = () => {
		if (onRefresh) onRefresh();
		else invalidateWorkspaceQueries(qc, target);
	};

	if (!subscriptions.canRead(target))
		return (
			<Stack gap={4} p="xs">
				<Group justify="flex-end">
					<Button
						size="compact-xs"
						variant="subtle"
						leftSection={<IconRefresh size={13} />}
						onClick={refresh}
					>
						{t("workspace.retry")}
					</Button>
				</Group>
				<Alert
					color="yellow"
					title={t(
						`workspace.${state === "denied" ? "access_denied" : state === "refresh_required" ? "refresh_required" : state === "waiting" ? "loading" : "recovering"}`,
					)}
				/>
			</Stack>
		);

	return (
		<div
			style={{ height: "100%", flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}
		>
			{readOnly && (
				<Alert color="yellow" m="xs" mb={0}>
					{t("workspace.readOnly")}
				</Alert>
			)}
			<Box style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
				<GitBranchBar target={target} readOnly={readOnly} />
				<GitChangesTab target={target} onRefresh={refresh} />
				<GitCommitGraph target={target} />
			</Box>
		</div>
	);
}
