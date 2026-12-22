import type { SwitchWorkingDirectoryRequest, WorkspaceContext } from "@shared/workspace-context";
import {
	hashKey,
	QueriesObserver,
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { ApiError, decisionLoginScope, getAuthSnapshot } from "../lib/api/client";
import { type ListenerHandle, narratorWSManager } from "../lib/narrator-ws-manager";
import { readSession, writeSession } from "../lib/session-store";

export const workspaceContextKey = (id: string) => ["workspaceContext", id] as const;
const transitionKey = (id: string) => ["workspaceContextTransition", id] as const;

/** Minimum authoritative identity required before choosing any device-specific path. */
export function isWorkspaceContextIdentity(value: unknown): value is WorkspaceContext {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const context = value as Partial<WorkspaceContext>;
	return (
		typeof context.deviceId === "string" &&
		context.deviceId.trim().length > 0 &&
		typeof context.contextKey === "string" &&
		context.contextKey.trim().length > 0 &&
		Number.isSafeInteger(context.revision) &&
		(context.revision as number) >= 0
	);
}

/** Read again at an action boundary; a callback may predate a switch's React render. */
export function currentWorkspaceContext(qc: QueryClient, narratorId: string) {
	if (qc.getQueryData(transitionKey(narratorId)) === true) return undefined;
	const context = qc.getQueryData<WorkspaceContext>(workspaceContextKey(narratorId));
	return isWorkspaceContextIdentity(context) ? context : undefined;
}

// Only a first, ordinary cache fill may bind an editor that started before the GET.
// Remember which revision owns that provisional key: after a switch, a reload must
// not attach to the old draft while this tab is still waiting for its workspace.
const firstBindings = new WeakMap<object, string | null>();
const workspaceIdentity = (context: WorkspaceContext) =>
	JSON.stringify([context.deviceId, context.contextKey, context.revision]);
function bindingKey(id: string) {
	return `decision-workspace:${decisionLoginScope(getAuthSnapshot())}:${id}`;
}
function cachedBinding(id: string) {
	return readSession("workspace-binding", bindingKey(id));
}
function clearFirstBinding(qc: QueryClient, id: string) {
	const query = qc.getQueryCache().get(hashKey(workspaceContextKey(id)));
	if (query) firstBindings.delete(query);
}

/** A transition (null) is never a draft scope. A remembered key is not a device target. */
export function cachedWorkspaceScope(qc: QueryClient | undefined, narratorId: string) {
	if (!qc || !narratorId) return "";
	if (qc.getQueryData(transitionKey(narratorId)) === true) return null;
	const query = qc.getQueryCache().get(hashKey(workspaceContextKey(narratorId)));
	const context = query?.state.data;
	if (!query || !isWorkspaceContextIdentity(context)) {
		const last = cachedBinding(narratorId);
		return last?.startsWith("[") ? last : "";
	}
	const identity = workspaceIdentity(context);
	const first = firstBindings.get(query);
	if (first === null) firstBindings.set(query, identity);
	return first === null || first === identity ? "" : identity;
}

/** Retain the cached identity and share the owner's local WS listener. No workspace GET
 * or extra server-side tab subscription is needed just to display a question. */
export function useCachedWorkspaceScope(narratorId: string) {
	const qc = useQueryClient();
	const subscribe = useCallback(
		(notify: () => void) => {
			if (!narratorId) return () => {};
			const observer = new QueriesObserver(qc, [
				{ queryKey: workspaceContextKey(narratorId), enabled: false },
				{ queryKey: transitionKey(narratorId), enabled: false },
			]);
			const [query] = observer.getQueries();
			const saved = cachedBinding(narratorId);
			if (!firstBindings.has(query) && qc.getQueryData(transitionKey(narratorId)) !== true) {
				if (saved?.startsWith("initial:")) firstBindings.set(query, saved.slice("initial:".length));
				else if (!saved && !query.state.data) firstBindings.set(query, null);
			}
			const stop = subscribeWorkspaceContext(qc, narratorId);
			const remember = () => {
				const scope = cachedWorkspaceScope(qc, narratorId);
				// A switch may still be refused, so it keeps a binding to a known identity. Without
				// one, the context that arrives after it may be the new workspace: do not adopt it.
				if (scope === null) {
					if (firstBindings.get(query) === null) firstBindings.delete(query);
				} else if (isWorkspaceContextIdentity(query.state.data)) {
					const value = scope || `initial:${workspaceIdentity(query.state.data)}`;
					if (value !== cachedBinding(narratorId))
						writeSession("workspace-binding", bindingKey(narratorId), value);
				}
			};
			remember();
			const off = observer.subscribe(() => {
				remember();
				notify();
			});
			return () => {
				off();
				stop();
			};
		},
		[qc, narratorId],
	);
	const read = () => cachedWorkspaceScope(qc, narratorId);
	return useSyncExternalStore(subscribe, read, read);
}

export function workspaceFileTarget(context: WorkspaceContext | undefined) {
	return isWorkspaceContextIdentity(context) && context.cwd
		? { deviceId: context.deviceId, cwd: context.cwd }
		: null;
}

/** Do not let an old read or out-of-order WS notification undo a completed switch. */
export function latestWorkspaceContext(
	previous: WorkspaceContext | undefined,
	incoming: WorkspaceContext,
): WorkspaceContext {
	if (!isWorkspaceContextIdentity(incoming)) throw new Error("Invalid workspace context identity");
	return isWorkspaceContextIdentity(previous) && previous.revision > incoming.revision
		? previous
		: incoming;
}

export function applyWorkspaceContext(qc: QueryClient, id: string, context: WorkspaceContext) {
	const previous = qc.getQueryData<WorkspaceContext>(workspaceContextKey(id));
	if (
		!isWorkspaceContextIdentity(previous) ||
		(context.revision >= previous.revision &&
			workspaceIdentity(context) !== workspaceIdentity(previous))
	)
		clearFirstBinding(qc, id);
	qc.setQueryData<WorkspaceContext>(workspaceContextKey(id), (old) =>
		latestWorkspaceContext(old, context),
	);
	void qc.invalidateQueries({ queryKey: ["narrators", id] });
	void qc.invalidateQueries({ queryKey: ["narratorExecutionDevices", id] });
	void qc.invalidateQueries({ queryKey: ["gitWorkspace", id] });
	if (context.git)
		void qc.invalidateQueries({
			predicate: (query) =>
				String(query.queryKey[0]).startsWith("git") &&
				query.queryKey[1] === context.git?.workspaceKey,
		});
	void qc.invalidateQueries({ queryKey: ["narratorWorktrees", id] });
	void qc.invalidateQueries({ queryKey: ["recentTabs"] });
}

const subscriptions = new WeakMap<
	QueryClient,
	Map<string, { count: number; handle: ListenerHandle }>
>();
function subscribeWorkspaceContext(qc: QueryClient, narratorId: string) {
	let clients = subscriptions.get(qc);
	if (!clients) {
		clients = new Map();
		subscriptions.set(qc, clients);
	}
	let entry = clients.get(narratorId);
	if (!entry) {
		const handle = narratorWSManager.addListener(
			{ narratorIds: [narratorId], types: ["workspace_context_changed"] },
			(event) => {
				const context = event.current as WorkspaceContext | undefined;
				if (isWorkspaceContextIdentity(context)) {
					const previous = qc.getQueryData<WorkspaceContext>(workspaceContextKey(narratorId));
					if (isWorkspaceContextIdentity(previous) && context.revision < previous.revision) return;
					applyWorkspaceContext(qc, narratorId, context);
					if (!isWorkspaceContextIdentity(previous) || context.revision > previous.revision)
						qc.setQueryData(transitionKey(narratorId), false);
					void qc.invalidateQueries({ queryKey: workspaceContextKey(narratorId) });
				}
			},
		);
		entry = { count: 0, handle };
		clients.set(narratorId, entry);
	}
	entry.count++;
	return () => {
		if (--entry.count !== 0) return;
		narratorWSManager.removeListener(entry.handle);
		clients.delete(narratorId);
	};
}

export function useWorkspaceContext(narratorId: string) {
	const qc = useQueryClient();
	useEffect(
		() => (narratorId ? subscribeWorkspaceContext(qc, narratorId) : undefined),
		[qc, narratorId],
	);
	const transition = useQuery({
		queryKey: transitionKey(narratorId),
		queryFn: () => false,
		enabled: false,
	});
	const query = useQuery({
		queryKey: workspaceContextKey(narratorId),
		queryFn: async ({ signal }) => {
			const incoming = await api.getWorkspaceContext(narratorId, signal);
			return latestWorkspaceContext(qc.getQueryData(workspaceContextKey(narratorId)), incoming);
		},
		enabled: !!narratorId && !transition.data,
		// Context switches still cancel reads and invalidate immediately; duplicate observers reuse a recent revision.
		staleTime: 5_000,
	});
	return {
		...query,
		data: transition.data || !isWorkspaceContextIdentity(query.data) ? undefined : query.data,
		transitioning: transition.data === true,
	};
}

const transitions = new WeakMap<QueryClient, Map<string, number>>();
const transitionNumber = (qc: QueryClient, id: string) => transitions.get(qc)?.get(id) ?? 0;

async function beginWorkspaceTransition(qc: QueryClient, narratorId: string) {
	const numbers = transitions.get(qc) ?? new Map<string, number>();
	transitions.set(qc, numbers.set(narratorId, transitionNumber(qc, narratorId) + 1));
	qc.setQueryData(transitionKey(narratorId), true);
	await qc.cancelQueries({ queryKey: workspaceContextKey(narratorId) });
}

async function finishWorkspaceTransition(
	qc: QueryClient,
	narratorId: string,
	context?: WorkspaceContext,
) {
	await qc.cancelQueries({ queryKey: workspaceContextKey(narratorId) });
	const incoming = context ?? (await api.getWorkspaceContext(narratorId));
	applyWorkspaceContext(qc, narratorId, incoming);
	qc.setQueryData(transitionKey(narratorId), false);
}

async function recoverWorkspaceTransition(qc: QueryClient, narratorId: string) {
	// An uncertain response may still have switched. Only an authoritative read
	// or a valid newer context event can release the transition.
	try {
		await finishWorkspaceTransition(qc, narratorId);
	} catch {
		// Keep the old cached device unavailable, but do not leave the session without one.
		void retryWorkspaceRecovery(qc, narratorId);
	}
}

const RECOVERY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000];

/** Read again until the context is known, unless an event or a newer switch settles it first. */
async function retryWorkspaceRecovery(qc: QueryClient, narratorId: string) {
	const started = transitionNumber(qc, narratorId);
	const pending = () =>
		qc.getQueryData(transitionKey(narratorId)) === true &&
		transitionNumber(qc, narratorId) === started;
	for (let attempt = 0; pending(); attempt++) {
		const delay = RECOVERY_DELAYS_MS[Math.min(attempt, RECOVERY_DELAYS_MS.length - 1)];
		await new Promise((resolve) => setTimeout(resolve, delay));
		if (!pending()) return;
		try {
			const context = await api.getWorkspaceContext(narratorId);
			if (pending()) await finishWorkspaceTransition(qc, narratorId, context);
		} catch (error) {
			// The session is gone or no longer readable: its own views report that.
			if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return;
		}
	}
}

/** HTTP device selection and model SwitchDevice share the server's revisioned context. */
export function useUpdateExecutionDevice(narratorId: string, onError?: (error: Error) => void) {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (deviceId: string | null) => api.updateNarratorDefaultDevice(narratorId, deviceId),
		retry: false,
		onMutate: () => beginWorkspaceTransition(qc, narratorId),
		onSuccess: (result) => finishWorkspaceTransition(qc, narratorId, result.current),
		onError: async (error) => {
			await recoverWorkspaceTransition(qc, narratorId);
			onError?.(error);
		},
		onSettled: () => {
			void qc.invalidateQueries({ queryKey: workspaceContextKey(narratorId) });
			void qc.invalidateQueries({ queryKey: ["narratorExecutionDevices", narratorId] });
			void qc.invalidateQueries({ queryKey: ["narrators", narratorId] });
		},
	});
}

export function useSwitchWorkspaceContext(narratorId: string) {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (input: SwitchWorkingDirectoryRequest) =>
			api.switchWorkspaceContext(narratorId, input),
		retry: false,
		onMutate: () => beginWorkspaceTransition(qc, narratorId),
		onSuccess: ({ current }) => finishWorkspaceTransition(qc, narratorId, current),
		onError: () => recoverWorkspaceTransition(qc, narratorId),
		onSettled: () => {
			void qc.invalidateQueries({ queryKey: workspaceContextKey(narratorId) });
		},
	});
}

export const workspaceDevicesKey = (projectId?: string | null) =>
	["workspaceDevices", projectId ?? null] as const;
/**
 * The device a switch refused for lack of a working directory, or null.
 *
 * The device picker already knows which devices are configured, so this is the
 * backstop for a stale client: instead of a red toast, the caller opens the same
 * "set this device's directory" dialog.
 */
export function workspaceDirectoryRequiredDeviceId(error: unknown): string | null {
	const body = (error as { data?: unknown } | null)?.data;
	if (!body || typeof body !== "object") return null;
	const payload = body as { code?: unknown; details?: unknown };
	if (payload.code !== "WORKSPACE_DIRECTORY_REQUIRED") return null;
	const details = payload.details;
	if (!details || typeof details !== "object") return null;
	const deviceId = (details as { deviceId?: unknown }).deviceId;
	return typeof deviceId === "string" && deviceId.trim() ? deviceId : null;
} /**
 * Devices a session can be created on.
 *
 * Separate from the per-narrator list because creation needs it before the narrator
 * exists; the server authorizes it against the caller's own device visibility.
 */
export function useWorkspaceDevices(
	projectId?: string | null,
	enabled = true,
	{ revalidateOnOpen = false } = {},
) {
	return useQuery({
		queryKey: workspaceDevicesKey(projectId),
		queryFn: () => api.getWorkspaceDevices(projectId),
		enabled,
		// Creation must see reconnects on both a fresh mount and enabled: false → true.
		staleTime: revalidateOnOpen ? 0 : 15_000,
	});
}
