/**
 * Inline permission form rendered inside a tool call card (and, via the vlist
 * permission bridge, inside the exact virtual list).
 *
 * Extracted from ToolCallCard.tsx: the form is strongly interactive (textarea,
 * keyboard-driven button bar, draft persistence), which makes it unusable as a
 * zero-DOM measured copy — the vlist mounts the real component as a live node.
 * Keeping it in the 6k-line card module meant every such bridge pulled the
 * whole classic renderer into its import graph.
 */

import { usePermissionFilePreview } from "@frontend/hooks/useNarrator";
import type { PendingPermission } from "@frontend/types/narrator";
import {
	Badge,
	Box,
	Button,
	Group,
	Loader,
	Modal,
	Paper,
	Stack,
	Text,
	Textarea,
} from "@mantine/core";
import { useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNarratorPermissionsCapability } from "../../../hooks/usePlatform";
import { isOutlinePlanApproval, OutlinePlanApproval } from "../../outline/plan/OutlinePlanApproval";
import { DiffView } from "../diff/DiffView";
import { MESSAGE_SELECTION_IGNORE_ATTR } from "../message/MessageSelectionCtx";
import { AskUserQuestionBanner, coerceQuestions } from "../question/AskUserQuestionBanner";
import type { AttentionDecisionEvents } from "../question/GlobalQuestionInbox";
import type { QuestionResponse } from "../question/question-receipt";
import { PermEnterHintCtx } from "../tool-call/tool-call-contexts";
import { type PermButton, PermButtonBar } from "./PermButtonBar";
import { usePermissionDecision, usePermissionDraft } from "./permission-draft";
import { usePermissionTextareaStyle } from "./permission-textarea-typography";
import { PermissionRuleRequestDetails } from "./PermissionRuleRequestDetails";
import { usePlanFormLayout } from "./plan-form-layout";

const noop = () => {};

/**
 * Whether this approval card offers 计划反思.
 *
 * Only a plan approval that is still backed by a live reflection runner qualifies: an outline
 * session's plan is decided through `OutlinePlanApproval` (its review writes comments and never
 * approves, so there is nothing to auto-approve), a request restored without a runner has nothing
 * to run, and while the person edits the plan locally they are mid-decision. Once they have
 * edited it, the card shows their draft but the reviewer would read (and approve) the original
 * submission, so the entry stays off until the edit is discarded.
 */
export function shouldShowPlanReflectButton(args: {
	permission: PendingPermission;
	hasHandler: boolean;
	editing: boolean;
	planEdited?: boolean;
}): boolean {
	const { permission, hasHandler, editing, planEdited } = args;
	if (editing || planEdited || !hasHandler) return false;
	if (permission.toolName !== "ExitPlanMode") return false;
	if (permission.planReflectionAvailable !== true) return false;
	return !isOutlinePlanApproval(permission);
}

// --- StructSed change preview ---

/**
 * What a pending StructSed call would change.
 *
 * Edit and Write carry their change in their input (old/new string, content), so the tool
 * card already shows it. StructSed carries only a selector (`symbol` / `address`) plus the
 * command, and approval is only ever asked for the real write (a dry run is read-only), so
 * there is no dry-run output on the card either. The server re-runs the tool's own pipeline
 * as a dry run and returns the changed window, which is shown here as a diff.
 */
function StructSedChangePreview({ permission }: { permission: PendingPermission }) {
	const { t } = useTranslation("narrator");
	const narratorId = permission.ownerNarratorId ?? "";
	const toolUseId = permission.toolUseId ?? null;
	const { data, isLoading, error } = usePermissionFilePreview(
		narratorId,
		toolUseId,
		!!narratorId && !!toolUseId,
	);
	if (!narratorId || !toolUseId) return null;
	if (isLoading) {
		return (
			<Group gap="xs" mb="xs">
				<Loader size="xs" />
				<Text size="xs" c="dimmed">
					{t("fileMod_previewLoading")}
				</Text>
			</Group>
		);
	}
	if (error) {
		return (
			<Text size="xs" c="red" mb="xs" style={{ overflowWrap: "anywhere" }}>
				{t("fileMod_previewFailed", {
					error: error instanceof Error ? error.message : String(error),
				})}
			</Text>
		);
	}
	const hunks = data?.diffHunks ?? [];
	if (hunks.length === 0) {
		return data ? (
			<Text size="xs" c="dimmed" mb="xs">
				{t("fileMod_diffTooLarge")}
			</Text>
		) : null;
	}
	const language = (data?.filePath ?? "").split(".").pop() ?? "";
	// One diff per changed region: a move is a removal here and an insertion there, and
	// showing them as one window would pull in every untouched line between them.
	return (
		<Stack gap={6} mb="xs">
			{hunks.map((hunk) => (
				<DiffView
					key={`${hunk.oldStart}:${hunk.newStart}`}
					oldStr={hunk.oldText}
					newStr={hunk.newText}
					startLine={hunk.oldStart}
					newStartLine={hunk.newStart}
					maxHeight={hunks.length > 1 ? 240 : 360}
					language={language}
				/>
			))}
			{data?.diffOmittedHunks ? (
				<Text size="xs" c="dimmed">
					{t("fileMod_diffHunksOmitted", { count: data.diffOmittedHunks })}
				</Text>
			) : null}
		</Stack>
	);
}

interface InlinePermissionProps {
	permission: PendingPermission;
	readOnly?: boolean;
	attention?: AttentionDecisionEvents;
	onDecision?: (
		requestId: string,
		decision: "allow" | "deny",
		feedbackText?: string,
		compactAfter?: boolean,
		updatedPlan?: string,
	) => Promise<{ ok: boolean }> | void;
	onQuestionSubmit?: (
		requestId: string,
		answers: Record<string, string>,
	) => Promise<QuestionResponse>;
	onQuestionReflect?: (requestId: string) => Promise<QuestionResponse>;
	onQuestionDeny?: (requestId: string) => Promise<QuestionResponse>;
	/** Release the blocked loop and move the question to the async inbox. */
	onQuestionDefer?: (requestId: string) => Promise<QuestionResponse>;
	/**
	 * Run one plan reflection for this waiting plan approval. Only offered where the backend
	 * still holds a reflection runner for the request (`planReflectionAvailable`).
	 */
	onPlanReflect?: (requestId: string) => Promise<{ ok: boolean } | void> | void;
}

export function InlinePermission(props: InlinePermissionProps) {
	if (props.attention) return <PermissionEditor {...props} draft={props.attention.draft} />;
	return <TranscriptPermission {...props} />;
}

function TranscriptPermission(props: InlinePermissionProps) {
	const { permission } = props;
	const draft = usePermissionDraft({
		source: "permission",
		narratorId: permission.ownerNarratorId ?? permission.subagentNarratorId ?? "",
		requestId: permission.id,
		toolCallId: permission.id,
	});
	return <PermissionEditor key={draft.key} {...props} draft={draft} />;
}

function PermissionEditor({
	permission,
	readOnly,
	onDecision,
	onQuestionSubmit,
	onQuestionReflect,
	onQuestionDeny,
	onQuestionDefer,
	onPlanReflect,
	attention,
	draft,
}: InlinePermissionProps & { draft: ReturnType<typeof usePermissionDraft> }) {
	const { t } = useTranslation("narrator");
	const { t: tc } = useTranslation("common");
	const permissionCapability = useNarratorPermissionsCapability();
	const permissionDecisionsSupported =
		permissionCapability.supported && permissionCapability.approveDeny;
	const permissionInputSupported =
		permissionCapability.supported && permissionCapability.updatedInput;
	const effectiveReadOnly = readOnly === true || !permissionDecisionsSupported;
	const permissionTarget = permission.executionTarget ?? permission.executionTargets?.[0];
	const permissionTargetDeviceId = permissionTarget?.deviceId ?? permission.executionDeviceId;
	const permissionTargetCwd = permissionTarget?.cwd ?? permission.executionCwd;
	const permissionLexicalPath = permissionTarget?.lexicalPath ?? permission.resolvedFilePath;
	const {
		focusIndex,
		setFocusIndex,
		setButtonCount,
		setHasFeedback,
		registerActions,
		activePermissionId,
	} = useContext(PermEnterHintCtx);
	const isActivePermission = permission.id === activePermissionId;
	// In the transcript both textareas paint the rows its height model counts (D49).
	const textareaStyle = usePermissionTextareaStyle();
	const form = usePermissionDecision(draft, effectiveReadOnly, attention);
	const { feedback, editedPlan } = form.version;

	// Notify parent when feedback presence changes so the Enter hint can auto-switch
	// Only the active (earliest) permission should drive the global Enter key behavior.
	useEffect(() => {
		if (isActivePermission) setHasFeedback(!!feedback);
	}, [feedback, setHasFeedback, isActivePermission]);
	useEffect(() => {
		if (!isActivePermission || !effectiveReadOnly) return;
		setButtonCount(0);
		registerActions([]);
	}, [effectiveReadOnly, isActivePermission, registerActions, setButtonCount]);

	// Feedback confirmation dialog state (must be before early returns)
	const [confirmation, setConfirmation] = useState<{
		version: typeof form.version;
		compactAfter?: boolean;
	} | null>(null);

	// ExitPlanMode plan content is rendered by the tool card itself. The permission
	// area only exposes approval controls and an explicit edit mode.
	const planText =
		permission.toolName === "ExitPlanMode" && typeof permission.inputJson?.plan === "string"
			? permission.inputJson.plan
			: null;
	const isExitPlan = permission.toolName === "ExitPlanMode";
	const planEdited = isExitPlan && editedPlan !== null && editedPlan !== planText;
	// The transcript's tool body is immutable. Unlike the inbox preview it cannot show an
	// incoming revision, so expose that revision in the editor before offering Execute.
	const [manualEditing, setEditing] = useState(planEdited && !!attention);
	const [reviewedPlan, setReviewedPlan] = useState<string | null>(null);
	const editing = manualEditing || (!attention && planEdited && editedPlan !== reviewedPlan);
	usePlanFormLayout(permission, {
		editing,
		planEdited,
		plan: editedPlan ?? planText ?? "",
		feedback,
	});
	// A second editor can both change the plan and start a decision while the portal is open.
	if (confirmation && (confirmation.version !== form.version || form.busy || effectiveReadOnly))
		setConfirmation(null);

	// AskUserQuestion: render the full question form inline
	const askQuestions =
		permission.toolName === "AskUserQuestion"
			? coerceQuestions(permission.inputJson?.questions)
			: [];
	// An outline session's plan (outline P2 PR 8): its own approval, against the diff from the
	// previous version, with the three choices.
	if (isOutlinePlanApproval(permission)) {
		return <OutlinePlanApproval permission={permission} readOnly={effectiveReadOnly} form={form} />;
	}
	if (permission.toolName === "AskUserQuestion" && askQuestions.length > 0) {
		return (
			<Box mt="xs" {...{ [MESSAGE_SELECTION_IGNORE_ATTR]: "" }}>
				<AskUserQuestionBanner
					requestId={permission.id}
					narratorId={permission.ownerNarratorId ?? permission.subagentNarratorId ?? undefined}
					questions={askQuestions}
					readOnly={effectiveReadOnly || !permissionInputSupported}
					reflectionDeadline={permission.reflectionDeadline}
					onSubmit={onQuestionSubmit}
					onReflect={onQuestionReflect}
					onDeny={onQuestionDeny}
					onDefer={onQuestionDefer}
				/>
			</Box>
		);
	}

	const localizedDecisionReason = permission.decisionReason ?? null;

	const allow = (compactAfter?: boolean) => {
		setConfirmation(null);
		if (!onDecision || (planEdited && !permissionInputSupported)) return;
		form.run("allow", () =>
			onDecision(
				permission.id,
				"allow",
				feedback || undefined,
				compactAfter,
				planEdited ? (editedPlan ?? undefined) : undefined,
			),
		);
	};
	const handleAllow = (compactAfter?: boolean) => {
		if (!form.canRun()) return;
		if (isExitPlan && feedback.trim()) {
			setConfirmation({ version: form.version, compactAfter });
		} else allow(compactAfter);
	};
	const deny = () => {
		setConfirmation(null);
		if (onDecision)
			form.run("deny", () => onDecision(permission.id, "deny", feedback || undefined));
	};

	// Regular permission: feedback textarea + Allow/Deny buttons
	return (
		<Box mt="xs" {...{ [MESSAGE_SELECTION_IGNORE_ATTR]: "" }}>
			{/* ExitPlanMode is a plan-approval gate, not a filesystem/command action:
			    its routed "target" is just the plan file the platform already read.
			    Showing device/cwd/lexical/canonical paths there is noise, and the
			    block's variable height fought the plan card's measured geometry. */}
			{permission.toolName === "RequestPermissionRule" && (
				<PermissionRuleRequestDetails permission={permission} />
			)}
			{permissionTargetDeviceId &&
				!isExitPlan &&
				permission.toolName !== "RequestPermissionRule" && (
					<Paper withBorder p="xs" mb="xs" radius="sm">
						<Group gap="xs" mb={permissionTargetCwd || permissionLexicalPath ? 4 : 0} wrap="wrap">
							<Text size="xs" fw={600}>
								{t("executionTarget")}
							</Text>
							<Badge
								size="xs"
								variant="light"
								color={permissionTargetDeviceId === "local" ? "gray" : "indigo"}
							>
								{permissionTargetDeviceId === "local"
									? t("executionTargetLocal")
									: permissionTargetDeviceId}
							</Badge>
							{permissionTarget?.pathFlavor && (
								<Badge size="xs" variant="outline" color="blue">
									{t("executionTargetPathFlavor", { flavor: permissionTarget.pathFlavor })}
								</Badge>
							)}
							{permissionTarget?.runtimeGeneration != null && (
								<Badge size="xs" variant="outline" color="grape">
									{t("executionTargetRuntimeGeneration", {
										generation: permissionTarget.runtimeGeneration,
									})}
								</Badge>
							)}
						</Group>
						{permissionTargetCwd && (
							<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
								{t("executionTargetCwd", { cwd: permissionTargetCwd })}
							</Text>
						)}
						{permissionLexicalPath && (
							<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
								{t("executionTargetLexicalPath", { path: permissionLexicalPath })}
							</Text>
						)}
						{permissionTarget?.canonicalPath && (
							<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
								{t("executionTargetCanonicalPath", { path: permissionTarget.canonicalPath })}
							</Text>
						)}
					</Paper>
				)}
			{permission.toolName === "StructSed" && <StructSedChangePreview permission={permission} />}
			{planEdited && !editing && (
				<Badge
					size="xs"
					color="indigo"
					variant="light"
					mb={4}
					style={{ display: "flex", width: "fit-content" }}
				>
					{t("planEdited")}
				</Badge>
			)}
			{planText && editing && (
				<Textarea
					mb="xs"
					value={editedPlan ?? planText}
					onChange={(e) => form.write({ editedPlan: e.currentTarget.value })}
					autosize
					minRows={8}
					maxRows={30}
					disabled={effectiveReadOnly || !permissionInputSupported || form.busy}
					styles={{
						input: {
							fontFamily: "monospace",
							fontSize: "var(--mantine-font-size-xs)",
							...textareaStyle,
						},
					}}
				/>
			)}
			{localizedDecisionReason && (
				<Text
					size="xs"
					c="dimmed"
					mb={4}
					style={
						permission.toolName === "RemoveWorktree" ||
						(permission.toolName === "Team" && permission.inputJson?.action === "cleanup")
							? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" }
							: undefined
					}
				>
					{localizedDecisionReason}
				</Text>
			)}
			<Textarea
				size="xs"
				placeholder={t("feedbackPlaceholder")}
				data-testid="permission-feedback"
				value={feedback}
				onChange={(e) => form.write({ feedback: e.currentTarget.value })}
				onKeyDown={(e) => {
					// In a decision round only an explicit action may decide and advance the card.
					if (attention) return;
					// Enter in feedback textarea → deny with feedback
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && feedback.trim()) {
						e.preventDefault();
						deny();
					}
				}}
				autosize
				minRows={1}
				maxRows={3}
				mb="xs"
				disabled={effectiveReadOnly || form.busy}
				styles={textareaStyle ? { input: textareaStyle } : undefined}
			/>
			{attention && form.failed && !effectiveReadOnly && (
				<Text role="alert" c="red" size="sm">
					{t("humanAttentionDecisionError")}
				</Text>
			)}
			{effectiveReadOnly ? (
				<Text size="xs" c="dimmed">
					{t("permissionActionsUnavailable")}
				</Text>
			) : (
				<PermButtonBar
					disabled={form.busy}
					title={form.switching ? t("permissionWorkspaceSwitching") : undefined}
					focusIndex={isActivePermission ? focusIndex : null}
					setFocusIndex={isActivePermission ? setFocusIndex : undefined}
					buttons={(() => {
						const btns: PermButton[] = [];
						if (!editing) {
							btns.push({
								label: isExitPlan
									? t("planExecute")
									: permission.toolName === "RequestPermissionRule"
										? t("permissionRuleRequest.approve")
										: tc("allow"),
								color: "green",
								onClick: () => handleAllow(),
							});
						}
						if (!editing && isExitPlan) {
							btns.push({
								label: t("acceptAndResetContext"),
								color: "teal",
								variant: "light",
								onClick: () => handleAllow(true),
							});
						}
						if (isExitPlan && planText && permissionInputSupported) {
							btns.push({
								label: editing ? t("planEditDone") : t("planEdit"),
								color: "indigo",
								variant: "light",
								onClick: () => {
									if (editing) setReviewedPlan(editedPlan);
									setEditing(!editing);
								},
							});
						}
						if ((planEdited || editing) && permissionInputSupported) {
							btns.push({
								label: t("planEditReset"),
								color: "gray",
								variant: "subtle",
								onClick: () => {
									if (!form.canRun()) return;
									form.write({ editedPlan: null });
									setReviewedPlan(null);
									setEditing(false);
								},
							});
						}
						if (
							onPlanReflect &&
							shouldShowPlanReflectButton({
								permission,
								hasHandler: true,
								editing,
								planEdited,
							})
						) {
							btns.push({
								label: t("planReflect"),
								color: "indigo",
								variant: "light",
								onClick: () => form.run(null, () => onPlanReflect(permission.id)),
							});
						}
						if (!editing) {
							btns.push({
								label:
									isExitPlan && feedback.trim()
										? t("planRevise")
										: permission.toolName === "RequestPermissionRule"
											? t("permissionRuleRequest.deny")
											: tc("deny"),
								color: "red",
								variant: "light",
								onClick: deny,
							});
						}
						return btns;
					})()}
					setButtonCount={isActivePermission ? setButtonCount : noop}
					registerActions={isActivePermission ? registerActions : noop}
				/>
			)}
			{confirmation && (
				<Modal
					opened
					onClose={() => setConfirmation(null)}
					title={t("planFeedbackConfirmTitle")}
					centered
					size="sm"
				>
					<Text size="sm" mb="lg">
						{t("planFeedbackConfirmMessage")}
					</Text>
					<Group justify="flex-end" gap="sm">
						<Button variant="light" color="red" onClick={deny}>
							{t("planRevise")}
						</Button>
						<Button color="green" onClick={() => allow(confirmation.compactAfter)}>
							{t("planExecuteWithoutRevision")}
						</Button>
					</Group>
				</Modal>
			)}
		</Box>
	);
}
