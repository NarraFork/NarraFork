import { useMobileViewport } from "@frontend/hooks/useMobileViewport";
import { Alert, Box, Button, Center, Drawer, Group, Loader, Stack, Text } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import {
	createFileRoute,
	useLocation,
	useNavigate,
	useRouter,
	useSearch,
} from "@tanstack/react-router";
import type { Direction } from "dockview-react";
import type React from "react";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { clearHighlightCache } from "../../components/narrator/markdown/highlight-cache";
import { NarratorPanelSkeleton } from "../../components/narrator/NarratorPanelSkeleton";
import { serializeSeedEnvelope } from "../../components/narrator/panels/layout-envelope";
import { twoNarratorWorkspaceSeed } from "../../components/narrator/workspace/dockview-layout";
import { readOpeningLod } from "../../hooks/useNarratorLod";
import { getAuthSnapshot } from "../../lib/api/client";
import { lazyWithRetry } from "../../lib/lazy-with-retry";
import { narratorLoadingMetrics } from "../../lib/narrator-loading-metrics";
import { queryClient } from "../../lib/query-client";
import { getRecentTabsScope, useRecentTabsScope } from "../../lib/recent-tabs-owner";
import { clearShikiTokenCache } from "../../lib/shiki-token-cache";

// Lazy-loaded heavy panels — not needed for first paint (mobile drawers)
const NarratorTerminal = lazy(() =>
	import("../../components/terminal/NarratorTerminal").then((m) => ({
		default: m.NarratorTerminal,
	})),
);
const SpecPanel = lazy(() =>
	import("../../components/narrator/spec/SpecPanel").then((m) => ({
		default: m.SpecPanel,
	})),
);
const NarratorPanel = lazyWithRetry(() =>
	import("../../components/narrator/NarratorPanel").then((m) => ({
		default: memo(m.NarratorPanel),
	})),
);
const BotChatPage = lazy(() =>
	import("../../components/chat/BotChatPage").then((m) => ({
		default: m.BotChatPage,
	})),
);

import { FocusChatHost } from "../../components/narrator/dock/FocusChatHost";
import { NarratorDock } from "../../components/narrator/dock/NarratorDock";
import { NarratorDockProvider } from "../../components/narrator/dock/NarratorDockContext";
import { TeamSessionProvider } from "../../components/teams/TeamSessionProvider";
import { teamSessionTarget } from "../../components/teams/team-session-context";
import { useMobileDrawerHistory } from "../../hooks/useMobileDrawerHistory";
import { useMobileTerminalDrawerOpen } from "../../hooks/useMobileTerminalDrawerOpen";
import { useNarrator } from "../../hooks/useNarrator";
import { useNarratorUiSummary } from "../../hooks/useNarratorUiSummary";
import { useTerminalCapability } from "../../hooks/usePlatform";
import {
	addSubagentRecentTab,
	recordRecentTabVisit,
	shouldAddSubagentRecentTab,
} from "../../hooks/useRecentTabs";
import { useCanOpenTerminals, useCreateNarratorTerminal } from "../../hooks/useTerminals";
import { useUserPreferences } from "../../hooks/useUserPreferences";
import { api } from "../../lib/api";
import { REMOTE_BUILD } from "../../lib/build-target";
import { APP_HISTORY_SENTINEL, pushHistorySentinel } from "../../lib/history-state";
import {
	isNarratorSubject,
	onPanelDragEnd,
	onPanelDragMove,
	PANEL_DROP_PRIORITY,
	type PanelDragState,
	registerPanelDropTarget,
} from "../../lib/panel-drag";
import {
	APP_SHELL_FULL_BLEED_HEIGHT,
	SAFE_AREA_DRAWER_BODY_STYLE,
	safeAreaDrawerBodyHeight,
	safeAreaDrawerHeaderHeight,
	safeAreaDrawerHeaderPaddingTop,
} from "../../lib/safe-area";
import { isTeamArrival, teamArrivalState } from "../../lib/team-session-link";
import { useWcoTitlebarRows } from "../../lib/wco-titlebar";

export const Route = createFileRoute("/narrators/$narratorId")({
	component: NarratorDetailPage,
});

function routeErrorKey(error: unknown): "denied" | "missing" | "error" {
	const status = error && typeof error === "object" && "status" in error ? error.status : null;
	return status === 401 || status === 403 ? "denied" : status === 404 ? "missing" : "error";
}

/** Drop zone overlay styles for drag-to-split — static, no need to recreate per render. */
const DROP_OVERLAY_STYLES: Record<string, React.CSSProperties> = {
	left: { left: 0, top: 0, width: "50%", height: "100%" },
	right: { right: 0, top: 0, width: "50%", height: "100%" },
	top: { left: 0, top: 0, width: "100%", height: "50%" },
	bottom: { left: 0, bottom: 0, width: "100%", height: "50%" },
};

/**
 * Mobile tool drawers (terminal / spec) share the narrator header's chrome so
 * every panel header is the same height: `py="xs"` (8px) + a `size="sm"` control
 * (28px) + 1px border ≈ 45px. The body fills the rest. `NarratorDetailsPanel`'s
 * own drawer mirrors these values.
 */
const MOBILE_DRAWER_HEADER_HEIGHT = 45;
const MOBILE_DRAWER_STYLES = {
	header: {
		minHeight: safeAreaDrawerHeaderHeight(MOBILE_DRAWER_HEADER_HEIGHT),
		paddingTop: safeAreaDrawerHeaderPaddingTop(8),
		paddingBottom: 8,
		paddingLeft: 16,
		paddingRight: 16,
		borderBottom: "1px solid var(--mantine-color-default-border)",
	},
	body: {
		height: safeAreaDrawerBodyHeight(MOBILE_DRAWER_HEADER_HEIGHT),
		padding: 0,
		...SAFE_AREA_DRAWER_BODY_STYLE,
	},
} as const;

function NarratorDetailPage() {
	const { narratorId } = Route.useParams();
	// Detail determines the variant and permissions, but transport and lazy code
	// can start as soon as the ID is known. Both paths use the loader's handoff.
	useEffect(() => {
		narratorLoadingMetrics.start(narratorId);
		const controller = new AbortController();
		void import("../../components/narrator/NarratorPanel").catch(() => {});
		void import("../../components/narrator/vlist/PretextExactMessageList").catch(() => {});
		void import("../../components/narrator/vlist/pretext-document-loader")
			.then(({ preloadPretextDocumentTail, firstScreenPageSizeForLod }) =>
				preloadPretextDocumentTail(narratorId, {
					firstScreenPageSize: firstScreenPageSizeForLod(readOpeningLod(narratorId)),
					signal: controller.signal,
				}),
			)
			.catch(() => {});
		return () => controller.abort();
	}, [narratorId]);
	const router = useRouter();
	// biome-ignore lint/suspicious/noExplicitAny: loose search params
	const search = useSearch({ strict: false }) as any;
	const from = search?.from as string | undefined;
	const workspaceId = search?.workspaceId as string | undefined;
	const fromWorkspace = from === "workspace" && !!workspaceId;
	const scrollToMessageId = search?.scrollTo as string | undefined;
	const location = useLocation();
	const hashMessageId = location.hash?.startsWith("msg-") ? location.hash.slice(4) : undefined;
	// scrollTo search param takes precedence over hash-based highlight
	const highlightMessageId = scrollToMessageId ?? hashMessageId;
	// Global search passes the matched term, so the jump lands on the row that contains it.
	const highlightNeedle =
		typeof search?.find === "string" && search.find ? search.find.slice(0, 64) : undefined;
	const isMobile = useMobileViewport();

	// Fetch narrator data for recent tab tracking
	const {
		data: narrator,
		error: narratorError,
		isLoading: narratorLoading,
	} = useNarrator(narratorId);
	const { t: tns } = useTranslation("narrators");
	// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
	const isSubagent = !!(narrator as any)?.variant?.startsWith("subagent:");
	// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
	const isScheduled = Array.isArray((narrator as any)?.traits)
		? // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
			((narrator as any).traits as string[]).includes("scheduled")
		: false;
	// A bot's page is its conversation. The transcript is the monitor: a view of the same
	// narrator kept in the URL (linkable, left with Back), never a change to the bot. A
	// deep link to a transcript message means the monitor too.
	// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
	const isBot = Array.isArray((narrator as any)?.traits)
		? // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
			((narrator as any).traits as string[]).includes("bot")
		: false;
	// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
	const isModelTrace = Array.isArray((narrator as any)?.traits)
		? // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
			((narrator as any).traits as string[]).includes("modeltrace")
		: false;
	// Still a coordinator: a team visit is the team's only while the session is one. Unknown (false)
	// until the session is read, when nothing is registered anyway.
	// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
	const isTeamCoordinator = Array.isArray((narrator as any)?.traits)
		? // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
			((narrator as any).traits as string[]).includes("team")
		: false;
	const monitoring = search?.view === "monitor" || !!highlightMessageId;
	// A coordinator's own page hosts its team: the dock's team panels, the badge's popover, and
	// the conversation's team mode (Team calls as chips, team events as dividers).
	// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
	const narratorTeamFields = narrator as any;
	const teamTargetProjectId = teamSessionTarget(narratorTeamFields, narratorId, {
		remote: REMOTE_BUILD,
	})?.projectId;
	const teamTarget = useMemo(
		() => (teamTargetProjectId ? { projectId: teamTargetProjectId, teamId: narratorId } : null),
		[teamTargetProjectId, narratorId],
	);
	// `?team=open` (a team link: the sidebar's team tab, the project page, the retired team page's
	// redirect, an upgrade): open the team column once, then drop it. `project` (the team's
	// project) is read only by the fallback for a coordinator that cannot be read.
	const teamOpenRequest = search?.team === "open";
	const teamProjectId = teamOpenRequest && search?.project != null ? String(search.project) : null;
	// Arriving at a team is visiting the team, not the coordinator's session: no session tab is
	// recorded (the team tab is the bookmark; a session tab would also make its holder a recipient
	// of the coordinator's alerts). Decided once per session opened, as the parameter is dropped;
	// the entry it is dropped from keeps the visit in its history state, so a reload of it (or Back
	// to it) is still the team visit, while a separate navigation to the session is not.
	const teamArrivalNow = isTeamArrival(narratorId, search, location.state);
	const [teamArrival, setTeamArrival] = useState({ narratorId, team: teamArrivalNow });
	if (teamArrival.narratorId !== narratorId) setTeamArrival({ narratorId, team: teamArrivalNow });
	const arrivedAtTeam = teamArrival.narratorId === narratorId ? teamArrival.team : teamArrivalNow;
	// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
	const legacyParentNarratorId = (narrator as any)?.parentNarratorId as string | null | undefined;
	// Authorized navigation-only metadata never triggers parent detail/Git discovery.
	const navigationSummary = narrator?.navigationSummary as
		| {
				parentNarratorId: string | null;
				parentNarratorTitle: string | null;
		  }
		| undefined;
	const parentNarratorId = navigationSummary
		? navigationSummary.parentNarratorId
		: legacyParentNarratorId;

	// Record recent tab visit (skip for subagent narrators)
	const narratorTitle = narrator?.title;
	const narratorCwd = narrator?.cwd;
	const narratorStatus = narrator?.status;
	const narratorSubstatus = useMemo(
		() =>
			// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
			Array.isArray((narrator as any)?.substatus)
				? // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
					((narrator as any).substatus as unknown[]).filter(
						(tag): tag is string => typeof tag === "string",
					)
				: undefined,
		[narrator],
	);
	const { data: userPrefs, isLoading: userPrefsLoading } = useUserPreferences();

	// First visit: register after this credential has a verified identity.
	const visitGeneration = useRecentTabsScope()?.authGeneration;
	const visitOrigin = useMemo(
		() => ({ narratorId, generation: getAuthSnapshot().generation }),
		[narratorId],
	);
	useEffect(() => {
		// A mounted route can retain narrator data across a credential replacement.
		// Such a result is not a new visit under the replacement credential.
		const recentTabsScope = getRecentTabsScope();
		if (
			!narrator ||
			!recentTabsScope ||
			visitOrigin.narratorId !== narratorId ||
			visitOrigin.generation !== visitGeneration ||
			recentTabsScope.authGeneration !== visitGeneration
		)
			return;
		// An archived session must not be re-registered: archiving the one being viewed
		// flips its status here, and re-running this effect would resurrect the tab that
		// the archive just removed. Interacting auto-unarchives it, which re-registers.
		if (narratorStatus === "archived") return;
		if (isModelTrace) return;
		// A team visit registers no session tab while the session is the team's coordinator; once
		// the team is disbanded (the trait goes, live or before a reload) the visit is to the
		// session that stays, and it is registered like any other.
		if (arrivedAtTeam && isTeamCoordinator) return;
		if (isSubagent) {
			if (
				!shouldAddSubagentRecentTab({
					isLoading: userPrefsLoading,
					addSubagentToRecentTabs: userPrefs?.addSubagentToRecentTabs,
				})
			) {
				return;
			}
			addSubagentRecentTab(
				{
					id: narratorId,
					parentNarratorId,
					title: narratorTitle,
					cwd: narratorCwd,
					status: narratorStatus,
					isScheduled,
				},
				recentTabsScope,
			);
			return;
		}
		void recordRecentTabVisit(
			{
				type: "narrator",
				id: narratorId,
				title: narratorTitle || "New conversation",
				subtitle: narratorCwd,
				status: narratorStatus,
				isScheduled,
			},
			recentTabsScope,
		);
	}, [
		visitOrigin,
		visitGeneration,
		narratorId,
		narrator,
		narratorTitle,
		narratorCwd,
		narratorStatus,
		isSubagent,
		isModelTrace,
		arrivedAtTeam,
		isTeamCoordinator,
		isScheduled,
		parentNarratorId,
		userPrefs?.addSubagentToRecentTabs,
		userPrefsLoading,
	]);

	// Notify backend when leaving this narrator page so interrupted status resets to idle
	useEffect(() => {
		return () => {
			api.leaveNarrator(narratorId).catch(() => {});
			// Free syntax highlight caches when leaving narrator pages to reduce memory.
			// Two caches, one per render path: HTML for the chunked list, tokens for the
			// pretext virtual list.
			clearHighlightCache();
			clearShikiTokenCache();
		};
	}, [narratorId]);

	// Badges need only the lightweight ACL/count snapshot, never terminal entities.
	// The route renders neither badge nor terminal actions until detail resolves.
	// Avoid opening an HTTP read just to cancel it on the first WS connection.
	const summaryId = narrator && !narratorError && (!isBot || monitoring) ? narratorId : "";
	const { data: uiSummary } = useNarratorUiSummary(summaryId);
	const runningCount = uiSummary?.activeTerminalCount ?? 0;
	const hasRunningTerminal = runningCount > 0;
	const { mutate: createTerminal } = useCreateNarratorTerminal(narratorId);
	const terminalCapability = useTerminalCapability();
	// Only a viewer known to have write access gets an auto-created terminal: not a read-only
	// one (the server would refuse it), and not before the answer has arrived.
	const canOpenTerminals = useCanOpenTerminals(summaryId);
	const terminalSupported = terminalCapability.supported && canOpenTerminals === true;

	// Terminal drawer for mobile
	const [drawerOpened, { open: openDrawer, close: closeDrawer }] = useDisclosure(false);
	// Spec drawer for mobile
	const [specDrawerOpened, { open: openSpecDrawer, close: closeSpecDrawer }] = useDisclosure(false);

	// Intercept browser back button to close mobile terminal drawer instead of navigating away.
	//
	// Gated on `isMobile` for the same reason the drawer itself is: only the mobile branch of
	// this route renders it, so on desktop `drawerOpened` can only be a stale `true` left over
	// from a narrow window that was then widened. Pushing a sentinel for a drawer that is not
	// mounted makes Back a no-op with nothing visible to close.
	useEffect(() => {
		if (!drawerOpened || !isMobile) return;
		return pushHistorySentinel(router.history, APP_HISTORY_SENTINEL.terminalDrawer, closeDrawer)
			.dispose;
	}, [drawerOpened, isMobile, closeDrawer, router.history]);
	useMobileDrawerHistory(specDrawerOpened, closeSpecDrawer);

	// Mobile: open drawer and auto-create terminal if none running
	const openDrawerWithTerminal = useMobileTerminalDrawerOpen({
		terminalSupported,
		hasRunningTerminal,
		createTerminal,
		openDrawer,
	});
	const appendInputRef = useRef<((text: string) => void) | null>(null);

	// Terminal → Chat: append selected text to chat input (mobile drawer)
	const handleSendToChat = useCallback((text: string) => {
		appendInputRef.current?.(text);
	}, []);

	const { t: tn } = useTranslation("narrator");
	const { t: tt } = useTranslation("terminal");
	const navigate = useNavigate();

	// Switch a bot between its conversation and its monitor, keeping where it was opened
	// from. Opened from the conversation, the monitor is a step forward that closing
	// steps back from, so chat → monitor → chat leaves no extra history entries.
	const botViewSearch = useCallback(
		(view: "chat" | "monitor") => ({
			...(from ? { from } : {}),
			...(workspaceId ? { workspaceId } : {}),
			...(view === "monitor" ? { view } : {}),
		}),
		[from, workspaceId],
	);
	const openBotMonitor = useCallback(() => {
		navigate({
			to: "/narrators/$narratorId",
			params: { narratorId },
			search: botViewSearch("monitor"),
			state: (prev) => ({ ...prev, botMonitorFromChat: true }),
		});
	}, [navigate, narratorId, botViewSearch]);
	const closeBotMonitor = useCallback(() => {
		if (router.state.location.state.botMonitorFromChat) {
			router.history.back();
			return;
		}
		navigate({
			to: "/narrators/$narratorId",
			params: { narratorId },
			search: botViewSearch("chat"),
			replace: true,
		});
	}, [navigate, router, narratorId, botViewSearch]);

	// A bot's monitor returns to its conversation; otherwise return to the originating
	// workspace before applying subagent navigation defaults.
	const onBack = useCallback(() => {
		if (isBot && monitoring) {
			closeBotMonitor();
		} else if (fromWorkspace && workspaceId) {
			navigate({
				to: "/narrators/workspace/$workspaceId",
				params: { workspaceId },
			});
		} else if (isSubagent) {
			if (parentNarratorId) {
				navigate({
					to: "/narrators/$narratorId",
					params: { narratorId: parentNarratorId },
					search: from ? { from } : undefined,
				});
			} else {
				navigate({ to: ".." });
			}
		} else {
			navigate({ to: ".." });
		}
	}, [
		isBot,
		monitoring,
		closeBotMonitor,
		fromWorkspace,
		workspaceId,
		isSubagent,
		from,
		parentNarratorId,
		navigate,
	]);
	const hasBack = isSubagent || fromWorkspace || (isBot && monitoring);
	const dropTeamOpenRequest = useCallback(() => {
		navigate({
			to: "/narrators/$narratorId",
			params: { narratorId },
			// biome-ignore lint/suspicious/noExplicitAny: loose search params
			search: (previous: any) => {
				const { team: _team, project: _project, ...rest } = previous ?? {};
				return rest;
			},
			hash: location.hash || undefined,
			// The entry stays the team visit across a reload (see `teamArrival` above).
			state: (previous) => teamArrivalState(previous, narratorId),
			replace: true,
		});
	}, [navigate, narratorId, location.hash]);
	// A phone has no dock to lay the column out in: the badge opens the team drawers instead.
	// Dropped only once the session has been read: a coordinator that cannot be read keeps the
	// parameters for the fallback (its wording and the way back to `project`).
	const narratorRead = !!narrator && !narratorError;
	useEffect(() => {
		if (teamOpenRequest && isMobile && narratorRead) dropTeamOpenRequest();
	}, [teamOpenRequest, isMobile, narratorRead, dropTeamOpenRequest]);

	// Mobile drawer: auto-close when the last terminal exits
	const handleTerminalExit = useCallback(() => {
		if (runningCount <= 1 && isMobile) {
			closeDrawer();
		}
	}, [isMobile, closeDrawer, runningCount]);

	// ── Drag-to-split: drop zone for creating workspace ──
	type DropSide = "left" | "right" | "top" | "bottom" | null;
	const [dropSide, setDropSide] = useState<DropSide>(null);
	const dropSideRef = useRef<DropSide>(null);
	const pageBoxRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const computeSide = (rect: DOMRect, x: number, y: number): DropSide => {
			const relX = (x - rect.left) / rect.width;
			const relY = (y - rect.top) / rect.height;
			// Edge threshold: 30% from each edge
			if (relX < 0.3) return "left";
			if (relX > 0.7) return "right";
			if (relY < 0.3) return "top";
			if (relY > 0.7) return "bottom";
			return "right"; // default to right split
		};

		const unsubMove = onPanelDragMove((state: PanelDragState) => {
			// Ignore self-drags and in-dock tool-panel rearrangements: only a real
			// narrator dragged onto this page may create a workspace.
			if (state.id === narratorId || !isNarratorSubject(state)) {
				if (dropSideRef.current) {
					dropSideRef.current = null;
					setDropSide(null);
				}
				return;
			}
			const el = pageBoxRef.current;
			if (!el) return;
			const rect = el.getBoundingClientRect();
			const inside =
				state.x >= rect.left &&
				state.x <= rect.right &&
				state.y >= rect.top &&
				state.y <= rect.bottom;
			if (inside) {
				const side = computeSide(rect, state.x, state.y);
				dropSideRef.current = side;
				setDropSide(side);
			} else if (dropSideRef.current) {
				dropSideRef.current = null;
				setDropSide(null);
			}
		});

		const unsubEnd = onPanelDragEnd(() => {
			dropSideRef.current = null;
			setDropSide(null);
		});
		const unsubDrop = registerPanelDropTarget({
			id: `narrator-page:${narratorId}`,
			priority: PANEL_DROP_PRIORITY.page,
			hitTest: (final) => {
				if (final.id === narratorId || !isNarratorSubject(final)) return null;
				const rect = pageBoxRef.current?.getBoundingClientRect();
				if (
					!rect ||
					final.x < rect.left ||
					final.x > rect.right ||
					final.y < rect.top ||
					final.y > rect.bottom
				)
					return null;
				return computeSide(rect, final.x, final.y);
			},
			onDrop: (final, side) => {
				// Create a workspace seeded with two narrator panels. The dropped panel
				// sits on the drop side; the current narrator takes the other half. We
				// persist an api-free seed envelope (not a legacy split-tree) that the
				// DockviewWorkspace materialises on mount.
				const dropFirst = side === "left" || side === "top";
				const direction: Direction = side === "left" || side === "right" ? "right" : "below";
				const [firstId, secondId] = dropFirst ? [final.id, narratorId] : [narratorId, final.id];
				const seed = twoNarratorWorkspaceSeed(firstId, secondId, direction);

				api
					.createWorkspace({ tree: serializeSeedEnvelope(seed) })
					.then((ws) => {
						// Workspaces are reached from the header switcher, not the sidebar.
						void queryClient.invalidateQueries({ queryKey: ["workspaces"] });
						navigate({
							to: "/narrators/workspace/$workspaceId",
							params: { workspaceId: ws.id },
						});
					})
					.catch(() => {});
			},
		});

		return () => {
			unsubMove();
			unsubDrop();
			unsubEnd();
		};
	}, [narratorId, navigate]);

	// The page root mounts once the narrator has loaded (the skeleton is returned before
	// it) and again on every switch to another session, so the title-bar marks follow the
	// element rather than a ref object.
	const titlebarRootRef = useWcoTitlebarRows(!narratorLoading && !!narrator);
	// Ref for drag-to-split drop zone detection, and the title-bar root.
	const mergedRef = useCallback(
		(el: HTMLDivElement | null) => {
			pageBoxRef.current = el;
			titlebarRootRef(el);
		},
		[titlebarRootRef],
	);

	// Loading states take the loaded page's place exactly: full bleed and a title-bar page with no
	// title-bar rows yet. Under WCO the shell's strip above Main would otherwise push them down by
	// its height (Main scrolls for a moment) and the page would jump up when it loads.
	const loadingRootProps = {
		ref: titlebarRootRef,
		"data-nf-wco-titlebar": true,
		h: APP_SHELL_FULL_BLEED_HEIGHT,
		mx: "calc(var(--mantine-spacing-md) * -1)",
		my: "calc(var(--mantine-spacing-md) * -1)",
	} as const;

	if (narratorLoading)
		return (
			<Box {...loadingRootProps}>
				<NarratorPanelSkeleton />
			</Box>
		);
	if (narratorError || !narrator) {
		const errorKey = narratorError ? routeErrorKey(narratorError) : "missing";
		// A team link to a coordinator that is gone or unreadable: the team's own words, and the
		// way back to its project (the redirect of the retired team page names it).
		if (teamOpenRequest)
			return (
				<Alert color="red" data-testid="team-session-unavailable">
					<Stack gap="sm" align="flex-start">
						<Text size="sm">
							{tns(errorKey === "error" ? "teamRoute.error" : "teamRoute.unavailable")}
						</Text>
						<Button
							size="xs"
							variant="light"
							onClick={() =>
								void navigate(
									teamProjectId
										? { to: "/projects/$projectId", params: { projectId: teamProjectId } }
										: { to: "/projects" },
								)
							}
						>
							{tns(teamProjectId ? "teamRoute.backToProject" : "teamRoute.allProjects")}
						</Button>
					</Stack>
				</Alert>
			);
		return <Alert color="red">{tns(`legacyRoute.${errorKey}`)}</Alert>;
	}

	if (isBot && !monitoring)
		return (
			<Suspense
				fallback={
					<Center {...loadingRootProps}>
						<Loader size="sm" />
					</Center>
				}
			>
				<BotChatPage
					key={narratorId}
					narratorId={narratorId}
					title={narratorTitle}
					// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
					handle={(narrator as any).handle as string | null | undefined}
					// biome-ignore lint/suspicious/noExplicitAny: dynamic JSON structure
					avatarImageId={(narrator as any).avatarImageId as string | null | undefined}
					status={narratorStatus}
					substatus={narratorSubstatus}
					onMonitor={openBotMonitor}
					onBack={fromWorkspace ? onBack : undefined}
				/>
			</Suspense>
		);

	// The provider and portal owner never cross the responsive identity boundary.
	return (
		<NarratorDockProvider
			key={narratorId}
			narratorId={narratorId}
			highlightMessageId={highlightMessageId}
			onBack={hasBack ? onBack : null}
		>
			<Box
				ref={mergedRef}
				// WCO stays active when a desktop window uses the narrow/mobile layout.
				data-nf-wco-titlebar
				h={APP_SHELL_FULL_BLEED_HEIGHT}
				mx="calc(var(--mantine-spacing-md) * -1)"
				my="calc(var(--mantine-spacing-md) * -1)"
				style={{
					display: "flex",
					flexDirection: "column",
					position: "relative",
					overflow: "hidden",
					isolation: "isolate",
				}}
			>
				<TeamSessionProvider target={teamTarget}>
					<FocusChatHost
						narratorId={narratorId}
						isMobile={isMobile}
						renderChat={({ compact, onHeaderPointerDown, onViewSubagentSession }) => (
							<Suspense fallback={<NarratorPanelSkeleton />}>
								<NarratorPanel
									narratorId={narratorId}
									narrator={narrator}
									ownsHorizontalSafeArea={isMobile}
									compact={compact}
									onHeaderPointerDown={isMobile ? undefined : onHeaderPointerDown}
									onViewSubagentSession={onViewSubagentSession}
									highlightMessageId={highlightMessageId}
									highlightNeedle={highlightNeedle}
									appendInputRef={isMobile && !isSubagent ? appendInputRef : undefined}
									terminalOpen={isMobile && !isSubagent ? drawerOpened : undefined}
									onToggleTerminal={
										isMobile && !isSubagent
											? drawerOpened
												? closeDrawer
												: openDrawerWithTerminal
											: undefined
									}
									onBack={hasBack ? onBack : undefined}
									specPanelOpen={isMobile ? specDrawerOpened : undefined}
									onToggleSpecPanel={
										isMobile ? (specDrawerOpened ? closeSpecDrawer : openSpecDrawer) : undefined
									}
								/>
							</Suspense>
						)}
					>
						{!isMobile && (
							<NarratorDock
								device="desktop"
								team={!!teamTarget}
								teamOpenRequest={teamOpenRequest}
								onTeamOpenHandled={dropTeamOpenRequest}
							/>
						)}
						{isMobile && (
							<>
								{/* Mobile terminal drawer */}
								<Drawer
									opened={drawerOpened}
									onClose={closeDrawer}
									position="right"
									size="100%"
									title={
										<Text size="sm" fw={600} truncate>
											{tt("terminal")}
										</Text>
									}
									closeButtonProps={{ size: "sm" }}
									styles={MOBILE_DRAWER_STYLES}
								>
									<Suspense
										fallback={
											<Center h="100%">
												<Loader size="sm" />
											</Center>
										}
									>
										<NarratorTerminal
											visible={drawerOpened}
											narratorId={narratorId}
											onSendToChat={handleSendToChat}
											onExit={handleTerminalExit}
										/>
									</Suspense>
								</Drawer>

								{/* Mobile spec drawer — chromeless panel; title + save/reload live in
				    the drawer header (mirrors the desktop dock). */}
								<Drawer
									opened={specDrawerOpened}
									onClose={() => {
										closeSpecDrawer();
									}}
									position="right"
									size="100%"
									title={
										<Group gap="xs" wrap="nowrap" style={{ flex: 1 }}>
											<Text size="sm" fw={600} truncate style={{ flex: 1 }}>
												{tn("spec.title")}
											</Text>
										</Group>
									}
									closeButtonProps={{ size: "sm" }}
									styles={MOBILE_DRAWER_STYLES}
								>
									<Suspense
										fallback={
											<Center h="100%">
												<Loader size="sm" />
											</Center>
										}
									>
										<SpecPanel narratorId={narratorId} onClose={closeSpecDrawer} chromeless />
									</Suspense>
								</Drawer>
							</>
						)}
					</FocusChatHost>
				</TeamSessionProvider>

				{/* Drop zone overlay for drag-to-split (drag another narrator here) */}
				{dropSide && (
					<Box
						style={{
							position: "absolute",
							...DROP_OVERLAY_STYLES[dropSide],
							backgroundColor: "var(--mantine-color-indigo-9)",
							opacity: 0.2,
							borderRadius: 4,
							pointerEvents: "none",
							transition: "all 100ms ease",
							zIndex: 100,
						}}
					/>
				)}
			</Box>
		</NarratorDockProvider>
	);
}
