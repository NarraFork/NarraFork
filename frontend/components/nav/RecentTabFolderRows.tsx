/**
 * Sidebar folder rows: the header (icon, name, member count, collapse chevron), the card
 * behind a whole folder, and the line between a folder's pinned and unpinned members.
 */

import type { RecentTab } from "@frontend/hooks/recent-tabs-utils";
import { Badge, Box, Group, NavLink, Text, Tooltip } from "@mantine/core";
import type { RecentTabFolderColor } from "@shared/recent-tabs";
import { IconChevronDown } from "@tabler/icons-react";
import { useMemo } from "react";
import { summarizeFolderMembers } from "../../hooks/recent-tab-folders";
import type { FolderDisplay } from "./recent-tab-drag-model";
import { folderColorVar, folderIconComponent } from "./recent-tab-folder-icons";
import { SwipeMenuHint, useRowSwipe } from "./useRowSwipe";

type T = (key: string, opts?: Record<string, unknown>) => string;

/** Coloured counts for members the user cannot currently see. */
function HiddenStatus({ members, t }: { members: RecentTab[]; t: T }) {
	const summary = useMemo(() => summarizeFolderMembers(members), [members]);
	const items: Array<{ key: string; count: number; color: string }> = [
		{ key: "folderWaitingCount", count: summary.waiting, color: "yellow" },
		{ key: "folderErrorCount", count: summary.error, color: "red" },
		{ key: "folderWorkingCount", count: summary.working, color: "blue" },
		{ key: "folderUnreadCount", count: summary.unread, color: "green" },
	];
	return (
		<>
			{items
				.filter((item) => item.count > 0)
				.map((item) => (
					<Tooltip
						key={item.key}
						label={t(item.key, { count: item.count })}
						withArrow
						position="right"
					>
						<Badge size="xs" circle color={item.color} variant="filled">
							{item.count}
						</Badge>
					</Tooltip>
				))}
		</>
	);
}

export interface RecentTabContextMenuEvent {
	preventDefault: () => void;
	stopPropagation: () => void;
	clientX: number;
	clientY: number;
}

export interface RecentTabFolderHeaderProps {
	folder: RecentTab;
	members: RecentTab[];
	/** Members not rendered right now (the folder is collapsed). */
	hidden: RecentTab[];
	display: FolderDisplay;
	/** A hidden member is the page currently open. */
	active: boolean;
	onToggle: () => void;
	onContextMenu: (e: RecentTabContextMenuEvent, tab: RecentTab) => void;
	/** Touch: a left swipe opens the context menu (there is no right-click). */
	onSwipeMenu?: (tab: RecentTab, x: number, y: number) => void;
	isDragging?: boolean;
	outerRef?: (node: HTMLElement | null) => void;
	// dnd-kit attribute/listener bags are untyped maps
	dragProps?: Record<string, any>;
	consumeClick?: () => boolean;
	t: T;
}

export function RecentTabFolderHeader({
	folder,
	members,
	hidden,
	display,
	active,
	onToggle,
	onContextMenu,
	onSwipeMenu,
	isDragging,
	outerRef,
	dragProps,
	consumeClick,
	t,
}: RecentTabFolderHeaderProps) {
	const collapsed = display === "collapsed";
	const FolderIcon = folderIconComponent(folder.folderIcon);
	const color = folderColorVar(folder.folderColor);
	// Left swipe opens the menu, like a tab row. No close-by-swipe: closing a folder also
	// closes its sessions, which is too much for a gesture that easy to trigger.
	const onMenu = useMemo(
		() => (onSwipeMenu ? (x: number, y: number) => onSwipeMenu(folder, x, y) : undefined),
		[onSwipeMenu, folder],
	);
	const swipe = useRowSwipe({ isDragging: !!isDragging, onMenu });
	const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
		dragProps?.onKeyDown?.(e);
		if (e.defaultPrevented || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
		if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
			e.preventDefault();
			e.stopPropagation();
			const rect = e.currentTarget.getBoundingClientRect();
			onContextMenu(
				{
					preventDefault: () => e.preventDefault(),
					stopPropagation: () => e.stopPropagation(),
					clientX: rect.left + rect.width / 2,
					clientY: rect.bottom,
				},
				folder,
			);
		}
	};
	return (
		<div
			ref={outerRef}
			{...dragProps}
			onKeyDown={handleKeyDown}
			data-tab-sort-id={`folder:${folder.id}`}
			style={{ overflow: "hidden", touchAction: "pan-y", position: "relative" }}
		>
			<SwipeMenuHint swipeX={swipe.swipeX} label={t("swipeMenu")} />
			<div style={swipe.style}>
				<NavLink
					className="nf-nav-recent"
					py={6}
					{...swipe.handlers}
					component="button"
					type="button"
					active={active}
					onClick={() => {
						if (consumeClick?.()) return;
						onToggle();
					}}
					onContextMenu={(e: React.MouseEvent) => {
						if (swipe.touching()) {
							e.preventDefault();
							return;
						}
						onContextMenu(e, folder);
					}}
					aria-expanded={!collapsed}
					aria-keyshortcuts="Shift+F10"
					aria-label={t(collapsed ? "expandFolder" : "collapseFolder", { name: folder.title })}
					label={
						<Text className="nf-nav-title" size="sm" truncate>
							{folder.title}
						</Text>
					}
					leftSection={
						<span style={{ display: "flex" }}>
							<FolderIcon size={16} color={color} />
						</span>
					}
					rightSection={
						<Group gap={6} wrap="nowrap" style={{ flexShrink: 0 }}>
							{collapsed && <HiddenStatus members={hidden} t={t} />}
							<Tooltip
								label={t("folderMemberCount", { count: members.length })}
								withArrow
								position="right"
							>
								<Text size="xs" c="dimmed" lh={1}>
									{members.length}
								</Text>
							</Tooltip>
							<IconChevronDown
								size={14}
								style={{
									opacity: 0.5,
									transition: "transform 120ms ease",
									transform: collapsed ? "rotate(-90deg)" : undefined,
								}}
							/>
						</Group>
					}
					styles={{ root: { cursor: "pointer" }, label: { overflow: "hidden" } }}
				/>
			</div>
		</div>
	);
}

/**
 * Background of a whole folder (header and members): one rounded card, tinted by
 * the folder's colour when it has one. This is what tells a folder's rows apart from the
 * loose rows above and below it.
 */
export function recentTabFolderCardStyle(
	color: RecentTabFolderColor | undefined,
): React.CSSProperties {
	return {
		// The rows inside are NavLinks at the theme's `sm` radius; the card matches them.
		borderRadius: "var(--mantine-radius-sm)",
		background: folderCardFill(color),
		margin: "2px 0",
	};
}

function folderCardFill(color: RecentTabFolderColor | undefined): string {
	return color ? `var(--mantine-color-${color}-light)` : "var(--mantine-color-default-hover)";
}

/**
 * Thin line between a folder's pinned and unpinned members.
 *
 * Zero height on purpose: drop targeting reads a gap between rows as "between top-level
 * units", so any space here would turn a drop aimed between two members into a drop
 * after the whole folder. The line is painted over the seam instead.
 */
export function RecentTabFolderPinDivider() {
	return (
		<Box aria-hidden data-folder-pin-divider style={{ position: "relative", height: 0 }}>
			<Box
				style={{
					position: "absolute",
					top: 0,
					left: TITLE_COLUMN_PX,
					right: 12,
					height: 1,
					background: "var(--mantine-color-default-border)",
				}}
			/>
		</Box>
	);
}

/** Where every sidebar row's title starts: NavLink padding + 16px icon + icon gap. */
const TITLE_COLUMN_PX = 40;
