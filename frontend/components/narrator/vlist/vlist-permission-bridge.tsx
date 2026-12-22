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

import { type ReactNode, useMemo } from "react";
import type {
	AsyncQuestionSlot,
	PendingPermission,
	PermissionCallbacks,
} from "../narrator-panel-types";
import { InlinePermission } from "../permission/InlinePermission";
import { TranscriptPermissionTypography } from "../permission/permission-textarea-typography";
import { AskUserQuestionBanner, coerceQuestions } from "../question/AskUserQuestionBanner";
import { AsyncQuestionDetail, AsyncQuestionSummary } from "../question/AsyncQuestionDetail";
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
import type { VListReflectionSource } from "./vlist-reflection-index";
import type { VListToolMeta } from "./vlist-tool-meta";

export { findPendingForKey, toolUseIdFromSpecKey } from "./vlist-permission-match";

interface UsePermissionSlotsArgs {
	renderItems: readonly VListItem[];
	tools?: ReadonlyMap<string, VListToolMeta>;
	permCb?: PermissionCallbacks;
	/** `toolUseId → reflection source`, derived from the loaded message tree. */
	reflections?: ReadonlyMap<string, VListReflectionSource>;
	/**
	 * Open ASYNCHRONOUS questions, keyed by the tool_use id that asked them.
	 *
	 * A second, lower-precedence source for the same slot. Ranking it below a pending
	 * permission is not a style choice: a permission means the session is stopped right
	 * now, while an async question means it is not, and only one form fits in a row. The
	 * asked-without-blocking case must never take the slot from the blocked one.
	 */
	asyncQuestions?: ReadonlyMap<string, AsyncQuestionSlot>;
}

export type { AsyncQuestionSlot } from "../narrator-panel-types";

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
	tools,
}: UsePermissionSlotsArgs): Map<string, ReactNode> {
	const pendingPermissions = permCb?.pendingPermissions;
	const onPermissionDecision = permCb?.onPermissionDecision;
	const onQuestionSubmit = permCb?.onQuestionSubmit;
	const onQuestionReflect = permCb?.onQuestionReflect;
	const onQuestionDeny = permCb?.onQuestionDeny;
	const onQuestionDefer = permCb?.onQuestionDefer;
	const onPlanReflect = permCb?.onPlanReflect;

	return useMemo(() => {
		const map = new Map<string, ReactNode>();
		const hasPending = !!pendingPermissions && pendingPermissions.length > 0;
		const hasAsync = !!asyncQuestions && asyncQuestions.size > 0;
		// Nothing waiting on either channel → every row renders with its normal
		// zero-DOM body. A row carrying only a reflection needs no slot at all now
		// that the notice is measured.
		if (!hasPending && !hasAsync) return map;
		const hostToolIds = new Set<string>();
		for (const item of renderItems) {
			if (!item || !isPermissionHostRow(item.spec.kind)) continue;
			const host = permissionHostData(item.spec.data);
			const id = host.toolUseId ?? toolUseIdFromSpecKey(item.spec.key);
			const meta = id ? tools?.get(id) : undefined;
			// Do not take the form away from Ask unless this exact Await can display it.
			if (!id || !meta?.awaitQuestionId || !ownsQuestionSlot(host, meta) || !questionHostOpen(item))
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
			// No permission claimed this row: an open async question may. The host-kind
			// check is re-applied because `decidePermissionSlot` returns a bare "none" for
			// a non-hosting row, without the toolUseId that would gate it here.
			if (!isPermissionHostRow(item.spec.kind)) continue;
			const toolUseId =
				permissionHostData(item.spec.data).toolUseId ?? toolUseIdFromSpecKey(item.spec.key);
			if (!toolUseId) continue;
			const asyncSlot = questionHosts?.get(toolUseId);
			const expectedPk =
				asyncSlot?.question?.toolUseId === toolUseId ? asyncSlot.question.toolCallId : undefined;
			if (!ownsQuestionSlot(item.spec.data, tools?.get(toolUseId), expectedPk)) continue;
			// A late inbox page must respect an explicit fold, not mount an invisible
			// form (with its own requests and keyboard handlers) under a header-only row.
			if (asyncSlot && questionHostOpen(item)) {
				map.set(item.spec.key, buildAsyncQuestionNode(asyncSlot));
			}
		}
		return map;
	}, [
		renderItems,
		pendingPermissions,
		reflections,
		asyncQuestions,
		tools,
		onPermissionDecision,
		onQuestionSubmit,
		onQuestionReflect,
		onQuestionDeny,
		onQuestionDefer,
		onPlanReflect,
	]);
}

/**
 * Mount the answer form for an open asynchronous question.
 *
 * No `onReflect` and no `reflectionDeadline`: an async question arms no automatic
 * answer timer, so offering "let the model answer" here would advertise a mechanism
 * that is not running.
 *
 * A form is marked as the transcript's (permission-textarea-typography.tsx, D49); a summary
 * is not. It paints no textarea of its own, and the one in its Details modal is not in the
 * transcript: the modal portals out of it, but context would follow, and the same form would
 * look different opened here than from the question inbox (D49 review round 1 S2).
 */
export function buildAsyncQuestionNode(slot: AsyncQuestionSlot): ReactNode {
	if (slot.question && (slot.summaryOnly || slot.question.status !== "open" || slot.readOnly))
		return <AsyncQuestionSummary question={slot.question} readOnly={slot.readOnly} />;
	const node = asyncQuestionForm(slot);
	return node === null ? null : (
		<TranscriptPermissionTypography>{node}</TranscriptPermissionTypography>
	);
}

function asyncQuestionForm(slot: AsyncQuestionSlot): ReactNode {
	if (slot.question) {
		return <AsyncQuestionDetail narratorId={slot.question.narratorId} questionId={slot.id} />;
	}
	if (slot.questions.length === 0) return null;
	const banner = (
		<AskUserQuestionBanner
			requestId={slot.id}
			draftId={slot.draftId}
			questions={slot.questions}
			readOnly={slot.readOnly || slot.summaryOnly}
			busy={slot.busy}
			denyLabel={slot.denyLabel}
			onSubmit={(id, answers) => slot.onSubmit(id, answers)}
			onDeny={(id) => slot.onDismiss(id)}
			onIgnore={slot.onIgnore ? (id) => slot.onIgnore?.(id) : undefined}
		/>
	);
	if (!slot.awaited || !slot.awaitedLabel) return banner;
	// An awaited question has stopped the session, so the card says so above the form.
	// The notice and form scroll together inside the same measured viewport.
	return (
		<div>
			<div
				style={{
					fontSize: "var(--mantine-font-size-xs)",
					color: "var(--mantine-color-yellow-6)",
					fontWeight: 500,
					marginBottom: 4,
				}}
			>
				{slot.awaitedLabel}
			</div>
			{banner}
		</div>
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
					questions={questions}
					reflectionDeadline={permission.reflectionDeadline}
					onSubmit={(reqId, answers) => handlers.onQuestionSubmit?.(reqId, answers)}
					onReflect={(reqId) => handlers.onQuestionReflect?.(reqId)}
					onDeny={(reqId) => handlers.onQuestionDeny?.(reqId)}
					{...(handlers.onQuestionDefer
						? { onDefer: (reqId: string) => handlers.onQuestionDefer?.(reqId) }
						: {})}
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
