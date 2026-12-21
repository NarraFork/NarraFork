/**
 * Top of the sidebar: brand row (collapses the sidebar; notifications and workspaces on
 * the right), a status row that only appears when something needs saying, "Search" and
 * "New session". Collapsed shows the left part of the same rows (NavHoverPanel).
 *
 * These used to live in the page header. The header is gone on desktop, so everything
 * global sits here, in the column the reader already scans.
 */

import { Group, Kbd, NavLink, Stack, Text, Tooltip } from "@mantine/core";
import { IconChecklist, IconEdit, IconFolders, IconPackage, IconSearch } from "@tabler/icons-react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
	type ReactNode,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useMobileViewport } from "../../hooks/useMobileViewport";
import { REMOTE_BUILD } from "../../lib/build-target";
import { requestDashboardComposerFocus } from "../../lib/dashboard-composer-focus";
import { requestSearchPageFocus } from "../../lib/search-page-focus";
import { TOUCH_POINTER_MEDIA_QUERY, useMatchMedia } from "../../lib/use-match-media";
import { BrandTitle } from "../common/BrandTitle";
import { NotificationBell } from "../notifications/NotificationBell";
import { HeaderPullToRefresh } from "./HeaderPullToRefresh";
import { useNavRender } from "./nav-render-context";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

/**
 * Apple keyboards say ⌘, everything else Ctrl. `userAgentData.platform` where the browser
 * has it; `navigator.platform` (deprecated, still everywhere) otherwise.
 */
const IS_MAC = (() => {
	if (typeof navigator === "undefined") return false;
	const platform =
		(navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
		navigator.platform ??
		"";
	return /mac|iphone|ipad/i.test(platform);
})();

/** The search page, scoped to the project page the reader is on, if any. */
function useSearchTarget() {
	const projectId = useRouterState({
		select: (state) => state.location.pathname.match(/^\/projects\/([^/]+)/)?.[1],
	});
	return projectId ? { project: decodeURIComponent(projectId) } : {};
}

/**
 * The top actions share the session title's text size, with a little more vertical
 * room than the compact recent rows. The shortcut sits
 * right after the word and shows on hover only (nav-collapsed.css); touch gets none, a
 * keyboard hint means nothing without a keyboard.
 */
function NavRowLabelWithHint({ hint, children }: { hint?: string; children: ReactNode }) {
	return (
		<Group gap={8} wrap="nowrap">
			<Text className="nf-nav-title" size="sm" truncate>
				{children}
			</Text>
			{hint && (
				// `lh={1}`: a Kbd at the body line height is taller than the label and would
				// make this row 2px taller than the session rows.
				<Kbd size="xs" lh={1} className="nf-nav-row-kbd">
					{hint}
				</Kbd>
			)}
		</Group>
	);
}

const SEARCH_SHORTCUT_LABEL = IS_MAC ? "⌘K" : "Ctrl K";
const NEW_SESSION_SHORTCUT_LABEL = IS_MAC ? "⌃`" : "Ctrl `";

/**
 * Goes to the search page and puts the cursor in its box. A row like "New session": the
 * box itself lives on the page, where there is room for it and its filters.
 */
export function NavSearchLink({ onNavigate }: { onNavigate?: () => void }) {
	const { t } = useTranslation("nav");
	const navigate = useNavigate();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const search = useSearchTarget();
	const isTouch = useMatchMedia(TOUCH_POINTER_MEDIA_QUERY);
	return (
		<NavLink
			variant="rail"
			label={
				<NavRowLabelWithHint hint={isTouch ? undefined : SEARCH_SHORTCUT_LABEL}>
					{t("search")}
				</NavRowLabelWithHint>
			}
			active={pathname === "/search"}
			leftSection={<IconSearch size={18} />}
			onClick={() => {
				requestSearchPageFocus();
				navigate({ to: "/search", search });
				onNavigate?.();
			}}
			aria-label={t("search")}
		/>
	);
}

/**
 * The brand row's fixed height: the badges, the workspace button and the bell all fit
 * in it, so nothing below moves when one of them appears.
 */
const NAV_BRAND_ROW_HEIGHT = 32;
/**
 * Room between the brand (or the status row) and "Search", on top of the stack's 6px.
 * Below "New session" nothing is added: the list's own pinned divider is the seam.
 */
const NAV_ACTIONS_GAP_ABOVE = 6;
/**
 * How the brand row gives way when the sidebar is too narrow for all of it, as flex-shrink
 * factors. The brand does not shrink (unless it alone would leave the buttons no room,
 * NAV_BRAND_ROW_RESERVED_PX); the version gives way first, then the open workspace's
 * name (its button keeps its icon, WorkspaceSwitcher). Flexbox weighs a factor by the item's
 * width, so the version's is the larger one although it is the narrower item.
 */
const NAV_BRAND_ROW_SHRINK = { version: 10, workspace: 1 } as const;
/**
 * What the brand leaves for the rest of its row at the least: the workspace button at its
 * narrowest (34px), the bell (28px) and the gaps (4 + 2 before the version, 4 before the
 * workspace button, 4 - 2 before the bell). A longer instance name (up to 40 characters)
 * truncates instead of pushing the bell out of a narrow sidebar or a phone's drawer.
 */
const NAV_BRAND_ROW_RESERVED_PX = 74;
/**
 * Width the brand shrinks into when collapsed: the 72px column less 8px each side. It
 * sits at x = 20 (16px navbar padding + the row's 4px), so nav-collapsed.css also
 * shifts it 12px left, onto x = 8.
 */
const NAV_COLLAPSED_BRAND_ROOM_PX = 56;

/** Goes to the home page and puts the cursor in its composer. */
export function NewSessionLink({ onNavigate }: { onNavigate?: () => void }) {
	const { t } = useTranslation("nav");
	const navigate = useNavigate();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const isTouch = useMatchMedia(TOUCH_POINTER_MEDIA_QUERY);
	return (
		<NavLink
			variant="rail"
			label={
				<NavRowLabelWithHint hint={isTouch ? undefined : NEW_SESSION_SHORTCUT_LABEL}>
					{t("newSession")}
				</NavRowLabelWithHint>
			}
			active={pathname === "/"}
			leftSection={<IconEdit size={18} />}
			onClick={() => {
				requestDashboardComposerFocus();
				navigate({ to: "/" });
				onNavigate?.();
			}}
			aria-label={t("newSession")}
		/>
	);
}

/**
 * 「项目」: the project list, and the way to every project page and team (R2: the third row of
 * the top section, as the redesign's sidebar has it). Active on the list only (`/projects`): on a
 * project's or a team's page the highlighted row is that page's tab below, as in the redesign
 * (two active rows would say two places at once), like 新会话 is active on `/` only.
 */
export function NavProjectsLink({ onNavigate }: { onNavigate?: () => void }) {
	const { t } = useTranslation("nav");
	const navigate = useNavigate();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	return (
		<NavLink
			variant="rail"
			label={
				<Text className="nf-nav-title" size="sm" truncate>
					{t("projects")}
				</Text>
			}
			active={pathname === "/projects" || pathname === "/projects/"}
			leftSection={<IconFolders size={18} />}
			onClick={() => {
				navigate({ to: "/projects" });
				onNavigate?.();
			}}
			aria-label={t("projects")}
			data-testid="nav-projects"
		/>
	);
}

/** Cmd/Ctrl+K: the search page, with the cursor in its box (already there: just focuses it). */
function isSearchShortcut(e: KeyboardEvent): boolean {
	return (
		e.key.toLowerCase() === "k" && !e.shiftKey && !e.altKey && (IS_MAC ? e.metaKey : e.ctrlKey)
	);
}

/**
 * Ctrl+` (on Mac too: Cmd+` switches the app's windows): a new session. By physical key,
 * so layouts where that key types something else still match.
 */
function isNewSessionShortcut(e: KeyboardEvent): boolean {
	return e.code === "Backquote" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
}

/** From anywhere, editors and the composer included: neither has another use for them. */
function useNavShortcuts() {
	const navigate = useNavigate();
	const search = useSearchTarget();
	const searchRef = useRef(search);
	searchRef.current = search;
	const onSearchPage = useRouterState({
		select: (state) => state.location.pathname === "/search",
	});
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (isSearchShortcut(e)) {
				e.preventDefault();
				requestSearchPageFocus();
				// On the page: keep its query and filters, only take the cursor there.
				if (!onSearchPage) navigate({ to: "/search", search: searchRef.current });
				return;
			}
			if (isNewSessionShortcut(e)) {
				e.preventDefault();
				requestDashboardComposerFocus();
				navigate({ to: "/" });
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [navigate, onSearchPage]);
}

export function NavTopSection({
	onToggleCollapsed,
	statusBadges,
	onNavigate,
}: {
	onToggleCollapsed: () => void;
	/** Maintenance / update / evidence badges; each renders null when idle. */
	statusBadges: ReactNode;
	onNavigate?: () => void;
}) {
	const { t } = useTranslation("nav");
	const { storedCollapsed } = useNavRender();
	const openTasks = useRef<() => void>(null);
	const artifactsActive = useRouterState({
		select: (state) => state.location.pathname === "/artifacts",
	});
	useNavShortcuts();
	const brandRowRef = useRef<HTMLDivElement>(null);
	const brandRef = useRef<HTMLDivElement>(null);
	const brandScale = useCollapsedBrandScale(brandRef);
	const isMobile = useMobileViewport();
	const isTouch = useMatchMedia(TOUCH_POINTER_MEDIA_QUERY);
	// One layout, collapsed or not: collapsed clips every row to its icon (NavHoverPanel,
	// nav-collapsed.css), so the icons stay where they are and the rest appears in place
	// once it opens.
	return (
		<Stack gap={6}>
			<Group
				ref={brandRowRef}
				justify="space-between"
				wrap="nowrap"
				gap={4}
				className="nf-nav-brand-row"
				px={4}
				h={NAV_BRAND_ROW_HEIGHT}
				pos="relative"
			>
				{/* Phones: pull down here to reload the app (the header row it lived on is
				    gone; this is the drawer's top edge, which never scrolls). */}
				<HeaderPullToRefresh targetRef={brandRowRef} enabled={isMobile && isTouch} />
				{/* The row's items sit side by side, never on top of each other: the brand keeps
				    its full width and the version, then the open workspace's name, give way when
				    the sidebar is narrow (NAV_BRAND_ROW_SHRINK). They used to be two groups, the
				    right one rigid: with a long workspace name it kept its 140px and pushed into
				    the left one, whose brand then ran under the workspace button. Only a brand
				    too wide to leave the buttons room truncates (NAV_BRAND_ROW_RESERVED_PX). */}
				<Tooltip
					label={t(storedCollapsed ? "expandSidebar" : "collapseSidebar")}
					position="right"
					openDelay={400}
					disabled={isMobile}
				>
					<Group
						gap={6}
						wrap="nowrap"
						style={{
							flexShrink: 0,
							minWidth: 0,
							maxWidth: `calc(100% - ${NAV_BRAND_ROW_RESERVED_PX}px)`,
						}}
					>
						<BrandTitle
							ref={brandRef}
							order={4}
							// Narrow windows own a drawer, not the desktop collapse preference.
							onClick={isMobile ? onNavigate : onToggleCollapsed}
							className="nf-nav-brand"
							style={{
								cursor: "pointer",
								userSelect: "none",
								// Shrinks only under the group's cap above; its lines truncate
								// (nav-collapsed.css).
								minWidth: 0,
								// Collapsed: the name and its attribution line shrink together to fit
								// the column (nav-collapsed.css). A transform, so the row keeps its height.
								"--nf-nav-brand-scale": brandScale,
							}}
						/>
					</Group>
				</Tooltip>
				<NavVersionLink />
				<WorkspaceSwitcher
					className="nf-nav-expanded-only"
					flexShrink={NAV_BRAND_ROW_SHRINK.workspace}
				/>
				{/* `-2px`: the bell sat 2px from the workspace button, inside its own group. */}
				<div
					className="nf-nav-expanded-only"
					style={{ display: "flex", flexShrink: 0, marginInlineStart: -2 }}
				>
					<NotificationBell openTasks={openTasks} onOpen={onNavigate} />
				</div>
			</Group>
			{/* Collapses to nothing when every badge renders null (see nav-collapsed.css). */}
			<Group gap={6} wrap="wrap" px={4} className="nf-nav-status-row">
				{statusBadges}
			</Group>
			{/* Spaced off the brand, then packed like the session rows they lead into. */}
			<Stack gap={0} mt={NAV_ACTIONS_GAP_ABOVE}>
				<NavSearchLink onNavigate={onNavigate} />
				<NewSessionLink onNavigate={onNavigate} />
				<NavProjectsLink onNavigate={onNavigate} />
				<NavLink
					component="button"
					variant="filled"
					className="nf-nav-page"
					label={<NavRowLabelWithHint>{t("notificationTabAttention")}</NavRowLabelWithHint>}
					leftSection={<IconChecklist size={18} />}
					onClick={() => openTasks.current?.()}
					aria-label={t("notificationTabAttention")}
					aria-haspopup="dialog"
					data-testid="nav-tasks"
				/>
				{!REMOTE_BUILD && (
					<NavLink
						component={Link}
						to="/artifacts"
						variant="filled"
						className="nf-nav-page"
						label={<NavRowLabelWithHint>{t("artifacts")}</NavRowLabelWithHint>}
						active={artifactsActive}
						leftSection={<IconPackage size={18} />}
						onClick={onNavigate}
						aria-label={t("artifacts")}
						data-testid="nav-artifacts"
					/>
				)}
			</Stack>
		</Stack>
	);
}

/**
 * The running version, right of the brand: just the release (`v0.9.11`), with the build's
 * commit in the tooltip. Opens Settings → About. Hidden while collapsed, like the bell.
 */
function NavVersionLink() {
	const { t } = useTranslation("nav");
	const full = __APP_VERSION__;
	const release = full.split("+")[0] ?? full;
	return (
		<Tooltip label={`${t("version")} v${full}`} position="bottom" openDelay={400}>
			<Text
				component={Link}
				to="/settings/about"
				size="xs"
				c="dimmed"
				truncate
				className="nf-nav-expanded-only"
				data-nav-version
				// Never stretch: the blank space between the brand and the icons has to stay
				// draggable (a link is `no-drag` in the WCO title bar), so the free space is its
				// right margin, which pushes the workspace button and the bell to the row's end.
				// It shrinks first, so a narrow sidebar truncates it instead of pushing the
				// icons out. `6px` on its left: its gap to the brand.
				style={{
					flexShrink: NAV_BRAND_ROW_SHRINK.version,
					minWidth: 0,
					marginInlineStart: 2,
					marginInlineEnd: "auto",
					textDecoration: "none",
				}}
			>
				v{release}
			</Text>
		</Tooltip>
	);
}

/**
 * How far the brand shrinks to fit the collapsed column: its natural width against the
 * room left of the column's right margin. 1 when it already fits.
 */
function useCollapsedBrandScale(ref: RefObject<HTMLDivElement | null>): number {
	const [scale, setScale] = useState(1);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const measure = () => {
			const width = el.offsetWidth;
			setScale(width > 0 ? Math.min(1, NAV_COLLAPSED_BRAND_ROOM_PX / width) : 1);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref]);
	return scale;
}
