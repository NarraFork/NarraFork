import { hasRequestDraft } from "@frontend/components/gen-ui/shared-state";
import {
	isAttentionIncomplete,
	loadedHumanAttentionItems,
	useAttentionAuth,
	useHumanAttention,
} from "@frontend/hooks/useHumanAttention";
import { useCachedWorkspaceScope } from "@frontend/hooks/useWorkspaceContext";
import { ApiError } from "@frontend/lib/api/client";
import { isCanvasToolName } from "@shared/gen-ui-tool-policy";
import type { HumanAttentionItem, HumanAttentionPage } from "@shared/human-attention";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { formReceiptTarget } from "../../notifications/attention-round";
import { hasQuestionDraft } from "./question-state";

/** An answer survives a directory or device switch. Approvals, forms and builds start over. */
function isPlainQuestion(item: HumanAttentionItem) {
	return (
		item.toolName === "AskUserQuestion" &&
		item.source !== "outline" &&
		!item.canvas &&
		!item.canvasUnavailable
	);
}

// Keep IDs, not copies of the question/permission, when a page is replaced by a push.
export function decisionKey(item: HumanAttentionItem) {
	return JSON.stringify([
		isPlainQuestion(item),
		item.narratorId,
		item.source,
		item.id,
		item.requestId,
		item.toolCallId,
		item.assignmentVersion,
		item.canvas?.canvasId,
		item.canvas?.toolCallId,
	]);
}

const isQuestionKey = (key: string) => JSON.parse(key)[0] === true;

function sessionDecisions(
	pages: readonly HumanAttentionPage[],
	narratorId: string,
	hasDraft: (item: HumanAttentionItem) => boolean,
) {
	return loadedHumanAttentionItems(pages)
		.filter(
			(item) =>
				item.narratorId === narratorId &&
				item.kind !== "outline_digest" &&
				!item.outline?.sessionHidden &&
				(item.canAct || item.canvasUnavailable),
		)
		.map((item) => ({ item, priority: item.blocking ? 0 : hasDraft(item) ? 1 : 2 }))
		.sort(
			(a, b) =>
				a.priority - b.priority ||
				a.item.createdAt.localeCompare(b.item.createdAt) ||
				a.item.id.localeCompare(b.item.id),
		)
		.map(({ item }) => item);
}

interface Cursor {
	selected?: string;
	/** A selected row without a phase is pinned, but has not been edited. */
	phase?: "editing" | "submitting" | "unknown" | "elsewhere";
	/** Held only while the pointer is over the row, so that it cannot change under a click. */
	hovered?: boolean;
	target?: ReturnType<typeof receiptTarget>;
	/** Original successors, not their titles, before a push can remove the submitting row. */
	following?: string[];
	// A successful POST can beat invalidation of the list. Never re-offer that item.
	completed?: string[];
}
const empty: Cursor = {};

// Only the IDs needed for a protected read may outlive an item removed by a push.
function receiptTarget(item: HumanAttentionItem) {
	const form = formReceiptTarget(item);
	if (form) return { type: "form" as const, item: form };
	if (item.source !== "question" || item.toolName !== "AskUserQuestion") return;
	const { id, narratorId, requestId, toolCallId, kind, toolName, source, assignmentVersion } = item;
	return {
		type: "question" as const,
		item: { id, narratorId, requestId, toolCallId, kind, toolName, source, assignmentVersion },
	};
}

/** A Dock host can keep selection across a tab handoff without loading any queue data. */
export function useSessionAttentionCursor(narratorId: string) {
	const client = useQueryClient();
	const auth = useAttentionAuth();
	const workspace = useCachedWorkspaceScope(narratorId);
	const scope = JSON.stringify([auth.userId, auth.generation, narratorId]);
	const cursorKey = useMemo(() => ["session-attention-cursor", scope] as const, [scope]);
	const { data: cursor = empty } = useQuery<Cursor>({
		queryKey: cursorKey,
		queryFn: skipToken,
		initialData: empty,
		gcTime: 0,
	});
	const update = useCallback(
		(change: (old: Cursor) => Cursor) => {
			client.setQueryData<Cursor>(cursorKey, (old) => old && change(old));
		},
		[client, cursorKey],
	);
	const shownIn = useRef({ scope, workspace });
	useLayoutEffect(() => {
		const { current: last } = shownIn;
		shownIn.current = { scope, workspace };
		if (last.scope !== scope || last.workspace === workspace) return;
		// Its card is remounted for the new workspace, so a pending phase would never settle.
		update((old) =>
			!old.selected || isQuestionKey(old.selected) ? old : { completed: old.completed },
		);
	}, [scope, workspace, update]);
	return { client, scope, workspace, cursor, update };
}

export function useSessionAttentionQueue(narratorId: string, enabled: boolean) {
	const { client, scope, workspace, cursor, update } = useSessionAttentionCursor(narratorId);
	const query = useHumanAttention({ narratorId, enabled: enabled && workspace !== null, scope });
	const status = query.error instanceof ApiError ? query.error.status : undefined;
	const denied = status === 401 || status === 403 || status === 404;
	const rejected = denied || status === 400 || status === 409;
	const rows = useMemo(
		() =>
			rejected
				? []
				: sessionDecisions(query.data?.pages ?? [], narratorId, (item) =>
						item.source === "question" && isCanvasToolName(item.toolName)
							? hasRequestDraft(item)
							: hasQuestionDraft(item, client),
					),
		[narratorId, query.data, rejected, client],
	);
	const items = useMemo(
		() =>
			cursor.completed?.length
				? rows.filter((item) => !cursor.completed?.includes(decisionKey(item)))
				: rows,
		[rows, cursor.completed],
	);
	// Late callbacks can outlive their card. Carry IDs only, and skip any further
	// removals that reached the queue between the original submit and its receipt.
	const keys = useMemo(() => items.map(decisionKey), [items]);
	const visibleKeys = useRef(keys);
	useLayoutEffect(() => {
		visibleKeys.current = keys;
	}, [keys]);
	const selected = items.find((row) => decisionKey(row) === cursor.selected);
	const missing = !!cursor.selected && !selected;
	const busy = cursor.phase === "submitting";
	const hold = missing && !!cursor.phase;
	// A GenUI listener must survive a list removal that beats its POST, even without prior edits.
	const pendingForm = busy && cursor.target?.type === "form" ? cursor.target.item : undefined;
	const current = selected ?? (hold ? pendingForm : items[0]);
	const key = current ? decisionKey(current) : hold ? cursor.selected : undefined;
	const index = current ? items.indexOf(current) : -1;
	const notice = cursor.phase === "elsewhere" || (hold && !busy);
	useEffect(() => {
		if (denied) {
			update(() => empty);
			return;
		}
		if (!query.isSuccess) return;
		const retained = cursor.completed?.filter((id) => rows.some((row) => decisionKey(row) === id));
		if (retained?.length !== cursor.completed?.length || (missing && !hold)) {
			update((old) =>
				old !== cursor
					? old
					: { ...old, completed: retained, selected: missing && !hold ? undefined : old.selected },
			);
		}
	}, [cursor, denied, hold, missing, query.isSuccess, rows, update]);

	const choose = (item?: HumanAttentionItem) =>
		update((old) =>
			old.phase === "submitting"
				? old
				: { selected: item && decisionKey(item), completed: old.completed },
		);

	const successors = useCallback(
		() => (index < 0 ? [] : [...keys.slice(index + 1), ...keys.slice(0, index)]),
		[index, keys],
	);
	const target = useMemo(() => current && receiptTarget(current), [current]);
	// Callbacks belong to one exact row, even if another surface has already advanced.
	const activate = useCallback(
		(phase?: Cursor["phase"]) => {
			if (!key || (missing && hold && !pendingForm)) return;
			update((old) => {
				if (old.completed?.includes(key)) return old;
				if (
					old.selected &&
					old.selected !== key &&
					!(missing && !hold && old.selected === cursor.selected)
				)
					return old;
				// Hover and focus never downgrade a pending or uncertain decision.
				if (
					old.selected === key &&
					(!phase || old.phase === phase || (phase === "editing" && old.phase))
				)
					return old.hovered ? { ...old, hovered: undefined } : old;
				return {
					...old,
					selected: key,
					phase,
					hovered: undefined,
					target: phase ? (old.target ?? target) : undefined,
					following: phase === "submitting" ? successors() : old.following,
				};
			});
		},
		[key, target, pendingForm, update, missing, hold, cursor.selected, successors],
	);
	const pin = useCallback(() => activate(), [activate]);
	const hover = useCallback(
		(over: boolean) => {
			if (!key) return;
			update((old) => {
				if (over) return old.selected || !current ? old : { ...old, selected: key, hovered: true };
				return old.hovered && old.selected === key && !old.phase
					? { ...old, selected: undefined, hovered: undefined }
					: old;
			});
		},
		[key, current, update],
	);
	const markEditing = useCallback(() => activate("editing"), [activate]);
	const onBusyChange = useCallback(
		(pending: boolean) => {
			if (pending) return activate("submitting");
			// The success/uncertainty callback precedes unlock; never undo its transition.
			update((old) =>
				old.selected === key && old.phase === "submitting" ? { ...old, phase: "editing" } : old,
			);
		},
		[activate, key, update],
	);
	const onDecided = useCallback(() => {
		if (!key) return;
		const visible = new Set(visibleKeys.current);
		update((old) => {
			if (old.completed?.includes(key) || (old.selected && old.selected !== key)) return old;
			if (notice && old.selected !== key) return old;
			return {
				selected: (old.following ?? successors()).find((id) => visible.has(id)),
				completed: [...(old.completed ?? []), key],
			};
		});
	}, [key, notice, successors, update]);
	const onUncertain = useCallback(() => activate("unknown"), [activate]);
	const onAnsweredElsewhere = useCallback(() => activate("elsewhere"), [activate]);
	const retry = () => {
		if ((query.isError && !query.isFetchNextPageError) || rejected || !query.hasNextPage)
			void query.refetch();
		else void query.fetchNextPage({ cancelRefetch: false });
	};
	return {
		/** Remounts the row for another login or, unless it is a plain question, workspace. */
		rowKey: JSON.stringify([scope, key && isQuestionKey(key) ? "" : workspace, key]),
		query,
		incomplete: !rejected && isAttentionIncomplete(query.data?.pages),
		denied,
		items,
		current,
		key,
		index,
		busy,
		notice,
		target: cursor.target,
		choose,
		pin,
		hover,
		markEditing,
		onUncertain,
		onAnsweredElsewhere,
		onBusyChange,
		onDecided,
		retry,
		awaitingFormReceipt: !!pendingForm,
	};
}

export type SessionAttentionQueue = ReturnType<typeof useSessionAttentionQueue>;
