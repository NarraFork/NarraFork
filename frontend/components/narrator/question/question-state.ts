import { cachedWorkspaceScope, useCachedWorkspaceScope } from "@frontend/hooks/useWorkspaceContext";
import {
	ApiError,
	type AuthSnapshot,
	decisionLoginScope,
	getAuthSnapshot,
	subscribeAuth,
} from "@frontend/lib/api/client";
import { readSession, removeSession, writeSession } from "@frontend/lib/session-store";
import type { HumanAttentionItem } from "@shared/human-attention";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import {
	acknowledgedQuestion,
	checkQuestionResult,
	type QuestionAttempt,
	type QuestionResponse,
	type QuestionResult,
	type QuestionTarget,
} from "./question-receipt";

/** Pre-shared-store key: only migrate a draft marked with this account, never anonymous text. */
export function askDraftKey(id: string, userId = getAuthSnapshot().userId) {
	return userId ? JSON.stringify([userId, id]) : id;
}

type Fields = Record<string, string>;
export interface QuestionDraft {
	selections: Fields;
	customInputs: Fields;
	notes: Fields;
	checked: Record<string, string[]>;
	currentId?: string;
}
const emptyDraft = (): QuestionDraft => ({
	selections: Object.create(null),
	customInputs: Object.create(null),
	notes: Object.create(null),
	checked: Object.create(null),
});

export function hasDraftContent(draft: QuestionDraft) {
	return [draft.selections, draft.customInputs, draft.notes].some((fields) =>
		Object.values(fields).some(Boolean),
	);
}

// Preserve the old bounds: oversize drafts can still be shared in memory during this page visit.
const MAX_FIELD = 24_000;
const MAX_DRAFT = 32_000;
function decodeDraft(raw: string): QuestionDraft | null {
	if (raw.length > MAX_DRAFT) return null;
	try {
		const data = JSON.parse(raw);
		const draft = emptyDraft();
		for (const field of ["selections", "customInputs", "notes"] as const) {
			for (const [key, value] of Object.entries(data[field] ?? {})) {
				if (typeof value === "string" && value.length <= MAX_FIELD) draft[field][key] = value;
			}
		}
		for (const [key, value] of Object.entries(data.checked ?? {})) {
			if (Array.isArray(value) && value.every((v) => typeof v === "string"))
				draft.checked[key] = value;
		}
		if (typeof data.currentId === "string") draft.currentId = data.currentId;
		return draft;
	} catch {
		return null;
	}
}

function identity(auth: AuthSnapshot, target: QuestionTarget, workspace: string) {
	const scope = [
		auth.userId,
		decisionLoginScope(auth),
		target.narratorId,
		workspace,
		target.toolCallId,
		target.assignmentVersion,
	];
	return {
		key: JSON.stringify([...scope, target.source, target.requestId, !!target.supplement]),
		// Only a confirmed defer can move a draft between the two endpoint identities.
		deferredKey: JSON.stringify([...scope, "deferred"]),
		legacyKey: askDraftKey(
			target.supplement ? `supplement:${target.requestId}` : target.toolCallId,
			auth.userId,
		),
		requestKey: askDraftKey(target.requestId, auth.userId),
	};
}

interface QuestionSnapshot {
	draft: QuestionDraft;
	busy?: QuestionAttempt["kind"];
	result?: QuestionResult;
	kind?: QuestionAttempt["kind"];
	/** Keep an exact snapshot only while the result still needs checking. */
	attempt?: QuestionAttempt;
	error?: string;
	disarmed?: number;
}
export interface QuestionEvents {
	onEdit?: () => void;
	onBusyChange?: (busy: boolean) => void;
	onSettled?: (result: QuestionResult, attempt: QuestionAttempt, initiatedHere: boolean) => void;
}

// The transcript may be offscreen when a bar or dock submission succeeds.
// Notify the mounted document, never derive a user action from an inbox refresh.
type DecisionListener = (
	target: QuestionTarget,
	status: "answered" | "dismissed" | "withdrawn",
) => void;
const decisionListeners = new WeakMap<QueryClient, Set<DecisionListener>>();
export function subscribeQuestionDecisions(client: QueryClient, listener: DecisionListener) {
	const listeners = decisionListeners.get(client) ?? new Set<DecisionListener>();
	decisionListeners.set(client, listeners);
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
// Keep locks alive across row recycling, but never grow with every visited question. New edits
// persist under the complete identity. Untouched legacy values are claimed once until edited.
const sessions = new Map<string, QuestionSession>();
const legacyOwners = new WeakMap<QueryClient, Map<string, string>>();
function trimIdle() {
	if (sessions.size <= 24) return;
	for (const [key, entry] of sessions) {
		if (entry.idle) sessions.delete(key);
		if (sessions.size <= 24) break;
	}
}

export function hasQuestionDraft(item: HumanAttentionItem, client?: QueryClient): boolean {
	const auth = getAuthSnapshot();
	if (!auth.userId || item.toolName !== "AskUserQuestion" || item.source === "outline")
		return false;
	const workspace = cachedWorkspaceScope(client, item.narratorId);
	if (workspace === null) return false;
	const ids = identity(auth, { ...item, source: item.source }, workspace);
	const session = sessions.get(ids.key);
	if (session) return hasDraftContent(session.snapshot().draft);
	if (readSession("ask-draft", ids.key) || readSession("ask-draft", ids.deferredKey)) return true;
	return [ids.legacyKey, ids.requestKey].some((key) => {
		const owner = client && legacyOwners.get(client)?.get(key);
		return (!owner || owner === ids.key) && !!readSession("ask-draft", key);
	});
}

class QuestionSession {
	private readonly listeners = new Set<() => void>();
	private readonly participants = new Set<QuestionEvents>();
	observe(events: QuestionEvents) {
		this.participants.add(events);
		return () => {
			this.participants.delete(events);
		};
	}
	private readonly ids;
	private readonly claimed: Map<string, string>;
	private state: QuestionSnapshot;
	constructor(
		private readonly client: QueryClient,
		private readonly auth: AuthSnapshot,
		readonly target: QuestionTarget,
		private readonly workspace: string,
	) {
		const ids = identity(auth, target, workspace);
		this.ids = ids;
		this.claimed = legacyOwners.get(client) ?? new Map();
		legacyOwners.set(client, this.claimed);
		const saved =
			readSession("ask-draft", ids.key) ??
			(target.deferred && !target.supplement ? readSession("ask-draft", ids.deferredKey) : null);
		this.state = { draft: (saved && decodeDraft(saved)) || this.legacyDraft() || emptyDraft() };
	}
	private legacyDraft() {
		if (!this.auth.userId) return null;
		const { legacyKey, requestKey, key } = this.ids;
		for (const old of this.target.supplement ? [legacyKey] : [legacyKey, requestKey]) {
			const owner = this.claimed.get(old);
			if (owner && owner !== key) continue;
			const raw = readSession("ask-draft", old);
			if (!raw) continue;
			const draft = this.target.supplement
				? { ...emptyDraft(), customInputs: { text: raw.slice(0, MAX_FIELD) } }
				: decodeDraft(raw);
			if (!draft) continue;
			this.claimed.set(legacyKey, key);
			if (old !== legacyKey) {
				writeSession("ask-draft", legacyKey, raw);
				removeSession("ask-draft", old);
			}
			return draft;
		}
		return null;
	}
	private removeLegacy() {
		const { legacyKey, key } = this.ids;
		if (this.claimed.get(legacyKey) !== key) return;
		this.claimed.delete(legacyKey);
		removeSession("ask-draft", legacyKey);
	}
	get idle() {
		return !this.listeners.size && !this.state.busy && this.state.result !== "unknown";
	}
	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
			trimIdle();
		};
	};
	snapshot = () => this.state;
	private publish(next: QuestionSnapshot) {
		this.state = next;
		for (const listener of this.listeners) listener();
	}
	private current() {
		return (
			getAuthSnapshot() === this.auth &&
			cachedWorkspaceScope(this.client, this.target.narratorId) === this.workspace &&
			sessions.get(this.ids.key) === this
		);
	}
	get editable() {
		return (
			this.current() && !this.state.busy && (!this.state.result || this.state.result === "failed")
		);
	}
	disarm(deadline: number) {
		if (!this.editable || this.state.disarmed === deadline) return false;
		this.publish({ ...this.state, disarmed: deadline });
		return true;
	}
	edit(draft: QuestionDraft) {
		if (!this.editable) return;
		for (const observer of [...this.participants]) observer.onEdit?.();
		this.publish({ draft, disarmed: this.state.disarmed });
		this.removeLegacy();
		const bounded = [draft.selections, draft.customInputs, draft.notes].every((fields) =>
			Object.values(fields).every((value) => value.length <= MAX_FIELD),
		);
		const serialized =
			bounded && (draft.currentId || hasDraftContent(draft)) ? JSON.stringify(draft) : null;
		if (serialized && serialized.length <= MAX_DRAFT) {
			writeSession("ask-draft", this.ids.key, serialized);
		} else removeSession("ask-draft", this.ids.key);
		if (this.target.deferred) removeSession("ask-draft", this.ids.deferredKey);
	}
	private transferDeferredDraft() {
		// The WS opening event can mount the deferred record before its POST returns. Never
		// overwrite text already entered into that record, including an intentional clear.
		const { deferredKey, key, legacyKey } = this.ids;
		const receiver = [...sessions.values()].find(
			(entry) =>
				entry.ids.deferredKey === deferredKey &&
				entry.target.source === "question" &&
				entry.target.deferred &&
				!entry.target.supplement,
		);
		if (receiver) {
			if (
				receiver.editable &&
				!receiver.state.draft.currentId &&
				!hasDraftContent(receiver.state.draft)
			) {
				receiver.edit(this.state.draft);
			}
			this.removeLegacy();
			return;
		}
		const saved = readSession("ask-draft", key);
		if (saved) writeSession("ask-draft", deferredKey, saved);
		if (this.claimed.get(legacyKey) === key) this.claimed.delete(legacyKey);
	}
	private finish(attempt: QuestionAttempt, result: QuestionResult, error?: string) {
		let draft = this.state.draft;
		if (result === "success") {
			if (attempt.kind === "defer") {
				this.transferDeferredDraft();
			} else {
				this.removeLegacy();
				if (this.target.deferred) removeSession("ask-draft", this.ids.deferredKey);
			}
			removeSession("ask-draft", this.ids.key);
			draft = emptyDraft();
		}
		if (result === "revoked") draft = emptyDraft();
		if (result === "success" && attempt.kind === "supplement") this.publish({ draft });
		else
			this.publish({
				draft,
				result,
				kind: attempt.kind,
				attempt: result === "unknown" ? attempt : undefined,
				error,
				disarmed: this.state.disarmed,
			});
	}
	/** The synchronous publish is the lock. A manual check has no access to the POST closure. */
	async run(
		attempt: QuestionAttempt,
		send: (() => Promise<QuestionResponse>) | null,
		events: QuestionEvents,
	) {
		if (
			send
				? !this.editable
				: !this.current() ||
					this.state.busy ||
					this.state.result !== "unknown" ||
					attempt !== this.state.attempt
		)
			return;
		// Capture observers for this exact request; never advance a card mounted during the POST.
		const recipients = new Set([...this.participants, events]);
		this.publish({ draft: this.state.draft, busy: attempt.kind, disarmed: this.state.disarmed });
		for (const recipient of recipients) recipient.onBusyChange?.(true);
		let result: QuestionResult = "unknown";
		let message: string | undefined;
		try {
			if (send) {
				try {
					result = acknowledgedQuestion(this.target, await send());
				} catch (error) {
					if (
						error instanceof ApiError &&
						error.status >= 400 &&
						error.status < 500 &&
						![404, 408, 409].includes(error.status)
					)
						result = "failed";
					if (
						this.target.supplement &&
						error instanceof Error &&
						!(error instanceof ApiError) &&
						error.name !== "TimeoutError"
					)
						message = error.message;
				}
			}
			if (!this.current()) return;
			if (result === "unknown" && this.auth.userId) {
				result = await checkQuestionResult(this.target, attempt, this.auth.userId);
			}
			if (!this.current()) return;
			this.finish(attempt, result, message);
			if (
				result === "success" &&
				this.target.source === "question" &&
				(attempt.kind === "answer" || attempt.kind === "dismiss" || attempt.kind === "ignore")
			) {
				const status =
					attempt.kind === "answer"
						? "answered"
						: attempt.kind === "dismiss"
							? "dismissed"
							: "withdrawn";
				for (const listener of decisionListeners.get(this.client) ?? [])
					listener(this.target, status);
			}
			for (const recipient of recipients)
				recipient.onSettled?.(result, attempt, recipient === events);
		} finally {
			if (!this.current() && sessions.get(this.ids.key) === this) sessions.delete(this.ids.key);
			for (const recipient of recipients) recipient.onBusyChange?.(false);
			trimIdle();
		}
	}
}

const empty: QuestionSnapshot = { draft: emptyDraft() };
const noopSubscribe = () => () => {};
const emptySnapshot = () => empty;

/** Observe only cached workspace identity; rendering a question must not fetch a workspace. */
export function useQuestionState(target: QuestionTarget | null) {
	const client = useQueryClient();
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	const owner = target?.narratorId ?? "";
	const workspace = useCachedWorkspaceScope(owner);
	let session: QuestionSession | undefined;
	if (target && workspace !== null && (!owner || auth.userId)) {
		const { key } = identity(auth, target, workspace);
		session = sessions.get(key);
		if (!session) {
			session = new QuestionSession(client, auth, target, workspace);
			trimIdle();
			sessions.set(key, session);
		}
	}
	const state = useSyncExternalStore(
		session?.subscribe ?? noopSubscribe,
		session?.snapshot ?? emptySnapshot,
		session?.snapshot ?? emptySnapshot,
	);
	return { session, state };
}
