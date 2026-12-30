import { useInternalFileViewer } from "@frontend/components/narrator/interaction/use-internal-file-viewer";
import { readLocalPref, useLocalPref } from "@frontend/hooks/useLocalPref";
import { ApiError, getAuthSnapshot, onTokenChange, request } from "@frontend/lib/api/client";
import { narratorsApi } from "@frontend/lib/api/narrators";
import { requestComposerAppend } from "@frontend/lib/composer-append-queue";
import {
	NarratorSubmissionReconciler,
	submissionFingerprint,
	SubmissionOutcomeUnknown,
} from "@frontend/lib/narrator-submission";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import {
	canvasHref,
	type CanvasRef,
	type CanvasViewOptions,
	isCanvasNarratorId,
	isCanvasRef,
	parseCanvasHref,
} from "@shared/canvas";
import { alwaysConfirmed, parseCanvasCommand } from "@shared/canvas-commands";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import {
	type GenUiRequestSubmission,
	readGenUiRequestFields,
	REQUEST_FIELD_LIMITS,
} from "@shared/gen-ui-request";
import { fileTargetFromHref } from "@shared/markdown-file-path";
import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { prepareCanvasCommand, type PreparedCommand } from "./canvas-commands";
import { useOpenCanvas, useViewConversation } from "./canvas-navigation";
import { readAppState, writeAppState } from "./preview-state";
import { previewIdentity, useCanvasView } from "./preview-target";
import {
	confirmedStatus,
	InvalidAnswer,
	loadCanvasRequest,
	loadRequest,
	matchesCanvas,
	RequestChanged,
	type RequestIdentity,
	RequestUnavailable,
	submitRequest,
} from "./request-client";
import { submissionFor } from "./request-state";

export interface CanvasAction {
	action?: unknown;
	value?: unknown;
	message?: unknown;
	fields?: unknown;
	input?: unknown;
	targetNarratorId?: unknown;
}

type ActionStatus =
	| "sending"
	| "sent"
	| "sentTo"
	| "commandDone"
	| "commandFailed"
	| "filled"
	| "request.answered"
	| "request.answeredElsewhere"
	| "noDecision"
	| "decisionChanged"
	| "contentChanged"
	| "actionFailed"
	| "formFailed"
	| "request.invalid"
	| "request.unavailable"
	| "sendUnavailable"
	| "sendUnknown"
	| "sendExpired"
	| "sendTooLong"
	| "sendFailed";

type Assignment = Pick<CanvasViewOptions, "requestId" | "assignmentVersion">;
type Attempt = RequestIdentity & { submission: GenUiRequestSubmission };
// Keep an unresolved click across an inline row being recycled. Never persist its answer.
const unresolved = new Map<string, Attempt>();
// A host can leave the virtual list while its action is in flight. Keep only the lock and
// last outcome in page memory; never evict an in-flight lock or share it across logins.
interface Outcome {
	status: ActionStatus;
	/** What was done or why it failed, for the statuses whose text names it. */
	detail?: string;
}
const outcomes = new Map<string, Outcome>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
onTokenChange(() => {
	unresolved.clear();
	outcomes.clear();
	for (const notify of listeners) notify();
});

function useActionStatus(key: string) {
	const outcome = useSyncExternalStore(
		subscribe,
		() => outcomes.get(key),
		() => undefined,
	);
	const busy = useMemo(
		() => ({
			get current() {
				return outcomes.get(key)?.status === "sending";
			},
		}),
		[key],
	);
	const setStatus = useCallback(
		(status: ActionStatus | null, detail?: string) => {
			outcomes.delete(key);
			if (status) outcomes.set(key, { status, detail });
			if (outcomes.size > 100) {
				for (const [entry, value] of outcomes) {
					if (value.status !== "sending") outcomes.delete(entry);
					if (outcomes.size <= 100) break;
				}
			}
			for (const notify of listeners) notify();
		},
		[key],
	);
	return { status: outcome?.status, detail: outcome?.detail, busy, setStatus };
}

/** The first request seen by a draft owns it, even if the server later offers another one. */
export class CanvasDecision {
	readonly key: string;
	private readonly draftKey?: string;
	private assignment: Assignment;
	discovery?: Promise<void>;

	constructor({ requestId, assignmentVersion }: Assignment = {}, stateKey?: string) {
		this.key = JSON.stringify(["canvas", stateKey, requestId, assignmentVersion]);
		this.draftKey = stateKey && this.key;
		this.assignment = { requestId, assignmentVersion };
		if (!this.bound && this.draftKey) {
			const draft = readAppState(this.draftKey);
			if (typeof draft?.requestId === "string" && typeof draft.assignmentVersion === "number")
				this.assignment = {
					requestId: draft.requestId,
					assignmentVersion: draft.assignmentVersion,
				};
		}
	}

	get bound() {
		return (
			this.assignment.requestId !== undefined || this.assignment.assignmentVersion !== undefined
		);
	}

	attemptKey(ref: CanvasRef, generation: number) {
		return JSON.stringify([generation, canvasHref(ref), this.key]);
	}

	bind({ requestId, assignmentVersion }: Required<Assignment>) {
		if (this.bound)
			return (
				this.assignment.requestId === requestId &&
				this.assignment.assignmentVersion === assignmentVersion
			);
		const values = this.restore();
		this.assignment = { requestId, assignmentVersion };
		if (values) this.persist(values);
		return true;
	}

	restore() {
		const draft = this.draftKey ? readAppState(this.draftKey) : null;
		if (
			!draft ||
			draft.requestId !== this.assignment.requestId ||
			draft.assignmentVersion !== this.assignment.assignmentVersion
		)
			return null;
		const { values } = draft;
		return values && typeof values === "object" && !Array.isArray(values)
			? (values as Record<string, unknown>)
			: null;
	}

	persist(values: Record<string, unknown>) {
		if (this.draftKey) writeAppState(this.draftKey, { ...this.assignment, values });
	}
}

/** Discover late requests on a gesture, but reconcile uncertain writes by exact question only. */
export async function answerCanvas(
	ref: CanvasRef,
	action: CanvasAction,
	signal: AbortSignal,
	sourceHash: string | undefined,
	decision = new CanvasDecision(),
): Promise<ActionStatus> {
	const message = action.message ?? "";
	const fields = readGenUiRequestFields(action.fields, message);
	if (!fields || typeof message !== "string") return "request.invalid";
	const owner = getAuthSnapshot();
	const checkOwner = () => {
		signal.throwIfAborted();
		if (getAuthSnapshot() !== owner) throw new RequestUnavailable();
	};
	const key = decision.attemptKey(ref, owner.generation);
	// A targeted notification may have queued another read behind the first empty result.
	while (decision.discovery) {
		await decision.discovery;
		checkOwner();
	}
	checkOwner();
	const previous = unresolved.get(key);
	if (
		previous &&
		!decision.bind({
			requestId: previous.requestId,
			assignmentVersion: previous.submission.assignmentVersion,
		})
	)
		return "decisionChanged";
	const detail = previous
		? await loadRequest(previous, signal)
		: await loadCanvasRequest(ref, signal);
	checkOwner();
	if (!detail) return decision.bound ? "decisionChanged" : "noDecision";
	if (!decision.bind(detail)) return "decisionChanged";
	if (previous) {
		if (confirmedStatus(detail, previous.submission)) {
			unresolved.delete(key);
			return "request.answered";
		}
		if (detail.status !== "open" || detail.revision !== previous.submission.revision) {
			unresolved.delete(key);
			return detail.status === "answered" ? "request.answeredElsewhere" : "decisionChanged";
		}
		if (!matchesCanvas(ref, detail)) throw new RequestUnavailable();
		if (detail.contentVersion !== previous.submission.contentVersion) {
			unresolved.delete(key);
			return "contentChanged";
		}
	}
	// Only the host knows which build supplied this gesture. Never substitute the latest hash.
	if (!sourceHash || !/^[0-9a-f]{64}$/.test(sourceHash) || detail.contentVersion !== sourceHash)
		return "contentChanged";
	const submission = submissionFor(
		key,
		detail,
		{ status: "submitted", fields, message },
		sourceHash,
	);
	const { requestId, narratorId, toolCallId } = detail;
	const attempt = { requestId, narratorId, toolCallId, submission };
	unresolved.set(key, attempt);
	if (unresolved.size > 100) unresolved.delete(unresolved.keys().next().value as string);
	const completed = (status: ActionStatus) => {
		if (unresolved.get(key) === attempt) unresolved.delete(key);
		return status;
	};
	const receipt = await submitRequest(detail, submission, signal).catch((error) => {
		// On a content conflict still check for a competing answer. On disk the source
		// can already differ even though the published hash hasn't been refreshed yet.
		if (error instanceof RequestChanged) return error;
		throw error;
	});
	checkOwner();
	if (receipt && !(receipt instanceof RequestChanged)) return completed("request.answered");
	const current = await loadRequest(attempt, signal);
	checkOwner();
	if (confirmedStatus(current, submission)) return completed("request.answered");
	if (!decision.bind(current) || current.revision !== submission.revision)
		return completed("decisionChanged");
	if (current.status === "answered") return completed("request.answeredElsewhere");
	if (current.status !== "open") return completed("decisionChanged");
	if (receipt instanceof RequestChanged || current.contentVersion !== sourceHash)
		return completed("contentChanged");
	return "formFailed";
}

const messages = new NarratorSubmissionReconciler({
	getItem: (key) => localStorage.getItem(key),
	setItem: (key, value) => localStorage.setItem(key, value),
	removeItem: (key) => localStorage.removeItem(key),
});

export async function sendCanvasMessage(
	ref: CanvasRef,
	target: string,
	text: string,
	signal: AbortSignal,
) {
	if (
		!isCanvasNarratorId(target) ||
		!text.trim() ||
		text.length > REQUEST_FIELD_LIMITS.text ||
		text.trimStart().startsWith("/")
	)
		throw new Error("Invalid canvas message");
	const owner = getAuthSnapshot();
	const href = canvasHref({ ...ref, targetNarratorId: target });
	const fingerprint = await submissionFingerprint(text);
	const current = () => owner === getAuthSnapshot() && !signal.aborted;
	if (!current()) throw new RequestUnavailable();
	await messages.submit({
		scope: JSON.stringify(["canvas", owner.userId ?? owner.generation, href, fingerprint]),
		fingerprint,
		send: async (clientSubmissionId) => {
			if (!current()) throw new SubmissionOutcomeUnknown();
			try {
				await request(`/narrators/${encodeURIComponent(target)}/messages`, {
					method: "POST",
					signal,
					redirect: "error",
					headers: { "X-NarraFork-Canvas": href },
					body: JSON.stringify({ message: text, clientSubmissionId }),
				});
			} catch (error) {
				// An unreadable success response is an uncertain write, not a refusal.
				if (error instanceof ApiError && error.status < 300) throw new SubmissionOutcomeUnknown();
				throw error;
			}
			return true;
		},
		receipt: (id) => {
			if (owner !== getAuthSnapshot()) throw new SubmissionOutcomeUnknown();
			return narratorsApi.getNarratorSubmissionReceipt(target, id, AbortSignal.timeout(10_000));
		},
		accepted: () => true,
		canRetry: current,
	});
}

/** The resource host owns the submission lock and result; replacing its iframe is not cancellation. */
export function useCanvasActions(
	narratorId: string,
	file: GenUiFileReference,
	sourceHash: string | undefined,
	stateKey?: string,
	formToolUseId?: string,
) {
	const { t } = useTranslation("narrator");
	const viewer = useInternalFileViewer({ narratorId, isWorkspacePreview: false, t });
	const openCanvas = useOpenCanvas();
	const viewConversation = useViewConversation();
	const {
		conversationId = narratorId,
		targetNarratorId,
		requestId,
		assignmentVersion,
	} = useCanvasView();
	const { toolUseId, toolCallId, canvasId, cwd, deviceId } = file;
	const ref = useMemo(
		() => ({ narratorId, toolUseId, toolCallId, canvasId }),
		[narratorId, toolUseId, toolCallId, canvasId],
	);
	const [owner] = useState(getAuthSnapshot);
	const decision = useMemo(
		() => new CanvasDecision({ requestId, assignmentVersion }, stateKey),
		[stateKey, requestId, assignmentVersion],
	);
	const { status, detail, setStatus, busy } = useActionStatus(
		JSON.stringify([
			owner.generation,
			owner.userId,
			decision.key,
			previewIdentity(ref),
			conversationId,
			targetNarratorId,
			formToolUseId,
		]),
	);
	const messageRoute = useCallback(
		(text: string, explicit?: unknown) => {
			const target = explicit === undefined ? (targetNarratorId ?? conversationId) : explicit;
			if (!isCanvasNarratorId(target) || text.length > REQUEST_FIELD_LIMITS.text) {
				setStatus(text.length > REQUEST_FIELD_LIMITS.text ? "sendTooLong" : "sendUnavailable");
				return null;
			}
			return {
				target,
				direct:
					narratorId === conversationId &&
					target === conversationId &&
					(targetNarratorId === undefined || targetNarratorId === conversationId),
			};
		},
		[narratorId, conversationId, targetNarratorId, setStatus],
	);

	// A plain canvas may already contain a draft when its first task arrives. Once seen,
	// pin that assignment before another window can close it and replace it with a new one.
	const discoverable = !!sourceHash && formToolUseId === undefined;
	useLayoutEffect(() => {
		if (!discoverable || decision.bound || !isCanvasRef(ref)) return;
		const pending = unresolved.get(decision.attemptKey(ref, owner.generation));
		if (pending) {
			decision.bind({
				requestId: pending.requestId,
				assignmentVersion: pending.submission.assignmentVersion,
			});
			return;
		}
		const controller = new AbortController();
		let queued = false;
		const discover = () => {
			if (decision.bound || getAuthSnapshot() !== owner) return;
			if (decision.discovery) {
				// A task may have arrived while the initial empty snapshot was in flight.
				queued = true;
				return;
			}
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
			decision.discovery = loadCanvasRequest(ref, signal)
				.then((detail) => {
					if (!signal.aborted && detail && owner === getAuthSnapshot()) decision.bind(detail);
				})
				.catch(() => {
					// A read-only preview doesn't require a request. The actual click rechecks access.
				})
				.finally(() => {
					if (controller.signal.aborted) return;
					decision.discovery = undefined;
					if (queued) {
						queued = false;
						discover();
					}
				});
		};
		// The preview already subscribes to its source. A global attention change has no
		// resource identity and must not fan out into a lookup for every visible canvas.
		const handle = narratorWSManager.addListener(
			{ types: ["canvas_request_changed"], narratorIds: [ref.narratorId] },
			(frame) => {
				if (ref.canvasId && frame.canvasId === ref.canvasId && frame.narratorId === ref.narratorId)
					discover();
			},
		);
		discover();
		return () => {
			controller.abort();
			decision.discovery = undefined;
			narratorWSManager.removeListener(handle);
		};
	}, [discoverable, decision, ref, owner]);

	const dispatch = useCallback(
		async (data: CanvasAction, confirmedTarget?: string, recipientName?: string) => {
			if (busy.current || getAuthSnapshot() !== owner || !isCanvasRef(ref)) return;
			// Waiting answers have a separate host confirmation and a tool-row-bound endpoint.
			if (formToolUseId !== undefined && (data.action === "submit" || data.action === "sendPrompt"))
				return;
			const text = typeof data.value === "string" ? data.value.trim() : "";
			if (data.action !== "submit" && (!text || text.length > 4096))
				return setStatus("actionFailed");
			if (data.action === "fillPrompt") {
				if (text.length > 4000) return setStatus("actionFailed");
				requestComposerAppend(conversationId, text);
				viewConversation(conversationId);
				return setStatus("filled");
			}
			if (data.action === "openFile") {
				const target = fileTargetFromHref(text, { cwd, deviceId });
				if (!target || target.deviceId !== deviceId || !viewer.canOpenReferencedFile)
					return setStatus("actionFailed");
				return viewer.handleOpenReferencedFile(target, {
					isCurrent: () => getAuthSnapshot() === owner,
				});
			}
			if (data.action === "openNarrator") {
				if (!isCanvasNarratorId(text)) return setStatus("actionFailed");
				return viewConversation(text);
			}
			if (data.action === "openCanvas") {
				const link = parseCanvasHref(text);
				if (
					!link ||
					(data.targetNarratorId !== undefined && !isCanvasNarratorId(data.targetNarratorId))
				)
					return setStatus("actionFailed");
				return openCanvas(link, { conversationId, targetNarratorId: data.targetNarratorId });
			}
			if (data.action !== "submit" && data.action !== "sendPrompt") return;
			let recipient: string | undefined;
			if (data.action === "sendPrompt") {
				const route = messageRoute(text, data.targetNarratorId);
				if (!route) return;
				if (confirmedTarget === undefined ? !route.direct : route.target !== confirmedTarget)
					return setStatus("sendUnavailable");
				recipient = route.target;
			}
			const signal = AbortSignal.timeout(45_000);
			setStatus("sending");
			const publish = (result: ActionStatus, detail?: string) => {
				if (getAuthSnapshot() === owner) setStatus(result, detail);
			};
			try {
				if (recipient) {
					await sendCanvasMessage(ref, recipient, text, signal);
					publish(recipientName ? "sentTo" : "sent", recipientName);
				} else publish(await answerCanvas(ref, data, signal, sourceHash, decision));
			} catch (error) {
				if (error instanceof InvalidAnswer) publish("request.invalid");
				else if (error instanceof RequestChanged) publish("contentChanged");
				else if (error instanceof SubmissionOutcomeUnknown)
					publish(error.reason === "expired" ? "sendExpired" : "sendUnknown");
				else if (
					error instanceof RequestUnavailable ||
					(error instanceof ApiError && [401, 403, 404, 410].includes(error.status))
				)
					publish(data.action === "submit" ? "request.unavailable" : "sendUnavailable");
				else publish(data.action === "submit" ? "formFailed" : "sendFailed");
			}
		},
		[
			ref,
			owner,
			busy,
			setStatus,
			conversationId,
			messageRoute,
			viewer,
			cwd,
			deviceId,
			openCanvas,
			viewConversation,
			decision,
			sourceHash,
			formToolUseId,
		],
	);
	const [actsDirectly, setActsDirectly] = useLocalPref("narrafork_canvas_actions");
	const isOwn = useMemo(() => {
		let inFlightOwnershipCheck: Promise<boolean> | undefined;
		const check = async () => {
			if (!owner.userId || owner !== getAuthSnapshot()) return false;
			let row = await narratorsApi.getNarrator(narratorId);
			// Like the server ACL, judge a subagent by its root, not its copied owner.
			if (row.type === "subagent") {
				if (!row.aclRootNarratorId) return false;
				row = await narratorsApi.getNarrator(row.aclRootNarratorId);
			}
			return owner === getAuthSnapshot() && row.ownerUserId === owner.userId;
		};
		return () => {
			inFlightOwnershipCheck ??= check()
				.catch(() => false)
				.finally(() => {
					inFlightOwnershipCheck = undefined;
				});
			return inFlightOwnershipCheck;
		};
	}, [narratorId, owner]);
	const inTree = useCallback(
		({ id, aclRootNarratorId }: Record<string, unknown>) =>
			id === narratorId || id === conversationId || aclRootNarratorId === narratorId,
		[narratorId, conversationId],
	);
	const mayReadMessages = useCallback(
		async (row: Record<string, unknown>) =>
			inTree(row) || (readLocalPref("narrafork_canvas_actions") && (await isOwn())),
		[inTree, isOwn],
	);
	/** A path or a command line per call, as in the viewer's own panels. No switch for that, but
	 * a canvas that someone else's agent wrote does not get to see what this viewer's sessions do. */
	const mayReadToolInputs = useCallback(
		async (row: Record<string, unknown>) => inTree(row) || (await isOwn()),
		[inTree, isOwn],
	);

	/** Look a clicked command up. Null when it cannot be done; the reason is on screen then. */
	const prepare = useCallback(
		async (data: CanvasAction) => {
			if (getAuthSnapshot() !== owner || !isCanvasRef(ref)) return null;
			const command = parseCanvasCommand(data.value, data.input);
			if (!command) {
				setStatus("actionFailed");
				return null;
			}
			setStatus(null);
			try {
				const [prepared, own] = await Promise.all([
					prepareCanvasCommand(
						command,
						(id, text) => sendCanvasMessage(ref, id, text, AbortSignal.timeout(45_000)),
						AbortSignal.timeout(15_000),
					),
					isOwn(),
				]);
				const remember = own && !alwaysConfirmed(command);
				return { prepared, remember, confirmed: remember && actsDirectly };
			} catch {
				if (getAuthSnapshot() === owner) setStatus("actionFailed");
				return null;
			}
		},
		[owner, ref, setStatus, isOwn, actsDirectly],
	);
	const runCommand = useCallback(
		async ({ run }: PreparedCommand, text: string) => {
			if (busy.current || getAuthSnapshot() !== owner) return;
			setStatus("sending");
			try {
				await run();
				if (getAuthSnapshot() === owner) setStatus("commandDone", text);
			} catch (error) {
				if (getAuthSnapshot() !== owner) return;
				const reason = error instanceof ApiError ? error.message : "";
				setStatus("commandFailed", reason ? `${text} (${reason})` : text);
			}
		},
		[busy, owner, setStatus],
	);
	/** A message to another session: its name, and whether the switch already confirms it. */
	const recipient = useCallback(
		async (target: string) => {
			const [name, own] = await Promise.all([
				narratorsApi.getNarrator(target).then(
					(row) => (row as { title?: string | null }).title || target,
					() => undefined,
				),
				isOwn(),
			]);
			return { name, remember: own, confirmed: own && !!name && actsDirectly };
		},
		[isOwn, actsDirectly],
	);
	return {
		dispatch,
		prepare,
		runCommand,
		recipient,
		mayReadMessages,
		mayReadToolInputs,
		actDirectly: setActsDirectly,
		status,
		detail,
		busy,
		decision,
		owner,
		viewer,
		conversationId,
		targetNarratorId,
		messageRoute,
	};
}
