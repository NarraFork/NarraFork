/**
 * MobileToolPanelHost — the off-dock (mobile) host for narrator tool panels.
 *
 * Why this exists: the mobile narrator page renders `NarratorPanel` directly,
 * with NO `NarratorDockProvider` above it, so `useNarratorDockContext()` returns
 * null. The header used to gate five tool buttons behind `{dock && …}`, which
 * meant Git, search, browser, discussion and the plugin picker had no entry point
 * at all on a phone — not a collapsed one, an absent one. Nothing reported this;
 * the buttons simply were not rendered.
 *
 * The panel CONTENT components were already independent of dockview: each takes
 * a `narratorId` and most accept `chromeless`. Only the dock's
 * `ToolPanelShell` needed `props.api`. So the fix is a second host for the same
 * content, not a second implementation of it — this Drawer is that host.
 *
 * Deliberately NOT a dockview instance at phone width: a 360px viewport cannot
 * show chat and a tool side by side, and a draggable/splittable surface there is
 * cost without benefit. A full-screen Drawer over the conversation is the honest
 * mobile shape, and it matches what the terminal and spec panels already do.
 */

import { Box, Center, Drawer, Loader, Text } from "@mantine/core";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMobileDrawerHistory } from "../../hooks/useMobileDrawerHistory";
import {
	SAFE_AREA_DRAWER_BODY_STYLE,
	safeAreaDrawerBodyHeight,
	safeAreaDrawerHeaderHeight,
	safeAreaDrawerHeaderPaddingTop,
} from "../../lib/safe-area";
import {
	type TeamPanelKind,
	teamWaitingCount,
	useTeamSession,
	useTeamSessionState,
} from "../teams/team-session-context";
import type { ScrollToMessageFn } from "./message/message-list-handle";

const GitPanel = lazy(() => import("../git/GitPanel").then((m) => ({ default: m.GitPanel })));
const NarratorSearchPanel = lazy(() =>
	import("./NarratorSearchPanel").then((m) => ({ default: m.NarratorSearchPanel })),
);
const BrowserPanel = lazy(() =>
	import("./browser/BrowserPanel").then((m) => ({ default: m.BrowserPanel })),
);
const DrawioPanel = lazy(() =>
	import("./drawio/DrawioPanel").then((m) => ({ default: m.DrawioPanel })),
);
const NarratorUserChatPanel = lazy(() =>
	import("../chat/NarratorUserChatPanel").then((m) => ({ default: m.NarratorUserChatPanel })),
);
const FileTreePanel = lazy(() =>
	import("./file-tree/FileTreePanel").then((m) => ({ default: m.FileTreePanel })),
);
const NarratorTimelinePanel = lazy(() =>
	import("./timeline/NarratorTimelinePanel").then((m) => ({ default: m.NarratorTimelinePanel })),
);
const CommunicationTopologyPanel = lazy(() =>
	import("./communication/CommunicationTopologyPanel").then((m) => ({
		default: m.CommunicationTopologyPanel,
	})),
);
// A coordinator's team drawers: the dock's team panel content (one lazy chunk).
const TeamMobilePanel = lazy(() =>
	import("../teams/TeamSessionPanels").then((m) => ({ default: m.TeamMobilePanel })),
);

/**
 * Tool panels this host can present. A subset of the dock's panel kinds on
 * purpose — `details` already has its own drawer in
 * `NarratorPanel`, and `terminal` / `spec` are hosted by the route.
 */
export type MobileToolPanelKind =
	| "git"
	| "search"
	| "browser"
	| "drawio"
	| "userchat"
	| "filetree"
	| "timeline"
	| "communication"
	// A coordinator's team (its own session page, from the team badge's popover).
	| TeamPanelKind;

const MOBILE_DRAWER_HEADER_HEIGHT = 45;

/**
 * Matches the route's own mobile drawers (terminal / spec) so all of them share
 * one visual contract: safe-area aware header, zero body padding, body height
 * that accounts for the header.
 */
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

function PanelBoundary({ children }: { children: React.ReactNode }) {
	return (
		<Suspense
			fallback={
				<Center h="100%">
					<Loader size="sm" />
				</Center>
			}
		>
			{children}
		</Suspense>
	);
}

function CommunicationMobilePanel({
	narratorId,
	onClose,
}: {
	narratorId: string;
	onClose: () => void;
}) {
	const navigate = useNavigate();
	// A coordinator's own session shows its whole team (as its dock panel does).
	const session = useTeamSession();
	const team = session?.teamId === narratorId ? session : null;
	return (
		<CommunicationTopologyPanel
			key={team ? `team:${team.projectId}:${team.teamId}` : narratorId}
			scope={
				team
					? { kind: "team", projectId: team.projectId, teamId: team.teamId }
					: { kind: "narrator", narratorId }
			}
			onOpenNarrator={(id) => {
				onClose();
				void navigate({ to: "/narrators/$narratorId", params: { narratorId: id } });
			}}
		/>
	);
}

export interface MobileToolPanelHostProps {
	/** Which panel to show; null closes the drawer. */
	kind: MobileToolPanelKind | null;
	onClose: () => void;
	narratorId: string;
	/** Live browser session count, forwarded so the panel matches the dock's props. */
	browserSessionCount?: number;
	browserVisualChange?: { sessionId: string; seq: number } | null;
	/**
	 * Scroll the conversation to a message. Supplied instead of the dock's
	 * `scrollToMessage` bridge, which does not exist off-dock. Closing the drawer
	 * is the caller's job: the target is behind it.
	 */
	onJumpToMessage?: ScrollToMessageFn;
	/** Submit text to the narrator's composer, replacing the dock's submit bridge. */
	onForwardToNarrator?: (text: string) => void;
	/**
	 * Open a file picked in the file tree. Off-dock this is the panel's internal
	 * file-viewer Drawer, which sits UNDER this one — so the tree drawer closes
	 * first, same contract as `onJumpToMessage`.
	 */
	onOpenFile?: (absolutePath: string, fileName: string) => void;
}

export function MobileToolPanelHost({
	kind,
	onClose,
	narratorId,
	browserSessionCount,
	browserVisualChange,
	onJumpToMessage,
	onForwardToNarrator,
	onOpenFile,
}: MobileToolPanelHostProps) {
	const { t } = useTranslation("narrator");
	const { t: tGit } = useTranslation("git");
	const { t: tChat } = useTranslation("chat");
	useMobileDrawerHistory(kind !== null, onClose);
	const navigate = useNavigate();
	const [drawioSelection, setDrawioSelection] = useState<{
		narratorId: string;
		sessionId: string | null;
	}>({ narratorId, sessionId: null });
	const drawioSessionId =
		drawioSelection.narratorId === narratorId ? drawioSelection.sessionId : null;
	const teamSummary = useTeamSessionState()?.summary;
	const teamWaiting = teamWaitingCount(teamSummary);
	const teamOpen = teamSummary
		? teamSummary.columnCounts.queued +
			teamSummary.columnCounts.in_progress +
			teamSummary.columnCounts.review
		: 0;

	const title =
		kind === "git"
			? tGit("panel.title")
			: kind === "search"
				? t("search.title")
				: kind === "browser"
					? t("browser.title")
					: kind === "drawio"
						? t("drawio.title")
						: kind === "userchat"
							? tChat("panelTitle")
							: kind === "filetree"
								? t("fileTree.title")
								: kind === "timeline"
									? t("timeline.title")
									: kind === "communication"
										? t("communicationTitle")
										: kind === "team-attention"
											? teamWaiting > 0
												? t("teamSession.attentionCount", { count: teamWaiting })
												: t("teamSession.attention")
											: kind === "team-work"
												? teamOpen > 0
													? t("teamSession.workCount", { count: teamOpen })
													: t("teamSession.work")
												: kind === "team-activity"
													? t("teamSession.activity")
													: "";

	return (
		<Drawer
			opened={kind !== null}
			onClose={onClose}
			position="right"
			size="100%"
			title={
				<Text size="sm" fw={600} truncate>
					{title}
				</Text>
			}
			closeButtonProps={{ size: "sm" }}
			styles={MOBILE_DRAWER_STYLES}
		>
			{/* Mount only the active panel: these are live surfaces (a browser session,
			    a chat room subscription), so keeping the inactive ones mounted would hold
			    subscriptions open for panels the reader closed. */}
			{kind === "git" ? (
				<Box style={{ height: "100%" }}>
					<PanelBoundary>
						<GitPanel narratorId={narratorId} />
					</PanelBoundary>
				</Box>
			) : null}
			{kind === "search" ? (
				<PanelBoundary>
					<NarratorSearchPanel
						narratorId={narratorId}
						// Jumping must also dismiss this drawer — the message it scrolls to is
						// underneath it, so leaving it open would look like nothing happened.
						onJumpToMessage={
							onJumpToMessage
								? (messageId, options) => {
										onClose();
										onJumpToMessage(messageId, options);
									}
								: undefined
						}
					/>
				</PanelBoundary>
			) : null}
			{kind === "browser" ? (
				<PanelBoundary>
					<BrowserPanel
						narratorId={narratorId}
						sessionCount={browserSessionCount}
						visualChange={browserVisualChange}
						chromeless
					/>
				</PanelBoundary>
			) : null}
			{kind === "drawio" ? (
				<PanelBoundary>
					<DrawioPanel
						narratorId={narratorId}
						sessionId={drawioSessionId}
						onSelectSession={(nextId) => setDrawioSelection({ narratorId, sessionId: nextId })}
						onSessionClosed={(closedId) =>
							setDrawioSelection((current) =>
								current.narratorId === narratorId && current.sessionId === closedId
									? { narratorId, sessionId: null }
									: current,
							)
						}
						chromeless
					/>
				</PanelBoundary>
			) : null}
			{kind === "userchat" ? (
				<PanelBoundary>
					<NarratorUserChatPanel
						narratorId={narratorId}
						onForwardToNarrator={onForwardToNarrator}
					/>
				</PanelBoundary>
			) : null}
			{kind === "timeline" ? (
				<Box style={{ height: "100%" }}>
					<PanelBoundary>
						<NarratorTimelinePanel narratorId={narratorId} />
					</PanelBoundary>
				</Box>
			) : null}
			{kind === "communication" ? (
				<Box style={{ height: "100%", minHeight: 0 }}>
					<PanelBoundary>
						<CommunicationMobilePanel narratorId={narratorId} onClose={onClose} />
					</PanelBoundary>
				</Box>
			) : null}
			{kind === "team-attention" || kind === "team-work" || kind === "team-activity" ? (
				<Box style={{ height: "100%", minHeight: 0 }}>
					<PanelBoundary>
						<TeamMobilePanel
							kind={kind}
							onOpenSession={(id) => {
								onClose();
								void navigate({ to: "/narrators/$narratorId", params: { narratorId: id } });
							}}
						/>
					</PanelBoundary>
				</Box>
			) : null}
			{kind === "filetree" ? (
				<PanelBoundary>
					<FileTreePanel
						narratorId={narratorId}
						onOpenFile={(absolutePath, fileName) => {
							// No viewer to land on: keep the tree open rather than close into nothing.
							if (!onOpenFile) return;
							// The viewer drawer is underneath this one; see onOpenFile's contract.
							onClose();
							onOpenFile(absolutePath, fileName);
						}}
					/>
				</PanelBoundary>
			) : null}
		</Drawer>
	);
}
