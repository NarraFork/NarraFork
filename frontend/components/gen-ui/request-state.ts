import { type AuthSnapshot, getAuthSnapshot, onTokenChange } from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import type {
	GenUiRequestDetail,
	GenUiRequestReceipt,
	GenUiRequestSubmission,
} from "@shared/gen-ui-request";
import { HUMAN_ATTENTION_CHANGED_WS_TYPE } from "@shared/human-attention";
import { nanoid } from "nanoid";
import { useLayoutEffect, useRef, useState } from "react";
import type { GenUiFormAnswer } from "./kit-client";
import {
	confirmedStatus,
	InvalidAnswer,
	loadRequest,
	RequestChanged,
	type RequestIdentity,
	RequestUnavailable,
	submitRequest,
} from "./request-client";
import {
	forgetRequestDrafts,
	requestDraftKey,
	requestScope,
	type RequestTarget,
} from "./shared-state";

interface RequestState {
	detail?: GenUiRequestDetail;
	/** Only a terminal, authorized GET may supply the read-only outcome of a retired task. */
	verifiedOutcome?: boolean;
	busy: boolean;
	answeredElsewhere?: boolean;
	error?: "unavailable" | "loadFailed" | "invalid" | "formFailed" | "unconfirmed";
}

type Decision = GenUiRequestReceipt["status"];
export interface RequestCallbacks {
	onDecided?: (status: Decision) => void;
	onAnsweredElsewhere?: () => void;
	onUncertain?: () => void;
	onBusyChange?: (busy: boolean) => void;
	onStatusChange?: (status: GenUiRequestDetail["status"] | "unavailable") => void;
}

type Listener = (state: RequestState, saved?: Decision) => void;
const active = new Map<string, RequestSession>();
// A list row can be recycled between a lost response and a manual retry. Keep a bounded
// page-local memory of those attempts only; no form data goes to storage or a window URL.
const attempts = new Map<
	string,
	{ key: string; submissionId: string; unconfirmed?: GenUiRequestSubmission }
>();
onTokenChange(() => attempts.clear());

function forgetAttempts(key: string) {
	for (const [fingerprint, entry] of attempts) if (entry.key === key) attempts.delete(fingerprint);
}

export function submissionFor(
	key: string,
	detail: GenUiRequestDetail,
	answer: GenUiFormAnswer,
	contentVersion?: string,
): GenUiRequestSubmission {
	const { revision, assignmentVersion, toolUseId, requestId } = detail;
	const fingerprint = JSON.stringify([
		key,
		requestId,
		toolUseId,
		revision,
		assignmentVersion,
		contentVersion,
		answer,
	]);
	const submissionId = attempts.get(fingerprint)?.submissionId ?? nanoid();
	attempts.delete(fingerprint);
	attempts.set(fingerprint, { key, submissionId });
	if (attempts.size > 100) attempts.delete(attempts.keys().next().value as string);
	return { submissionId, revision, assignmentVersion, contentVersion, ...answer };
}

/** The card, an expanded preview, and the inbox share one GET and one synchronous submit lock. */
class RequestSession {
	readonly listeners = new Set<Listener>();
	state: RequestState = { busy: false };
	private pending?: AbortController;
	private queued = false;
	private attempt?: GenUiRequestSubmission;
	private binding?: Pick<GenUiRequestDetail, "toolUseId" | "assignmentVersion" | "status">;
	private dispose: () => void;

	constructor(
		private readonly key: string,
		private readonly identity: RequestIdentity,
		private readonly owner: AuthSnapshot,
	) {
		// A recycled row must GET the receipt again, not infer success from its disappearance.
		for (const entry of attempts.values()) {
			if (entry.key !== key || !entry.unconfirmed) continue;
			this.attempt = entry.unconfirmed;
			delete entry.unconfirmed;
			break;
		}
		// Returning from an embedded form also fires window.focus. That is still the
		// same foreground document; do not refetch every card on every field edit.
		let focusedChild = false;
		const blur = () => {
			focusedChild = document.hasFocus?.() ?? false;
		};
		const focus = () => {
			if (!focusedChild && !this.pending) this.reload();
			focusedChild = false;
		};
		const refresh = () => {
			focusedChild = false;
			if (document.visibilityState !== "hidden") this.reload();
		};
		window.addEventListener("blur", blur);
		window.addEventListener("focus", focus);
		document.addEventListener("visibilitychange", refresh);
		const handle = narratorWSManager.addListener(
			{
				types: [
					HUMAN_ATTENTION_CHANGED_WS_TYPE,
					"narrator_access_changed",
					"project_access_changed",
					"narrator_deleted",
					"narrators_deleted",
					"project_deleted",
					"workspace_context_changed",
					"subscribe_denied",
				],
			},
			(frame) => {
				if (frame.type === HUMAN_ATTENTION_CHANGED_WS_TYPE) return this.reload();
				if (frame.narratorId && frame.narratorId !== identity.narratorId) return;
				if (!this.current()) return;
				// Access may have changed. Neither a previous GET nor its iframe is an
				// authorization lease. Retain just the attempt for receipt verification.
				this.pending?.abort();
				this.pending = undefined;
				this.queued = false;
				if (frame.type === "subscribe_denied" || frame.type === "narrator_deleted") {
					this.publish({ busy: false, error: "unavailable" });
					if (!this.listeners.size) this.dispose();
					return;
				}
				this.publish({ busy: this.state.busy });
				void this.run();
			},
		);
		const disconnect = narratorWSManager.onConnectionChange((connected) => {
			if (connected) this.reload();
		});
		const logout = onTokenChange(() => this.dispose());
		this.dispose = () => {
			if (active.get(key) !== this) return;
			if (this.attempt && this.current()) {
				for (const entry of attempts.values()) {
					if (entry.key === key && entry.submissionId === this.attempt.submissionId)
						entry.unconfirmed = this.attempt;
				}
			}
			logout();
			window.removeEventListener("blur", blur);
			window.removeEventListener("focus", focus);
			document.removeEventListener("visibilitychange", refresh);
			narratorWSManager.removeListener(handle);
			disconnect();
			this.pending?.abort();
			active.delete(key);
		};
	}

	remove(listener: Listener) {
		this.listeners.delete(listener);
		// Detach the view immediately, but a user-initiated POST retains its lock until
		// the bounded receipt check settles, even if the list recycles the last view.
		if (!this.listeners.size && (!this.state.busy || !this.current())) this.dispose();
	}

	private current() {
		return active.get(this.key) === this && getAuthSnapshot() === this.owner;
	}

	private publish(state: RequestState, saved?: Decision) {
		// An authoritative answer can belong to a competing window. Keep that distinction
		// across focus/WS refreshes of this receipt, not across a rewind.
		const { detail } = state;
		if (detail?.status === "answered" && !saved) {
			state.answeredElsewhere = this.attempt
				? detail.submissionId !== this.attempt.submissionId
				: this.state.answeredElsewhere &&
					detail.answerMessageId === this.state.detail?.answerMessageId;
		}
		if (detail) {
			const { toolUseId, assignmentVersion, status } = detail;
			this.binding = { toolUseId, assignmentVersion, status };
			// A different window's decision is not our submission. An authorized reader
			// may still copy this window's own input, never a different assignment's.
			forgetRequestDrafts(this.key, saved ? undefined : requestDraftKey(this.key, detail));
		} else if (state.error === "unavailable") forgetRequestDrafts(this.key);
		if ((detail && detail.status !== "open") || state.error === "unavailable") {
			this.attempt = undefined;
			forgetAttempts(this.key);
		}
		this.state = state;
		for (const listener of this.listeners) listener(state, saved);
	}

	reload = () => {
		// Rewinding a conversation can reopen even a terminal request on a new assignment.
		if (!this.current()) return;
		if (this.pending) {
			// Do not let an invalidation race a mutation, or lose it during the initial read.
			this.queued = true;
			return;
		}
		void this.run();
	};

	submit(detail: GenUiRequestDetail, answer: GenUiFormAnswer | null) {
		if (
			!this.current() ||
			this.state.busy ||
			detail !== this.state.detail ||
			detail.status !== "open"
		)
			return;
		if (!answer) {
			this.publish({ detail, busy: false, error: "invalid" });
			return;
		}
		// A pre-gesture GET cannot roll back the receipt. The server also checks both versions.
		this.pending?.abort();
		void this.run(submissionFor(this.key, detail, answer));
	}

	private async run(submission?: GenUiRequestSubmission) {
		const controller = new AbortController();
		this.pending = controller;
		const { signal } = controller;
		const previous = this.state.detail;
		const current = () => !signal.aborted && this.current();
		try {
			if (submission && previous) {
				this.attempt = submission;
				this.publish({ detail: previous, busy: true });
				if (!current()) return;
				const receipt = await submitRequest(previous, submission, signal);
				if (!current()) return;
				if (receipt) {
					const { status, submissionId, answerMessageId } = receipt;
					const detail = { ...previous, status, submissionId, answerMessageId, source: undefined };
					this.publish({ busy: false, detail }, status);
					return;
				}
				this.queued = false;
			}
			const detail = await loadRequest(this.identity, signal).catch((error) => {
				// The write may have landed during the read. Keep the lock for just one
				// more snapshot, never a second POST or a retry after losing access.
				if (!(error instanceof RequestChanged) || !submission || !current()) throw error;
				this.queued = false;
				return loadRequest(this.identity, signal);
			});
			if (!current()) return;
			const bound = this.binding;
			if (
				bound &&
				(bound.toolUseId !== detail.toolUseId ||
					detail.assignmentVersion < bound.assignmentVersion ||
					(bound.status !== "open" &&
						detail.status === "open" &&
						detail.assignmentVersion === bound.assignmentVersion))
			)
				throw new RequestUnavailable();
			if (
				this.attempt &&
				(detail.assignmentVersion !== this.attempt.assignmentVersion ||
					detail.revision !== this.attempt.revision)
			) {
				this.attempt = undefined;
				forgetAttempts(this.key);
			}
			const saved = this.attempt && confirmedStatus(detail, this.attempt);
			let error: RequestState["error"];
			if (detail.status === "open") {
				if (this.attempt) error = "formFailed";
				else if (
					this.state.error === "invalid" &&
					previous?.revision === detail.revision &&
					previous.assignmentVersion === detail.assignmentVersion
				)
					error = "invalid";
			}
			this.publish(
				{ detail, busy: false, error, verifiedOutcome: detail.status !== "open" },
				saved,
			);
		} catch (error) {
			if (!current()) return;
			if (error instanceof InvalidAnswer) {
				this.attempt = undefined;
				this.publish({ detail: previous, busy: false, error: "invalid" });
			} else if (error instanceof RequestUnavailable) {
				this.queued = false;
				this.publish({ busy: false, error: "unavailable" });
			} else if (this.attempt) {
				// Unknown outcome: expose only a GET, never an editable stale form or a second POST.
				this.publish({ busy: false, error: "unconfirmed" });
			} else
				this.publish({
					detail: error instanceof RequestChanged ? undefined : previous,
					busy: false,
					error: "loadFailed",
				});
		} finally {
			if (this.pending === controller) {
				this.pending = undefined;
				if (!this.listeners.size) this.dispose();
				else if (this.queued) {
					this.queued = false;
					this.reload();
				}
			}
		}
	}
}

export function useRequestState(
	props: RequestTarget & RequestCallbacks & { pendingOnly?: boolean; outcomeOnly?: boolean },
	owner: AuthSnapshot | null,
) {
	const { narratorId, requestId, toolCallId, toolUseId, assignmentVersion, outcomeOnly } = props;
	const [state, setState] = useState<RequestState>({ busy: false });
	const latest = useRef(props);
	useLayoutEffect(() => {
		latest.current = props;
	});
	// A failed read has no form to fill. Release the large reserve until an
	// authorized retry supplies an open form; never count this as a decision.
	const status = owner && (state.detail?.status ?? (state.error ? "unavailable" : undefined));
	useLayoutEffect(() => {
		if (status && !latest.current.outcomeOnly) latest.current.onStatusChange?.(status);
	}, [status]);
	const key = owner ? requestScope(owner, props) : "";
	const mounted = useRef<RequestSession | null>(null);
	useLayoutEffect(() => {
		if (!owner || getAuthSnapshot() !== owner) return;
		let session = active.get(key);
		if (!session) {
			session = new RequestSession(key, { narratorId, requestId, toolCallId }, owner);
			active.set(key, session);
			session.reload();
		} else if (
			session.state.detail &&
			((outcomeOnly && !session.state.verifiedOutcome) ||
				(assignmentVersion && assignmentVersion > session.state.detail.assignmentVersion))
		) {
			// A newer projection or a retired task may arrive before the row's invalidation.
			session.reload();
		}
		let busy = false;
		const listener: Listener = (next, saved) => {
			if (
				next.detail &&
				((toolUseId !== undefined && next.detail.toolUseId !== toolUseId) ||
					(assignmentVersion !== undefined && next.detail.assignmentVersion !== assignmentVersion))
			) {
				next = { busy: false, error: "unavailable" };
				saved = undefined;
			}
			if (outcomeOnly && !next.verifiedOutcome) {
				// Never expose a sibling's form or accept its POST receipt. A still-open
				// snapshot after a lost response permits another GET, not another submit.
				let error = next.error;
				if (error === "formFailed") error = "unconfirmed";
				else if (!error && next.verifiedOutcome === false) error = "unavailable";
				setState({ busy: false, error });
				return;
			}
			setState(next);
			try {
				if (saved) latest.current.onDecided?.(saved);
				else if (busy && next.answeredElsewhere) latest.current.onAnsweredElsewhere?.();
				else if (busy && next.error === "unconfirmed") latest.current.onUncertain?.();
			} finally {
				if (busy !== next.busy) {
					busy = next.busy;
					latest.current.onBusyChange?.(busy);
				}
			}
		};
		mounted.current = session;
		session.listeners.add(listener);
		listener(session.state);
		return () => {
			mounted.current = null;
			session.remove(listener);
			if (busy) latest.current.onBusyChange?.(false);
		};
	}, [key, owner, narratorId, requestId, toolCallId, toolUseId, assignmentVersion, outcomeOnly]);
	return {
		...state,
		draftKey: state.detail && requestDraftKey(key, state.detail),
		reload: () => mounted.current?.reload(),
		submit: (answer: GenUiFormAnswer | null) => {
			if (state.detail && !latest.current.pendingOnly && !latest.current.outcomeOnly)
				mounted.current?.submit(state.detail, answer);
		},
	};
}
