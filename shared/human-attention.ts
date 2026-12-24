import type { CanvasRef } from "./canvas";

/** Actionable human decisions, independent of narrator execution status. */
export type HumanAttentionKind =
	| "async_question"
	| "blocking_question"
	| "permission"
	| "plan_approval"
	| "reflection"
	/** Outline (P2 PR 7): questions put to you under one block, or a change for you to confirm. */
	| "outline_decision"
	/**
	 * Outline: what agents confirmed on your behalf, to acknowledge, and your unread reports
	 * (P2 PR 11): one row.
	 */
	| "outline_digest";

/** What an outline item is about; ids only (the client reads the rest from the outline API). */
export interface HumanAttentionOutlineRef {
	what: "questions" | "pending" | "digest";
	spaceId: string | null;
	pageId: string | null;
	/** The block the questions are under; a pending change's locked task. */
	blockId: string | null;
	/** A pending change's id. */
	pendingId: string | null;
	/** Questions in the group, operations of the change, confirmations in the digest. */
	count: number;
	/**
	 * The digest row only (P2 PR 11): unread reports with something in them (at most 8), their
	 * items in all, and their ids (to open or mark read). Absent on other rows.
	 */
	reports?: number;
	reportItems?: number;
	reportIds?: string[];
	/**
	 * The asking or proposing session is one the person may not read: the row names neither its
	 * id nor its title, and the client shows a placeholder.
	 */
	sessionHidden: boolean;
}

/** List rows never carry full tool inputs, plans, or question forms. */
export interface HumanAttentionItem {
	/** Source-prefixed identity, so a question and a permission cannot collide. */
	id: string;
	kind: HumanAttentionKind;
	source: "question" | "permission" | "outline";
	/** Actual answer/decision endpoint identity; reflection IDs can be synthetic. */
	requestId: string;
	toolCallId: string;
	/** The originating call's visible message, for scrolling to the decision in context. */
	messageId?: string;
	/** Identifies a request's originating call together with toolCallId. */
	toolUseId?: string;
	/** Optional destination for answering, distinct from the calling session above. */
	canvas?: CanvasRef;
	/** Still assigned, but not actionable. Omit the canvas and its title until access returns. */
	canvasUnavailable?: boolean;
	/** Pin a decision link to this assignment, not a later request for the same canvas. */
	assignmentVersion?: number;
	toolName: string;
	/** The decision owner, never the parent's broadcast target. */
	narratorId: string;
	narratorTitle: string | null;
	/** The visible source session's readable primary project; absent for unscoped items. */
	projectId?: string | null;
	projectName?: string | null;
	/** Only subagents inherit display grouping from their parent/root. */
	parentNarratorId: string | null;
	rootNarratorId: string | null;
	createdAt: string;
	blocking: boolean;
	/** Read visibility does not imply permission to answer or approve. */
	canAct: boolean;
	summary: string;
	/** Outline items only. */
	outline?: HumanAttentionOutlineRef;
}

/** Counts are derived from loaded pages; nextCursor means the count is a lower bound. */
export interface HumanAttentionPage {
	items: HumanAttentionItem[];
	nextCursor: string | null;
	/**
	 * A slow or unavailable source (outline decisions, kit approvals) was left out, and following
	 * nextCursor does not return to it: with this on any loaded page, the list is partial until it
	 * is read again from the start. Absent when nothing was left out.
	 */
	incomplete?: boolean;
}

export const HUMAN_ATTENTION_CURSOR_MAX_CHARS = 1_024;

/** A separate keyset from the global inbox: an empty questionId starts this session only. */
export interface SessionQuestionCursor {
	v: 1;
	phase: "session_questions";
	narratorId: string;
	questionId: string;
}

const attentionId = /^[A-Za-z0-9_-]{1,200}$/;

export function isSessionQuestionCursor(value: unknown): value is SessionQuestionCursor {
	if (!value || typeof value !== "object") return false;
	const c = value as Record<string, unknown>;
	return (
		c.v === 1 &&
		c.phase === "session_questions" &&
		Object.keys(c).length === 4 &&
		typeof c.narratorId === "string" &&
		attentionId.test(c.narratorId) &&
		typeof c.questionId === "string" &&
		(c.questionId === "" || attentionId.test(c.questionId))
	);
}

/** The continuation is opaque: even a skipped candidate can belong to a private outline. */
export interface SessionAttentionCursor {
	v: 1;
	phase: "session_attention";
	narratorId: string;
	after: string;
}

export function isSessionAttentionCursor(value: unknown): value is SessionAttentionCursor {
	if (!value || typeof value !== "object") return false;
	const c = value as Record<string, unknown>;
	return (
		c.v === 1 &&
		c.phase === "session_attention" &&
		Object.keys(c).length === 4 &&
		typeof c.narratorId === "string" &&
		attentionId.test(c.narratorId) &&
		typeof c.after === "string" &&
		/^[A-Za-z0-9_-]*$/.test(c.after)
	);
}

/** Old callers keep their questions-only partition, including on continuation. */
export function sessionQuestionCursor(narratorId: string, cursor?: string): string {
	return sessionCursor({ v: 1, phase: "session_questions", narratorId, questionId: "" }, cursor);
}

export function sessionAttentionCursor(narratorId: string, cursor?: string): string {
	return sessionCursor({ v: 1, phase: "session_attention", narratorId, after: "" }, cursor);
}

/** The route accepts only cursor and limit. Never reuse a global or another tab's cursor. */
function sessionCursor(
	start: SessionQuestionCursor | SessionAttentionCursor,
	cursor?: string,
): string {
	if (cursor === undefined) {
		if (typeof start.narratorId !== "string" || !attentionId.test(start.narratorId))
			throw new Error("Invalid human attention narrator ID");
		// All fields are ASCII, matching the server's base64url JSON encoding.
		return btoa(JSON.stringify(start)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
	}
	if (cursor.length <= HUMAN_ATTENTION_CURSOR_MAX_CHARS && /^[A-Za-z0-9_-]+$/.test(cursor)) {
		try {
			const parsed: unknown = JSON.parse(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")));
			if (
				(isSessionQuestionCursor(parsed) || isSessionAttentionCursor(parsed)) &&
				parsed.phase === start.phase &&
				parsed.narratorId === start.narratorId
			)
				return cursor;
		} catch {
			// Invalid or mismatched continuations must not restart the global inbox.
		}
	}
	throw new Error("Invalid session question cursor");
}

export const HUMAN_ATTENTION_DEFAULT_PAGE_SIZE = 50;
export const HUMAN_ATTENTION_MAX_PAGE_SIZE = 100;
export const HUMAN_ATTENTION_DETAIL_MAX_BYTES = 256 * 1024;
export const HUMAN_ATTENTION_CHANGED_WS_TYPE = "human_attention_changed";
