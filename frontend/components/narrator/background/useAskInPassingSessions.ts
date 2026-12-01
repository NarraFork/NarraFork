/**
 * Ask-in-passing sessions of one conversation, for the background-tasks panel.
 *
 * ## Why it does not poll
 *
 * These rows change on events the panel already observes: a child's status or
 * title changes arrive on the narrator WS list stream, and a brand-new child is
 * announced by the ask-in-passing event bus the moment its fork resolves. So
 * the query is fetched once per mount and invalidated on those events instead of
 * being polled — same contract as `useBackgroundTaskList`.
 *
 * ## Why it subscribes to the children too
 *
 * Archiving can happen somewhere else (the session list, the archived page, or
 * the chat card) while this panel is open. Watching only the parent would leave
 * the row sitting in "live" with a stale status; watching each child's status
 * event is what moves it between sections without the user touching anything.
 *
 * ## Why archiving goes through the shared mutations
 *
 * `useArchiveNarrator` is where "an archived session leaves every list" lives:
 * it invalidates the session list AND cascades the removal of a saved recent-tab
 * entry. Archiving a short way here (a bare `api.archiveNarrator` call) left the
 * sidebar shortcut behind for good, since the sidebar only checks readability.
 */

import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { notifications } from "@mantine/notifications";
import type { AskInPassingSession } from "@shared/ask-in-passing-sessions";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useArchiveNarrator, useUnarchiveNarrator } from "../../../hooks/useNarrator";
import { useNarratorsListWS } from "../../../hooks/useNarratorWS";
import { api } from "../../../lib/api";
import { subscribeAskInPassingEvents } from "../../../lib/ask-in-passing-events";

export function askInPassingSessionsQueryKey(narratorId: string): readonly unknown[] {
	return ["ask-in-passing-sessions", narratorId];
}

export interface AskInPassingSessionsResult {
	active: AskInPassingSession[];
	archived: AskInPassingSession[];
	activeTruncated: boolean;
	archivedTruncated: boolean;
	isLoading: boolean;
	/** Reload both lists from the server. */
	refresh: () => void;
	/** Ids whose archive/restore is in flight, so a row can look busy. */
	busyIds: ReadonlySet<string>;
	archive: (sessionId: string) => void;
	unarchive: (sessionId: string) => void;
}

/** One shared empty list, so a loading panel does not re-create it every render. */
const EMPTY_SESSIONS: AskInPassingSession[] = [];

export function useAskInPassingSessions(
	narratorId: string,
	enabled: boolean,
): AskInPassingSessionsResult {
	const { t } = useTranslation("narrator");
	const qc = useQueryClient();
	const queryKey = useMemo(() => askInPassingSessionsQueryKey(narratorId), [narratorId]);

	const query = useQuery({
		queryKey,
		queryFn: () => api.listAskInPassingSessions(narratorId),
		enabled: !REMOTE_BUILD && enabled,
		// Event-driven: a timer would reintroduce exactly the traffic the task list
		// hook was written to remove.
		refetchInterval: false,
		staleTime: 30_000,
		gcTime: 60_000,
	});

	const refresh = useCallback(() => {
		void qc.invalidateQueries({ queryKey });
	}, [qc, queryKey]);

	const active = query.data?.active ?? EMPTY_SESSIONS;
	const archived = query.data?.archived ?? EMPTY_SESSIONS;

	// Watch the parent and every loaded child: a child's own status change is how
	// the row learns it was archived or restored from another surface.
	const watchedIds = useMemo(
		() => [narratorId, ...active.map((row) => row.id), ...archived.map((row) => row.id)],
		[narratorId, active, archived],
	);
	useNarratorsListWS(watchedIds, (_changedId, event) => {
		// `presence` / `draft` / counter events churn constantly and cannot change a
		// row's section or label.
		if (event.type === "status" || event.type === "title") refresh();
	});

	// A question asked while this panel is open forks a brand-new session; only the
	// bus knows about it before the first WS event arrives.
	useEffect(() => {
		if (REMOTE_BUILD || !enabled) return;
		return subscribeAskInPassingEvents((event) => {
			if (event.kind === "resolved") refresh();
		});
	}, [enabled, refresh]);

	// The shared mutations already invalidate the session list (and drop the recent
	// tab on archive); this list is the only query they do not know about, so it is
	// refreshed from the per-call callbacks.
	const archiveMutation = useArchiveNarrator();
	const unarchiveMutation = useUnarchiveNarrator();

	const { mutate: archiveSession } = archiveMutation;
	const archive = useCallback(
		(sessionId: string) => {
			archiveSession(sessionId, { onSuccess: () => refresh() });
		},
		[archiveSession, refresh],
	);
	const { mutate: unarchiveSession } = unarchiveMutation;
	const unarchive = useCallback(
		(sessionId: string) => {
			// `useUnarchiveNarrator` has no failure surface of its own, and a restore
			// that silently did nothing looks like the button is broken. (Archiving
			// keeps the shared mutation's own message, so it has no override here.)
			unarchiveSession(sessionId, {
				onSuccess: () => refresh(),
				onError: () =>
					notifications.show({
						color: "red",
						message: t("backgroundTasks.askInPassingUnarchiveFailed"),
					}),
			});
		},
		[unarchiveSession, refresh, t],
	);

	// Whichever transition is in flight; a row disables its own button, nothing else.
	const busyIds = useMemo(() => {
		const ids = new Set<string>();
		if (archiveMutation.isPending && archiveMutation.variables) ids.add(archiveMutation.variables);
		if (unarchiveMutation.isPending && unarchiveMutation.variables)
			ids.add(unarchiveMutation.variables);
		return ids;
	}, [
		archiveMutation.isPending,
		archiveMutation.variables,
		unarchiveMutation.isPending,
		unarchiveMutation.variables,
	]);

	return {
		active,
		archived,
		activeTruncated: query.data?.activeTruncated ?? false,
		archivedTruncated: query.data?.archivedTruncated ?? false,
		isLoading: query.isLoading,
		refresh,
		busyIds,
		archive,
		unarchive,
	};
}
