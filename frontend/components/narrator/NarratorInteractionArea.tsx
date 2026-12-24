import { Box, Button, Group, Loader, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconLock } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import type React from "react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocalPref } from "../../hooks/useLocalPref";
import { startBottomSpacingResize, useBottomSpacing } from "../../hooks/useResizableBottomSpacing";
import { api } from "../../lib/api";
import type { PendingPermission } from "../../types/narrator";
import {
	ComposerInterruptButton,
	NarratorComposerRow,
	type NarratorComposerRowProps,
} from "./composer/NarratorComposerRow";
import { NarratorGitBar } from "./header/NarratorGitBar";
import { NarratorInteractionStatusBar } from "./interaction/NarratorInteractionStatusBar";
import { PendingAgentMessagesPanel } from "./interaction/PendingAgentMessagesPanel";
import { QueuedMessagesPanel } from "./interaction/QueuedMessagesPanel";
import { UploadProgressBar } from "./interaction/UploadProgressBar";
import {
	useQueuedMessageActions,
	type UseQueuedMessageActionsOptions,
} from "./interaction/use-queued-message-actions";
import {
	useStatusBarProps,
	type UseStatusBarPropsOptions,
} from "./interaction/use-status-bar-props";
import { useNarratorPanelCompact } from "./panels/compact-context";
import { PermissionRulePolicySync } from "./permission/PermissionRuleResultNotice";
import { SessionQuestionInbox } from "./question/SessionQuestionInbox";

/**
 * Context shared by several of the interaction area's sub-regions (status bar,
 * queue hook, composer, merged hint). Passed ONCE and merged locally into
 * the grouped prop objects, rather than repeated inside each of statusBarInputs /
 * queueDeps / composerRowProps by the panel.
 */
export interface NarratorInteractionCommon {
	narratorId: string;
	narrator: UseStatusBarPropsOptions["narrator"] & {
		status?: string;
		substatus?: string[];
	};
	isWorkspacePreview: boolean;
	isMobileViewport: boolean;
}

export interface NarratorInteractionAreaProps {
	// ── Shared context, passed once (see NarratorInteractionCommon). ──
	common: NarratorInteractionCommon;
	pendingPermissions?: readonly PendingPermission[];
	/** Hidden dock panels do not subscribe to a separate actionable-question page. */
	showSessionQuestions: boolean;
	onLocateQuestion?: (messageId: string, toolCallId: string) => void;
	/** Model traces expose read-only sampling/retry controls, never the composer. */
	onModelTraceReturn?: () => void;
	/**
	 * The viewer may read but not write this session (no write access to the narrator). The
	 * composer is replaced by a read-only notice: the server refuses their messages anyway, so
	 * an editable box and send button would only invite a failed send.
	 */
	readOnly?: boolean;
	/**
	 * Why the composer is read-only, when it is not the narrator's own ACL: `teamProject` for a
	 * team coordinator whose project the viewer only reads (messaging it needs project write).
	 */
	readOnlyReason?: "teamProject";

	// ── Attachments ──
	// imagePreviewUrls, formatFileSize and openImageViewer are no longer passed in:
	// the preview URLs are derived here from attachedImages, formatFileSize is a
	// pure util imported directly, and the image viewer comes from context.
	attachedImages: File[];
	attachedTextFiles: File[];
	attachedMedia?: File[];
	updateAttachedMedia?: React.Dispatch<React.SetStateAction<File[]>>;
	attachmentsHydrating?: boolean;
	attachmentsRestoreFailed?: boolean;
	onRetryAttachments?: () => void;
	restoredAttachmentResources?: ReadonlyMap<string, File>;
	updateAttachedImages: React.Dispatch<React.SetStateAction<File[]>>;
	updateAttachedTextFiles: React.Dispatch<React.SetStateAction<File[]>>;
	reconcileDocumentAssets?: (ids: readonly string[]) => void;

	// ── Send / upload progress ──
	sendingState: {
		attachmentCount: number;
		progress: number | null;
		canCancel: boolean;
	} | null;
	cancelSending: () => void;

	// ── Queue — the hook is CALLED HERE (not in the panel): all of its outputs
	//    are consumed only within this subtree (the queued-messages panel + the
	//    composer's press-and-hold gesture), so the panel only supplies the stable
	//    refs/setters the hook depends on. `t` is provided locally. ──
	//    `narratorId` comes from `common`, so it is omitted here.
	queueDeps: Omit<UseQueuedMessageActionsOptions, "t" | "narratorId">;

	// ── Git strip ──
	onOpenGitPanel?: () => void;

	// ── Status bar — raw inputs; the props are assembled here via useStatusBarProps
	//    (model / reasoning / codex / permission control sub-objects are computed
	//    from the control hooks rather than in NarratorPanel). The shared context
	//    fields (narratorId/narrator/isWorkspacePreview/isMobileViewport) come from
	//    `common`; compact comes from the responsive context. All are omitted here. ──
	statusBarInputs: Omit<
		UseStatusBarPropsOptions,
		"narratorId" | "narrator" | "isWorkspacePreview" | "compact" | "isMobileViewport"
	>;

	// ── Composer row — the queue press-and-hold gesture fields are injected here
	//    from the local useQueuedMessageActions call, not threaded from the panel;
	//    `narratorId` comes from `common`. ──
	composerRowProps: Omit<
		NarratorComposerRowProps,
		| "narratorId"
		| "queueHoldProgress"
		| "startQueueHold"
		| "handleQueuePointerUp"
		| "cancelQueueHold"
		| "handleQueueClick"
	>;
}

export function NarratorInteractionArea(props: NarratorInteractionAreaProps) {
	if (props.onModelTraceReturn) {
		return (
			<ModelTraceInteraction
				key={props.common.narratorId}
				common={props.common}
				onReturn={props.onModelTraceReturn}
			/>
		);
	}
	return <NarratorEditableInteractionArea {...props} />;
}

function ModelTraceInteraction({
	common: { narratorId, narrator },
	onReturn,
}: {
	common: NarratorInteractionCommon;
	onReturn: () => void;
}) {
	const { t } = useTranslation("narrator");
	const queryClient = useQueryClient();
	const submitting = useRef(false);
	const stopping = useRef(false);
	const [pending, setPending] = useState(false);
	const [stopPending, setStopPending] = useState(false);
	const sampling = narrator?.status === "working" || narrator?.status === "waiting";
	// A manual stop ends idle with "modeltrace_stopped" (not "interrupted", which leaving the
	// page clears): it can be retried like a failure.
	const failed =
		narrator?.status === "idle" &&
		(narrator.substatus?.includes("error") || narrator.substatus?.includes("modeltrace_stopped"));
	// The server aborts the diagnostic's upstream requests and counting, then reports a
	// stopped result card; the status stream ends the sampling state.
	const stop = async () => {
		if (stopping.current || !sampling) return;
		stopping.current = true;
		setStopPending(true);
		try {
			await api.interruptNarrator(narratorId);
			await queryClient.invalidateQueries({ queryKey: ["narrators", narratorId] });
		} catch (error) {
			notifications.show({
				color: "red",
				message: error instanceof Error ? error.message : t("modelTraceStopFailed"),
			});
		} finally {
			stopping.current = false;
			setStopPending(false);
		}
	};
	const retry = async () => {
		if (submitting.current || sampling || !failed) return;
		submitting.current = true;
		setPending(true);
		try {
			await api.retryModelTrace(narratorId);
			await queryClient.invalidateQueries({ queryKey: ["narrators", narratorId] });
		} catch (error) {
			notifications.show({
				color: "red",
				message: error instanceof Error ? error.message : t("modelTraceRetryFailed"),
			});
		} finally {
			submitting.current = false;
			setPending(false);
		}
	};
	return (
		<Box
			p="xs"
			style={{
				display: "grid",
				gap: "var(--mantine-spacing-xs)",
				flexShrink: 0,
				borderTop: "1px solid var(--mantine-color-default-border)",
			}}
		>
			{sampling && (
				<Group gap="xs" justify="center" role="status">
					<Loader size="xs" />
					<Text size="xs" c="dimmed">
						{t("modelTraceSampling")}
					</Text>
				</Group>
			)}
			{sampling && (
				<Button
					fullWidth
					variant="light"
					color="red"
					loading={stopPending}
					disabled={stopPending}
					onClick={stop}
				>
					{t("modelTraceStop")}
				</Button>
			)}
			{failed && (
				<Button fullWidth variant="light" loading={pending} disabled={pending} onClick={retry}>
					{t("modelTraceRetry")}
				</Button>
			)}
			<Button fullWidth variant="subtle" onClick={onReturn}>
				{t("modelTraceReturn")}
			</Button>
		</Box>
	);
}

/**
 * Stands where the composer would be for a viewer without write access to the session. `action`
 * sits beside the notice: the stop button, for a team coordinator the viewer may stop but not
 * message.
 */
function ReadOnlyComposerNotice({
	reason,
	action,
}: {
	reason?: "teamProject";
	action?: React.ReactNode;
}) {
	const { t } = useTranslation("narrator");
	return (
		<Group
			gap="xs"
			wrap="nowrap"
			style={{
				flexShrink: 0,
				margin: "var(--mantine-spacing-xs) var(--mantine-spacing-sm)",
			}}
		>
			<Box
				data-region="composer-read-only"
				role="note"
				style={{
					flex: 1,
					minWidth: 0,
					padding: "var(--mantine-spacing-xs) var(--mantine-spacing-sm)",
					border: "1px dashed var(--mantine-color-default-border)",
					borderRadius: "var(--mantine-radius-md)",
					color: "var(--mantine-color-dimmed)",
				}}
			>
				<Group gap={6} wrap="nowrap">
					<IconLock size={14} aria-hidden style={{ flexShrink: 0 }} />
					<Text size="sm" c="dimmed">
						{t(reason === "teamProject" ? "composerReadOnlyTeamProject" : "composerReadOnly")}
					</Text>
				</Group>
			</Box>
			{action}
		</Group>
	);
}

function NarratorEditableInteractionArea(props: NarratorInteractionAreaProps) {
	const { t } = useTranslation("narrator");
	const retainWorktreeRequirement = (text: string) =>
		props.composerRowProps.composerRef.current?.appendText(text);
	const bottomSpacing = useBottomSpacing();
	const [resizeEnabled] = useLocalPref("narrafork_narrator_bottom_spacing_resize");
	// Assemble the status-bar props here (computing the model/reasoning/codex/
	// permission control sub-objects via the control hooks) instead of in the panel.
	const compact = useNarratorPanelCompact();
	const statusBar = useStatusBarProps({ ...props.common, ...props.statusBarInputs, compact });
	// Queue buffer interactions live here rather than in the panel: every output
	// below is consumed only within this component's subtree.
	const {
		visibleQueuedMessages,
		urgentDispatches,
		queueHoldProgress,
		startQueueHold,
		cancelQueueHold,
		handleQueuePointerUp,
		handleQueueClick,
		handleCancelAllQueued,
		handleRemoveQueued,
		handleRetryQueued,
		handleDragEndQueued,
		handleMoveQueued,
		handleChangeMode,
		editingQueuedId,
		startingQueuedId,
		queuedEditLockedId,
		queuedEditProtected,
		queuedEditError,
		queuedEditStale,
		queueMutationsDisabled,
		queueExpanded,
		setQueueExpanded,
		handleStartEditQueued,
		handleCancelEditQueued,
		handleSaveEditQueued,
	} = useQueuedMessageActions({ narratorId: props.common.narratorId, ...props.queueDeps, t });

	return (
		<Box style={{ position: "relative", flexShrink: 0 }}>
			{/* Resize boundary; the queue draws its own top border when present. */}
			<Box
				onPointerDown={resizeEnabled ? startBottomSpacingResize : undefined}
				role={resizeEnabled ? "separator" : undefined}
				aria-orientation={resizeEnabled ? "horizontal" : undefined}
				aria-label={resizeEnabled ? t("resizeBottomSpacing") : undefined}
				style={{
					position: "absolute",
					top: -1,
					left: 0,
					right: 0,
					height: resizeEnabled ? 3 : 1,
					cursor: resizeEnabled ? "ns-resize" : undefined,
					touchAction: resizeEnabled ? "none" : undefined,
					pointerEvents: resizeEnabled ? undefined : "none",
					zIndex: 100,
					borderTop:
						props.queueDeps.queuedMessages.length > 0
							? undefined
							: "1px solid var(--mantine-color-default-border)",
				}}
			/>

			{!props.common.isWorkspacePreview && (
				<PendingAgentMessagesPanel narratorId={props.common.narratorId} />
			)}

			{/* Queued messages indicator */}
			<QueuedMessagesPanel
				narratorId={props.common.narratorId}
				queuedMessages={visibleQueuedMessages ?? props.queueDeps.queuedMessages}
				urgentDispatches={urgentDispatches}
				queueExpanded={queueExpanded}
				setQueueExpanded={setQueueExpanded}
				editingQueuedId={editingQueuedId}
				startingQueuedId={startingQueuedId}
				queuedEditLockedId={queuedEditLockedId}
				queuedEditProtected={queuedEditProtected}
				queuedEditError={queuedEditError}
				queuedEditStale={queuedEditStale}
				queueMutationsDisabled={queueMutationsDisabled}
				handleDragEndQueued={handleDragEndQueued}
				handleMoveQueued={handleMoveQueued}
				handleChangeMode={handleChangeMode}
				handleSaveEditQueued={handleSaveEditQueued}
				handleCancelEditQueued={handleCancelEditQueued}
				handleStartEditQueued={handleStartEditQueued}
				handleRemoveQueued={handleRemoveQueued}
				handleRetryQueued={handleRetryQueued}
				handleCancelAllQueued={handleCancelAllQueued}
			/>

			{props.showSessionQuestions && !props.common.isWorkspacePreview && !props.readOnly && (
				<SessionQuestionInbox
					narratorId={props.common.narratorId}
					mobile={props.common.isMobileViewport}
					onLocate={props.onLocateQuestion}
				/>
			)}
			{/* Git workspace strip — clicking it opens the Git view. */}
			{props.onOpenGitPanel && (
				<Box style={{ borderBottom: "1px solid var(--mantine-color-default-border)" }}>
					<NarratorGitBar
						narratorId={props.common.narratorId}
						onOpenGitPanel={props.onOpenGitPanel}
						onRequirement={retainWorktreeRequirement}
					/>
				</Box>
			)}

			{/* Keep existing permission lists current without taking up composer space. */}
			{!props.common.isWorkspacePreview && (
				<PermissionRulePolicySync
					key={props.common.narratorId}
					narratorId={props.common.narratorId}
					pendingPermissions={props.pendingPermissions ?? []}
				/>
			)}
			{/* Status bar */}
			<NarratorInteractionStatusBar
				{...statusBar}
				borderTop={props.onOpenGitPanel ? undefined : statusBar.borderTop}
			/>

			{/* Upload / send progress while attachments upload. */}
			<UploadProgressBar sendingState={props.sendingState} cancelSending={props.cancelSending} />
			{/* Input */}
			{props.common.isWorkspacePreview ? null : props.readOnly ? (
				<ReadOnlyComposerNotice
					reason={props.readOnlyReason}
					action={
						// Stopping a coordinator only makes it do less: the server lets someone who
						// may write the session but not the project interrupt it. A plain reader can't.
						props.readOnlyReason === "teamProject" &&
						props.composerRowProps.isActive &&
						props.composerRowProps.retryRecoveryAllowsInterrupt ? (
							<ComposerInterruptButton
								interruptBtnRef={props.composerRowProps.interruptBtnRef}
								interruptMutationPending={props.composerRowProps.interruptMutationPending}
								interruptProgress={props.composerRowProps.interruptProgress}
								startInterruptPress={props.composerRowProps.startInterruptPress}
								handleInterruptMouseUp={props.composerRowProps.handleInterruptMouseUp}
								clearInterruptTimer={props.composerRowProps.clearInterruptTimer}
								label={t("interrupt")}
							/>
						) : undefined
					}
				/>
			) : (
				<NarratorComposerRow
					{...props.composerRowProps}
					attachedImages={props.attachedImages}
					attachedTextFiles={props.attachedTextFiles}
					attachedMedia={props.attachedMedia}
					attachmentsHydrating={props.attachmentsHydrating}
					attachmentsRestoreFailed={props.attachmentsRestoreFailed}
					onRetryAttachments={props.onRetryAttachments}
					restoredAttachmentResources={props.restoredAttachmentResources}
					onDocumentAssetsChange={props.reconcileDocumentAssets}
					onAttachmentsChange={(images, textFiles, media) => {
						props.updateAttachedImages(images);
						props.updateAttachedTextFiles(textFiles);
						props.updateAttachedMedia?.(media);
					}}
					narratorId={props.common.narratorId}
					queueHoldProgress={queueHoldProgress}
					startQueueHold={startQueueHold}
					handleQueuePointerUp={handleQueuePointerUp}
					cancelQueueHold={cancelQueueHold}
					handleQueueClick={handleQueueClick}
				/>
			)}

			{/* Resizable bottom spacing (shared across all sub-regions). */}
			<Box style={{ height: `${bottomSpacing}px`, flexShrink: 0 }} />
		</Box>
	);
}
