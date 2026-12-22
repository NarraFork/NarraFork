import { useAttentionAuth } from "@frontend/hooks/useHumanAttention";
import { cachedWorkspaceScope, useCachedWorkspaceScope } from "@frontend/hooks/useWorkspaceContext";
import { decisionLoginScope, getAuthSnapshot } from "@frontend/lib/api/client";
import { readSession, removeSession, writeSession } from "@frontend/lib/session-store";
import type { HumanAttentionItem } from "@shared/human-attention";
import { QueryObserver, useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import type { AttentionDecisionEvents } from "../question/GlobalQuestionInbox";

type Target = Pick<
	HumanAttentionItem,
	"source" | "narratorId" | "requestId" | "toolCallId" | "outline"
>;

/** Never recover the old, unowned request-id or attention:<id> keys. */
export function permissionDraftKey(target: Target, workspace = "", auth = getAuthSnapshot()) {
	return JSON.stringify([
		auth.userId,
		decisionLoginScope(auth),
		target.source,
		target.narratorId,
		target.requestId,
		target.toolCallId,
		target.outline?.spaceId,
		workspace,
	]);
}

// Oversize edits still reach every visible editor, but never go to session storage.
const MAX_FIELD = 24_000;
const MAX_DRAFT = 32_000;
type Fields = { feedback: string; editedPlan: string | null };
type Snapshot = Fields & { saved: string | null; decided?: boolean };
function decode(raw: string | null): Snapshot {
	if (raw && raw.length <= MAX_DRAFT) {
		try {
			const { feedback, editedPlan } = JSON.parse(raw);
			return {
				feedback: typeof feedback === "string" && feedback.length <= MAX_FIELD ? feedback : "",
				editedPlan:
					typeof editedPlan === "string" && editedPlan.length <= MAX_FIELD ? editedPlan : null,
				saved: raw,
			};
		} catch {
			// Invalid storage must not block a decision.
		}
	}
	return { feedback: "", editedPlan: null, saved: null };
}

/** Observe cached context only. Opening an approval never fetches the owner's workspace. */
export function usePermissionDraft(target: Target) {
	const client = useQueryClient();
	const auth = useAttentionAuth();
	const owner = target.source === "question" ? "" : target.narratorId;
	const workspace = useCachedWorkspaceScope(owner);
	const scope = permissionDraftKey(target, workspace ?? "", auth);
	const persist = !!auth.userId && workspace !== null && !!(owner || target.outline?.spaceId);
	const key = `${auth.generation}:${persist ? "" : "volatile:"}${scope}`;
	const { requestId, source } = target;
	return useMemo(() => {
		const sameLogin = () => getAuthSnapshot() === auth;
		const current = () => sameLogin() && cachedWorkspaceScope(client, owner) === workspace;
		// The server resolves by request id. A reflection can have a different ledger id in
		// the inbox; that isolates its stored text, not a second right to decide the same gate.
		const gate = {
			mutationKey: ["attention-permission", auth.userId, auth.generation, owner, requestId],
			exact: true,
		};
		const queryKey = ["permission-editor", key];
		let local = decode(persist && current() ? readSession("permission-draft", scope) : null);
		// Non-permission outline forms have their own local editor; never clear a version
		// written by another form that the submitting one has not displayed.
		const read = () =>
			source === "permission" ? (client.getQueryData<Snapshot>(queryKey) ?? local) : local;
		const publish = (next: Snapshot) => {
			if (source === "permission") client.setQueryData<Snapshot>(queryKey, next);
			else local = next;
		};
		let submitted: Snapshot | undefined;
		return {
			key,
			gate,
			/** The session is changing directory or device: no decision belongs to either yet. */
			switching: workspace === null,
			sameLogin,
			current,
			canSubmit: () => current() && workspace !== null && !client.isMutating(gate),
			read,
			// A synchronous observer keeps controlled inputs and same-tick shortcuts on the
			// same version. Recycling a row does not need a new network read or a global map.
			subscribe: (notify: () => void) =>
				source === "permission"
					? new QueryObserver(client, { queryKey, enabled: false, gcTime: 30_000 }).subscribe(
							notify,
						)
					: () => {},
			write(patch: Partial<Fields>) {
				if (!current() || read().decided) return;
				const { feedback, editedPlan } = { ...read(), ...patch };
				const raw =
					persist &&
					(feedback || editedPlan !== null) &&
					feedback.length <= MAX_FIELD &&
					(editedPlan?.length ?? 0) <= MAX_FIELD
						? JSON.stringify({ feedback, editedPlan })
						: null;
				const saved = raw && raw.length <= MAX_DRAFT ? raw : null;
				if (saved) writeSession("permission-draft", scope, saved);
				else if (persist) removeSession("permission-draft", scope);
				publish({ feedback, editedPlan, saved });
			},
			begin() {
				submitted = read();
			},
			clearSubmitted() {
				if (!submitted || !current()) return;
				const latest = read();
				if (
					latest === submitted &&
					submitted.saved &&
					readSession("permission-draft", scope) === submitted.saved
				)
					removeSession("permission-draft", scope);
				publish({
					...(latest === submitted ? decode(null) : latest),
					decided: source === "permission",
				});
			},
		};
	}, [auth, client, key, owner, persist, requestId, scope, source, workspace]);
}

type Decision = "allow" | "deny" | null;
type Action = () => Promise<{ ok: boolean } | void> | void;

/** Transcript, Dock and task center acquire the same mutation before dispatching any action. */
export function usePermissionDecision(
	draft: ReturnType<typeof usePermissionDraft>,
	readOnly: boolean,
	attention?: AttentionDecisionEvents,
) {
	const version = useSyncExternalStore(draft.subscribe, draft.read, draft.read);
	const busy = useIsMutating(draft.gate) > 0;
	const mutation = useMutation({
		mutationKey: draft.gate.mutationKey,
		retry: false,
		networkMode: "always",
		gcTime: 0,
		mutationFn: async ({ action }: { result: Decision; action: Action }) => {
			if (!draft.current()) throw new DOMException("Session changed", "AbortError");
			const response = await action();
			if (response?.ok !== true) throw new Error("Permission not acknowledged");
		},
		onSuccess: (_, { result }) => {
			// Starting a plan review is not a verdict.
			if (!result || !draft.current()) return;
			if (attention) attention.onDecided(result);
			else draft.clearSubmitted();
		},
		onSettled: async () => {
			if (!attention || !draft.sameLogin()) return;
			try {
				await attention.refresh();
			} finally {
				if (draft.sameLogin()) attention.onBusyChange(false);
			}
		},
	});
	const canRun = () =>
		!readOnly &&
		!version.decided &&
		version === draft.read() &&
		draft.canSubmit() &&
		(!attention || !!getAuthSnapshot().userId);
	return {
		version,
		write: draft.write,
		busy: busy || !!version.decided || draft.switching,
		switching: draft.switching,
		failed: mutation.isError,
		canRun,
		run(result: Decision, action: Action) {
			// The portal and the keyboard shortcut can race before disabled attributes paint.
			if (!canRun()) return;
			mutation.mutate({ result, action });
			if (attention) attention.onBusyChange(true);
			else draft.begin();
		},
	};
}
