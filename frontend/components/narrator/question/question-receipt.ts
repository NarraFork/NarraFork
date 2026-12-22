import { api } from "@frontend/lib/api";
import { ApiError } from "@frontend/lib/api/client";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import type { AsyncQuestion } from "@frontend/types/narrator";
import type { HumanAttentionItem } from "@shared/human-attention";

export type QuestionTarget = Pick<
	HumanAttentionItem,
	"narratorId" | "requestId" | "toolCallId" | "assignmentVersion"
> & {
	source: "permission" | "question";
	/** A follow-up is conditional on the latest answer, not just on the question id. */
	supplement?: boolean;
	deferred?: boolean;
};
export type QuestionAnnotations = NonNullable<AsyncQuestion["annotations"]>;
export type QuestionAttempt =
	| { kind: "answer"; answers: Record<string, string>; annotations?: QuestionAnnotations }
	| { kind: "reflect" | "defer" | "deny" | "dismiss" | "ignore" }
	| { kind: "supplement"; text: string; answerMessageId: string | null };
/** Every submission returns its HTTP receipt; starting a request is not an acknowledgement. */
export type QuestionResponse = { ok: boolean };
export type QuestionResult = "success" | "failed" | "unknown" | "closed" | "revoked";

export function matchesQuestion(
	target: Pick<QuestionTarget, "requestId" | "narratorId"> & {
		toolCallId?: string;
		toolUseId?: string;
	},
	question: AsyncQuestion,
) {
	return (
		question.id === target.requestId &&
		question.narratorId === target.narratorId &&
		(!target.toolCallId || question.toolCallId === target.toolCallId) &&
		(!target.toolUseId || question.toolUseId === target.toolUseId)
	);
}

/** An acknowledged action for a different ledger row is never our success receipt. */
export function acknowledgedQuestion(target: QuestionTarget, response: unknown): QuestionResult {
	if (!response || typeof response !== "object" || !("ok" in response)) return "unknown";
	if (response.ok === false) return "failed";
	if (response.ok !== true) return "unknown";
	if (
		target.source === "question" &&
		"question" in response &&
		(!response.question || !matchesQuestion(target, response.question as AsyncQuestion))
	)
		return "unknown";
	return "success";
}

function sameFields<T>(
	actual: Record<string, T> | null | undefined,
	expected: Record<string, T> | undefined,
	equal: (a: T, b: T) => boolean,
) {
	const entries = Object.entries(expected ?? {});
	return (
		Object.keys(actual ?? {}).length === entries.length &&
		entries.every(
			([key, value]) => actual && Object.hasOwn(actual, key) && equal(actual[key], value),
		)
	);
}

/** Mirrors the server's ordinary question idempotency rule; status alone proves nothing. */
export function questionReceipt(
	target: QuestionTarget,
	attempt: QuestionAttempt,
	userId: string,
	detail: Awaited<ReturnType<typeof api.getAsyncQuestionDetail>>,
): QuestionResult {
	const { question, supplements } = detail;
	if (!matchesQuestion(target, question) || detail.canAct === false) return "revoked";
	if (detail.tooLarge) return "unknown";
	if (attempt.kind === "supplement") {
		if (question.status !== "answered") return "closed";
		if (question.answerMessageId === attempt.answerMessageId) return "failed";
		const latest = supplements.find((s) => s.messageId === question.answerMessageId);
		if (!latest) return "unknown";
		// Someone else's follow-up came first. The question still takes ours, against the new event.
		return latest.kind === "supplement" && latest.actor === userId && latest.text === attempt.text
			? "success"
			: "failed";
	}
	if (question.status === "open") return "failed";
	if (question.decidedBy !== userId) return "closed";
	if (attempt.kind === "dismiss" && question.status === "dismissed") return "success";
	if (attempt.kind === "ignore" && question.status === "withdrawn") return "success";
	if (
		attempt.kind === "answer" &&
		question.status === "answered" &&
		sameFields(question.answers, attempt.answers, (a, b) => a === b) &&
		sameFields(
			question.annotations,
			attempt.annotations,
			(a, b) => a.notes === b.notes && a.preview === b.preview,
		)
	)
		return "success";
	return "closed";
}

const CHECK_TIMEOUT_MS = 20_000;
const MAX_EVENT_PAGES = 20;

/** The check holds the request's lock, so it must end: no answer is an unknown result. */
async function bounded<T>(read: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			read,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("Question check timed out")), CHECK_TIMEOUT_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Network failures, malformed success bodies and conflicts all need a fresh, read-only check. */
export async function checkQuestionResult(
	target: QuestionTarget,
	attempt: QuestionAttempt,
	userId: string,
): Promise<QuestionResult> {
	try {
		if (target.source === "permission" && REMOTE_BUILD) {
			// Remote access does not serve the attention detail. The owner's list of waiting
			// requests, which it does serve, also tells whether this one is still open.
			const waiting = await bounded(api.getPendingPermissions(target.narratorId));
			if (waiting.some((p) => p.id === target.requestId && p.toolName === "AskUserQuestion"))
				return "failed";
			return attempt.kind === "reflect" ? "unknown" : "revoked";
		}
		if (target.source === "permission") {
			// A missing gate could be a deny, automatic reflection or ACL loss. It isn't a receipt.
			const { item, permission, tooLarge } = await bounded(
				api.getHumanAttentionDetail(`permission:${target.requestId}`),
			);
			if (tooLarge) return "unknown";
			return item.canAct &&
				item.narratorId === target.narratorId &&
				item.requestId === target.requestId &&
				item.toolCallId === target.toolCallId &&
				item.source === "permission" &&
				permission?.toolName === "AskUserQuestion"
				? "failed"
				: "revoked";
		}
		const { narratorId, requestId } = target;
		let detail = await bounded(api.getAsyncQuestionDetail(narratorId, requestId));
		if (attempt.kind === "supplement") {
			// Events come oldest first, a few to a page, and the one to compare is the latest.
			const isLatest = (event: { messageId: string }) =>
				event.messageId === detail.question.answerMessageId;
			for (let page = 1; page < MAX_EVENT_PAGES && !detail.supplements.some(isLatest); page++) {
				if (!detail.nextCursor) break;
				detail = await bounded(
					api.getAsyncQuestionDetail(narratorId, requestId, detail.nextCursor),
				);
			}
		}
		return questionReceipt(target, attempt, userId, detail);
	} catch (error) {
		// A reflection hides its gate while it runs. That is not yet a verdict or a lost right.
		if (attempt.kind === "reflect" && error instanceof ApiError && error.status === 404)
			return "unknown";
		return error instanceof ApiError && [401, 403, 404].includes(error.status)
			? "revoked"
			: "unknown";
	}
}
