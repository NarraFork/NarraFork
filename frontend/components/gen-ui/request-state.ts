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

interface RequestState {
	detail?: GenUiRequestDetail;
	busy: boolean;
	answeredElsewhere?: boolean;
	error?: "unavailable" | "loadFailed" | "invalid" | "formFailed";
}

type Decision = GenUiRequestReceipt["status"];
export interface RequestCallbacks {
	onDecided?: (status: Decision) => void;
	onAnsweredElsewhere?: () => void;
	onBusyChange?: (busy: boolean) => void;
	onStatusChange?: (status: GenUiRequestDetail["status"] | "unavailable") => void;
}

type Listener = (state: RequestState, saved?: Decision) => void;
const active = new Map<string, RequestSession>();
// A list row can be recycled between a lost response and a manual retry. Keep a bounded
// page-local memory of those attempts only; no form data goes to storage or a window URL.
const attempts = new Map<string, string>();
onTokenChange(() => attempts.clear());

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
	const submissionId = attempts.get(fingerprint) ?? nanoid();
	attempts.delete(fingerprint);
	attempts.set(fingerprint, submissionId);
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
	private dispose: () => void;

	constructor(
		private readonly key: string,
		private readonly identity: RequestIdentity,
		private readonly owner: AuthSnapshot,
	) {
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
				],
			},
			this.reload,
		);
		const disconnect = narratorWSManager.onConnectionChange((connected) => {
			if (connected) this.reload();
		});
		this.dispose = () => {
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
		if (!this.listeners.size) this.dispose();
	}

	private current() {
		return active.get(this.key) === this && getAuthSnapshot() === this.owner;
	}

	private publish(state: RequestState, saved?: Decision) {
		// An authoritative answer can belong to a competing window. Keep that distinction
		// across focus/WS refreshes of this receipt, not across a rewind.
		const { detail } = state;
		if (detail?.status === "answered" && detail.submissionId && !saved) {
			state.answeredElsewhere = this.attempt
				? detail.submissionId !== this.attempt.submissionId
				: this.state.answeredElsewhere &&
					detail.answerMessageId === this.state.detail?.answerMessageId;
		}
		if (state.detail?.status !== "open") this.attempt = undefined;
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
				this.attempt = submission;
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
			if (previous && previous.toolUseId !== detail.toolUseId) throw new RequestUnavailable();
			if (
				previous &&
				previous.status !== "open" &&
				detail.status === "open" &&
				detail.assignmentVersion <= previous.assignmentVersion
			)
				throw new RequestUnavailable();
			if (
				this.attempt &&
				detail.status === "open" &&
				(detail.assignmentVersion !== this.attempt.assignmentVersion ||
					detail.revision !== this.attempt.revision)
			)
				this.attempt = undefined;
			const saved = this.attempt && confirmedStatus(detail, this.attempt);
			const error = detail.status === "open" && this.attempt ? "formFailed" : undefined;
			this.publish({ detail, busy: false, error }, saved);
		} catch (error) {
			if (!current()) return;
			if (error instanceof InvalidAnswer) {
				this.attempt = undefined;
				this.publish({ detail: previous, busy: false, error: "invalid" });
			} else if (error instanceof RequestUnavailable) {
				this.queued = false;
				this.publish({ busy: false, error: "unavailable" });
			} else
				this.publish({
					detail: error instanceof RequestChanged && !this.attempt ? undefined : previous,
					busy: false,
					error: this.attempt ? "formFailed" : "loadFailed",
				});
		} finally {
			if (this.pending === controller) {
				this.pending = undefined;
				if (this.queued) {
					this.queued = false;
					this.reload();
				}
			}
		}
	}
}

export function useRequestState(
	props: RequestIdentity & RequestCallbacks & { toolUseId?: string },
	owner: AuthSnapshot | null,
) {
	const { narratorId, requestId, toolCallId, toolUseId } = props;
	const [state, setState] = useState<RequestState>({ busy: false });
	const latest = useRef(props);
	useLayoutEffect(() => {
		latest.current = props;
	});
	// A failed read has no form to fill. Release the large reserve until an
	// authorized retry supplies an open form; never count this as a decision.
	const status = owner && (state.detail?.status ?? (state.error ? "unavailable" : undefined));
	useLayoutEffect(() => {
		if (status) latest.current.onStatusChange?.(status);
	}, [status]);
	const key = JSON.stringify([owner?.generation, owner?.userId, narratorId, requestId, toolCallId]);
	useLayoutEffect(() => {
		if (!owner || getAuthSnapshot() !== owner) return;
		let session = active.get(key);
		if (!session) {
			session = new RequestSession(key, { narratorId, requestId, toolCallId }, owner);
			active.set(key, session);
			session.reload();
		}
		let busy = false;
		const listener: Listener = (next, saved) => {
			if (toolUseId !== undefined && next.detail && next.detail.toolUseId !== toolUseId) {
				setState({ busy: false, error: "unavailable" });
				return;
			}
			setState(next);
			try {
				if (saved) latest.current.onDecided?.(saved);
				else if (busy && next.answeredElsewhere) latest.current.onAnsweredElsewhere?.();
			} finally {
				if (busy !== next.busy) {
					busy = next.busy;
					latest.current.onBusyChange?.(busy);
				}
			}
		};
		session.listeners.add(listener);
		listener(session.state);
		return () => {
			session.remove(listener);
			if (busy) latest.current.onBusyChange?.(false);
		};
	}, [key, owner, narratorId, requestId, toolCallId, toolUseId]);
	return {
		...state,
		reload: () => active.get(key)?.reload(),
		submit: (answer: GenUiFormAnswer | null) => {
			if (state.detail) active.get(key)?.submit(state.detail, answer);
		},
	};
}
