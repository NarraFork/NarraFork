import {
	ApiError,
	authorizedFetch,
	getAuthSnapshot,
	onTokenChange,
} from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import {
	GEN_UI_KIT_LIMITS as LIMITS,
	type GenUiKitBundle,
	type GenUiKitRequest,
	type GenUiKitStatus,
} from "@shared/gen-ui-kit";
import { HUMAN_ATTENTION_CHANGED_WS_TYPE } from "@shared/human-attention";
import {
	boundedText,
	loadBuiltinRuntime,
	resetBuiltinRuntimeForTest,
	type UiRuntime,
	unlessAborted,
} from "./builtin-runtime";

export { boundedText, loadBuiltinRuntime, type UiRuntime } from "./builtin-runtime";

export interface KitOverview {
	status: GenUiKitStatus;
	request: GenUiKitRequest | null;
}

const base = (narratorId: string) => `/api/narrators/${encodeURIComponent(narratorId)}/gen-ui/kit`;

async function json<T>(response: Response, maxBytes: number): Promise<T> {
	const text = await boundedText(response, maxBytes);
	if (!response.ok) {
		let message = `Component kit request failed (${response.status})`;
		try {
			const data = JSON.parse(text);
			if (typeof data.error === "string") message = data.error.slice(0, 600);
		} catch {
			// Do not display arbitrary HTML returned by an upstream proxy.
		}
		throw new ApiError(message, response.status);
	}
	return JSON.parse(text) as T;
}

// Every card in a conversation asks the same question at the same moment (a reload, a
// scroll through history). They share one answer for a few seconds; kit state changes
// on the scale of builds, not frames.
const OVERVIEW_TTL_MS = 3000;
const overviews = new Map<
	string,
	{ at: number; value: Promise<KitOverview>; checkedRequests: Set<string> }
>();
const overviewKey = (generation: number, narratorId: string) =>
	JSON.stringify([generation, narratorId]);

function checkSession(generation: number): void {
	if (generation !== getAuthSnapshot().generation) throw new Error("Session changed");
}

/** The workspace's kit state and any build awaiting the user's confirmation. */
export function loadKitOverview(narratorId: string, signal: AbortSignal): Promise<KitOverview> {
	const { generation } = getAuthSnapshot();
	const key = overviewKey(generation, narratorId);
	let entry = overviews.get(key);
	if (!entry || Date.now() - entry.at >= OVERVIEW_TTL_MS) {
		const value = authorizedFetch(base(narratorId), {
			signal: AbortSignal.timeout(20_000),
			cache: "no-store",
			redirect: "error",
		}).then((response) => json<KitOverview>(response, 256 * 1024));
		entry = { at: Date.now(), value, checkedRequests: new Set() };
		overviews.delete(key);
		overviews.set(key, entry);
		if (overviews.size > 8) overviews.delete(overviews.keys().next().value as string);
		value.catch(() => {
			if (overviews.get(key)?.value === value) overviews.delete(key);
		});
	}
	return unlessAborted(entry.value, signal).finally(() => checkSession(generation));
}

/** A preview's cached or in-flight overview may predate this kit_build request. */
export async function loadKitRequest(
	narratorId: string,
	requestId: string,
	signal: AbortSignal,
): Promise<GenUiKitRequest | null> {
	const { generation } = getAuthSnapshot();
	const key = overviewKey(generation, narratorId);
	const previous = overviews.get(key);
	// Let cards mounted together share one refresh, even for different historical IDs.
	// Only invalidate the entry we saw at mount, and only once per request in its TTL.
	await Promise.resolve();
	signal.throwIfAborted();
	checkSession(generation);
	if (previous && overviews.get(key) === previous && !previous.checkedRequests.has(requestId))
		overviews.delete(key);
	const reading = loadKitOverview(narratorId, signal);
	overviews.get(key)?.checkedRequests.add(requestId);
	const { request } = await reading;
	if (request?.id !== requestId) return null;
	if (
		(request.kind !== "build" && request.kind !== "update") ||
		(request.state !== "pending" && request.state !== "approved")
	)
		throw new Error("Invalid kit request");
	return request;
}

/** Call after anything that changes kit or request state, so the next read is fresh. */
export function forgetKitOverview(narratorId: string): void {
	overviews.delete(overviewKey(getAuthSnapshot().generation, narratorId));
}

// A kit is megabytes and every inline card needs it. Kept only for the kits on screen:
// two entries cover "this conversation" plus the one being switched away from.
const kits = new Map<string, Promise<UiRuntime>>();

async function loadKitBundle(narratorId: string, hash: string): Promise<UiRuntime> {
	const response = await authorizedFetch(`${base(narratorId)}/bundle`, {
		cache: "no-store",
		redirect: "error",
		signal: AbortSignal.timeout(30_000),
	});
	// JSON-escaped source can approach twice its byte size.
	const bundle = await json<GenUiKitBundle>(
		response,
		(LIMITS.bundleJsBytes + LIMITS.bundleCssBytes) * 2 + 64 * 1024,
	);
	if (typeof bundle.js !== "string" || typeof bundle.css !== "string")
		throw new Error("Invalid component kit bundle");
	return {
		runtimeJs: bundle.js,
		runtimeCss: bundle.css,
		kit: true,
		id: `kit:${bundle.hash || hash}`,
	};
}

/**
 * The runtime UI should render with.
 *
 * `prefer` is what a FINISHED call recorded: UI drawn with the built-in components keeps
 * using them after the workspace gains a project kit (and would be a row of unknown tags
 * otherwise). Without it, the workspace's current state decides: the project kit when one
 * is built, the built-in components when there is none.
 *
 * A reader who cannot see kit state at all (no write access) gets the built-in runtime.
 * A kit that exists but fails to load is an error, not a silent switch to components the
 * markup was never written for.
 */
export async function loadUiRuntime(
	narratorId: string,
	signal: AbortSignal,
	prefer?: "builtin" | "project",
): Promise<UiRuntime> {
	signal.throwIfAborted();
	const { generation } = getAuthSnapshot();
	let overview: KitOverview | undefined;
	if (prefer !== "builtin") {
		try {
			overview = await loadKitOverview(narratorId, signal);
		} catch (error) {
			if (signal.aborted) throw error;
		}
		// An old lookup must neither request the bundle with a new credential nor
		// silently replace the old user's UI with a built-in fallback.
		signal.throwIfAborted();
		checkSession(generation);
	}
	const hash = overview?.status.hash;
	if (!hash) return loadBuiltinRuntime(signal).finally(() => checkSession(generation));
	const key = JSON.stringify([generation, narratorId, hash]);
	let pending = kits.get(key);
	if (!pending) {
		pending = loadKitBundle(narratorId, hash);
		kits.set(key, pending);
		const created = pending;
		created.catch(() => {
			if (kits.get(key) === created) kits.delete(key);
		});
		if (kits.size > 2) kits.delete(kits.keys().next().value as string);
	}
	return unlessAborted(pending, signal).finally(() => checkSession(generation));
}

async function post(narratorId: string, action: "approve" | "dismiss", requestId: string) {
	forgetKitOverview(narratorId);
	return authorizedFetch(`${base(narratorId)}/${action}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ requestId }),
		redirect: "error",
		signal: AbortSignal.timeout(20_000),
	});
}

/** The user's confirmation that the agent may build or update the kit. */
export async function approveKitRequest(
	narratorId: string,
	requestId: string,
): Promise<KitOverview> {
	return json<KitOverview>(await post(narratorId, "approve", requestId), 256 * 1024);
}

export async function dismissKitRequest(narratorId: string, requestId: string): Promise<void> {
	const receipt = await json<{ dismissed?: boolean } | null>(
		await post(narratorId, "dismiss", requestId),
		16 * 1024,
	);
	if (receipt?.dismissed !== true) throw new Error("The kit request was not dismissed");
}

export interface KitDecisionState {
	/** `denied`: this reader may not decide on builds, so there is nothing to retry. */
	request: GenUiKitRequest | null | "loading" | "denied" | "loadFailed" | "failed";
	busy: boolean;
}

type KitListener = (state: KitDecisionState, saved?: boolean) => void;
const decisions = new Map<string, ReturnType<typeof kitDecision>>();

/** One authoritative read and one synchronous lock for the tool row, bar and dock. */
function kitDecision(key: string, narratorId: string, requestId: string) {
	const owner = getAuthSnapshot();
	const listeners = new Set<KitListener>();
	// The list may remove the card before the POST finishes. Keep only its receipt callback.
	const receipts = new Set<(saved: boolean) => void>();
	let state: KitDecisionState = { request: "loading", busy: false };
	let reading: AbortController | undefined;
	let disposed = false;
	const current = () => !disposed && owner === getAuthSnapshot();
	const publish = (next: KitDecisionState, saved = false) => {
		state = next;
		for (const listener of listeners) listener(state, saved);
	};
	const reload = (fresh = true, quiet = false) => {
		if (!current() || state.busy) return;
		reading?.abort();
		const controller = new AbortController();
		reading = controller;
		if (fresh) forgetKitOverview(narratorId);
		if (!quiet) publish({ request: "loading", busy: false });
		void loadKitRequest(narratorId, requestId, controller.signal).then(
			(request) => {
				if (current() && !controller.signal.aborted) publish({ request, busy: false });
			},
			(error) => {
				if (!current() || controller.signal.aborted) return;
				const denied = error instanceof ApiError && error.status === 403;
				publish({ request: denied ? "denied" : "loadFailed", busy: false });
			},
		);
	};
	const refreshOpen = (quiet: boolean) => {
		// Another session's or request's change does not grant access.
		if (quiet && state.request === "denied") return;
		if (state.request && (typeof state.request === "string" || state.request.state === "pending"))
			reload(true, quiet);
	};
	const handle = narratorWSManager.addListener(
		{
			types: [
				HUMAN_ATTENTION_CHANGED_WS_TYPE,
				"workspace_context_changed",
				"narrator_access_changed",
				"project_access_changed",
			],
		},
		(event) => {
			if (event.type === "workspace_context_changed") {
				if (event.narratorId === narratorId) reload();
			} else refreshOpen(event.type === HUMAN_ATTENTION_CHANGED_WS_TYPE);
		},
	);
	const disconnect = narratorWSManager.onConnectionChange((connected) => {
		if (connected) refreshOpen(false);
	});
	const disposeIfUnused = () => {
		// Recycling a row must not let a second copy submit during the same POST.
		if (listeners.size || state.busy || disposed) return;
		disposed = true;
		reading?.abort();
		narratorWSManager.removeListener(handle);
		disconnect();
		decisions.delete(key);
	};
	const submit = async (request: GenUiKitRequest, action: "approve" | "dismiss") => {
		if (!current() || state.busy || request !== state.request || request.state !== "pending")
			return;
		reading?.abort();
		publish({ request, busy: true });
		let result: GenUiKitRequest | null | "failed" = "failed";
		try {
			if (action === "approve") {
				const next = await approveKitRequest(narratorId, requestId);
				if (next.request?.id === requestId && next.request.state === "approved")
					result = next.request;
			} else {
				await dismissKitRequest(narratorId, requestId);
				result = null;
			}
		} catch {
			// Retry is a fresh GET only; never repeat a possibly successful authorization.
		} finally {
			if (current()) {
				forgetKitOverview(narratorId);
				publish({ request: result, busy: false }, result !== "failed");
				for (const finish of receipts) finish(result !== "failed");
			} else state = { request: null, busy: false };
			receipts.clear();
			disposeIfUnused();
		}
	};
	return {
		subscribe(listener: KitListener, inQueue: boolean) {
			// A newly projected request may have been checked in a different workspace
			// while its historical tool row was visible. Recheck a previous negative result.
			if (!reading || (inQueue && !state.request)) reload(inQueue);
			listeners.add(listener);
			listener(state);
			return {
				reload,
				submit,
				dispose(finish?: (saved: boolean) => void) {
					if (state.busy && finish) receipts.add(finish);
					listeners.delete(listener);
					disposeIfUnused();
				},
			};
		},
	};
}

export function watchKitRequest(
	narratorId: string,
	requestId: string,
	inQueue: boolean,
	listener: KitListener,
) {
	const { generation, userId } = getAuthSnapshot();
	const key = JSON.stringify([generation, userId, narratorId, requestId]);
	let decision = decisions.get(key);
	if (!decision) {
		decision = kitDecision(key, narratorId, requestId);
		decisions.set(key, decision);
	}
	return decision.subscribe(listener, inQueue);
}

export type GenUiFormAnswer =
	{ status: "submitted"; message: string; fields: Record<string, unknown> } | { status: "closed" };

/** Model-generated tool use IDs can repeat, even in one conversation. */
export function genUiFormKey(
	generation: number,
	narratorId: string,
	toolUseId: string,
	toolCallId: string,
) {
	return JSON.stringify([generation, narratorId, toolUseId, toolCallId]);
}

// Inline, expanded and explicit close share one lock and the same positive receipt.
const answering = new Set<string>();
const answered = new Set<string>();
const formListeners = new Set<() => void>();

export function subscribeFormAnswers(listener: () => void) {
	formListeners.add(listener);
	return () => formListeners.delete(listener);
}

export function formAnswerState(key?: string) {
	if (key && answering.has(key)) return "pending";
	if (key && answered.has(key)) return "answered";
}

/** One attempt only. A conflict is not permission to send the answer to chat. */
export async function answerGenUiForm(
	narratorId: string,
	toolUseId: string,
	answer: GenUiFormAnswer,
	signal: AbortSignal | undefined,
	toolCallId: string,
): Promise<"answered" | "not-waiting" | "duplicate"> {
	signal?.throwIfAborted();
	if (!toolCallId?.trim()) throw new Error("Missing form row identity");
	const { generation } = getAuthSnapshot();
	const key = genUiFormKey(generation, narratorId, toolUseId, toolCallId);
	if (formAnswerState(key)) return "duplicate";
	const query = `?toolCallId=${encodeURIComponent(toolCallId)}`;
	const account = new AbortController();
	const signals = [account.signal, AbortSignal.timeout(20_000)];
	if (signal) signals.push(signal);
	const combined = AbortSignal.any(signals);
	const unsubscribe = onTokenChange(() => account.abort());
	answering.add(key);
	try {
		for (const notify of formListeners) notify();
		const request = authorizedFetch(
			`/api/narrators/${encodeURIComponent(narratorId)}/gen-ui/form/${encodeURIComponent(toolUseId)}${query}`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(answer),
				redirect: "error",
				signal: combined,
			},
		).then(async (response) => {
			if (response.status === 409) {
				await response.body?.cancel();
				return "not-waiting" as const;
			}
			const receipt = await json<{ ok?: unknown } | null>(response, 16 * 1024);
			if (receipt?.ok !== true) throw new Error("Invalid form acknowledgement");
			return "answered" as const;
		});
		const result = await unlessAborted(request, combined);
		combined.throwIfAborted();
		checkSession(generation);
		if (result === "answered") {
			answered.add(key);
			if (answered.size > 100) answered.delete(answered.values().next().value as string);
		}
		return result;
	} finally {
		unsubscribe();
		answering.delete(key);
		for (const notify of formListeners) notify();
	}
}

/** Test seam: module caches must not leak between cases. */
export function resetUiRuntimeCachesForTest(): void {
	resetBuiltinRuntimeForTest();
	overviews.clear();
	kits.clear();
	answering.clear();
	answered.clear();
}
