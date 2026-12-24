/**
 * Shared file/history confirmation. The new action host reviews one durable plan
 * and its complete paged file list. Legacy previews remain read-only.
 * No path widens the scope or interprets missing evidence as an empty file set.
 */

import { useRevertActionPreview } from "@frontend/hooks/useNarrator";
import type {
	RevertActionConfirmOptions,
	RevertPlanReview,
	RevertScopePreviews,
} from "@frontend/lib/api/narrators";
import { formatRevertWarning } from "@frontend/lib/revert-warnings";
import {
	Alert,
	Badge,
	Button,
	Center,
	Checkbox,
	Group,
	Loader,
	Modal,
	Stack,
	Text,
} from "@mantine/core";
import { FILE_CHANGE_LIMITS } from "@shared/file-change-protocol";
import { toolDisplayName } from "@shared/tool-display-name";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { TruncatedPath } from "../../common/TruncatedPath";

/** Files on the server itself need no device label. */
const LOCAL_DEVICE_ID = "local";

export interface RevertScopeConfirmModalProps {
	opened: boolean;
	title: string;
	/** What will be deleted, phrased by the host (blocks, messages, a regenerate). */
	description: string;
	/** Local history actions only mutate messages; they need no file evidence. */
	messagesOnly?: boolean;
	/** No action can use the previous device while its authoritative context is unresolved. */
	confirmationDisabled?: boolean;
	data: RevertScopePreviews | undefined;
	/** Current target/opening token, not the token carried by a cached response. */
	previewKey?: string;
	isLoading: boolean;
	loadingDescription?: string;
	onReload?: () => void;
	onRequestSnapshotRestore?: () => void;
	/** Disables the exits while the host's request is in flight. */
	submitting?: boolean;
	/** Confirm label when there ARE files to revert. */
	confirmWithRevertLabel: string;
	/** Confirm label when there are none, so it does not promise a rollback. */
	confirmNoFilesLabel: string;
	/** The history-only exit: delete/regenerate but leave the workspace alone. */
	messagesOnlyLabel: string;
	onConfirm: (opts: RevertActionConfirmOptions) => void;
	onCancel: () => void;
}

type ScopePreview = NonNullable<RevertScopePreviews["narratorScope"]>;

/** Missing, unknown and partial evidence must never look like an empty change set. */
function scopeUnavailableKey(preview: ScopePreview | undefined): string | null {
	if (!preview) return "revertScopeUnavailable";
	if (preview.reason !== undefined && preview.reason !== "nothing_owned") {
		switch (preview.reason) {
			case "no_boundaries":
			case "legacy_unverified":
				return "revertScopeLegacyUnverified";
			case "execution_unavailable":
				return "revertScopeExecutionUnavailable";
			case "runtime_reload_required":
				return "revertScopeRuntimeReloadRequired";
			case "snapshot_missing":
				return "revertScopeSnapshotMissing";
			case "incomplete_coverage":
				return "revertScopeIncompleteCoverage";
			case "file_conflict":
				return "revertScopeFileConflict";
			case "history_changed":
				return "revertScopeHistoryChanged";
			case "window_too_large":
				return "revertScopeWindowTooLarge";
			case "pending_operations":
				return "revertScopePendingOperations";
			case "no_workspace":
			case "git_unsupported":
			case "unsupported_target":
				return "revertScopeUnsupportedTarget";
			case "platform_unsupported":
				return "revertScopePlatformUnsupported";
			default:
				return "revertScopeUnavailable";
		}
	}
	if (preview.available !== true || !Array.isArray(preview.files)) {
		return "revertScopeUnavailable";
	}
	if (
		("hasMore" in preview && preview.hasMore) ||
		("totalFileCount" in preview &&
			preview.totalFileCount !== undefined &&
			preview.totalFileCount !== preview.files.length)
	) {
		return "revertScopePreviewTruncated";
	}
	if (preview.reason === "nothing_owned" && preview.files.length > 0) {
		return "revertScopeUnavailable";
	}
	return null;
}

const planIssueKeys = {
	expired: "revertPlanExpired",
	not_prepared: "revertPlanNotPrepared",
	preview_failed: "revertPlanPreviewFailed",
	incomplete_files: "revertScopePreviewTruncated",
	window_too_large: "revertScopeWindowTooLarge",
	reload_required: "revertPlanReloadRequired",
} as const;

/** Rechecked in the click handler as well: the deadline can pass between renders. */
function planUnavailableKey(
	plan: RevertPlanReview,
	previewKey: string | undefined,
	fileCount: number,
): string | null {
	if (!previewKey || plan.previewKey !== previewKey) return "revertPlanReloadRequired";
	if (plan.expired !== false || !(Date.parse(plan.expiresAt) > Date.now())) {
		return "revertPlanExpired";
	}
	if (!plan.planId || !plan.planHash || plan.status !== "prepared") return "revertPlanNotPrepared";
	if (typeof plan.coverageComplete !== "boolean") return "revertScopeIncompleteCoverage";
	if (
		!plan.filesComplete ||
		!Number.isSafeInteger(plan.expectedFileCount) ||
		plan.expectedFileCount !== fileCount ||
		fileCount > FILE_CHANGE_LIMITS.revertFiles
	) {
		return "revertScopePreviewTruncated";
	}
	return null;
}

export function RevertScopeConfirmModal({
	opened,
	title,
	description,
	messagesOnly = false,
	confirmationDisabled = false,
	data,
	previewKey,
	isLoading,
	loadingDescription,
	onReload,
	onRequestSnapshotRestore,
	submitting,
	confirmWithRevertLabel,
	confirmNoFilesLabel,
	messagesOnlyLabel,
	onConfirm,
	onCancel,
}: RevertScopeConfirmModalProps) {
	const { t } = useTranslation("narrator");
	const plan = data?.revertPlan;
	const snapshotPlan = plan?.recoveryMode === "snapshot";
	const [snapshotConsent, setSnapshotConsent] = useState<{
		preview: RevertScopePreviews;
		key: string | undefined;
	} | null>(null);
	const snapshotAccepted =
		opened &&
		!isLoading &&
		snapshotConsent !== null &&
		snapshotConsent.preview === data &&
		snapshotConsent.key === previewKey;
	useEffect(() => {
		setSnapshotConsent((current) =>
			opened &&
			!isLoading &&
			!submitting &&
			current?.preview === data &&
			current?.key === previewKey
				? current
				: null,
		);
	}, [opened, isLoading, submitting, data, previewKey]);
	const lastReadyPlan = useRef<string | null>(null);
	const [retiredPlanId, setRetiredPlanId] = useState<string | null>(null);
	const [, setExpiryTick] = useState(0);
	useEffect(() => {
		if (!opened || !plan) return;
		const remaining = Date.parse(plan.expiresAt) - Date.now();
		if (!(remaining > 0)) return;
		const timer = setTimeout(
			() => setExpiryTick((value) => value + 1),
			Math.min(remaining, FILE_CHANGE_LIMITS.planLifetimeMs),
		);
		return () => clearTimeout(timer);
	}, [opened, plan]);

	const narratorScope = data?.narratorScope;
	const conflicts = narratorScope?.conflicts ?? [];
	const hasKnownScope = data?.scope === "narrator";
	const narratorUnavailable = scopeUnavailableKey(narratorScope);
	const narratorUsable =
		hasKnownScope &&
		narratorUnavailable === null &&
		Array.isArray(narratorScope?.conflicts) &&
		conflicts.length === 0;
	const selectedPreview = narratorScope;
	// Legacy file lists remain viewable, but are not executable rollback plans.
	const listedFiles = narratorScope?.files ?? data?.affectedFiles;
	const activeFiles = Array.isArray(listedFiles) ? listedFiles : [];
	const planUnavailable = data?.previewIssue
		? planIssueKeys[data.previewIssue]
		: plan
			? plan.planId === retiredPlanId
				? "revertPlanReloadRequired"
				: planUnavailableKey(plan, previewKey, activeFiles.length)
			: null;
	const revertBlocked =
		!opened || confirmationDisabled || isLoading || !plan || !!planUnavailable || !narratorUsable;
	// With no files to restore, "history only" does exactly what the main button does
	// (a partial plan keeps message history, so it still differs).
	const noFileWork =
		!!plan && !snapshotPlan && plan.coverageComplete === true && activeFiles.length === 0;
	useEffect(() => {
		if (!opened || isLoading || submitting) {
			if (lastReadyPlan.current) setRetiredPlanId(lastReadyPlan.current);
			lastReadyPlan.current = null;
		} else if (plan && !revertBlocked) {
			lastReadyPlan.current = plan.planId;
		}
	}, [opened, isLoading, submitting, plan, revertBlocked]);
	const scopeUnavailable = !data
		? "revertScopeUnavailable"
		: !hasKnownScope
			? data.scope === undefined
				? "revertScopeLegacyUnverified"
				: "revertScopeUnavailable"
			: (narratorUnavailable ??
				(revertBlocked && conflicts.length === 0 ? "revertScopeUnavailable" : null));
	const diagnostics = data?.diagnostics ?? [];
	const fileConflict =
		selectedPreview?.reason === "file_conflict" ||
		diagnostics.some((diagnostic) =>
			["merge_conflict", "state_conflict", "content_changed"].includes(
				diagnostic.reason ?? diagnostic.code,
			),
		);
	const changedTargetDiagnostic = diagnostics.find((diagnostic) =>
		["current_file_changed", "target_changed"].includes(diagnostic.reason ?? diagnostic.code),
	);
	const changedTargetReason = changedTargetDiagnostic?.reason ?? changedTargetDiagnostic?.code;
	const unavailableKey =
		planUnavailable ??
		(fileConflict && revertBlocked
			? "revertScopeFileConflict"
			: changedTargetReason && revertBlocked
				? `revertDiagnosticReason.${changedTargetReason}`
				: scopeUnavailable);
	const unavailableCode = selectedPreview?.reason ?? data?.previewIssue ?? "unavailable";
	const canRequestSnapshot =
		opened &&
		!isLoading &&
		!submitting &&
		!snapshotPlan &&
		fileConflict &&
		!data?.previewIssue &&
		!!onRequestSnapshotRestore;
	const blockers = data?.blockers ?? [];
	const subagentWarningText = narratorScope?.subagentWarning
		? formatRevertWarning(t, {
				code: "SUBAGENT_CHANGES_REVERTED",
				changeCount: narratorScope.subagentWarning.changeCount,
				sampleFilePaths: narratorScope.subagentWarning.sampleFiles,
			})
		: null;

	if (messagesOnly) {
		return (
			<Modal
				opened={opened}
				onClose={() => {
					if (!submitting) onCancel();
				}}
				closeOnClickOutside={!submitting}
				closeOnEscape={!submitting}
				closeButtonProps={{ disabled: submitting }}
				title={title}
				centered
				size="md"
			>
				<Stack gap="md">
					<Text size="sm">
						{description} {t("revertMessagesOnlyKeepFiles")}
					</Text>
					<Group justify="flex-end" gap="xs">
						<Button size="xs" variant="subtle" onClick={onCancel} disabled={submitting}>
							{t("cancel")}
						</Button>
						<Button
							size="xs"
							color="red"
							loading={submitting}
							disabled={submitting || confirmationDisabled}
							onClick={() => {
								if (opened && !submitting && !confirmationDisabled) onConfirm({ skipRevert: true });
							}}
						>
							{confirmNoFilesLabel}
						</Button>
					</Group>
				</Stack>
			</Modal>
		);
	}

	return (
		<Modal
			opened={opened}
			onClose={() => {
				if (!submitting) onCancel();
			}}
			closeOnClickOutside={!submitting}
			closeOnEscape={!submitting}
			closeButtonProps={{ disabled: submitting }}
			title={title}
			centered
			size="md"
		>
			<Stack gap="md">
				{submitting ? (
					// The plan is spent the moment it is sent, so the review below would read
					// as "unavailable" while the request is still running. Show progress instead.
					<Center py="md">
						<Stack align="center" gap="xs">
							<Loader size="sm" />
							<Text size="xs">{t("revertApplying")}</Text>
						</Stack>
					</Center>
				) : isLoading ? (
					<Center py="md">
						<Stack align="center" gap="xs">
							<Loader size="sm" />
							{loadingDescription && <Text size="xs">{loadingDescription}</Text>}
						</Stack>
					</Center>
				) : (
					<>
						<Text size="sm">{description}</Text>

						{plan && !revertBlocked && !plan.coverageComplete && (
							<Alert color="yellow" variant="light">
								<Text size="xs">{t("revertPlanIncompleteWarning")}</Text>
								{diagnostics.map((item) => (
									<Text size="xs" key={JSON.stringify(item)}>
										{item.filePath ?? item.toolCallId ?? item.operationId}:{" "}
										{t(`revertDiagnosticReason.${item.reason ?? item.code}`, {
											defaultValue: item.reason ?? item.code,
										})}
									</Text>
								))}
							</Alert>
						)}

						{snapshotPlan && (
							<Alert color="yellow" variant="light" title={t("revertSnapshotWarningTitle")}>
								<Text size="xs">{t("revertSnapshotWarning")}</Text>
								<Checkbox
									mt="xs"
									label={t("revertSnapshotAccept")}
									checked={snapshotAccepted}
									disabled={revertBlocked || submitting}
									onChange={(event) => {
										if (!data || revertBlocked || submitting) return;
										setSnapshotConsent(
											event.currentTarget.checked ? { preview: data, key: previewKey } : null,
										);
									}}
								/>
							</Alert>
						)}

						{unavailableKey && (
							<Alert color="yellow" variant="light" title={t("revertScopeUnavailableTitle")}>
								<Text size="xs">{t(unavailableKey)}</Text>
								<Text size="xs">{t("revertDiagnosticCode", { code: unavailableCode })}</Text>
								{diagnostics.map((diagnostic) => (
									<Stack key={JSON.stringify(diagnostic)} gap={2} mt="xs">
										<Text size="xs">
											{t(`revertDiagnosticReason.${diagnostic.reason ?? diagnostic.code}`, {
												defaultValue: diagnostic.reason ?? diagnostic.code,
											})}
										</Text>
										<Text size="xs">{diagnostic.code}</Text>
										{diagnostic.filePath && <TruncatedPath path={diagnostic.filePath} />}
										{diagnostic.toolCallId && <Text size="xs">tool: {diagnostic.toolCallId}</Text>}
										{diagnostic.operationId && (
											<Text size="xs">operation: {diagnostic.operationId}</Text>
										)}
										{diagnostic.effectId && <Text size="xs">effect: {diagnostic.effectId}</Text>}
									</Stack>
								))}
								{(data?.previewErrorKey || data?.previewError) && (
									<Text size="xs">
										{data.previewErrorKey ? t(data.previewErrorKey) : data.previewError}
									</Text>
								)}
								{blockers.length > 0 && (
									<Stack gap={4} mt="xs">
										<Text size="xs" fw={500}>
											{t("revertBlockersTitle")}
										</Text>
										{blockers.map((blocker, index) => {
											const kindLabel = t(`revertBlockerKind.${blocker.kind}`, {
												defaultValue: t("revertBlockerKind.unknown"),
											});
											const who = blocker.toolName
												? `${toolDisplayName(blocker.toolName)}${blocker.toolCallId ? ` (${blocker.toolCallId.slice(0, 8)})` : ""}`
												: blocker.operationId
													? blocker.operationId.slice(0, 12)
													: null;
											return (
												<Text
													key={`${blocker.kind}-${blocker.toolCallId ?? blocker.operationId ?? index}`}
													size="xs"
												>
													• {kindLabel}
													{who ? ` — ${who}` : ""}
													{blocker.detail ? `: ${blocker.detail}` : ""}
												</Text>
											);
										})}
										<Text size="xs" c="dimmed">
											{blockers.some((blocker) => blocker.kind === "running_tool")
												? t("revertBlockersStopRunning")
												: t("revertBlockersLeftover")}
										</Text>
									</Stack>
								)}
								<Text size="xs">{t("revertScopeKeepFiles")}</Text>
							</Alert>
						)}

						{canRequestSnapshot && (
							<Button size="xs" variant="light" color="yellow" onClick={onRequestSnapshotRestore}>
								{t("revertSnapshotRequest")}
							</Button>
						)}

						{conflicts.length > 0 && (
							<Alert color="red" variant="light" title={t("revertScopeConflictTitle")}>
								<Text size="xs">
									{t("revertScopeConflictDesc", { files: conflicts.slice(0, 5).join(", ") })}
								</Text>
							</Alert>
						)}

						{subagentWarningText && (
							<Alert color="yellow" variant="light" title={t("revertScopeSubagentTitle")}>
								<Text size="xs">{subagentWarningText}</Text>
							</Alert>
						)}

						{activeFiles.length > 0 ? (
							<>
								<Text size="sm" fw={500}>
									{t(revertBlocked ? "revertScopeRecordedFiles" : "rollbackConfirmFiles")}
								</Text>
								<Stack gap={4} mah={260} style={{ overflowY: "auto" }}>
									{activeFiles.map((file) => (
										<Group
											key={file.fileKey ?? `${file.deviceId}:${file.filePath}`}
											gap="xs"
											wrap="nowrap"
										>
											<TruncatedPath path={file.filePath} />
											{plan && file.deviceId !== LOCAL_DEVICE_ID && (
												<Badge size="xs" variant="outline">
													{file.deviceId}
												</Badge>
											)}
											{!revertBlocked && (
												<Badge
													size="xs"
													variant="light"
													color={file.willBeDeleted ? "red" : "orange"}
												>
													{file.unavailable
														? t("revertFileUnavailable")
														: file.willBeDeleted
															? t("fileMod_willBeDeleted")
															: t("fileMod_willBeReverted")}
												</Badge>
											)}
										</Group>
									))}
								</Stack>
							</>
						) : !revertBlocked ? (
							<Text size="sm" c="dimmed">
								{narratorScope?.reason === "nothing_owned"
									? t("revertScopeNothingOwned")
									: t("rollbackConfirmNoFiles")}
							</Text>
						) : null}
					</>
				)}
				<Group gap="xs" justify="flex-end">
					{/* A ready plan needs no reload; only offer it once the plan cannot be used. */}
					{onReload && revertBlocked && !isLoading && !submitting && (
						<Button
							size="xs"
							variant="subtle"
							disabled={isLoading || submitting}
							onClick={() => {
								if (!opened || isLoading || submitting) return;
								if (plan) setRetiredPlanId(plan.planId);
								setSnapshotConsent(null);
								onReload();
							}}
						>
							{t("revertPlanReload")}
						</Button>
					)}
					<Button size="xs" variant="subtle" onClick={onCancel} disabled={submitting}>
						{t("cancel")}
					</Button>
					{!submitting && !(noFileWork && !revertBlocked) && (
						<Button
							size="xs"
							variant="default"
							onClick={() => {
								if (!opened || submitting || confirmationDisabled) return;
								onConfirm({ skipRevert: true });
							}}
							loading={submitting}
							disabled={submitting || confirmationDisabled}
						>
							{messagesOnlyLabel}
						</Button>
					)}
					<Button
						size="xs"
						color="red"
						disabled={revertBlocked || submitting || (snapshotPlan && !snapshotAccepted)}
						onClick={() => {
							if (revertBlocked || submitting || (snapshotPlan && !snapshotAccepted)) return;
							if (plan) {
								if (planUnavailableKey(plan, previewKey, activeFiles.length) || !plan.planHash)
									return;
								setRetiredPlanId(plan.planId);
								onConfirm({
									skipRevert: false,
									revertPlan: {
										planId: plan.planId,
										planHash: plan.planHash,
										action: plan.action,
										...(snapshotPlan && snapshotAccepted
											? { acceptSnapshotRestore: true as const }
											: {}),
									},
								});
							}
						}}
						loading={isLoading || submitting}
					>
						{submitting
							? t("revertApplying")
							: revertBlocked
								? t("revertScopeUnavailableTitle")
								: snapshotPlan
									? t("revertSnapshotConfirm")
									: plan && !plan.coverageComplete
										? t("revertPartialConfirm")
										: activeFiles.length > 0
											? confirmWithRevertLabel
											: confirmNoFilesLabel}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}

/** History actions share the same fixed-plan flow as edit/regenerate. */
export function RevertActionConfirmModal({
	narratorId,
	action,
	pending,
	submitting,
	onConfirm,
	onCancel,
}: {
	narratorId: string;
	action: "rollback_to_block" | "delete_tool_block";
	pending: { messageId: string; blockIndex: number } | null;
	submitting?: boolean;
	onConfirm: (opts: RevertActionConfirmOptions) => void;
	onCancel: () => void;
}) {
	const { t } = useTranslation("narrator");
	const preview = useRevertActionPreview(narratorId, action, pending);
	const isBlockDelete = action === "delete_tool_block";
	const summary = preview.historySummary;
	const plan = preview.data?.revertPlan;
	return (
		<RevertScopeConfirmModal
			opened={!!pending}
			title={t(isBlockDelete ? "blockDeleteConfirmTitle" : "rollbackConfirmTitle")}
			messagesOnly={preview.messagesOnly}
			confirmationDisabled={!preview.contextReady}
			description={
				preview.messagesOnly
					? t(
							isBlockDelete
								? "blockDeleteMessagesOnlyConfirmDesc"
								: "rollbackMessagesOnlyConfirmDesc",
						)
					: !summary
						? t("revertPlanHistoryUnknown")
						: summary.deletedBlockCount === 0 && summary.deletedMessageCount === 0
							? t("revertPlanHistoryNothing")
							: t("revertPlanHistorySummary", {
									blockCount: summary.deletedBlockCount,
									messageCount: summary.deletedMessageCount,
								})
			}
			data={preview.data}
			previewKey={preview.previewKey}
			isLoading={preview.isLoading}
			loadingDescription={
				plan
					? t("revertPlanLoadingFiles", {
							loaded: preview.data?.affectedFiles.length ?? 0,
							total: plan.expectedFileCount,
						})
					: undefined
			}
			submitting={submitting}
			onReload={preview.reload}
			onRequestSnapshotRestore={preview.requestSnapshotRestore}
			confirmWithRevertLabel={t(
				isBlockDelete ? "blockDeleteWithRevert" : "rollbackConfirmWithRevert",
			)}
			confirmNoFilesLabel={t(isBlockDelete ? "contextMenu_delete" : "rollbackConfirm")}
			messagesOnlyLabel={t(
				isBlockDelete ? "blockDeleteHistoryOnly" : "rollbackConfirmMessagesOnly",
			)}
			onConfirm={(opts) => {
				if (!pending || submitting || !preview.contextReady) return;
				if (!opts.skipRevert && opts.revertPlan?.action !== action) return;
				// No background re-plan after an attempt, even when the response is lost.
				preview.invalidate();
				onConfirm(opts);
			}}
			onCancel={onCancel}
		/>
	);
}
