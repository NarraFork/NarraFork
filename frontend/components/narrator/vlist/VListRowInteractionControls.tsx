/** Deferred menus, navigation and inspector state; the shell owns the first gesture. */

import { useClipboard } from "@frontend/hooks/useClipboard";
import { usePlatform } from "@frontend/hooks/usePlatform";
import type { useSwipeMenu } from "@frontend/hooks/useSwipeMenu";
import { Z } from "@frontend/lib/z-index";
import { Box, Menu } from "@mantine/core";
import type { FileTarget } from "@shared/file-reference";
import {
	IconArrowBackUp,
	IconArrowsMaximize,
	IconBookmark,
	IconCheck,
	IconCloudOff,
	IconCopy,
	IconEdit,
	IconEye,
	IconFileText,
	IconGitFork,
	IconInfoCircle,
	IconMessageQuestion,
	IconPencil,
	IconPlayerStop,
	IconRefresh,
	IconTrash,
	IconX,
} from "@tabler/icons-react";
import { lazy, Suspense, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { copyTextToClipboard } from "../../../lib/clipboard";
import { CompactMenuSub } from "../compact/CompactMenuSub";
import { FileLinkMenuItems } from "../message/FileLinkMenuItems";
import { openHostedToolCallInspector } from "../tool-call/tool-call-inspector-host";
import { useToolFileNavigation } from "../tool-call/useToolFileNavigation";
import { useToolEditNavigation } from "../useToolEditNavigation";
import type { VListRowInteractionProps } from "./VListRowInteraction";

// Inspectors are lazy: a scrolling list never pays for their module graphs.
// File navigation uses the existing authorized device-qualified panel chain.
const ToolCallInspector = lazy(() =>
	import("../tool-call/ToolCallInspector").then((m) => ({ default: m.ToolCallInspector })),
);
const ContentInspector = lazy(() =>
	import("../content/ContentInspector").then((m) => ({ default: m.ContentInspector })),
);

const SWIPE_REVEAL_WIDTH = 180;
const FIXED_MENU_TRANSITION_PROPS = { duration: 0 };

type VListRowInteractionControlsProps = Omit<
	VListRowInteractionProps,
	"children" | "blockId" | "messageId" | "selected" | "messageSelectionMode" | "onToggleSelect"
> & {
	swipe: ReturnType<typeof useSwipeMenu>;
	/** File behind this row's context-menu gesture (file links only). */
	fileLinkTarget: FileTarget | null;
};

export function VListRowInteractionControls({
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
	fileLinkTarget,
	swipe,
}: VListRowInteractionControlsProps) {
	const { t } = useTranslation("common");
	const { t: tNarrator } = useTranslation("narrator");
	const platform = usePlatform();
	const filePathClipboard = useClipboard({ timeout: 1500 });
	// Inspector modals stay unmounted until their menu item fires (and are torn down
	// on close), so an idle row carries no modal cost.
	const [inspectorOpened, setInspectorOpened] = useState(false);
	const openToolFile = useToolFileNavigation(toolMeta?.fileTarget, toolMeta?.fileNarratorId);
	// A bare string action must never reinterpret historical file identity.
	const requiresFileTarget =
		toolMeta?.isFileTool || toolMeta?.toolName === "Read" || toolMeta?.toolName === "Write";
	const openFile = requiresFileTarget ? openToolFile : toolActions?.onOpenFilePanel;
	const [contentInspectorOpened, setContentInspectorOpened] = useState(false);
	// A file link in this row's body answers the context menu with file actions. Only the local
	// device can: the file lives on the server host, so nothing here could reach another device.
	// Gated on the context menu too — a touch swipe cannot name a file, so a target left over from
	// an earlier right-click must not follow the menu into the swipe reveal.
	const hasFileLinkActions = swipe.ctxMenuOpened && fileLinkTarget?.deviceId === "local";
	const editNavigation = useToolEditNavigation({
		toolName: toolMeta?.toolName,
		narratorId,
		toolUseId: toolDetailRef?.toolUseId ?? toolUseId,
		toolDetailRef,
		filePath: toolMeta?.filePath,
		fileTarget: toolMeta?.fileTarget,
		fileNarratorId: toolMeta?.fileNarratorId,
	});

	// --- Menu items (shared by swipe reveal + context menu) ---
	const hasMessageActions =
		msgCtx.onForkFromMessage ||
		msgCtx.onAskInPassing ||
		msgCtx.onCompactBeforeMessage ||
		msgCtx.onDeleteBlock ||
		msgCtx.onRollbackToBlock ||
		msgCtx.onEditMessage ||
		msgCtx.onCancelQueued ||
		msgCtx.onRetryQueued ||
		onViewOriginal ||
		onToggleRoundFavorite;

	// Card-specific (command-style) items, mirroring what the chunked
	// ToolCallCard / SubagentCard add on top of the shared message menu.
	const canInspect = !!(narratorId && toolUseId);
	const filePath = toolMeta?.filePath;
	const clipboardFilePath = filePath
		? platform === "windows"
			? filePath.replace(/\//g, "\\")
			: filePath
		: "";
	const hasToolActions = !!(
		toolActions?.onViewSubagentSession ||
		toolActions?.onDetachBash ||
		toolActions?.onCancelBackgroundTask ||
		toolActions?.onOpenFilePanel ||
		canInspect ||
		filePath
	);

	// Creating an element still costs work even when no menu mounts it. Keep the
	// closing swipe mounted too: dropping its items early would cut off the fade.
	const showSwipeMenu = swipe.swipeOffset > 0 || swipe.swipeClosing;
	const showMenuItems = swipe.ctxMenuOpened || showSwipeMenu;
	const showToolMenuItems = showMenuItems && hasToolActions;
	const toolMenuItemsNode = showToolMenuItems ? (
		<>
			{toolActions?.onViewSubagentSession && (
				<Menu.Item
					leftSection={<IconEye size={14} />}
					onClick={() => {
						toolActions.onViewSubagentSession?.();
						swipe.closeSwipe();
					}}
				>
					{tNarrator("viewSubagentSession")}
				</Menu.Item>
			)}
			{toolActions?.onDetachBash && (
				<Menu.Item
					leftSection={<IconCloudOff size={14} />}
					onClick={() => {
						toolActions.onDetachBash?.();
						swipe.closeSwipe();
					}}
				>
					{tNarrator("detachToBackground")}
				</Menu.Item>
			)}
			{toolActions?.onCancelBackgroundTask && (
				<Menu.Item
					color="red"
					leftSection={<IconPlayerStop size={14} />}
					onClick={() => {
						toolActions.onCancelBackgroundTask?.();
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
						// The list shell owns the dialog. A virtual row is evicted once it
						// leaves the overscan window, and a modal mounted here would go with it.
						const id = toolDetailRef?.toolUseId ?? toolUseId;
						const hosted =
							narratorId != null &&
							id != null &&
							openHostedToolCallInspector({
								narratorId,
								toolUseId: id,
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
				requiresFileTarget &&
				!editNavigation.open &&
				(!toolMeta?.fileTarget || !toolMeta.fileNarratorId) && (
					<Menu.Item disabled>{tNarrator("fileReferences.missingContext")}</Menu.Item>
				)}
			{openToolFile && toolMeta?.isReadTool && (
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
			{(editNavigation.open || openFile) && (
				<Menu.Item
					leftSection={<IconFileText size={14} />}
					onClick={() => {
						if (editNavigation.open) editNavigation.open();
						else void openFile?.();
						swipe.closeSwipe();
					}}
				>
					{tNarrator(editNavigation.open ? editNavigation.labelKey : "contextMenu_openFilePanel")}
				</Menu.Item>
			)}
		</>
	) : null;

	const hasViewActions =
		copyText != null || onOpenFullscreen != null || inspectContent != null || hasFileLinkActions;

	const menuItemsNode = showMenuItems ? (
		<>
			{onOpenFullscreen && (
				<Menu.Item
					leftSection={<IconArrowsMaximize size={14} />}
					onClick={() => {
						onOpenFullscreen();
						swipe.closeSwipe();
					}}
				>
					{t("fullscreen")}
				</Menu.Item>
			)}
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
			{hasFileLinkActions && (
				<FileLinkMenuItems target={fileLinkTarget} onClose={() => swipe.closeSwipe()} />
			)}
			{inspectContent && (
				<Menu.Item
					leftSection={<IconInfoCircle size={14} />}
					onClick={() => {
						setContentInspectorOpened(true);
						swipe.closeSwipe();
					}}
				>
					{tNarrator("contentInspector.inspect")}
				</Menu.Item>
			)}
			{hasViewActions && hasToolActions ? <Menu.Divider /> : null}
			{toolMenuItemsNode}
			{(hasViewActions || hasToolActions) && hasMessageActions ? <Menu.Divider /> : null}
			{onToggleRoundFavorite && (
				<Menu.Item
					leftSection={<IconBookmark size={14} fill={roundFavorited ? "currentColor" : "none"} />}
					onClick={() => {
						onToggleRoundFavorite();
						swipe.closeSwipe();
					}}
				>
					{tNarrator(roundFavorited ? "roundRailUnfavorite" : "roundRailFavorite")}
				</Menu.Item>
			)}
			{onViewOriginal && (
				<Menu.Item
					leftSection={<IconPencil size={14} />}
					onClick={() => {
						onViewOriginal();
						swipe.closeSwipe();
					}}
				>
					{tNarrator("viewOriginal")}
				</Menu.Item>
			)}
			{msgCtx.onEditMessage && (
				<Menu.Item
					leftSection={<IconEdit size={14} />}
					onClick={() => {
						msgCtx.onEditMessage?.();
						swipe.closeSwipe();
					}}
				>
					{tNarrator("contextMenu_edit")}
				</Menu.Item>
			)}
			{msgCtx.onRetryQueued && (
				<Menu.Item
					leftSection={<IconRefresh size={14} />}
					onClick={() => {
						msgCtx.onRetryQueued?.();
						swipe.closeSwipe();
					}}
				>
					{tNarrator("queuedRetry")}
				</Menu.Item>
			)}
			{msgCtx.onCancelQueued && (
				<Menu.Item
					color="red"
					leftSection={<IconPlayerStop size={14} />}
					onClick={() => {
						msgCtx.onCancelQueued?.();
						swipe.closeSwipe();
					}}
				>
					{tNarrator("cancelBuffer")}
				</Menu.Item>
			)}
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
						// Reasoning runs merge several source blocks: delete each.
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
			{msgCtx.customItems && msgCtx.customItems.length > 0 ? (
				<>
					<Menu.Divider />
					{msgCtx.customItems.map((item) => (
						<Menu.Item
							key={item.key}
							color={item.danger ? "red" : undefined}
							leftSection={item.icon}
							onClick={() => {
								item.onClick();
								swipe.closeSwipe();
							}}
						>
							{item.label}
						</Menu.Item>
					))}
				</>
			) : null}
		</>
	) : null;

	const menuItemsWithCancel = showSwipeMenu ? (
		<>
			{menuItemsNode}
			<Menu.Divider />
			<Menu.Item leftSection={<IconX size={14} />} onClick={() => swipe.closeSwipe()}>
				{t("cancel")}
			</Menu.Item>
		</>
	) : null;

	return (
		<>
			{/* Swipe-reveal action menu — portal to body, position:fixed. */}
			{showSwipeMenu &&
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
					returnFocus={false}
					onDismiss={(reason) => {
						// The fixed-position Menu.Target is a placeholder, not the trigger.
						if (reason === "escape-key") swipe.swipeBoxRef.current?.focus({ preventScroll: true });
					}}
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
			{inspectorOpened && narratorId && toolUseId && (
				<Suspense fallback={null}>
					<ToolCallInspector
						narratorId={narratorId}
						toolUseId={toolDetailRef?.toolUseId ?? toolUseId}
						toolCallId={toolDetailRef?.toolCallId}
						messageId={toolDetailRef?.messageId}
						executionAttempt={toolDetailRef?.executionAttempt}
						opened={inspectorOpened}
						onClose={() => setInspectorOpened(false)}
					/>
				</Suspense>
			)}

			{/* Model-facing content inspector (system injections) — lazy, open-only. */}
			{contentInspectorOpened && inspectContent && (
				<Suspense fallback={null}>
					<ContentInspector
						opened={contentInspectorOpened}
						onClose={() => setContentInspectorOpened(false)}
						title={inspectContent.title}
						content={inspectContent.text}
						contextUpdate={inspectContent.contextUpdate}
					/>
				</Suspense>
			)}

			{/* Historical Edit preview stays mounted only while open. */}
			{editNavigation.modal}
		</>
	);
}
