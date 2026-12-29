/**
 * VListRowInteraction.tsx — Per-row interaction layer for the pretext vlist.
 *
 * Wraps one rendered row body with the same interaction surface the chunked
 * path gives each block (ContentViewer / ReasoningBlock / ToolCallCard):
 *   - touch left-swipe reveal menu + desktop right-click context menu
 *     (both render the same menu items, via useSwipeMenu)
 *   - Ctrl/Cmd+Click toggle + Shift+Click range multi-select
 *   - selected-state outline (+ mobile selection offset)
 *   - the data-block-id / data-message-id / data-block-index DOM contract the
 *     selection toolbar & DOM fallbacks rely on
 *
 * Menu contents come in two tiers:
 *   1. shared message actions (copy / rollback / fork / ask-in-passing /
 *      compact / delete / edit), built by vlist-row-actions.buildRowCtxActions —
 *      plus "view original" for an edited message, which arrives as its own prop
 *      (the shell owns the single modal instance; this layer only calls back);
 *   2. card-specific command items for tool & subagent rows — open child
 *      session, detach to background, cancel background task, inspect tool
 *      call, copy file path, view file — gated by the row's tool metadata
 *      (vlist-tool-meta.ts) exactly like ToolCallCard / SubagentCard gate them.
 *
 * File preview is lazy and only mounted while open, so scrolling rows pay nothing
 * for it. The tool-call inspector is owned by the list shell (see
 * tool-call-inspector-host): a virtual row is evicted past the overscan window,
 * and a dialog mounted here would unmount mid-copy. Without a host, the row
 * keeps a local fallback.
 *
 * It is deliberately a self-contained child component: all swipe/menu state
 * lives inside this row, so interacting with one row never re-renders the
 * parent PretextExactMessageList (which would recompute virtualization). The
 * controller mounts once after admission; the menu itself is mounted lazily —
 * only while swiping or while the context menu is open. Cold history rows skip
 * control hooks without postponing gesture capture or remounting their bodies.
 *
 * This lives inside vlist/ (so it may import the outer hooks) and is only ever
 * rendered by PretextExactMessageList, preserving the module-isolation guard.
 */

import { useSwipeMenu } from "@frontend/hooks/useSwipeMenu";
import type { ToolCallDetailRef } from "@frontend/lib/api/narrators";
import { isTouchContextMenu } from "@frontend/lib/context-menu-input";
import { fileLinkTargetFromEvent } from "@frontend/lib/file-link-target";
import { MOBILE_VIEWPORT_MEDIA_QUERY } from "@frontend/lib/responsive";
import { Box } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import type { FileTarget } from "@shared/file-reference";
import { type ReactNode, useCallback, useState } from "react";
import type { InspectContent } from "../content/content-inspect";
import { useRenderInteractive } from "../lod/RenderLodCtx";
import type { MessageContextMenuActions } from "../message/MessageContextMenuCtx";
import {
	BLOCK_ID_ATTR,
	BLOCK_INDICES_ATTR,
	shouldIgnoreMessageBlockSelection,
	useMessageSelection,
} from "../message/MessageSelectionCtx";
import { useDeferredInteractionMount } from "./vlist-interaction-admission-context";
import type { VListRowToolActions } from "./vlist-row-actions";
import type { VListToolMeta } from "./vlist-tool-meta";
import { VListRowInteractionControls } from "./VListRowInteractionControls";

const SWIPE_REVEAL_WIDTH = 180;

function hasTextSelection() {
	const sel = window.getSelection();
	return sel && sel.rangeCount > 0 && !sel.isCollapsed;
}

export interface VListRowInteractionProps {
	/** Selection-system blockId (msg-… | tc-… | sa-…). */
	blockId: string;
	/** Owning message id for the DOM contract. */
	messageId: string;
	/** Primary block index for the DOM contract. */
	blockIndex: number;
	/** All source block indices (reasoning runs); emitted as data-block-indices. */
	blockIndices?: readonly number[];
	/** Text copied by the "copy" menu item; omitted → no copy item. */
	copyText?: string;
	/** Closed-over per-row menu actions (already bound to messageId/blockIndex). */
	actions: MessageContextMenuActions;
	/**
	 * Owning panel narrator id — required by the tool-call inspector. Absent →
	 * the inspect item is hidden.
	 */
	narratorId?: string;
	/**
	 * Tool-call id behind this row (tc-/sa- rows only). Drives the inspect item.
	 */
	toolUseId?: string;
	/** Card-owned request identity; never derive refs from the selection messageId. */
	toolDetailRef?: ToolCallDetailRef & { toolUseId?: string };
	/** Row tool facts (file path, child narrator, background state). */
	toolMeta?: VListToolMeta;
	/** Card-specific actions already bound to this row's tool. */
	toolActions?: VListRowToolActions;
	/**
	 * Reveal the pre-edit text of an EDITED message. Passed straight from the
	 * shell (never through MessageContextMenuActions, which the chunked path
	 * shares) and present only when the row's message carries `editedAt`. This
	 * layer only invokes the callback — the modal itself is a single shell-level
	 * instance, so a scrolling list never mounts one per row.
	 */
	onViewOriginal?: () => void;
	/**
	 * Bookmark the round this message starts (the round rail's bookmark). Present only on
	 * a round's first message.
	 */
	onToggleRoundFavorite?: () => void;
	roundFavorited?: boolean;
	/**
	 * Open this row's MAIN body in the shell's fullscreen viewer.
	 *
	 * A single item on purpose: a row can host several readable bodies (a tool card
	 * has command + output), and one menu entry cannot say which. The per-body
	 * controls — including wrap and source — live on each body's own hover action
	 * bar, where the target is unambiguous. Absent → the item is hidden (aggregate
	 * traces, system cards and anything with no readable text).
	 */
	onOpenFullscreen?: () => void;
	/**
	 * Verbatim model-facing content for the "what the model saw" inspector, for rows
	 * that speak FOR somebody (a system injection) rather than run a tool. Present →
	 * an inspect item opens the generic ContentInspector with this exact text; absent
	 * → the item is hidden. Independent of `toolUseId` (which drives the tool dump).
	 * With `contextUpdate`, the inspector reads that row's full text when it opens.
	 */
	inspectContent?: InspectContent;
	/** Row body (the pure renderer's output). */
	children: ReactNode;
	/**
	 * Message-level selection (chat rooms), orthogonal to the block-selection
	 * system: outline when selected, modifier-click toggles. Absent → no chrome.
	 */
	selected?: boolean;
	messageSelectionMode?: boolean;
	onToggleSelect?: (opts: { shiftKey: boolean }) => void;
}

/** Lightweight, always-listening row shell; admission never moves its body. */
export function VListRowInteraction({
	blockId,
	messageId,
	blockIndex,
	blockIndices,
	copyText,
	actions: msgCtx,
	narratorId,
	toolUseId,
	toolDetailRef,
	toolMeta,
	toolActions,
	onViewOriginal,
	onToggleRoundFavorite,
	roundFavorited,
	onOpenFullscreen,
	inspectContent,
	selected,
	messageSelectionMode,
	onToggleSelect,
	children,
}: VListRowInteractionProps) {
	const interactive = useRenderInteractive();
	const isMobile = useMediaQuery(MOBILE_VIEWPORT_MEDIA_QUERY) ?? false;
	const selection = useMessageSelection();
	const isSelected = selection.selectedBlockIds.has(blockId);

	const handleDeselectBlock = useCallback(() => {
		selection.deselectBlock(blockId);
	}, [selection.deselectBlock, blockId]);

	const swipe = useSwipeMenu({
		enabled: interactive,
		touchEnabled: interactive,
		excludeSelectors: [".mantine-Menu-dropdown"],
		blockId,
		onSwipeRight: isSelected ? handleDeselectBlock : undefined,
	});

	// The file behind the context-menu gesture, when it landed on a file link in this row's body.
	// Only a right-click can name a file, so it is captured per gesture rather than derived from
	// the row: a row can render several links, and the menu must answer for the one that was hit.
	const [fileLinkTarget, setFileLinkTarget] = useState<FileTarget | null>(null);

	// Admit only this row; the original gesture hooks remain mounted even when cold.
	const showSwipeMenu = interactive && (swipe.swipeOffset > 0 || swipe.swipeClosing);
	const { ready, ensure } = useDeferredInteractionMount({
		enabled: interactive,
		immediate: swipe.ctxMenuOpened || showSwipeMenu || isSelected || selected === true,
	});

	// Right-click opens the context menu at any width: a mouse in a narrow window cannot
	// swipe, so this is its only way in. A touch long-press is left to the browser (text
	// selection; the swipe owns the menu there), and so is a native text selection.
	const handleContextMenu = useCallback(
		(e: React.MouseEvent) => {
			if (!interactive || isTouchContextMenu(e) || hasTextSelection()) return;
			e.preventDefault();
			e.stopPropagation();
			const x = Math.min(e.clientX, window.innerWidth - 200);
			const flipY = e.clientY > window.innerHeight - 300;
			ensure();
			// Recorded before the menu opens: the items are built from this, and a stale target
			// would offer "copy file" for a file the right-click never touched.
			setFileLinkTarget(fileLinkTargetFromEvent(e.target));
			swipe.setCtxMenuPos({ x, y: e.clientY, flipY });
			swipe.setCtxMenuOpened(true);
		},
		[interactive, ensure, swipe.setCtxMenuPos, swipe.setCtxMenuOpened],
	);

	// Desktop: Ctrl/Cmd+Click toggles the block, Shift+Click range-selects.
	const handleBlockClick = useCallback(
		(e: React.MouseEvent) => {
			if (!interactive || isMobile) return;
			const isModKey = e.metaKey || e.ctrlKey;
			const isShift = e.shiftKey;
			if (!isModKey && !isShift) return;
			if (shouldIgnoreMessageBlockSelection(e.target)) return;
			// Message-level selection (chat): the host owns the set; the block
			// selection system stays the default when no message toggle is wired.
			if (onToggleSelect) {
				e.preventDefault();
				onToggleSelect({ shiftKey: isShift });
				return;
			}
			if (!selection.selectionMode && hasTextSelection()) return;
			e.preventDefault();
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
			onToggleSelect,
			selection.selectionMode,
			selection.rangeSelectTo,
			selection.toggleBlock,
			blockId,
		],
	);

	// Keyboard: Shift+F10 / ContextMenu opens the row's action menu anchored to
	// the row's bounding rect; Space toggles selection when selectionMode is active.
	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLDivElement>) => {
			if (!interactive) return;
			const isContextMenuKey =
				e.key === "ContextMenu" ||
				(e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey);
			if (isContextMenuKey) {
				if (hasTextSelection()) return;
				if (
					e.target instanceof HTMLElement &&
					(e.target.isContentEditable ||
						e.target.tagName === "INPUT" ||
						e.target.tagName === "TEXTAREA")
				) {
					return;
				}
				e.preventDefault();
				e.stopPropagation();
				const rect = e.currentTarget.getBoundingClientRect();
				const x = Math.max(0, Math.min(rect.left + 16, window.innerWidth - 200));
				const y = Math.max(
					0,
					Math.min(rect.top + Math.min(rect.height / 2, 24), window.innerHeight - 16),
				);
				const flipY = y > window.innerHeight - 300;
				ensure();
				setFileLinkTarget(fileLinkTargetFromEvent(e.target));
				swipe.setCtxMenuPos({ x, y, flipY });
				swipe.setCtxMenuOpened(true);
				return;
			}
			if (
				e.target === e.currentTarget &&
				(e.key === " " || e.key === "Spacebar") &&
				!e.ctrlKey &&
				!e.metaKey &&
				!e.altKey &&
				(onToggleSelect ? messageSelectionMode : selection.selectionMode)
			) {
				e.preventDefault();
				e.stopPropagation();
				if (onToggleSelect) {
					onToggleSelect({ shiftKey: e.shiftKey });
				} else if (e.shiftKey) {
					selection.rangeSelectTo(blockId);
				} else {
					selection.toggleBlock(blockId);
				}
			}
		},
		[
			interactive,
			ensure,
			swipe.setCtxMenuPos,
			swipe.setCtxMenuOpened,
			selection.selectionMode,
			selection.rangeSelectTo,
			selection.toggleBlock,
			onToggleSelect,
			messageSelectionMode,
			blockId,
		],
	);

	// Selected visual offset (mobile only) so a selected row matches the anchor's
	// swipe, mirroring ContentViewer's selectionOffset behaviour.
	const showSelectedVisual = isSelected;
	const selectionOffset =
		isMobile && showSelectedVisual && !swipe.swipeRevealed ? SWIPE_REVEAL_WIDTH : 0;
	const effectiveOffset = swipe.swipeOffset > 0 ? swipe.swipeOffset : selectionOffset;
	// The chat selection outline reuses the block-selection visual (same tint,
	// same offset) so the two read as one language.
	const showMessageSelected = selected === true;
	const showOutline = showSelectedVisual || showMessageSelected;

	if (!interactive) return <>{children}</>;

	return (
		<>
			<Box
				ref={swipe.swipeBoxRef as React.RefObject<HTMLDivElement>}
				data-content-block
				{...{ [BLOCK_ID_ATTR]: blockId }}
				data-message-id={messageId}
				data-block-index={String(blockIndex)}
				{...(blockIndices && blockIndices.length > 1
					? { [BLOCK_INDICES_ATTR]: blockIndices.join(",") }
					: {})}
				tabIndex={0}
				onContextMenu={handleContextMenu}
				onClick={handleBlockClick}
				onKeyDown={handleKeyDown}
				style={{
					height: "100%",
					transform: effectiveOffset > 0 ? `translateX(-${effectiveOffset}px)` : undefined,
					transition: swipe.swipeTransition,
					outline: showOutline ? "2px solid var(--mantine-color-indigo-6)" : undefined,
					outlineOffset: showOutline ? -2 : undefined,
					borderRadius: showOutline ? 4 : undefined,
				}}
			>
				{children}
			</Box>

			{ready && (
				<VListRowInteractionControls
					blockIndex={blockIndex}
					blockIndices={blockIndices}
					copyText={copyText}
					actions={msgCtx}
					narratorId={narratorId}
					toolUseId={toolUseId}
					toolDetailRef={toolDetailRef}
					toolMeta={toolMeta}
					toolActions={toolActions}
					onViewOriginal={onViewOriginal}
					onToggleRoundFavorite={onToggleRoundFavorite}
					roundFavorited={roundFavorited}
					onOpenFullscreen={onOpenFullscreen}
					inspectContent={inspectContent}
					fileLinkTarget={fileLinkTarget}
					swipe={swipe}
				/>
			)}
		</>
	);
}
