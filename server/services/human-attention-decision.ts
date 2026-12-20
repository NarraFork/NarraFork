import { createHash } from "node:crypto";
import { AppError } from "@server/lib/errors";
import { hotSafe } from "@server/lib/hot-safe";
import {
	HUMAN_ATTENTION_DECISION_VERBS,
	type HumanAttentionItem,
	type HumanAttentionQuickDecision,
} from "@shared/human-attention";
import { isOutlinePlanInput, outlinePlanSubmissionOf } from "@shared/outline-plan-submission";
import { z } from "zod";
import type { PendingPermission } from "./narrator-session-state";
import type { OutlineBlockMeta, OutlinePendingHead } from "./outline/store/port";

export const humanAttentionDecisionSchema = z.strictObject({
	verb: z.enum(HUMAN_ATTENTION_DECISION_VERBS),
	revision: z.string().regex(/^[0-9a-f]{64}$/),
	operationId: z.string().regex(/^[0-9a-f]{32}$/),
});

export const HUMAN_ATTENTION_QUICK_PLAN_BYTES = 64 * 1024;
export const HUMAN_ATTENTION_QUICK_PENDING_OPS = 32;

export function attentionDecisionConflict(): AppError {
	return new AppError(
		"This decision changed, is unavailable, or was already made; open the current item",
		409,
		"HUMAN_ATTENTION_DECISION_CONFLICT",
	);
}

/** Length framing avoids collisions; only small metadata or an explicitly bounded plan enters. */
export function attentionRevision(parts: readonly (string | number | null)[]): string {
	const hash = createHash("sha256").update("human-attention-decision/v1\0");
	for (const part of parts) {
		const text = part === null ? "null" : `${typeof part}:${part}`;
		hash.update(`${Buffer.byteLength(text)}:`).update(text);
	}
	return hash.digest("hex");
}

function objectLabel(id: string): string {
	return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

/** Never redact arbitrary content heuristically: notification text contains none of it. */
export function pendingQuickDecision(
	row: OutlinePendingHead,
	userId: string,
	rootVersion: number,
): HumanAttentionQuickDecision {
	return {
		verb: "confirmOutline",
		revision: attentionRevision([
			userId,
			`outline:p:${row.id}`,
			"confirmOutline",
			row.spaceId,
			row.pageId,
			row.rootBlockId,
			row.rev,
			row.updatedAt,
			row.opCount,
			rootVersion,
		]),
		summary: `大纲提案 · ${row.opCount}项操作 · #${objectLabel(`outline:p:${row.id}`)}`,
	};
}

/** Pure projection. Files and unknown legacy sources cannot promise a frozen decision. */
export function permissionQuickDecision(
	item: HumanAttentionItem,
	pending: PendingPermission,
	userId: string,
	outline?: { nextSeq: number; root: OutlineBlockMeta },
): HumanAttentionQuickDecision | undefined {
	if (
		!item.canAct ||
		!userId ||
		item.kind !== "plan_approval" ||
		item.toolName !== "ExitPlanMode" ||
		pending.toolName !== "ExitPlanMode" ||
		pending.signal.aborted ||
		pending.planModeSoftDeny ||
		pending.planReflectionRunning ||
		(pending.planReflectionAbort && !pending.planReflectionAbort.signal.aborted) ||
		pending.input._planReview != null ||
		pending.input.review != null ||
		pending.input.comments != null
	)
		return undefined;
	const plan = pending.input.plan;
	if (
		typeof plan !== "string" ||
		!plan.trim() ||
		plan.length > HUMAN_ATTENTION_QUICK_PLAN_BYTES ||
		Buffer.byteLength(plan) > HUMAN_ATTENTION_QUICK_PLAN_BYTES
	)
		return undefined;
	const submission = outlinePlanSubmissionOf(pending.input);
	const common = [userId, item.id, item.toolCallId, pending.narratorId, pending.toolUseId] as const;
	if (submission) {
		const state = outline?.root.taskJson?.plan;
		if (
			!outline ||
			outline.root.deleted ||
			outline.root.id !== submission.root.blockId ||
			outline.root.spaceId !== submission.root.spaceId ||
			outline.root.pageId !== submission.root.pageId ||
			outline.root.taskJson?.lock ||
			state?.state !== "planning" ||
			state.by !== pending.narratorId ||
			state.round + 1 !== submission.root.round ||
			!Number.isSafeInteger(submission.seq) ||
			submission.seq < 1 ||
			outline.nextSeq !== submission.seq + 1 ||
			submission.truncated ||
			submission.review
		)
			return undefined;
		const counts = Object.values(submission.counts);
		if (counts.some((n) => !Number.isSafeInteger(n) || n < 0 || n > 2_000)) return undefined;
		return {
			verb: "executeDraft",
			revision: attentionRevision([
				...common,
				"executeDraft",
				submission.root.blockId,
				submission.root.spaceId,
				submission.root.round,
				submission.seq,
				submission.baseSeq,
				...counts,
				plan,
			]),
			summary: `大纲计划 · 第${submission.root.round}版 · ${counts.reduce((a, b) => a + b, 0)}处变更 · #${objectLabel(item.id)}`,
		};
	}
	if (
		isOutlinePlanInput(pending.input) ||
		pending.planSource?.kind !== "inline" ||
		pending.planSubmittedFromFile ||
		pending.input._planFile != null ||
		pending.input.plan_file_path != null
	)
		return undefined;
	return {
		verb: "approvePlan",
		revision: attentionRevision([...common, "approvePlan", item.createdAt, plan]),
		summary: `文本计划 · ${Buffer.byteLength(plan)}字节 · #${objectLabel(item.id)}`,
	};
}

const deciding = hotSafe<Set<string>>("narrafork.humanAttentionDeciding", () => new Set());

/** No queue, replay, or remembered success: a concurrent/repeated action must re-open the item. */
export async function withAttentionDecision<T>(id: string, fn: () => Promise<T>): Promise<T> {
	if (deciding.has(id) || deciding.size >= 256) throw attentionDecisionConflict();
	deciding.add(id);
	try {
		return await fn();
	} finally {
		deciding.delete(id);
	}
}
