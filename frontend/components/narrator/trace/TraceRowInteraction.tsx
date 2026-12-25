/**
 * TraceRowInteraction.tsx — Interaction surface for ONE folded trace row.
 *
 * At low LOD a tool-run collapses into a trace of single-line rows (the L1/L2
 * ActivityTrace). Those rows had no interaction surface,
 * so this wrapper gives each one the same affordances an expanded card has:
 *   - desktop right-click context menu
 *   - touch left-swipe reveal menu (+ swipe range-select, right-swipe deselect)
 *   - Ctrl/Cmd+Click toggle and Shift+Click range multi-select
 *   - selected-state outline (+ mobile selection offset)
 *   - the data-block-id / data-message-id / data-block-index DOM contract the
 *     selection toolbar and DOM fallbacks rely on
 *
 * This file is the gesture shell every folded row pays for. The menus, their hooks and
 * their dialogs live in TraceRowInteractionControls and mount with the first gesture.
 *
 * ── Height neutrality (load-bearing for the vlist path) ──
 * The vlist predicts every row's height arithmetically with zero DOM measurement,
 * so this wrapper must not change layout: selection uses `outline` (which does not
 * occupy space), both menus are portaled to document.body, and the file-preview
 * modal is lazy and mounted only while open. The tool-call inspector is owned by
 * the list shell when that host is registered, so row eviction cannot close it;
 * otherwise this row keeps a local fallback. An idle row therefore pays nothing
 * and measures exactly as before.
 *
 * ── Placement ──
 * Deliberately OUTSIDE vlist/ so BOTH render paths can use it: the isolation guard
 * forbids non-vlist files from statically importing vlist/, but not the reverse.
 * Structurally this mirrors vlist/VListRowInteraction (which wraps a whole list
 * element); this one wraps a single row inside a trace.
 */

import { useSwipeMenu } from "@frontend/hooks/useSwipeMenu";
import type { ToolCallDetailRef } from "@frontend/lib/api/narrators";
import { isTouchContextMenu } from "@frontend/lib/context-menu-input";
import { MOBILE_VIEWPORT_MEDIA_QUERY } from "@frontend/lib/responsive";
import { Box } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { type ReactNode, useCallback, useState } from "react";
import { useRenderInteractive } from "../lod/RenderLodCtx";
import type { MessageContextMenuActions } from "../message/MessageContextMenuCtx";
import {
	BLOCK_ID_ATTR,
	BLOCK_INDICES_ATTR,
	shouldIgnoreMessageBlockSelection,
	useMessageSelection,
} from "../message/MessageSelectionCtx";
import type { TraceRowIdentity } from "./trace-row-identity";
import { SWIPE_REVEAL_WIDTH, TraceRowInteractionControls } from "./TraceRowInteractionControls";

/** Stable identity: `useSwipeMenu` re-attaches its touch listeners when this changes. */
const SWIPE_EXCLUDE_SELECTORS = [".mantine-Menu-dropdown"];

/**
 * True when a click carries a selection modifier. Trace rows are also toggles
 * (chevron expand), so callers must consult this BEFORE running their own
 * toggle: a modified click selects instead of expanding.
 */
export function isTraceRowSelectionClick(e: {
	metaKey?: boolean;
	ctrlKey?: boolean;
	shiftKey?: boolean;
}): boolean {
	return !!(e.metaKey || e.ctrlKey || e.shiftKey);
}

export interface TraceRowInteractionProps {
	/** Resolved row identity (blockId / message coords / tool facts). */
	identity: TraceRowIdentity;
	/** Closed-over message-level actions for this row's message. */
	actions: MessageContextMenuActions;
	/** Owning panel narrator id — required by the inspector; absent → item hidden. */
	narratorId?: string;
	/** Adapter-owned persisted ref, separate from selection-system message coords. */
	toolDetailRef?: ToolCallDetailRef;
	/**
	 * Open a child narrator's session (subagent rows + resolved Await-agent rows);
	 * absent → item hidden.
	 */
	onViewSubagentSession?: (narratorId: string) => void;
	/** Detach a running foreground Bash tool call; absent → item hidden. */
	onDetachBash?: (toolUseId: string) => void;
	/** Cancel a background subagent task; absent → item hidden. */
	onCancelBackgroundTask?: (narratorId: string) => void;
	/** Legacy capability retained for callers; file tools now require target-bound navigation. */
	onOpenFilePanel?: (filePath: string) => void;
	/** Row body (the trace row's own markup). */
	children: ReactNode;
}

/**
 * One interactive trace row. The wrapper Box carries the swipe transform and the
 * selection outline; menus and modals are portaled / lazily mounted.
 */
export function TraceRowInteraction({
	identity,
	actions,
	narratorId,
	toolDetailRef,
	onViewSubagentSession,
	onDetachBash,
	onCancelBackgroundTask,
	children,
}: TraceRowInteractionProps) {
	const interactive = useRenderInteractive();
	const isMobile = useMediaQuery(MOBILE_VIEWPORT_MEDIA_QUERY) ?? false;
	const selection = useMessageSelection();
	const { blockId, messageId, blockIndex, blockIndices } = identity;
	const isSelected = selection.selectedBlockIds.has(blockId);

	const handleDeselectBlock = useCallback(() => {
		selection.deselectBlock(blockId);
	}, [selection.deselectBlock, blockId]);

	const swipe = useSwipeMenu({
		enabled: interactive,
		touchEnabled: interactive,
		excludeSelectors: SWIPE_EXCLUDE_SELECTORS,
		blockId,
		onSwipeRight: isSelected ? handleDeselectBlock : undefined,
	});

	// Mount the menus with the row's first gesture, then keep them: a dialog opened from
	// the menu, or the "copied" state, must outlive the menu that started it.
	const menuActive = swipe.ctxMenuOpened || swipe.swipeOffset > 0 || swipe.swipeClosing;
	const [controlsMounted, setControlsMounted] = useState(menuActive);
	if (menuActive && !controlsMounted) setControlsMounted(true);

	// Right-click opens the context menu at any width (a mouse in a narrow window cannot
	// swipe); a touch long-press and a native text selection are left to the browser,
	// matching the card paths.
	const handleContextMenu = useCallback(
		(e: React.MouseEvent) => {
			if (!interactive || isTouchContextMenu(e)) return;
			const sel = window.getSelection();
			if (sel && sel.rangeCount > 0 && !sel.isCollapsed) return;
			e.preventDefault();
			e.stopPropagation();
			const x = Math.min(e.clientX, window.innerWidth - 200);
			const flipY = e.clientY > window.innerHeight - 300;
			swipe.setCtxMenuPos({ x, y: e.clientY, flipY });
			swipe.setCtxMenuOpened(true);
		},
		[interactive, swipe.setCtxMenuPos, swipe.setCtxMenuOpened],
	);

	// Desktop: Ctrl/Cmd+Click toggles this row, Shift+Click range-selects. The
	// click is stopped here so the row's own expand toggle does not also fire.
	const handleBlockClick = useCallback(
		(e: React.MouseEvent) => {
			if (!interactive || isMobile) return;
			const isModKey = e.metaKey || e.ctrlKey;
			const isShift = e.shiftKey;
			if (!isModKey && !isShift) return;
			if (shouldIgnoreMessageBlockSelection(e.target)) return;
			if (!selection.selectionMode) {
				const sel = window.getSelection();
				if (sel && sel.rangeCount > 0 && !sel.isCollapsed) return;
			}
			e.preventDefault();
			e.stopPropagation();
			if (isShift) {
				window.getSelection()?.removeAllRanges();
				selection.rangeSelectTo(blockId);
			} else {
				selection.toggleBlock(blockId);
			}
		},
		[
			interactive,
			isMobile,
			selection.selectionMode,
			selection.rangeSelectTo,
			selection.toggleBlock,
			blockId,
		],
	);

	// Selected rows shift with the anchor's swipe on mobile, mirroring the card paths.
	const selectionOffset = isMobile && isSelected && !swipe.swipeRevealed ? SWIPE_REVEAL_WIDTH : 0;
	const effectiveOffset = swipe.swipeOffset > 0 ? swipe.swipeOffset : selectionOffset;

	if (!interactive) return <>{children}</>;

	return (
		<>
			<Box
				ref={swipe.swipeBoxRef as React.RefObject<HTMLDivElement>}
				data-content-block
				data-trace-row
				{...{ [BLOCK_ID_ATTR]: blockId }}
				data-message-id={messageId}
				data-block-index={String(blockIndex)}
				{...(blockIndices && blockIndices.length > 1
					? { [BLOCK_INDICES_ATTR]: blockIndices.join(",") }
					: {})}
				onContextMenu={handleContextMenu}
				onClick={handleBlockClick}
				style={{
					// `outline` (not border) keeps the row's box model — and therefore the
					// vlist's predicted height — untouched while selected.
					transform: effectiveOffset > 0 ? `translateX(-${effectiveOffset}px)` : undefined,
					transition: swipe.swipeTransition,
					outline: isSelected ? "2px solid var(--mantine-color-indigo-6)" : undefined,
					outlineOffset: isSelected ? -1 : undefined,
					borderRadius: isSelected ? 4 : undefined,
				}}
			>
				{children}
			</Box>

			{controlsMounted && (
				<TraceRowInteractionControls
					identity={identity}
					actions={actions}
					narratorId={narratorId}
					toolDetailRef={toolDetailRef}
					onViewSubagentSession={onViewSubagentSession}
					onDetachBash={onDetachBash}
					onCancelBackgroundTask={onCancelBackgroundTask}
					swipe={swipe}
				/>
			)}
		</>
	);
}
