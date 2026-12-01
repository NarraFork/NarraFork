/**
 * The "团队 / Team" marker in a coordinator session's header: the session IS a project team
 * (`team` trait). Two forms:
 * - on the coordinator's own session page (under `TeamSessionProvider`, `teamId === narratorId`)
 *   it opens a popover: the status, the people, the team panels (dock panels on a desktop,
 *   drawers on a phone), the running sessions, pin / pause all / settings / disband and the
 *   project page. It reads 「团队 · N」 in amber while N things wait for this member (pending
 *   calls plus items to accept, the sidebar team tab's count).
 * - everywhere else (a workspace, a window) it leads to the team page
 *   `/projects/$projectId/teams/$teamId` (the team id is the coordinator's narrator id).
 *
 * Split in two so the header can budget the badge before it paints:
 * - {@link useNarratorTeamBadge} decides whether the badge shows and returns its fixed width;
 *   the panel hands that width to `resolveHeaderLayoutAfterTitle`, so tools move into the
 *   overflow menu instead of the badge pushing overflow / close past the row edge.
 * - {@link NarratorTeamBadge} paints exactly that box.
 *
 * Everything route-shaped goes through the router, so a reverse-proxy subpath works:
 * the native anchor's href (Ctrl / middle click, open in new tab) is the router's public,
 * basepath-prefixed href, and "am I on the team page" compares router paths, never the
 * prefixed `window.location.pathname`.
 *
 * Not shown:
 * - in the Remote Access build, whose router has no team page (the click would land on its
 *   unsupported-page screen);
 * - outside a router (nowhere to navigate to);
 * - on the team page itself, where the panel is that team's conversation.
 */

import { useMobileDrawerHistory } from "@frontend/hooks/useMobileDrawerHistory";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { lazyWithRetry } from "@frontend/lib/lazy-with-retry";
import { Badge, Center, Drawer, Loader, Popover, Tooltip, UnstyledButton } from "@mantine/core";
import { hasTeamTrait } from "@shared/team-trait";
import { IconUsersGroup } from "@tabler/icons-react";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import {
	type MouseEvent,
	Suspense,
	useCallback,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import type { TeamBadgeDialog } from "../../teams/TeamSessionPanels";
import {
	TEAM_ATTENTION_COLOR,
	type TeamPanelKind,
	teamWaitingCount,
	teamWaitingText,
	useTeamSession,
	useTeamSessionState,
} from "../../teams/team-session-context";
import { headerBadgeLayoutWidth } from "./header-title-width";

const loadTeamPanels = () => import("../../teams/TeamSessionPanels");
const TeamBadgePopoverContent = lazyWithRetry(() =>
	loadTeamPanels().then((m) => ({ default: m.TeamBadgePopoverContent })),
);
const TeamBadgeDialogs = lazyWithRetry(() =>
	loadTeamPanels().then((m) => ({ default: m.TeamBadgeDialogs })),
);

const TEAM_ROUTE = "/projects/$projectId/teams/$teamId";
/** `IconUsersGroup size={12}` in the badge's left section. */
const TEAM_BADGE_ICON_PX = 12;

export interface NarratorTeamBadgeTarget {
	projectId: string;
	teamId: string;
	/**
	 * `popover`: the coordinator's own session page (its team is provided); `link`: elsewhere.
	 */
	mode: "link" | "popover";
	/** Public, basepath-prefixed href for the native anchor (link form). */
	href: string;
	/** Visible badge text. */
	text: string;
	/** Tooltip / accessible name. */
	label: string;
	/** Fixed box width; the header layout budgets exactly this. */
	width: number;
}

function stripTrailingSlash(path: string): string {
	return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** The router's current path (basepath already removed), or null outside a router. */
function useRouterPathname(router: AnyRouter | null | undefined): string | null {
	const subscribe = useCallback(
		(onChange: () => void) => {
			if (!router) return () => {};
			// `onBeforeLoad` fires once `state.location` points at the new path; `onResolved`
			// covers navigations that settle without a fresh load.
			const offLoad = router.subscribe("onBeforeLoad", onChange);
			const offResolved = router.subscribe("onResolved", onChange);
			return () => {
				offLoad();
				offResolved();
			};
		},
		[router],
	);
	const read = () => router?.state.location.pathname ?? null;
	return useSyncExternalStore(subscribe, read, read);
}

/** Whether (and how) the session header shows the team badge. */
export function useNarratorTeamBadge({
	narratorId,
	narrator,
	projectId,
	enabled = true,
}: {
	narratorId: string;
	narrator: { traits?: unknown; title?: string | null } | null | undefined;
	projectId: string | null | undefined;
	/** False where the header shows no badges (workspace preview). */
	enabled?: boolean;
}): NarratorTeamBadgeTarget | null {
	const { t } = useTranslation("narrator");
	// No warning outside a router: such hosts simply get no badge.
	const router = useRouter({ warn: false });
	const pathname = useRouterPathname(router);
	const isTeam = hasTeamTrait(narrator?.traits);
	const session = useTeamSession();
	const popover = !!session && session.teamId === narratorId;
	const location = useMemo(() => {
		if (REMOTE_BUILD || !enabled || !router || !projectId || !isTeam) return null;
		return router.buildLocation({
			to: TEAM_ROUTE,
			params: { projectId, teamId: narratorId },
		});
	}, [enabled, router, projectId, isTeam, narratorId]);
	const text = t("teamBadge");
	// The popover form reserves its widest count (「团队 · 99+」) so a count never moves the header.
	const width = useMemo(
		() =>
			headerBadgeLayoutWidth(
				popover ? t("teamBadgeWaiting", { team: text, count: "99+" }) : text,
				TEAM_BADGE_ICON_PX,
			),
		[text, popover, t],
	);
	if (!location || !router || !projectId) return null;
	if (popover)
		return {
			projectId,
			teamId: narratorId,
			mode: "popover",
			href: router.history.createHref(location.publicHref),
			text,
			label: t("teamBadgeMenu", { name: narrator?.title || t("untitled") }),
			width,
		};
	if (pathname !== null && stripTrailingSlash(pathname) === stripTrailingSlash(location.pathname))
		return null;
	return {
		projectId,
		teamId: narratorId,
		mode: "link",
		href: router.history.createHref(location.publicHref),
		text,
		label: t("teamBadgeOpen", { name: narrator?.title || t("untitled") }),
		width,
	};
}

/** What the popover form opens: the page's dock on a desktop, its drawers on a phone. */
export interface NarratorTeamBadgeActions {
	/** Team panels (and the communication panel) open now, shown as active. */
	openKinds?: ReadonlySet<string>;
	onOpenPanel: (kind: TeamPanelKind) => void;
	onOpenCommunication?: () => void;
	onOpenSession?: (narratorId: string) => void;
}

/** The badge's box: exactly the budgeted width in px, so the header arithmetic and paint agree. */
function badgeStyle(target: NarratorTeamBadgeTarget) {
	return {
		width: target.width,
		flex: "0 0 auto",
		cursor: "pointer",
		textTransform: "none",
	} as const;
}

function TeamBadgePopover({
	target,
	actions,
}: {
	target: NarratorTeamBadgeTarget;
	actions: NarratorTeamBadgeActions;
}) {
	const { t } = useTranslation("narrator");
	const [opened, setOpened] = useState(false);
	const [dialog, setDialog] = useState<TeamBadgeDialog | null>(null);
	const waiting = teamWaitingCount(useTeamSessionState()?.summary);
	const close = useCallback(() => setOpened(false), []);
	return (
		<>
			<Popover
				opened={opened}
				onChange={setOpened}
				position="bottom-start"
				shadow="md"
				withinPortal
				trapFocus
				returnFocus
			>
				<Popover.Target>
					<UnstyledButton
						onClick={() => setOpened((value) => !value)}
						aria-label={
							waiting > 0
								? `${target.label} · ${t("teamBadgeWaitingLabel", { count: waiting })}`
								: target.label
						}
						aria-haspopup="dialog"
						aria-expanded={opened}
						data-testid="narrator-team-badge"
						data-mode="popover"
						data-waiting={waiting > 0 ? String(waiting) : undefined}
						style={{ display: "inline-flex", flex: "0 0 auto" }}
					>
						<Badge
							component="span"
							size="sm"
							radius="sm"
							variant="light"
							color={waiting > 0 ? "yellow" : undefined}
							leftSection={<IconUsersGroup size={TEAM_BADGE_ICON_PX} aria-hidden />}
							style={{
								...badgeStyle(target),
								...(waiting > 0 ? { boxShadow: `inset 0 0 0 1px ${TEAM_ATTENTION_COLOR}` } : {}),
							}}
						>
							{waiting > 0
								? t("teamBadgeWaiting", { team: target.text, count: teamWaitingText(waiting) })
								: target.text}
						</Badge>
					</UnstyledButton>
				</Popover.Target>
				{/* Never past the viewport: the running list scrolls on its own, and should the
				    rest still not fit (a very short window) the dropdown scrolls as a whole. */}
				<Popover.Dropdown
					p="sm"
					mah="70dvh"
					style={{ overflowY: "auto" }}
					data-testid="team-badge-dropdown"
				>
					{opened && (
						<Suspense
							fallback={
								<Center w={300} h={120}>
									<Loader size="sm" />
								</Center>
							}
						>
							<TeamBadgePopoverContent
								openKinds={actions.openKinds}
								onOpenPanel={actions.onOpenPanel}
								onOpenCommunication={actions.onOpenCommunication}
								onOpenSession={actions.onOpenSession}
								onOpenDialog={setDialog}
								onClose={close}
							/>
						</Suspense>
					)}
				</Popover.Dropdown>
			</Popover>
			{dialog && (
				<Suspense fallback={null}>
					<TeamBadgeDialogs dialog={dialog} onClose={() => setDialog(null)} />
				</Suspense>
			)}
		</>
	);
}

export function NarratorTeamBadge({
	target,
	actions,
}: {
	target: NarratorTeamBadgeTarget;
	/** The popover form's actions; without them the badge stays a link. */
	actions?: NarratorTeamBadgeActions;
}) {
	if (target.mode === "popover" && actions)
		return <TeamBadgePopover target={target} actions={actions} />;
	return <NarratorTeamBadgeLink target={target} />;
}

function NarratorTeamBadgeLink({ target }: { target: NarratorTeamBadgeTarget }) {
	const router = useRouter({ warn: false });
	const open = (event: MouseEvent<HTMLAnchorElement>) => {
		// Keep modified clicks (new tab / window) to the browser.
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
			return;
		if (!router) return;
		event.preventDefault();
		void router.navigate({
			to: TEAM_ROUTE,
			params: { projectId: target.projectId, teamId: target.teamId },
		});
	};
	return (
		<Tooltip label={target.label} openDelay={300}>
			<Badge
				component="a"
				href={target.href}
				onClick={open}
				aria-label={target.label}
				data-testid="narrator-team-badge"
				size="sm"
				radius="sm"
				variant="light"
				leftSection={<IconUsersGroup size={TEAM_BADGE_ICON_PX} aria-hidden />}
				// Exactly the budgeted box in px (not Mantine's rem-scaled `w`), so the header
				// arithmetic and the paint agree.
				style={badgeStyle(target)}
			>
				{target.text}
			</Badge>
		</Tooltip>
	);
}

/** The overflow menu's team item: 「团队 · N」 while N things wait for this member. */
export function NarratorTeamMenuLabel() {
	const { t } = useTranslation("narrator");
	const waiting = teamWaitingCount(useTeamSessionState()?.summary);
	const text = t("teamBadge");
	return waiting > 0 ? (
		<span style={{ color: "var(--mantine-color-yellow-6)", fontWeight: 600 }}>
			{t("teamBadgeWaiting", { team: text, count: teamWaitingText(waiting) })}
		</span>
	) : (
		<>{text}</>
	);
}

/**
 * The badge popover's content in a drawer, for a header too narrow for the badge (a 320 px
 * phone drops it: `showTitleBadge`). Opened from the overflow menu's team item, so the team always
 * keeps an entry in the header. Its dialogs sit beside it, as the popover's do.
 */
export function TeamOverviewDrawer({
	opened,
	onClose,
	actions,
}: {
	opened: boolean;
	onClose: () => void;
	actions: NarratorTeamBadgeActions;
}) {
	const { t } = useTranslation("narrator");
	const [dialog, setDialog] = useState<TeamBadgeDialog | null>(null);
	useMobileDrawerHistory(opened, onClose);
	return (
		<>
			<Drawer
				opened={opened}
				onClose={onClose}
				position="right"
				size="min(360px, 100%)"
				title={t("teamBadge")}
				data-testid="team-overview-drawer"
			>
				{opened && (
					<Suspense
						fallback={
							<Center h={120}>
								<Loader size="sm" />
							</Center>
						}
					>
						<TeamBadgePopoverContent
							openKinds={actions.openKinds}
							onOpenPanel={actions.onOpenPanel}
							onOpenCommunication={actions.onOpenCommunication}
							onOpenSession={actions.onOpenSession}
							onOpenDialog={setDialog}
							onClose={onClose}
						/>
					</Suspense>
				)}
			</Drawer>
			{dialog && (
				<Suspense fallback={null}>
					<TeamBadgeDialogs dialog={dialog} onClose={() => setDialog(null)} />
				</Suspense>
			)}
		</>
	);
}
