/**
 * vlist-permission-bridge.tsx — Live permission-form bridge for the exact vlist.
 *
 * The pretext vlist measures/renders every row with zero DOM. Permission prompts
 * (InlinePermission / AskUserQuestionBanner), however, are strongly interactive
 * and dynamically sized (feedback textarea, ExitPlanMode plan edit, custom
 * answers, reflection countdown, keyboard nav, sessionStorage drafts). Rather
 * than reimplement all of that as a zero-DOM copy, a pending-permission tool /
 * subagent card mounts the REAL component from the chunked path in a measured
 * scroll frame. Neither the form's local state nor a late query resizes the row.
 *
 * The same slot also hosts the REFLECTION notice: when a danger / plan / task /
 * question reflection gate is running or has resolved, the chunked card renders
 * `ReflectionNotice` INSTEAD of the permission form (ToolCallCard.tsx:5419). The
 * precedence itself lives in the pure `decidePermissionSlot`; this module only
 * turns a decision into the matching node.
 *
 * This bridge is an integration-layer module (it lives in vlist/ so the isolation
 * guard permits it to import outer app components; it is only ever used by
 * PretextExactMessageList). It maps each pending-permission row's spec.key to the
 * ready-to-mount React node. The required contexts (PermEnterHintCtx,
 * useNarratorPermissionsCapability) are already provided by NarratorPanel above
 * the vlist, so the mounted component behaves exactly like the chunked path.
 */

import { asyncQuestionDetailKey } from "@frontend/hooks/useAsyncQuestions";
import { useAttentionAuth } from "@frontend/hooks/useHumanAttention";
import { api } from "@frontend/lib/api";
import type { AsyncQuestion } from "@frontend/types/narrator";
import { Button, Group, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type {
	AsyncQuestionSlot,
	PendingPermission,
	PermissionCallbacks,
} from "../narrator-panel-types";
import { InlinePermission } from "../permission/InlinePermission";
import { TranscriptPermissionTypography } from "../permission/permission-textarea-typography";
import { AskUserQuestionBanner, coerceQuestions } from "../question/AskUserQuestionBanner";
import {
	AsyncQuestionDetail,
	AsyncQuestionSummary,
	inlineAnswers,
	inlineQuestionStateKey,
} from "../question/AsyncQuestionDetail";
import { AnswerPreview, ProjectedQuestion } from "../question/ProjectedQuestion";
import { matchesQuestion } from "../question/question-receipt";
import { QuestionLayoutContext } from "../question/transcript-question-layout";
import { questionRowId } from "../useNarratorAsyncQuestionSlots";
import { QUESTION_CONTEXT_LINES } from "./measure/measure-permission";
import { QuestionEventAction } from "./QuestionEventAction";
import {
	decidePermissionSlot,
	findPendingForKey,
	isPermissionHostRow,
	ownsQuestionSlot,
	permissionHostData,
	resolveAsyncQuestionHosts,
	toolUseIdFromSpecKey,
} from "./vlist-permission-match";
import type { VListItem } from "./vlist-pipeline";
import { answersFromMessage, type QuestionReceiptMessage } from "./vlist-question-receipts";
import type { VListReflectionSource } from "./vlist-reflection-index";
import type { VListToolMeta } from "./vlist-tool-meta";

export { findPendingForKey, toolUseIdFromSpecKey } from "./vlist-permission-match";

/** The existing loaded window, not a second copy of private answers in layout state. */
export const QuestionMessagesContext = createContext<
	ReadonlyMap<string, QuestionReceiptMessage> | undefined
>(undefined);
// Only routing fields and the confirmed outcome. Never cache a prompt, answer or grant here.
export type ConfirmedQuestion = Pick<AsyncQuestion, "id" | "narratorId" | "toolCallId"> & {
	visibleToolCallId?: string;
	toolUseId?: string;
	status: Exclude<AsyncQuestion["status"], "open">;
};
interface UsePermissionSlotsArgs {
	renderItems: readonly VListItem[];
	tools?: ReadonlyMap<string, VListToolMeta>;
	permCb?: PermissionCallbacks;
	/** `toolUseId → reflection source`, derived from the loaded message tree. */
	reflections?: ReadonlyMap<string, VListReflectionSource>;
	/**
	 * Asynchronous questions, identified by the exact ledger row that asked them.
	 *
	 * A second, lower-precedence source for the same slot. Ranking it below a pending
	 * permission is not a style choice: a permission means the session is stopped right
	 * now, while an async question means it is not, and only one form fits in a row. The
	 * asked-without-blocking case must never take the slot from the blocked one.
	 */
	asyncQuestions?: ReadonlyMap<string, AsyncQuestionSlot>;
	questionFailures?: ReadonlyMap<string, () => void>;
	confirmedQuestion?: (toolCallId: string) => ConfirmedQuestion | undefined;
}

/** Derive the batch from the actual mounted window, never the entire semantic document. */
export function mountedQuestionHosts(
	items: readonly VListItem[],
	tools: ReadonlyMap<string, VListToolMeta>,
	window: { start: number; end: number },
) {
	const toolCallIds: string[] = [];
	const awaitedIds: string[] = [];
	for (let i = window.start; i < window.end; i++) {
		const item = items[i];
		if (!item || item.spec.kind !== "tool-call" || !questionHostOpen(item)) continue;
		const host = permissionHostData(item.spec.data);
		const pk = host.toolDetailRef?.toolCallId;
		if (
			!pk ||
			!host.toolUseId ||
			host.payloadCleared ||
			!(item.measured as { questionFrameHeight?: number }).questionFrameHeight
		)
			continue;
		if (host.toolName === "AskUserQuestion") toolCallIds.push(pk);
		if (host.toolName !== "Await") continue;
		const meta = tools.get(host.toolUseId);
		if (meta?.awaitQuestionId && ownsQuestionSlot(host, meta))
			awaitedIds.push(meta.awaitQuestionId);
	}
	return { toolCallIds, awaitedIds };
}

/**
 * Build a `spec.key → live permission node` map for the pending-permission tool /
 * subagent cards currently in the document. Empty when nothing is pending — in
 * which case every row renders with its normal zero-DOM body.
 *
 * REFLECTIONS ARE NOT HERE ANY MORE. They used to be bridged like a permission
 * form (mount the real `ReflectionNotice`, measure the row after paint), which
 * made every reflection row dynamic: its height settled one frame after mounting
 * and pushed everything below it while the reader was merely scrolling. The gate's
 * state already ships with the message tree, so the notice is now MEASURED and
 * rendered on the pure path (measure-reflection-notice + RenderReflectionNotice)
 * and its height is final on first paint.
 *
 * `reflections` is still accepted because it decides PRECEDENCE: a row showing a
 * reflection notice must NOT also mount a permission form, exactly as the chunked
 * card resolves it (ToolCallCard.tsx:5419).
 */
/**
 * Live permission form nodes for DRILLED-IN cards inside activity traces, as
 * `traceKey → (rowKey → node)`.
 *
 * At L1/L2 a call blocked on a request is no longer split out as its own `tool-call`
 * row: it stays a row of its activity trace, drilled open onto its card by the adapter
 * (`pinnedOpen`). `usePermissionSlots` only walks top-level host rows, so this is the
 * other half — the same `buildPermissionNode`, keyed by the nested row instead.
 *
 * Only system-drilled rows get a form. A reader who drills a row open by hand while a
 * request is live sees the same card; giving it the form too is harmless, but the
 * pinned rows are exactly the ones whose measure reserved it, so the two stay in step.
 */
export function useTracePermissionSlots({
	renderItems,
	permCb,
}: Pick<UsePermissionSlotsArgs, "renderItems" | "permCb">): ReadonlyMap<
	string,
	ReadonlyMap<string, ReactNode>
> {
	const pendingPermissions = permCb?.pendingPermissions;
	const onPermissionDecision = permCb?.onPermissionDecision;
	const onQuestionSubmit = permCb?.onQuestionSubmit;
	const onQuestionReflect = permCb?.onQuestionReflect;
	const onQuestionDeny = permCb?.onQuestionDeny;
	const onQuestionDefer = permCb?.onQuestionDefer;
	const onPlanReflect = permCb?.onPlanReflect;
	return useMemo(() => {
		const byTrace = new Map<string, Map<string, ReactNode>>();
		if (!pendingPermissions || pendingPermissions.length === 0) return byTrace;
		for (const item of renderItems) {
			if (item?.spec.kind !== "activity-trace") continue;
			const rows = (item.measured as { rows?: readonly { key: string; pinnedOpen?: boolean }[] })
				.rows;
			if (!rows) continue;
			const source = item.spec.data as {
				items?: readonly { key: string; card?: unknown; identity?: unknown }[];
			};
			const byKey = new Map(
				source?.items?.map((row) => [row.key, permissionHostData(row.card ?? row.identity)]),
			);
			for (const row of rows) {
				if (row.pinnedOpen !== true) continue;
				const pending = findPendingForKey(row.key, pendingPermissions, byKey.get(row.key));
				if (!pending) continue;
				let slots = byTrace.get(item.spec.key);
				if (!slots) {
					slots = new Map();
					byTrace.set(item.spec.key, slots);
				}
				slots.set(
					row.key,
					buildPermissionNode(pending, {
						onPermissionDecision,
						onQuestionSubmit,
						onQuestionReflect,
						onQuestionDeny,
						onQuestionDefer,
						onPlanReflect,
					}),
				);
			}
		}
		return byTrace;
	}, [
		renderItems,
		pendingPermissions,
		onPermissionDecision,
		onQuestionSubmit,
		onQuestionReflect,
		onQuestionDeny,
		onQuestionDefer,
		onPlanReflect,
	]);
}

function questionHostOpen(item: VListItem): boolean {
	return (item.measured as { effectiveOpened?: boolean })?.effectiveOpened === true;
}

export function usePermissionSlots({
	renderItems,
	permCb,
	reflections,
	asyncQuestions,
	questionFailures,
	confirmedQuestion,
	tools,
}: UsePermissionSlotsArgs): Map<string, ReactNode> {
	const pendingPermissions = permCb?.pendingPermissions;
	const onPermissionDecision = permCb?.onPermissionDecision;
	const onQuestionSubmit = permCb?.onQuestionSubmit;
	const onQuestionReflect = permCb?.onQuestionReflect;
	const onQuestionDeny = permCb?.onQuestionDeny;
	const onQuestionDefer = permCb?.onQuestionDefer;
	const onPlanReflect = permCb?.onPlanReflect;
	const asyncQuestionsReadOnly = permCb?.asyncQuestionsReadOnly;

	return useMemo(() => {
		const map = new Map<string, ReactNode>();
		const questionNode = (slot: AsyncQuestionSlot) =>
			buildAsyncQuestionNode(asyncQuestionsReadOnly ? { ...slot, readOnly: true } : slot);
		const hasPending = !!pendingPermissions && pendingPermissions.length > 0;
		const hasAsync = !!asyncQuestions && asyncQuestions.size > 0;
		// Nothing waiting on either channel → every row renders with its normal
		// zero-DOM body. A row carrying only a reflection needs no slot at all now
		// that the notice is measured.
		if (!hasPending && !hasAsync && !questionFailures?.size && !confirmedQuestion) return map;
		const hostToolIds = new Set<string>();
		for (const item of renderItems) {
			if (!item || !isPermissionHostRow(item.spec.kind)) continue;
			const host = permissionHostData(item.spec.data);
			const id = host.toolUseId ?? toolUseIdFromSpecKey(item.spec.key);
			const meta = id ? tools?.get(id) : undefined;
			// Do not take the form away from Ask unless this exact Await can display it.
			if (
				host.toolName !== "Await" ||
				!host.toolDetailRef?.toolCallId ||
				host.payloadCleared ||
				!id ||
				!meta?.awaitQuestionId ||
				!ownsQuestionSlot(host, meta) ||
				!questionHostOpen(item)
			)
				continue;
			const decision = decidePermissionSlot(
				item.spec.kind,
				item.spec.key,
				pendingPermissions,
				reflections,
				host,
			);
			if (decision.kind === "none") hostToolIds.add(id);
		}
		const questionHosts = resolveAsyncQuestionHosts(asyncQuestions, tools, hostToolIds);
		for (const item of renderItems) {
			if (!item) continue;
			const decision = decidePermissionSlot(
				item.spec.kind,
				item.spec.key,
				pendingPermissions,
				reflections,
				permissionHostData(item.spec.data),
			);
			// A "reflection" decision means the measured notice owns this row's
			// permission area; mounting a form would double it up.
			if (decision.kind === "reflection") continue;
			if (decision.kind === "permission" && decision.pending) {
				map.set(
					item.spec.key,
					buildPermissionNode(decision.pending, {
						onPermissionDecision,
						onQuestionSubmit,
						onQuestionReflect,
						onQuestionDeny,
						onQuestionDefer,
						onPlanReflect,
					}),
				);
				continue;
			}
			if (item.spec.kind !== "tool-call" || !questionHostOpen(item)) continue;
			const host = permissionHostData(item.spec.data);
			const pk = host.toolDetailRef?.toolCallId;
			const id = host.toolUseId;
			if (!pk || !id || host.payloadCleared) continue;
			if (host.toolName === "Await" && hostToolIds.has(id)) {
				const meta = tools?.get(id);
				const slot = questionHosts?.get(id);
				if (slot && slot.question.id === meta?.awaitQuestionId && ownsQuestionSlot(host, meta))
					map.set(item.spec.key, questionNode(slot));
				continue;
			}
			if (host.toolName !== "AskUserQuestion") continue;
			// A just-acknowledged question can be recycled before the inline batch refreshes.
			// Never paint a stale editor (or the whole replay) inside its compact receipt.
			const slot = questionHosts?.get(pk);
			const matched =
				slot && questionRowId(slot.question) === pk && slot.question.toolUseId === id
					? slot
					: undefined;
			const confirmed = confirmedQuestion?.(pk);
			if (
				confirmed &&
				(confirmed.visibleToolCallId ?? confirmed.toolCallId) === pk &&
				(!confirmed.toolUseId || confirmed.toolUseId === id)
			) {
				map.set(
					item.spec.key,
					<QuestionReceipt
						key={confirmed.id}
						question={{
							...confirmed,
							toolUseId: id,
							answerMessageId:
								matched?.question.id === confirmed.id &&
								matched.question.toolCallId === confirmed.toolCallId &&
								matched.question.status === confirmed.status
									? matched.question.answerMessageId
									: undefined,
						}}
						compact
					/>,
				);
				continue;
			}
			const retry = questionFailures?.get(pk);
			if (item.spec.opts?.questionReceipt) {
				// A historical receipt is a single row. Never insert an entire form into
				// that row while the live summary is being checked or has become stale.
				if (matched && matched.question.status !== "open")
					map.set(
						item.spec.key,
						<QuestionReceipt key={matched.question.id} question={matched.question} compact />,
					);
				else if (matched)
					map.set(
						item.spec.key,
						<AsyncQuestionSummary
							question={matched.question}
							readOnly={asyncQuestionsReadOnly || matched.readOnly}
							compact
						/>,
					);
				else if (retry) map.set(item.spec.key, <QuestionLookupFailure retry={retry} compact />);
			} else if (retry) map.set(item.spec.key, <QuestionLookupFailure retry={retry} />);
			else if (matched) map.set(item.spec.key, questionNode(matched));
		}
		return map;
	}, [
		renderItems,
		pendingPermissions,
		reflections,
		asyncQuestions,
		asyncQuestionsReadOnly,
		questionFailures,
		confirmedQuestion,
		tools,
		onPermissionDecision,
		onQuestionSubmit,
		onQuestionReflect,
		onQuestionDeny,
		onQuestionDefer,
		onPlanReflect,
	]);
}

/** Restrict transcript typography to the inline form, not the summary's portaled modal. */
export function buildAsyncQuestionNode({
	question,
	readOnly,
	summaryOnly,
}: AsyncQuestionSlot): ReactNode {
	if (question.status !== "open") return <QuestionReceipt key={question.id} question={question} />;
	if (summaryOnly || readOnly)
		return <AsyncQuestionSummary question={question} readOnly={readOnly} />;
	return (
		<TranscriptPermissionTypography>
			<AsyncQuestionDetail
				narratorId={question.narratorId}
				questionId={question.id}
				toolCallId={question.toolCallId}
				toolUseId={question.toolUseId}
				contextLines={QUESTION_CONTEXT_LINES}
			/>
		</TranscriptPermissionTypography>
	);
}

function QuestionLookupFailure({ retry, compact }: { retry: () => void; compact?: boolean }) {
	const { t } = useTranslation("narrator");
	const layout = useContext(QuestionLayoutContext);
	if (layout?.async)
		return <ProjectedQuestion layout={layout} error={t("humanAttentionLoadError")} retry={retry} />;
	if (compact)
		return (
			<Button
				size="compact-xs"
				variant="subtle"
				title={t("humanAttentionLoadError")}
				onClick={retry}
			>
				{t("humanAttentionRetry")}
			</Button>
		);
	return (
		<Group gap="xs" role="alert">
			<Text size="xs">{t("humanAttentionLoadError")}</Text>
			<Button size="compact-xs" onClick={retry}>
				{t("humanAttentionRetry")}
			</Button>
		</Group>
	);
}

type ReceiptIdentity = Pick<
	AsyncQuestion,
	"id" | "narratorId" | "toolCallId" | "toolUseId" | "status"
> & { answerMessageId?: string | null };

/** Only mounted, answered cards without a matching message need a private read.
 * Keep the auth and invalidation prefix, but never write a preview into the editor cache. */
function useReceiptAnswers(question: ReceiptIdentity) {
	const { userId, generation } = useAttentionAuth();
	const layout = useContext(QuestionLayoutContext);
	const messages = useContext(QuestionMessagesContext);
	const { id, narratorId, toolCallId, toolUseId, answerMessageId } = question;
	const enabled =
		!!userId &&
		question.status === "answered" &&
		!!id &&
		!!narratorId &&
		!!toolCallId &&
		!!toolUseId;
	const snapshot =
		enabled && answerMessageId
			? answersFromMessage(
					messages?.get(answerMessageId),
					{ id, narratorId, status: question.status, answerMessageId },
					layout,
				)
			: undefined;
	const query = useQuery({
		queryKey: [
			...asyncQuestionDetailKey(narratorId, id, userId ?? "", generation),
			"inline-answer",
			toolCallId,
			toolUseId,
			answerMessageId,
		],
		queryFn: async ({ signal }) => {
			const detail = await readReceiptDetail(narratorId, id, signal);
			const answer = detail.question;
			if (
				detail.tooLarge ||
				!answer ||
				answer.status !== "answered" ||
				!matchesQuestion({ narratorId, requestId: id, toolCallId, toolUseId }, answer) ||
				(answerMessageId && answer.answerMessageId !== answerMessageId)
			)
				return null;
			return answer;
		},
		enabled: enabled && !snapshot,
		staleTime: (query) => (answerMessageId && query.state.data ? 30_000 : 0),
		gcTime: 30_000,
		retry: false,
	});
	if (!enabled || snapshot) return snapshot;
	if (!query.isError && query.data) return inlineAnswers(query.data, layout);
}

// Scrolling past a run of old questions must not start a request per row at once.
const MAX_RECEIPT_READS = 4;
const pendingReads = new Set<() => void>();
let activeReads = 0;
async function readReceiptDetail(narratorId: string, id: string, signal: AbortSignal) {
	const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
	timeout.throwIfAborted();
	if (activeReads >= MAX_RECEIPT_READS) {
		await new Promise<void>((resolve, reject) => {
			const start = () => {
				pendingReads.delete(start);
				timeout.removeEventListener("abort", cancel);
				resolve();
			};
			const cancel = () => {
				pendingReads.delete(start);
				reject(timeout.reason);
			};
			pendingReads.add(start);
			timeout.addEventListener("abort", cancel, { once: true });
		});
	} else activeReads++;
	try {
		timeout.throwIfAborted();
		return await api.getAsyncQuestionDetail(narratorId, id, undefined, timeout);
	} finally {
		const next = pendingReads.values().next().value;
		if (next) next();
		else activeReads--;
	}
}
function QuestionReceipt({
	question,
	compact = false,
}: {
	question: ReceiptIdentity;
	compact?: boolean;
}) {
	const { t } = useTranslation("narrator");
	const layout = useContext(QuestionLayoutContext);
	const status = t(inlineQuestionStateKey(question));
	const answers = useReceiptAnswers(question);
	const preview = !layout?.async && answers?.filter(Boolean).join(" · ");
	const action = (
		<QuestionEventAction
			shortLabel={compact || !!layout?.async || !!preview}
			viewingNarratorId={question.narratorId}
			reference={{
				narratorId: question.narratorId,
				questionId: question.id,
				toolCallId: question.toolCallId,
				toolUseId: question.toolUseId,
			}}
		/>
	);
	if (layout?.async)
		return (
			<div data-question-receipt={question.status}>
				<ProjectedQuestion layout={layout} status={status} answers={answers} action={action} />
			</div>
		);
	return (
		<Group data-question-receipt={question.status} gap="xs" wrap="nowrap" h="100%">
			<Text
				c="dimmed"
				size="xs"
				truncate
				title={status}
				style={{ fontSize: 12, lineHeight: "18px", letterSpacing: 0, flexShrink: 0 }}
			>
				{status}
			</Text>
			{preview && <AnswerPreview answer={preview} />}
			{action}
		</Group>
	);
}

interface PermissionNodeHandlers {
	onPermissionDecision?: PermissionCallbacks["onPermissionDecision"];
	onQuestionSubmit?: PermissionCallbacks["onQuestionSubmit"];
	onQuestionReflect?: PermissionCallbacks["onQuestionReflect"];
	onQuestionDeny?: PermissionCallbacks["onQuestionDeny"];
	onQuestionDefer?: PermissionCallbacks["onQuestionDefer"];
	onPlanReflect?: PermissionCallbacks["onPlanReflect"];
}

/**
 * Build the ready-to-mount permission node for a pending permission. AskUserQuestion
 * uses the full question banner; every other tool uses InlinePermission (which
 * itself internally renders the AskUserQuestion banner only when appropriate, but
 * we short-circuit here for parity with the chunked path's card body).
 *
 * Every form is marked as the transcript's, so its textareas paint the rows the height
 * model reserved for them (permission-textarea-typography.tsx, D49). The node is keyed by the
 * request, which is how a card that opens the form in a dialog knows which one it holds.
 */
export function buildPermissionNode(
	permission: PendingPermission,
	handlers: PermissionNodeHandlers,
): ReactNode {
	return (
		<TranscriptPermissionTypography key={permission.id}>
			{permissionNode(permission, handlers)}
		</TranscriptPermissionTypography>
	);
}

function permissionNode(
	permission: PendingPermission,
	handlers: PermissionNodeHandlers,
): ReactNode {
	if (permission.toolName === "AskUserQuestion") {
		const questions = coerceQuestions(permission.inputJson?.questions);
		if (questions.length > 0) {
			return (
				<AskUserQuestionBanner
					requestId={permission.id}
					narratorId={permission.ownerNarratorId ?? permission.subagentNarratorId ?? undefined}
					draftId={permission.id}
					questions={questions}
					reflectionDeadline={permission.reflectionDeadline}
					onSubmit={handlers.onQuestionSubmit}
					onReflect={handlers.onQuestionReflect}
					onDeny={handlers.onQuestionDeny}
					onDefer={handlers.onQuestionDefer}
				/>
			);
		}
	}
	return (
		<InlinePermission
			permission={permission}
			onDecision={handlers.onPermissionDecision}
			onQuestionSubmit={handlers.onQuestionSubmit}
			onQuestionReflect={handlers.onQuestionReflect}
			onQuestionDeny={handlers.onQuestionDeny}
			onQuestionDefer={handlers.onQuestionDefer}
			onPlanReflect={handlers.onPlanReflect}
		/>
	);
}
