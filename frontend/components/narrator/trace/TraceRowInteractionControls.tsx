/**
 * TraceRowInteractionControls.tsx — menus and dialogs of ONE folded trace row.
 *
 * Split from TraceRowInteraction so an untouched row costs only its gesture shell:
 * translations, the platform query, clipboard, file navigation and the menu element
 * trees live here and mount with the row's first gesture. A long session scrolls
 * hundreds of folded rows past the viewport per second, and none of them needs any of
 * this until the user right-clicks or swipes it.
 *
 * Menu contents mirror the expanded card: the shared message actions from
 * MessageContextMenuActions, plus tool-specific items (inspect / copy file path /
 * view file / view subagent session) gated on the row's TraceRowIdentity.
 */

import { useClipboard } from "@frontend/hooks/useClipboard";
import { usePlatform } from "@frontend/hooks/usePlatform";
import type { SwipeMenuState } from "@frontend/hooks/useSwipeMenu";
import { Z } from "@frontend/lib/z-index";
import { Box, Menu } from "@mantine/core";
import {
	IconArrowBackUp,
	IconCheck,
	IconCloudOff,
	IconCopy,
	IconEye,
	IconFileText,
	IconGitFork,
	IconInfoCircle,
	IconMessageQuestion,
	IconPlayerStop,
	IconTrash,
	IconX,
} from "@tabler/icons-react";
import { lazy, Suspense, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { copyTextToClipboard } from "../../../lib/clipboard";
import { CompactMenuSub } from "../compact/CompactMenuSub";
import { openHostedToolCallInspector } from "../tool-call/tool-call-inspector-host";
import { useToolFileNavigation } from "../tool-call/useToolFileNavigation";
import { useToolEditNavigation } from "../useToolEditNavigation";
import type { TraceRowInteractionProps } from "./TraceRowInteraction";

// The inspector is lazy; file navigation uses the authorized panel chain instead
// of the unqualified local fs-preview path.
const ToolCallInspector = lazy(() =>
	import("../tool-call/ToolCallInspector").then((m) => ({ default: m.ToolCallInspector })),
);

export const SWIPE_REVEAL_WIDTH = 180;
const FIXED_MENU_TRANSITION_PROPS = { duration: 0 };

export function TraceRowInteractionControls({
	identity,
	actions: msgCtx,
	narratorId,
	toolDetailRef,
	onViewSubagentSession,
	onDetachBash,
	onCancelBackgroundTask,
	swipe,
}: Omit<TraceRowInteractionProps, "children" | "onOpenFilePanel"> & { swipe: SwipeMenuState }) {
	const { t } = useTranslation("common");
	const { t: tNarrator } = useTranslation("narrator");
	const platform = usePlatform();
	const filePathClipboard = useClipboard({ timeout: 1500 });
	const [inspectorOpened, setInspectorOpened] = useState(false);

	const { blockIndex, blockIndices, copyText, tool } = identity;
	const openToolFile = useToolFileNavigation(tool?.fileTarget, tool?.fileNarratorId);
	const editNavigation = useToolEditNavigation({
		toolName: tool?.toolName,
		narratorId,
		toolUseId: tool?.toolUseId,
		toolDetailRef,
		filePath: tool?.filePath,
		fileTarget: tool?.fileTarget,
		fileNarratorId: tool?.fileNarratorId,
	});

	// --- Menu items (shared by swipe reveal + context menu) ---
	const hasMessageActions =
		msgCtx.onForkFromMessage ||
		msgCtx.onAskInPassing ||
		msgCtx.onCompactBeforeMessage ||
		msgCtx.onDeleteBlock ||
		msgCtx.onRollbackToBlock;

	const canInspect = !!(narratorId && tool?.toolUseId);
	const filePath = tool?.filePath;
	const clipboardFilePath = filePath
		? platform === "windows"
			? filePath.replace(/\//g, "\\")
			: filePath
		: "";
	// A subagent card knows its child directly; an Await-agent row knows it only
	// once its target resolved; a Send row knows its single addressee from the
	// tool's own returned targets. All three open the same session.
	const sessionNarratorId =
		tool?.subagentNarratorId ?? tool?.awaitAgentNarratorId ?? tool?.sendTargetNarratorId;
	const canViewSession = !!(sessionNarratorId && onViewSubagentSession);
	// Background lifecycle actions only ever apply to a real child narrator, and
	// only while it is still running (the gating the chunked subagent menu used).
	// ⚠️ Deliberately NOT `sessionNarratorId`: a Send target may be a sibling or
	// the parent, whose lifecycle this row does not own.
	const childNarratorId = tool?.subagentNarratorId;
	const canDetachBash = !!(
		tool?.toolName === "Bash" &&
		tool.isRunningBash &&
		tool.toolUseId &&
		onDetachBash
	);
	const canCancelBackground = !!(
		childNarratorId &&
		onCancelBackgroundTask &&
		tool?.isBackground &&
		!tool?.isTerminal
	);
	// The file panel opens for any file-oriented tool (Read / Write / Edit): it
	// shows the file's CURRENT on-disk content, so a write is a valid entry point.
	const canOpenFilePanel = !!editNavigation.open || !!(tool?.isFileTool && openToolFile);
	const hasToolActions = !!(
		canViewSession ||
		canDetachBash ||
		canCancelBackground ||
		canInspect ||
		canOpenFilePanel ||
		filePath
	);

	const toolMenuItemsNode = hasToolActions ? (
		<>
			{canViewSession && (
				<Menu.Item
					leftSection={<IconEye size={14} />}
					onClick={() => {
						if (sessionNarratorId) onViewSubagentSession?.(sessionNarratorId);
						swipe.closeSwipe();
					}}
				>
					{tNarrator("viewSubagentSession")}
				</Menu.Item>
			)}
			{canDetachBash && (
				<Menu.Item
					leftSection={<IconCloudOff size={14} />}
					onClick={() => {
						if (tool?.toolUseId) onDetachBash?.(tool.toolUseId);
						swipe.closeSwipe();
					}}
				>
					{tNarrator("detachToBackground")}
				</Menu.Item>
			)}
			{canCancelBackground && (
				<Menu.Item
					color="red"
					leftSection={<IconPlayerStop size={14} />}
					onClick={() => {
						if (childNarratorId) onCancelBackgroundTask?.(childNarratorId);
						swipe.closeSwipe();
					}}
				>
					{tNarrator("backgroundTasks.cancel")}
				</Menu.Item>
			)}
			{canInspect && (
				<Menu.Item
					leftSection={<IconInfoCircle size={14} />}
					onClick={() => {
						const toolUseId = tool?.toolUseId;
						const hosted =
							narratorId != null &&
							toolUseId != null &&
							openHostedToolCallInspector({
								narratorId,
								toolUseId,
								toolCallId: toolDetailRef?.toolCallId,
								messageId: toolDetailRef?.messageId,
								executionAttempt: toolDetailRef?.executionAttempt,
							});
						if (!hosted) setInspectorOpened(true);
						swipe.closeSwipe();
					}}
				>
					{tNarrator("toolCallInspector.inspect")}
				</Menu.Item>
			)}
			{filePath && (
				<Menu.Item
					leftSection={filePathClipboard.copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
					onClick={() => {
						filePathClipboard.copy(clipboardFilePath);
						swipe.closeSwipe();
					}}
				>
					{filePathClipboard.copied ? t("copied") : tNarrator("contextMenu_copyFilePath")}
				</Menu.Item>
			)}
			{filePath &&
				(tool?.isFileTool || tool?.toolName === "Read" || tool?.toolName === "Write") &&
				!editNavigation.open &&
				(!tool?.fileTarget || !tool.fileNarratorId) && (
					<Menu.Item disabled>{tNarrator("fileReferences.missingContext")}</Menu.Item>
				)}
			{openToolFile && tool?.isReadTool && (
				<Menu.Item
					leftSection={<IconEye size={14} />}
					onClick={() => {
						void openToolFile();
						swipe.closeSwipe();
					}}
				>
					{tNarrator("contextMenu_viewFile")}
				</Menu.Item>
			)}
			{canOpenFilePanel && (
				<Menu.Item
					leftSection={<IconFileText size={14} />}
					onClick={() => {
						if (editNavigation.open) editNavigation.open();
						else void openToolFile?.();
						swipe.closeSwipe();
					}}
				>
					{tNarrator(editNavigation.open ? editNavigation.labelKey : "contextMenu_openFilePanel")}
				</Menu.Item>
			)}
		</>
	) : null;

	const menuItemsNode = (
		<>
			{copyText != null && (
				<Menu.Item
					leftSection={<IconCopy size={14} />}
					onClick={() => {
						void copyTextToClipboard(copyText);
						swipe.closeSwipe();
					}}
				>
					{t("copy")}
				</Menu.Item>
			)}
			{copyText != null && hasToolActions ? <Menu.Divider /> : null}
			{toolMenuItemsNode}
			{(copyText != null || hasToolActions) && hasMessageActions ? <Menu.Divider /> : null}
			{msgCtx.onRollbackToBlock && blockIndex != null && (
				<Menu.Item
					leftSection={<IconArrowBackUp size={14} />}
					onClick={() => {
						msgCtx.onRollbackToBlock?.(blockIndex);
						swipe.closeSwipe();
					}}
				>
					{tNarrator("contextMenu_rollback")}
				</Menu.Item>
			)}
			{msgCtx.onForkFromMessage && (
				<Menu.Item
					leftSection={<IconGitFork size={14} />}
					onClick={() => {
						msgCtx.onForkFromMessage?.();
						swipe.closeSwipe();
					}}
				>
					{tNarrator("contextMenu_fork")}
				</Menu.Item>
			)}
			{msgCtx.onAskInPassing && (
				<Menu.Item
					leftSection={<IconMessageQuestion size={14} />}
					onClick={() => {
						msgCtx.onAskInPassing?.();
						swipe.closeSwipe();
					}}
				>
					{tNarrator("contextMenu_askInPassing")}
				</Menu.Item>
			)}
			{msgCtx.onCompactBeforeMessage && (
				<CompactMenuSub
					onCompact={msgCtx.onCompactBeforeMessage}
					onClearContext={msgCtx.onClearContextBefore}
					onManualSummarize={msgCtx.onManualSummarize}
					onClose={() => swipe.closeSwipe()}
				/>
			)}
			{msgCtx.onDeleteBlock && (
				<Menu.Item
					color="red"
					leftSection={<IconTrash size={14} />}
					onClick={() => {
						// A reasoning run folds several source blocks into these rows:
						// delete each one it represents.
						for (const bi of blockIndices && blockIndices.length > 0
							? blockIndices
							: [blockIndex]) {
							msgCtx.onDeleteBlock?.(bi);
						}
						swipe.closeSwipe();
					}}
				>
					{tNarrator("contextMenu_delete")}
				</Menu.Item>
			)}
		</>
	);

	const menuItemsWithCancel = (
		<>
			{menuItemsNode}
			<Menu.Divider />
			<Menu.Item leftSection={<IconX size={14} />} onClick={() => swipe.closeSwipe()}>
				{t("cancel")}
			</Menu.Item>
		</>
	);

	return (
		<>
			{/* Swipe-reveal action menu — portal to body, position:fixed. */}
			{(swipe.swipeOffset > 0 || swipe.swipeClosing) &&
				(() => {
					const menuEl = swipe.swipeMenuRef.current;
					const pos = swipe.getSwipeMenuPosition(menuEl?.offsetHeight ?? 200);
					return createPortal(
						<Box
							ref={swipe.swipeMenuRef}
							style={{
								position: "fixed",
								left: pos.left,
								top: pos.top,
								transform: "translateY(-50%)",
								zIndex: Z.popover,
								transition: swipe.swipeMenuTransition,
								pointerEvents: swipe.swipeClosing ? "none" : "auto",
								opacity: swipe.swipeClosing ? 0 : 1,
							}}
						>
							<Menu opened withinPortal={false} position="bottom-start">
								<Menu.Dropdown style={{ position: "relative", width: SWIPE_REVEAL_WIDTH }}>
									{menuItemsWithCancel}
								</Menu.Dropdown>
							</Menu>
						</Box>,
						document.body,
					);
				})()}

			{/* Desktop context menu. */}
			{swipe.ctxMenuOpened && (
				<Menu
					opened={swipe.ctxMenuOpened}
					onChange={swipe.setCtxMenuOpened}
					position="bottom-start"
					withinPortal
					transitionProps={FIXED_MENU_TRANSITION_PROPS}
					styles={{
						dropdown: {
							position: "fixed",
							left: swipe.ctxMenuPos.x,
							...(swipe.ctxMenuPos.flipY
								? { bottom: window.innerHeight - swipe.ctxMenuPos.y, top: "auto" }
								: { top: swipe.ctxMenuPos.y }),
						},
					}}
				>
					<Menu.Target>
						<div
							style={{
								position: "fixed",
								left: swipe.ctxMenuPos.x,
								top: swipe.ctxMenuPos.y,
								pointerEvents: "none",
							}}
						/>
					</Menu.Target>
					<Menu.Dropdown>{menuItemsNode}</Menu.Dropdown>
				</Menu>
			)}

			{/* Tool-call inspector — mounted only while open (lazy chunk). */}
			{inspectorOpened && narratorId && tool?.toolUseId && (
				<Suspense fallback={null}>
					<ToolCallInspector
						narratorId={narratorId}
						toolUseId={tool.toolUseId}
						toolCallId={toolDetailRef?.toolCallId}
						messageId={toolDetailRef?.messageId}
						executionAttempt={toolDetailRef?.executionAttempt}
						opened={inspectorOpened}
						onClose={() => setInspectorOpened(false)}
					/>
				</Suspense>
			)}

			{/* Historical Edit preview stays mounted only while open. */}
			{editNavigation.modal}
		</>
	);
}
