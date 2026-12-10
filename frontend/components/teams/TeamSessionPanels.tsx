/**
 * The team panels of a coordinator's session page (lazily loaded): 「等你处理」, 「工作」, 「动态」,
 * one work item, and the team badge's popover. The same content components are hosted by the
 * desktop dock (`dock/panels.tsx`: `team-attention`, `team-work`, `team-activity`, `team-item`)
 * and by the phone's drawers (`MobileToolPanelHost`, through {@link TeamMobilePanel}).
 *
 * They read the team from `TeamSessionProvider` (who, plus the live summary) and do their own
 * reads, only while `visible` (the dock keeps hidden tabs mounted; a drawer mounts only when
 * open): the open board columns (shared by 等你处理 and 工作 through their query keys), the
 * pending calls (members), the sizes of the rows shown, the activity, the work item. The members
 * are read only while the popover is open.
 */
import { NarratorStatusIcon } from "@frontend/components/nav/NarratorStatusIcon";
import { PinToSidebarButton } from "@frontend/components/nav/PinToSidebarButton";
import { useMobileDrawerHistory } from "@frontend/hooks/useMobileDrawerHistory";
import {
	useArchiveTeam,
	useTeamApprovals,
	useTeamBoardColumn,
	useTeamReadyItems,
	useTeamWorkStats,
} from "@frontend/hooks/useTeams";
import {
	Box,
	Button,
	Divider,
	Drawer,
	Group,
	ScrollArea,
	Stack,
	Text,
	UnstyledButton,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { TeamBoardItem, TeamPageSummary, TeamPendingApproval } from "@shared/project-teams";
import {
	IconActivity,
	IconBellRinging,
	IconExternalLink,
	IconListCheck,
	IconPlayerPause,
	IconSettings,
	IconSitemap,
	IconUsersMinus,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { TeamActivity } from "./TeamActivity";
import { attentionCardLayout, TeamAttention } from "./TeamAttention";
import { TeamDisbandDialog } from "./TeamDisbandDialog";
import { TeamMembersPanel } from "./TeamMembers";
import { TeamSettingsModal } from "./TeamSettingsModal";
import { TeamReadOnlyStart, TeamStart } from "./TeamStart";
import { TeamWorkDrawer, TeamWorkItemView } from "./TeamWorkDrawer";
import { TeamWorkList } from "./TeamWorkList";
import {
	attentionEntries,
	onlookerSeesWaiting,
	statusSentence,
	teamPageMode,
	teamPinTitle,
	unfinishedCount,
	withReadyItems,
	workGroups,
} from "./team-page-model";
import { ATTENTION_TEXT, TABULAR } from "./team-page-ui";
import {
	type TeamPanelKind,
	teamWaitingCount,
	useTeamHighlight,
	useTeamSession,
	useTeamSessionState,
} from "./team-session-context";
import { MemberAvatars, PauseAllConfirm, StatusSentence } from "./team-session-ui";

/** How a host opens what a panel points at. */
export interface TeamPanelActions {
	/** A work item: a dock panel on a desktop, a drawer on a phone. */
	onOpenItem: (itemId: string, options?: { returning?: boolean }) => void;
	/** A session of the tree (a worker): a dock panel on a desktop, its page on a phone. */
	onOpenSession?: (narratorId: string) => void;
}

const NO_IDS: readonly string[] = [];

/** The open board columns (queued, in progress, review: a page of 50 each), while visible. */
function useOpenBoard(projectId: string, teamId: string, enabled: boolean) {
	const queued = useTeamBoardColumn(projectId, teamId, "queued", enabled);
	const inProgress = useTeamBoardColumn(projectId, teamId, "in_progress", enabled);
	const review = useTeamBoardColumn(projectId, teamId, "review", enabled);
	const items: TeamBoardItem[] = useMemo(
		() =>
			[queued.data, inProgress.data, review.data].flatMap(
				(data) => data?.pages.flatMap((page) => page.items) ?? [],
			),
		[queued.data, inProgress.data, review.data],
	);
	const columns = [queued, inProgress, review];
	return {
		items,
		/** Every column has been read (live or from the cache). */
		known: columns.every((column) => column.data !== undefined),
		loading: columns.some((column) => column.isLoading),
		failed: columns.some((column) => column.isError),
		hasMore: columns.some((column) => column.hasNextPage),
		loadMore: () => {
			for (const column of columns) if (column.hasNextPage) void column.fetchNextPage();
		},
	};
}

/** The pending calls of the tree (members only), while visible. */
function usePendingCalls(projectId: string, teamId: string, member: boolean, enabled: boolean) {
	const approvals = useTeamApprovals(projectId, teamId, member && enabled);
	return {
		known: approvals.data !== undefined,
		calls: member ? (approvals.data?.approvals ?? []) : ([] as TeamPendingApproval[]),
		more: approvals.data?.more ?? false,
		unscanned: approvals.data?.unscanned ?? false,
		loading: member && enabled && approvals.isLoading,
	};
}

/**
 * The status sentence the work list shows: what waits counted from the pending calls and the
 * open items read (an onlooker: the items whose worker waits on a person).
 */
function workStatus(
	summary: TeamPageSummary | undefined,
	items: readonly TeamBoardItem[],
	calls: readonly TeamPendingApproval[],
	more: boolean,
) {
	const member = summary?.access === "write";
	const entries = attentionEntries({
		member,
		approvals: calls,
		items,
		archived: summary?.coordinatorStatus === "archived",
	});
	const groups = workGroups(
		items,
		calls,
		member ? undefined : (item) => onlookerSeesWaiting(item, summary),
	);
	return {
		groups,
		status: teamStatus(summary, {
			count: member ? entries.length : groups.needsYou.length,
			items: groups.needsYou.length,
			more: member && more,
		}),
	};
}

/** The status sentence of a summary, the pending calls known or not (the popover reads none). */
export function teamStatus(
	summary: TeamPageSummary | undefined,
	waiting?: { count: number; items: number; more?: boolean },
) {
	if (!summary) return null;
	const member = summary.access === "write";
	return statusSentence({
		summary,
		member,
		waiting: waiting?.count ?? teamWaitingCount(summary),
		waitingItems: waiting?.items ?? (member ? (summary.readyItemCount ?? 0) : 0),
		waitingMore: waiting?.more,
	});
}

/**
 * The team could not be read (nothing read before): one line saying so, and a retry. Every team
 * panel and the popover show it instead of an empty list or a blank card area.
 */
export function TeamLoadFailed({ compact = false }: { compact?: boolean }) {
	const { t } = useTranslation("narrator");
	const state = useTeamSessionState();
	if (!state?.failed) return null;
	return (
		<Group
			gap="xs"
			wrap="nowrap"
			justify="space-between"
			p={compact ? 0 : "md"}
			data-testid="team-load-failed"
			data-unavailable={state.unavailable ? "true" : undefined}
		>
			<Text size="sm" c="dimmed" style={{ minWidth: 0 }}>
				{t(state.unavailable ? "teamSession.unavailable" : "teamSession.loadFailed")}
			</Text>
			{!state.unavailable && state.retry && (
				<Button
					size="compact-xs"
					variant="default"
					onClick={state.retry}
					data-testid="team-load-retry"
					style={{ flexShrink: 0 }}
				>
					{t("retry", { ns: "common" })}
				</Button>
			)}
		</Group>
	);
}

function Empty({ children }: { children: ReactNode }) {
	return (
		<Text size="sm" c="dimmed" p="md" data-testid="team-panel-empty">
			{children}
		</Text>
	);
}

/**
 * The width of the element the returned ref is put on: read before paint, then on every
 * resize. Its own width, never the viewport's: a dock column is narrow on a wide screen.
 */
function useOwnWidth() {
	const [element, ref] = useState<HTMLDivElement | null>(null);
	const [width, setWidth] = useState(0);
	useLayoutEffect(() => {
		if (!element) return;
		setWidth(element.getBoundingClientRect().width);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((records) => {
			const next = records[records.length - 1]?.contentRect.width;
			if (typeof next === "number") setWidth(next);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [element]);
	return { ref, width };
}

/** 「等你处理」: the pending calls and the items to accept, acted on in place. */
export function TeamAttentionPanelContent({
	visible,
	onSettled,
	onOpenItem,
	onOpenSession,
}: TeamPanelActions & {
	visible: boolean;
	/** Called once the cards are read (the dock fits the panel's height to them). */
	onSettled?: () => void;
}) {
	const { t } = useTranslation("narrator");
	const session = useTeamSession();
	const state = useTeamSessionState();
	const projectId = session?.projectId ?? "";
	const teamId = session?.teamId ?? "";
	const summary = state?.summary;
	const member = summary?.access === "write";
	const board = useOpenBoard(projectId, teamId, visible && !!summary);
	const pending = usePendingCalls(projectId, teamId, member, visible);
	// The ready items on their own (members): the review column's first page may not reach them.
	const ready = useTeamReadyItems(projectId, teamId, member && visible);
	const readyItems = useMemo(
		() => ready.data?.pages.flatMap((page) => page.items) ?? [],
		[ready.data],
	);
	const items = useMemo(() => withReadyItems(board.items, readyItems), [board.items, readyItems]);
	// Open rows' sizes share the work panel's read (same ids); the extra ready rows read apart.
	const openIds = useMemo(() => board.items.map((item) => item.id), [board.items]);
	const extraIds = useMemo(
		() => items.slice(board.items.length).map((item) => item.id),
		[items, board.items.length],
	);
	const openStats = useTeamWorkStats(projectId, teamId, visible ? openIds : NO_IDS);
	const extraStats = useTeamWorkStats(projectId, teamId, visible ? extraIds : NO_IDS);
	const stats = useMemo(
		() => ({ ...extraStats.stats, ...openStats.stats }),
		[openStats.stats, extraStats.stats],
	);
	const entries = attentionEntries({
		member,
		approvals: pending.calls,
		items,
		archived: summary?.coordinatorStatus === "archived",
	});
	const settled =
		!!summary && !board.loading && !pending.loading && !(member && visible && ready.isLoading);
	useEffect(() => {
		if (settled) onSettled?.();
	}, [settled, onSettled]);
	const { ref, width } = useOwnWidth();
	if (!session) return null;
	if (state?.failed) return <TeamLoadFailed />;
	if (entries.length === 0) {
		if (!settled) return null;
		return (
			<Empty>{t(member ? "teamSession.attentionEmpty" : "teamSession.attentionOnlooker")}</Empty>
		);
	}
	const base = state?.team?.baseBranch ?? "main";
	return (
		// Measured itself: the cards stack under 640 px of panel, whatever the viewport.
		<Box p="sm" ref={ref} data-testid="team-attention-panel">
			<TeamAttention
				entries={entries}
				cardLayout={attentionCardLayout(width)}
				phone={false}
				inPage
				flush
				hideTitle
				teamId={teamId}
				projectId={projectId}
				base={base}
				stats={stats}
				more={pending.more || !!ready.hasNextPage}
				unscanned={pending.unscanned}
				onHover={session.highlight.set}
				onOpenItem={onOpenItem}
				onOpenSession={onOpenSession}
			/>
		</Box>
	);
}

/** 「工作」: the status sentence, then the work list (or, before any work, how to start). */
export function TeamWorkPanelContent({
	visible,
	onOpenItem,
}: Pick<TeamPanelActions, "onOpenItem"> & { visible: boolean }) {
	const { t } = useTranslation("projects");
	const session = useTeamSession();
	const state = useTeamSessionState();
	const projectId = session?.projectId ?? "";
	const teamId = session?.teamId ?? "";
	const summary = state?.summary;
	const member = summary?.access === "write";
	const highlightId = useTeamHighlight(session);
	const board = useOpenBoard(projectId, teamId, visible && !!summary);
	const pending = usePendingCalls(projectId, teamId, member, visible);
	const [finishedIds, setFinishedIds] = useState<Record<"done" | "cancelled", string[]>>({
		done: [],
		cancelled: [],
	});
	const onVisibleFinishedIds = useCallback(
		(column: "done" | "cancelled", ids: string[]) =>
			setFinishedIds((current) =>
				current[column].join(",") === ids.join(",") ? current : { ...current, [column]: ids },
			),
		[],
	);
	// The open rows' sizes share their read with 等你处理 (same ids, same key); finished rows apart.
	const openIds = useMemo(() => board.items.map((item) => item.id), [board.items]);
	const finished = useMemo(() => [...finishedIds.done, ...finishedIds.cancelled], [finishedIds]);
	const openStats = useTeamWorkStats(projectId, teamId, visible ? openIds : NO_IDS);
	const finishedStats = useTeamWorkStats(projectId, teamId, visible ? finished : NO_IDS);
	const stats = useMemo(
		() => ({ ...finishedStats.stats, ...openStats.stats }),
		[openStats.stats, finishedStats.stats],
	);
	const archive = useArchiveTeam(projectId, teamId);
	const [disbanding, setDisbanding] = useState(false);
	if (!session) return null;
	if (state?.failed) return <TeamLoadFailed />;
	const { status } = workStatus(summary, board.items, pending.calls, pending.more);
	const mode = teamPageMode(summary);
	const archived = summary?.coordinatorStatus === "archived";
	const base = state?.team?.baseBranch ?? "main";
	return (
		<Stack gap={0} data-testid="team-work-panel">
			{status && (
				<Box
					px="md"
					py={8}
					style={{ borderBottom: "1px solid var(--mantine-color-default-border)" }}
				>
					<StatusSentence {...status} wrap />
				</Box>
			)}
			{mode.starting ? (
				member ? (
					<TeamStart teamId={teamId} />
				) : (
					<TeamReadOnlyStart />
				)
			) : (
				<Box p={6}>
					<TeamWorkList
						projectId={projectId}
						teamId={teamId}
						summary={summary}
						items={board.items}
						approvals={pending.calls}
						stats={stats}
						base={base}
						loading={board.loading}
						failed={board.failed}
						hasMore={board.hasMore}
						onLoadMore={board.loadMore}
						highlightId={highlightId}
						mode={mode}
						archiving={archive.isPending}
						onArchive={
							member && !archived
								? () =>
										archive.mutate(undefined, {
											onSuccess: () =>
												notifications.show({
													color: "green",
													message: t("teams.page.wrapUp.archived"),
												}),
											onError: () =>
												notifications.show({
													color: "red",
													message: t("teams.page.wrapUp.archiveFailed"),
												}),
										})
								: undefined
						}
						onDisband={member ? () => setDisbanding(true) : undefined}
						onOpenItem={(itemId) => onOpenItem(itemId)}
						onVisibleFinishedIds={onVisibleFinishedIds}
						enabled={visible}
					/>
				</Box>
			)}
			{member && (
				<TeamDisbandDialog
					projectId={projectId}
					teamId={teamId}
					opened={disbanding}
					onClose={() => setDisbanding(false)}
					// The session is kept and stays open: losing its trait closes the team panels.
					onDisbanded={() => {}}
				/>
			)}
		</Stack>
	);
}

/** 「动态」: the team's events, newest first. */
export function TeamActivityPanelContent({ visible }: { visible: boolean }) {
	const session = useTeamSession();
	const failed = useTeamSessionState()?.failed;
	if (!session) return null;
	if (failed) return <TeamLoadFailed />;
	return <TeamActivity projectId={session.projectId} teamId={session.teamId} enabled={visible} />;
}

/** One work item (the `team-item` dock panel). */
export function TeamItemPanelContent({
	itemId,
	returning,
	returningRequestId,
	visible,
	onOpenItem,
	onOpenSession,
	onTitleChange,
}: TeamPanelActions & {
	itemId: string;
	returning?: boolean;
	returningRequestId?: string;
	visible: boolean;
	onTitleChange?: (title: string) => void;
}) {
	const session = useTeamSession();
	const failed = useTeamSessionState()?.failed;
	if (!session) return null;
	if (failed) return <TeamLoadFailed />;
	return (
		<TeamWorkItemView
			projectId={session.projectId}
			teamId={session.teamId}
			itemId={itemId}
			startReturning={returning}
			returningRequestId={returningRequestId}
			enabled={visible}
			onOpenSession={onOpenSession}
			onOpenItem={(next) => onOpenItem(next)}
			onTitleChange={onTitleChange}
		/>
	);
}

/**
 * A team panel in the phone's drawer (`MobileToolPanelHost`): the same content, always visible
 * while mounted. A work item opens in its own full-width drawer on top. Back closes the stacked
 * drawers together (the app's overlays share one same-URL history entry) and stays on the page.
 */
export function TeamMobilePanel({
	kind,
	onOpenSession,
}: {
	kind: TeamPanelKind;
	onOpenSession?: (narratorId: string) => void;
}) {
	const session = useTeamSession();
	const [item, setItem] = useState<{ itemId: string; returning: boolean } | null>(null);
	const closeItem = useCallback(() => setItem(null), []);
	useMobileDrawerHistory(item !== null, closeItem);
	const openItem = useCallback(
		(itemId: string, options?: { returning?: boolean }) =>
			setItem({ itemId, returning: !!options?.returning }),
		[],
	);
	if (!session) return null;
	return (
		<Box style={{ height: "100%", overflowY: "auto" }} data-testid={`team-mobile-${kind}`}>
			{kind === "team-attention" && (
				<TeamAttentionPanelContent visible onOpenItem={openItem} onOpenSession={onOpenSession} />
			)}
			{kind === "team-work" && <TeamWorkPanelContent visible onOpenItem={openItem} />}
			{kind === "team-activity" && <TeamActivityPanelContent visible />}
			<TeamWorkDrawer
				projectId={session.projectId}
				teamId={session.teamId}
				itemId={item?.itemId ?? null}
				startReturning={item?.returning}
				phone
				onClose={closeItem}
				onOpenSession={onOpenSession}
				onOpenItem={(itemId) => openItem(itemId)}
			/>
		</Box>
	);
}

/** Running sessions the popover names before +N (the summary names at most 20). */
const POPOVER_RUNNING_SHOWN = 20;
/** The running list's own height: about six rows, less on a short screen. */
export const RUNNING_LIST_MAX_HEIGHT = "min(200px, 25dvh)";

function PanelButton({
	icon,
	label,
	count,
	amber,
	active,
	onClick,
	testId,
}: {
	icon: ReactNode;
	label: string;
	count?: string;
	amber?: boolean;
	active?: boolean;
	onClick: () => void;
	testId: string;
}) {
	return (
		<UnstyledButton
			onClick={onClick}
			data-testid={testId}
			data-active={active ? "true" : undefined}
			px={8}
			py={6}
			style={{
				display: "flex",
				alignItems: "center",
				gap: 8,
				borderRadius: "var(--mantine-radius-sm)",
				background: active ? "var(--mantine-color-default-hover)" : undefined,
				minHeight: 36,
			}}
		>
			<Box style={{ display: "flex", flexShrink: 0, color: "var(--mantine-color-dimmed)" }}>
				{icon}
			</Box>
			<Text size="sm" style={{ flex: 1, minWidth: 0 }} truncate>
				{label}
			</Text>
			{count && (
				<Text
					size="xs"
					fw={amber ? 700 : undefined}
					c={amber ? undefined : "dimmed"}
					style={{ ...TABULAR, ...(amber ? { color: ATTENTION_TEXT } : {}) }}
				>
					{count}
				</Text>
			)}
		</UnstyledButton>
	);
}

/**
 * The team badge's popover on the coordinator's own session page: the status sentence, the
 * people, the team panels (open or bring forward), the running sessions, then pin, pause all,
 * settings, disband and the project page.
 */
export type TeamBadgeDialog = "members" | "pause" | "settings" | "disband";

export function TeamBadgePopoverContent({
	openKinds,
	onOpenPanel,
	onOpenCommunication,
	onOpenSession,
	onOpenDialog,
	onClose,
}: {
	/** Team panels open now (a desktop dock), shown as active. */
	openKinds?: ReadonlySet<string>;
	onOpenPanel: (kind: TeamPanelKind) => void;
	onOpenCommunication?: () => void;
	onOpenSession?: (narratorId: string) => void;
	/**
	 * Open a dialog. The dialogs live outside the popover ({@link TeamBadgeDialogs}): a click in
	 * a dialog is a click outside the popover, which would close it and take the dialog along.
	 */
	onOpenDialog: (dialog: TeamBadgeDialog) => void;
	/** Close the popover (after an action that opens something else). */
	onClose: () => void;
}) {
	const { t } = useTranslation("projects");
	const { t: tn } = useTranslation("narrator");
	const navigate = useNavigate();
	const session = useTeamSession();
	const state = useTeamSessionState();
	const summary = state?.summary;
	const member = summary?.access === "write";
	// Reads nothing: the list and pending calls the open panels already read, when they did, so
	// the sentence says what the work panel says; else the summary's own counts.
	const board = useOpenBoard(session?.projectId ?? "", session?.teamId ?? "", false);
	const pending = usePendingCalls(session?.projectId ?? "", session?.teamId ?? "", member, false);
	if (!session) return null;
	const { projectId, teamId } = session;
	const team = state?.team;
	const archived = summary?.coordinatorStatus === "archived";
	const running = summary?.runningCount ?? 0;
	const canPause = member && (!archived || running > 0);
	const canEdit = member && !archived;
	const status =
		board.known && (!member || pending.known)
			? workStatus(summary, board.items, pending.calls, pending.more).status
			: teamStatus(summary);
	const waiting = teamWaitingCount(summary);
	const open = summary ? unfinishedCount(summary) : 0;
	const pinTitle = teamPinTitle(team, summary?.coordinatorStatus);
	const agents = (summary?.runningAgents ?? []).slice(0, POPOVER_RUNNING_SHOWN);
	const panel = (kind: TeamPanelKind) => () => {
		onOpenPanel(kind);
		onClose();
	};
	const dialog = (which: TeamBadgeDialog) => () => {
		onClose();
		onOpenDialog(which);
	};
	return (
		<Stack gap={8} w={300} maw="calc(100vw - 32px)" data-testid="team-badge-popover">
			<TeamLoadFailed compact />
			<Stack gap={6}>
				<Text fw={700} size="sm" truncate data-testid="team-popover-name">
					{team?.name ?? ""}
				</Text>
				{status && <StatusSentence {...status} wrap />}
				{summary && (
					<MemberAvatars projectId={projectId} teamId={teamId} onOpen={dialog("members")} />
				)}
			</Stack>
			<Divider />
			<Stack gap={2}>
				<PanelButton
					icon={<IconBellRinging size={16} color={waiting > 0 ? ATTENTION_TEXT : undefined} />}
					label={tn("teamSession.attention")}
					count={waiting > 0 ? String(waiting) : undefined}
					amber={waiting > 0}
					active={openKinds?.has("team-attention")}
					onClick={panel("team-attention")}
					testId="team-popover-open-attention"
				/>
				<PanelButton
					icon={<IconListCheck size={16} />}
					label={tn("teamSession.work")}
					count={summary ? tn("teamSession.workOpen", { count: open }) : undefined}
					active={openKinds?.has("team-work")}
					onClick={panel("team-work")}
					testId="team-popover-open-work"
				/>
				<PanelButton
					icon={<IconActivity size={16} />}
					label={tn("teamSession.activity")}
					active={openKinds?.has("team-activity")}
					onClick={panel("team-activity")}
					testId="team-popover-open-activity"
				/>
				{onOpenCommunication && (
					<PanelButton
						icon={<IconSitemap size={16} />}
						label={tn("communicationTitle")}
						active={openKinds?.has("communication")}
						onClick={() => {
							onOpenCommunication();
							onClose();
						}}
						testId="team-popover-open-communication"
					/>
				)}
			</Stack>
			<Divider />
			<Stack gap={2}>
				<Text size="xs" c="dimmed" fw={600} px={8}>
					{t("teams.page.running.title")}
				</Text>
				{agents.length === 0 ? (
					<Text size="sm" c="dimmed" px={8}>
						{t("teams.page.running.none")}
					</Text>
				) : (
					// Up to 20 sessions: the list scrolls in its own box so the actions under it (pause
					// all, settings, disband) stay in view however many run.
					<ScrollArea.Autosize
						mah={RUNNING_LIST_MAX_HEIGHT}
						type="auto"
						offsetScrollbars
						data-testid="team-running-list"
					>
						{agents.map((agent) => (
							<UnstyledButton
								key={agent.id}
								px={8}
								py={4}
								disabled={!onOpenSession}
								onClick={() => {
									onOpenSession?.(agent.id);
									onClose();
								}}
								data-testid="team-running-session"
								style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 30 }}
							>
								<NarratorStatusIcon size={14} status={agent.status} />
								<Text size="sm" truncate style={{ flex: 1, minWidth: 0 }}>
									{agent.id === teamId ? t("teams.page.coordinator") : agent.title || agent.id}
								</Text>
							</UnstyledButton>
						))}
					</ScrollArea.Autosize>
				)}
				{running > agents.length && (
					<Text size="sm" c="dimmed" px={8} style={TABULAR}>
						+{running - agents.length}
					</Text>
				)}
			</Stack>
			<Divider />
			<Group gap={6} wrap="wrap">
				{pinTitle !== undefined && <PinToSidebarButton type="team" id={teamId} title={pinTitle} />}
				{canPause && (
					<Button
						size="xs"
						variant="default"
						leftSection={<IconPlayerPause size={14} aria-hidden />}
						onClick={dialog("pause")}
						data-testid="team-pause-all"
					>
						{t("teams.page.header.pauseAll")}
					</Button>
				)}
				{canEdit && (
					<Button
						size="xs"
						variant="default"
						leftSection={<IconSettings size={14} aria-hidden />}
						onClick={dialog("settings")}
						data-testid="team-settings"
					>
						{t("teams.page.header.settings")}
					</Button>
				)}
			</Group>
			<Group gap={6} justify="space-between" wrap="nowrap">
				<Button
					size="xs"
					variant="subtle"
					leftSection={<IconExternalLink size={14} aria-hidden />}
					onClick={() => {
						onClose();
						void navigate({ to: "/projects/$projectId", params: { projectId } });
					}}
					data-testid="team-project-page"
				>
					{tn("teamSession.projectPage")}
				</Button>
				{member && (
					<Button
						size="xs"
						variant="subtle"
						color="red"
						leftSection={<IconUsersMinus size={14} aria-hidden />}
						onClick={dialog("disband")}
						data-testid="team-disband"
					>
						{t("teams.disband.menu")}
					</Button>
				)}
			</Group>
		</Stack>
	);
}

/** The badge popover's dialogs, mounted beside the popover (see `onOpenDialog`). */
export function TeamBadgeDialogs({
	dialog,
	onClose,
}: {
	dialog: TeamBadgeDialog | null;
	onClose: () => void;
}) {
	const { t } = useTranslation("projects");
	const session = useTeamSession();
	const state = useTeamSessionState();
	if (!session) return null;
	const { projectId, teamId } = session;
	const member = state?.summary?.access === "write";
	return (
		<>
			<Drawer
				opened={dialog === "members"}
				onClose={onClose}
				position="right"
				size="min(440px, 100%)"
				title={t("teams.members.title")}
			>
				{dialog === "members" && <TeamMembersPanel projectId={projectId} teamId={teamId} />}
			</Drawer>
			<PauseAllConfirm
				projectId={projectId}
				teamId={teamId}
				opened={dialog === "pause"}
				onClose={onClose}
			/>
			<TeamSettingsModal
				projectId={projectId}
				team={state?.team}
				opened={dialog === "settings"}
				onClose={onClose}
			/>
			{member && (
				<TeamDisbandDialog
					projectId={projectId}
					teamId={teamId}
					opened={dialog === "disband"}
					onClose={onClose}
					// The session is kept and stays open: losing its trait closes the team panels.
					onDisbanded={() => {}}
				/>
			)}
		</>
	);
}
