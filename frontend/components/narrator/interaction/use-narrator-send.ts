import { describeApiError } from "@frontend/lib/api-error";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { notifications } from "@mantine/notifications";
import {
	type ComposerDocument,
	composerDocumentText,
	parseComposerDocument,
} from "@shared/composer-document";
import { normalizeFastModeOverride } from "@shared/fast-mode";
import type { FileReference } from "@shared/file-reference";
import type { SavedRecording } from "@shared/request-recording";
import { toolDisplayName } from "@shared/tool-display-name";
import type { TFunction } from "i18next";
import type React from "react";
import {
	createElement,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { api, type BufferMessageSummary, isAbortError } from "../../../lib/api";
import { getToken } from "../../../lib/api/client";
import {
	NarratorSubmissionReconciler,
	submissionFingerprint,
	SubmissionOutcomeUnknown,
} from "../../../lib/narrator-submission";
import { narratorWSManager } from "../../../lib/narrator-ws-manager";
import { hasSendableComposerContent } from "../composer/composer-send-gate";
import {
	clearDraftImageAttachments,
	getComposerAssetId,
	retainInterruptedDraftAttachments,
} from "../composer/draft-image-attachments";
import { editFileReferenceInput, trimFileReferenceInput } from "../composer/file-reference-input";
import {
	persistNarratorInputDraft,
	readNarratorInputDraft,
} from "../composer/narrator-draft-storage";
import type { NarratorComposerHandle } from "../composer/NarratorComposer";
import type { QueueMode } from "../composer/SendOptionsSplitButton";
import { revokeContentBlockPreviewUrls } from "../narrator-message-helpers";
import type { ContentBlock } from "../narrator-panel-types";
import type { BooleanOverride, DangerReflectionOverride } from "./reflection-types";

/** Manifest order is the upload binding; duplicate filenames are never identity. */
export function snapshotComposerFiles(
	document: ComposerDocument | undefined,
	images: File[],
	textFiles: File[],
	media: File[] = [],
): { images: File[]; textFiles: File[]; media: File[] } | undefined {
	if (!document) return { images: [...images], textFiles: [...textFiles], media: [...media] };
	const byId = new Map(
		[...images, ...textFiles, ...media].map((file) => [getComposerAssetId(file), file]),
	);
	const snapshot = { images: [] as File[], textFiles: [] as File[], media: [] as File[] };
	for (const asset of document.assets) {
		const file = byId.get(asset.id);
		if (!file || file.name !== asset.name || file.size !== asset.size) return undefined;
		const source = asset.kind === "image" ? images : asset.kind === "textFile" ? textFiles : media;
		if (
			!source.includes(file) ||
			((asset.kind === "audio" || asset.kind === "video") &&
				!file.type.startsWith(`${asset.kind}/`))
		)
			return undefined;
		(asset.kind === "image"
			? snapshot.images
			: asset.kind === "textFile"
				? snapshot.textFiles
				: snapshot.media
		).push(file);
	}
	return snapshot;
}

/** Subset of a send response that indicates a buffered (queued) message. */
export type BufferedSendResult = {
	buffered?: boolean;
	id?: string;
	bufferedAt?: string;
	/** Set when a busy `/goal` was queued; used to show a "queued task" toast. */
	specGoalQueued?: boolean;
	/** The protected task text carried by a queued `/goal`. */
	objective?: string;
	/** `outline` when the session keeps its tasks in the outline (outline P2 PR 5). */
	taskBackend?: "outline" | "steps";
};

/** Live sending/upload progress surfaced to the composer + cancel button. */
export interface NarratorSendingState {
	attachmentCount: number;
	progress: number | null;
	canCancel: boolean;
}

interface CurrentUserLike {
	id?: string | number;
	username?: string;
	avatarColor?: string | null;
	avatarImageId?: string | null;
}

interface NarratorLike {
	cwd?: string | null;
	model?: string | null;
	systemPrompt?: string | null;
	permissionMode?: string | null;
	reasoningEffort?: string | null;
	fastModeOverride?: unknown;
	relaxedPlan?: unknown;
	planReflectionAutoApproveOverride?: unknown;
	dangerReflectionOverride?: unknown;
	questionReflectionOverride?: unknown;
}

export interface UseNarratorSendOptions {
	narratorId: string;
	/** False for hidden dock tabs and workspace previews which unmount the composer. */
	composerVisible?: boolean;
	composerRef: React.RefObject<NarratorComposerHandle | null>;

	// Attachments (owned by useComposerAttachments, shared with the composer).
	attachedImages: File[];
	attachedTextFiles: File[];
	attachedMedia?: File[];
	clearAttachedFilesAndDraft: () => void;

	// Shared send guard (also read by the composer's disabled state).
	sendingRef: React.RefObject<boolean>;
	/** Set synchronously when a file is enqueued, before asynchronous resize/validation. */
	ingestingRef?: React.RefObject<boolean>;
	/** Pending IndexedDB recovery may still add files referenced by the current draft. */
	attachmentsHydrating?: boolean;
	attachmentsRestoreFailed?: boolean;

	// Queue buffer (owned by the WS layer).
	setQueuedMessages: React.Dispatch<React.SetStateAction<BufferMessageSummary[]>>;
	reconcileBufferedMessages: () => void;

	// Scroll + narrator/session state derived in the panel.
	scrollToBottom: (instant?: boolean) => void;
	isActive: boolean;
	showCompactQueueChoice: boolean;
	canRetryLastUserMessage: boolean;
	canContinueNarrator: boolean;
	fetchedNarrator: NarratorLike | null | undefined;
	narrator: NarratorLike | null | undefined;
	currentUser: CurrentUserLike | null | undefined;
	enterQueueMode: "turn" | "tool" | "interrupt";
	ctrlEnterQueueMode: "turn" | "tool" | "interrupt";

	// Mutations / infra passed from the panel.
	createNarrator: {
		mutateAsync: (input: Record<string, unknown>) => Promise<{ id: string }>;
	};
	interruptNarrator: {
		mutateAsync: (input: { id: string; waitForIdle?: boolean }) => Promise<unknown>;
	};
	registerSubmitToNarrator: ((fn: (text: string) => void) => (() => void) | undefined) | undefined;
	setNarratorWorking: () => void;
	navigateToNarrator: (narratorId: string) => void;

	/**
	 * Client-side slash commands mirroring the manual controls: `/fork` forks
	 * from the latest message (its right-click fork action), `/compact` triggers
	 * a compaction (the context-ring "compact now" action). The panel supplies
	 * both; an absent handler turns the command into a no-op.
	 */
	onForkCommand?: () => void;
	onCompactCommand?: () => void;
	onModelTraceStarted?: (narratorId: string) => void;
	onRequestRecordingSaved?: (recording: SavedRecording) => void;

	normalizeBooleanOverride: (value: unknown) => BooleanOverride;
	normalizeDangerReflectionOverride: (value: unknown) => DangerReflectionOverride;
	t: TFunction<"narrator">;
}

export interface UseNarratorSendResult {
	sendingState: NarratorSendingState | null;
	isSending: boolean;
	cancelSending: () => void;
	reportUploadProgress: (fraction: number) => void;
	handleSend: () => Promise<void>;
	handleSendRef: React.RefObject<() => void | Promise<void>>;
	handleSendWithModeRef: React.RefObject<
		(mode: "turn" | "tool" | "interrupt") => void | Promise<void>
	>;
	ctrlEnterQueueModeRef: React.RefObject<"turn" | "tool" | "interrupt">;
	composerSendWithMode: (mode: "turn" | "tool" | "interrupt") => void;
	forwardTextToNarrator: (text: string) => void;
	handleRetry: () => Promise<void>;
	handleContinue: () => Promise<void>;
}

/** One composer send, tracked so an owner change can tell an unsent upload from a delivered one. */
interface ComposerSendRecord {
	controller: AbortController;
	userId: string | null;
	narratorId: string;
	/** The composer text when the send started; the draft that acceptance should clear. */
	composerText: string;
	files: { images: File[]; textFiles: File[]; media: File[] };
	/** The whole request body has left the browser, so aborting can no longer un-send it. */
	bodySent: boolean;
	/** The owner changed after the body was sent: the request was left to finish on its own. */
	detached: boolean;
	/** False while the request is not this narrator's message (e.g. idle `/new`). */
	detachable: boolean;
}

/** Source id of the clear written for a send accepted after its composer went away. */
const DELIVERED_SEND_DRAFT_SOURCE = "delivered-send";

/**
 * "Result unknown" plus the failure behind it (a cut connection, a gateway error, an
 * unreadable receipt), so a send that keeps failing the same way says why.
 */
export function submissionUnknownMessage(
	error: SubmissionOutcomeUnknown,
	t: TFunction,
): React.ReactNode {
	if (error.cause === undefined) return t(error.message);
	const cause = describeApiError(error.cause, t).message;
	return createElement(
		"div",
		null,
		t(error.message),
		createElement("div", { style: { marginTop: 4 } }, t("submissionReceipt_cause", { cause })),
	);
}

/**
 * Clear the stored draft of a send the server accepted after its composer was
 * switched away, but only while that draft still holds what was sent. Anything
 * typed since (here or on another device) is newer than the send and stays.
 * A composer of this narrator that is mounted elsewhere follows the server clear
 * through its `draft_changed` event.
 */
async function clearDeliveredDraft(record: ComposerSendRecord) {
	const { userId, narratorId } = record;
	const sent = record.composerText.trim();
	if (!userId) return;
	// Typing since the send (possibly not yet synced) is mirrored here first.
	const typedSince = () => {
		const local = readNarratorInputDraft(userId, narratorId).text.trim();
		return !!local && local !== sent;
	};
	if (typedSince()) return;
	try {
		const draft = await api.getNarratorDraft(narratorId, AbortSignal.timeout(15_000));
		if ((draft.hasDraft && draft.text.trim() !== sent) || typedSince()) return;
		/*
		 * Only text is compared with the send, so only a text-only draft is surely what
		 * was sent: its clear claims to continue it (the base revision), and open views
		 * follow without a "replaced by another tab or device" offer. A draft holding
		 * references or attachments may carry ones added after the send, so its clear
		 * claims nothing and those views keep offering it back.
		 */
		const textOnly = !draft.fileReferences?.length && !draft.composerDocument?.assets.length;
		const cleared = draft.hasDraft
			? await api.updateNarratorDraft(
					narratorId,
					"",
					DELIVERED_SEND_DRAFT_SOURCE,
					[],
					undefined,
					textOnly ? draft.revision : undefined,
				)
			: draft;
		if (typedSince()) return;
		persistNarratorInputDraft(userId, narratorId, "", cleared.revision, cleared.updatedAt, [], {
			text: "",
			fileReferences: [],
		});
		await clearDraftImageAttachments(userId, narratorId);
	} catch {
		// The draft stays. A leftover copy of sent text is recoverable; deleting text is not.
	}
}

/**
 * The narrator's send subsystem, extracted whole from NarratorPanel: the
 * in-flight sending state + upload-progress throttle + cancel, the buffered-send
 * reconciliation (`applyBufferedSendResult`), the optimistic `submitMessage`, the
 * `doSendBuffered` composer path, the mode-aware `handleSendWithMode` (with its
 * `/new` spawn, `/fork` and `/compact` control commands, and compact-queue
 * branches), the dock-bridge `forwardTextToNarrator`,
 * and the retry/continue actions.
 *
 * Kept lifted (called from the panel) rather than pushed into a single child:
 * its inputs (`composerRef`, attachments, scroll, the shared `sendingRef`) and
 * outputs (the stable send refs consumed by `useQueuedMessageActions`) are shared
 * across the composer, the queue actions, and the panel's dock bridge.
 */
export function useNarratorSend(options: UseNarratorSendOptions): UseNarratorSendResult {
	const {
		narratorId,
		composerRef,
		attachedImages,
		attachedTextFiles,
		attachedMedia = [],
		clearAttachedFilesAndDraft,
		sendingRef,
		setQueuedMessages,
		reconcileBufferedMessages,
		scrollToBottom,
		isActive,
		showCompactQueueChoice,
		canRetryLastUserMessage,
		canContinueNarrator,
		fetchedNarrator,
		narrator,
		currentUser,
		enterQueueMode,
		ctrlEnterQueueMode,
		createNarrator,
		registerSubmitToNarrator,
		setNarratorWorking,
		navigateToNarrator,
		onForkCommand,
		onCompactCommand,
		onModelTraceStarted,
		normalizeBooleanOverride,
		normalizeDangerReflectionOverride,
		t,
	} = options;

	const ingestingRef = options.ingestingRef;
	const blockWhileIngesting = useCallback(() => {
		if (options.attachmentsRestoreFailed) {
			notifications.show({ color: "yellow", message: t("composerAttachmentsRestoreFailed") });
			return true;
		}
		if (options.attachmentsHydrating) {
			notifications.show({ color: "yellow", message: t("composerRestoringAssets") });
			return true;
		}
		if (!ingestingRef?.current) return false;
		notifications.show({ color: "yellow", message: t("composerAttachmentsProcessing") });
		return true;
	}, [ingestingRef, options.attachmentsHydrating, options.attachmentsRestoreFailed, t]);
	const recordingSavedRef = useRef(options.onRequestRecordingSaved);
	recordingSavedRef.current = options.onRequestRecordingSaved;
	const [sendingState, setSendingState] = useState<NarratorSendingState | null>(null);
	const isSending = sendingState !== null;
	// A scope is a particular mount/owner, not just an id: A -> B -> A must not
	// make A's first request current again. It also isolates account switches.
	const userId = currentUser?.id == null ? null : String(currentUser.id);
	const composerVisible = options.composerVisible !== false;
	const sendScope = useMemo(
		() => ({ narratorId, userId, composerVisible }),
		[narratorId, userId, composerVisible],
	);
	const currentSendScopeRef = useRef<typeof sendScope | null>(sendScope);
	currentSendScopeRef.current = sendScope;
	const isCurrentSendScope = useCallback(
		() => currentSendScopeRef.current === sendScope,
		[sendScope],
	);
	// AbortController for the in-flight send request; used by cancel and unmount.
	const sendAbortRef = useRef<AbortController | null>(null);
	const composerSendRef = useRef<ComposerSendRecord | null>(null);
	const clearAttachedFilesRef = useRef(clearAttachedFilesAndDraft);
	clearAttachedFilesRef.current = clearAttachedFilesAndDraft;
	useLayoutEffect(() => {
		currentSendScopeRef.current = sendScope;
		setSendingState(null);
		sendingRef.current = false;
		return () => {
			if (currentSendScopeRef.current === sendScope) currentSendScopeRef.current = null;
			const controller = sendAbortRef.current;
			const record = composerSendRef.current;
			sendAbortRef.current = null;
			composerSendRef.current = null;
			sendingRef.current = false;
			if (record && record.controller === controller && record.detachable && record.bodySent) {
				// The server already has the whole message: aborting now only hides the
				// outcome, so a send it accepts would leave its text behind as a draft.
				record.detached = true;
				return;
			}
			if (controller && record && sendScope.userId) {
				// IndexedDB intentionally excludes large files. Preserve the live Files
				// before aborting, so returning to this narrator can recover them too.
				retainInterruptedDraftAttachments(
					sendScope.userId,
					sendScope.narratorId,
					record.files.images,
					record.files.textFiles,
					record.files.media,
				);
			}
			controller?.abort();
		};
	}, [sendScope, sendingRef]);

	/**
	 * A detached send finished: the server accepted it after its composer was
	 * switched away. Clear the draft it came from, never anything typed since.
	 */
	const settleDetachedSend = (record: ComposerSendRecord) => {
		if (!record.detached) return;
		const current = currentSendScopeRef.current;
		if (current && current.userId !== record.userId) return;
		if (
			current?.narratorId === record.narratorId &&
			current.composerVisible &&
			composerRef.current
		) {
			// Switched back already: the mounted composer owns the draft and its sync.
			if (composerRef.current.getText() !== record.composerText) return;
			composerRef.current.clearTextAndDraft();
			clearAttachedFilesRef.current();
			return;
		}
		void clearDeliveredDraft(record);
	};
	/** A detached send failed: keep its large Files for the next visit, as a cancel would. */
	const retainDetachedFiles = (record: ComposerSendRecord) => {
		if (!record.detached || !record.userId) return;
		const { images, textFiles, media } = record.files;
		retainInterruptedDraftAttachments(record.userId, record.narratorId, images, textFiles, media);
	};
	// Throttle progress updates to whole-percent changes to avoid re-render storms.
	const lastProgressPercentRef = useRef(-1);
	const reportUploadProgress = useCallback(
		(fraction: number) => {
			const record = composerSendRef.current;
			if (record && fraction >= 1 && !record.controller.signal.aborted) record.bodySent = true;
			if (!isCurrentSendScope() || sendAbortRef.current?.signal.aborted) return;
			const percent = Math.min(100, Math.max(0, Math.round(fraction * 100)));
			if (percent === lastProgressPercentRef.current) return;
			lastProgressPercentRef.current = percent;
			setSendingState((prev) => (prev ? { ...prev, progress: fraction } : prev));
		},
		[isCurrentSendScope],
	);
	const cancelSending = useCallback(() => {
		sendAbortRef.current?.abort();
	}, []);

	const startModelTrace = useCallback(
		async (command: string) => {
			const args = command.trim().toLowerCase().split(/\s+/).slice(1);
			const aliases = new Map([
				["-f", "--fork"],
				["-c", "--calibrate"],
				["-s", "--single"],
			]);
			const flags = new Set(args.map((flag) => aliases.get(flag) ?? flag));
			if (
				flags.size !== args.length ||
				(flags.has("--single") && flags.has("--calibrate")) ||
				[...flags].some((flag) => !["--fork", "--calibrate", "--single"].includes(flag))
			) {
				throw new Error(t("modelTraceUsage"));
			}
			const result = await api.startModelTrace(narratorId, {
				fork: flags.has("--fork"),
				calibrate: !flags.has("--single"),
			});
			if (!isCurrentSendScope()) return;
			if (onModelTraceStarted) onModelTraceStarted(result.id);
			else navigateToNarrator(result.id);
		},
		[narratorId, onModelTraceStarted, navigateToNarrator, t, isCurrentSendScope],
	);

	const applyBufferedSendResult = useCallback(
		(
			result: BufferedSendResult | null | undefined,
			text: string,
			imageCount: number,
			priority?: boolean,
			fileReferences?: FileReference[],
			queueMode: QueueMode = priority ? "tool" : "turn",
		) => {
			if (!result?.buffered || !result.id) return false;

			const queuedMessage: BufferMessageSummary = {
				id: result.id,
				text,
				bufferedAt: result.bufferedAt ?? new Date().toISOString(),
				imageCount,
				fileReferences,
				creator:
					currentUser?.id && currentUser?.username
						? {
								id: String(currentUser.id),
								username: String(currentUser.username),
								avatarColor: currentUser.avatarColor ?? null,
								avatarImageId: currentUser.avatarImageId ?? null,
							}
						: null,
				priority: priority || undefined,
				queueMode,
			};

			setQueuedMessages((prev) => {
				if (prev.some((m) => m.id === queuedMessage.id)) return prev;
				if (!priority) return [...prev, queuedMessage];
				// Guidance is FIFO within the priority lane, not a prepend stack.
				const nextStepIndex = prev.findIndex(
					(m) => (m.queueMode ?? (m.priority ? "tool" : "turn")) === "turn",
				);
				const index = nextStepIndex < 0 ? prev.length : nextStepIndex;
				return [...prev.slice(0, index), queuedMessage, ...prev.slice(index)];
			});

			// A busy `/goal` is queued rather than applied immediately; tell the user
			// the protected task will be added once the queued command is consumed.
			if (result.specGoalQueued) {
				notifications.show({
					title:
						result.taskBackend === "outline"
							? t("spec.outlineGoalQueued")
							: result.taskBackend === "steps"
								? t("spec.stepsGoalQueued")
								: t("spec.specGoalQueued"),
					message: result.objective ?? undefined,
					color: "blue",
					autoClose: 4000,
				});
			}

			// Reconcile with the authoritative queue, but guarded: if the narrator
			// consumed this (priority) message and broadcast buffer_consumed while the
			// GET was in flight, the epoch guard drops the stale pre-consume snapshot
			// so the message doesn't reappear in the "pending" area.
			reconcileBufferedMessages();

			return true;
		},
		[currentUser, setQueuedMessages, reconcileBufferedMessages, t],
	);

	const submissionReconciler = useRef<NarratorSubmissionReconciler | null>(null);
	if (!submissionReconciler.current)
		submissionReconciler.current = new NarratorSubmissionReconciler(
			typeof localStorage === "undefined" ? undefined : localStorage,
		);
	const receiptReconciler = submissionReconciler.current;
	/** The snapshot and ID survive an unknown response; only a receipt can authorize retry. */
	const sendMessageWithReceipt = async (...args: Parameters<typeof api.sendNarratorMessage>) => {
		const token = getToken();
		const files = (values: File[] | undefined) =>
			values?.map((file) => ({
				name: file.name,
				size: file.size,
				type: file.type,
				lastModified: file.lastModified,
			}));
		const queueMode = args[9] ?? (args[8] ? "interrupt" : args[4] ? "tool" : "turn");
		const fingerprint = await submissionFingerprint({
			message: args[1],
			images: files(args[2]) ?? [],
			textFiles: files(args[3]) ?? [],
			media: files(args[11]) ?? [],
			priority: queueMode !== "turn",
			fileReferences: args[7] ?? [],
			interrupt: queueMode === "interrupt",
			queueMode,
			composerDocument: args[10]?.composerDocument,
		});
		return receiptReconciler.submit({
			scope: JSON.stringify([userId, args[0]]),
			fingerprint,
			send: (clientSubmissionId) => {
				if (getToken() !== token) throw new SubmissionOutcomeUnknown();
				const snapshot = [...args] as Parameters<typeof api.sendNarratorMessage>;
				snapshot[10] = { ...args[10], clientSubmissionId };
				return api.sendNarratorMessage(...snapshot);
			},
			receipt: (id) => {
				if (getToken() !== token) throw new SubmissionOutcomeUnknown();
				return api.getNarratorSubmissionReceipt(args[0], id, AbortSignal.timeout(10_000));
			},
			accepted: (receipt) => ({
				buffered: true,
				id: receipt.id,
				bufferedAt: receipt.bufferedAt,
				state: receipt.state,
			}),
			canRetry: () => !args[6]?.aborted && getToken() === token,
		});
	};

	// --- Send / retry message ---
	/**
	 * Send as a new turn on an idle narrator.
	 *
	 * Preserve explicit queue intent even when the UI reports idle: a stopped
	 * narrator can still have pending messages, or can become active before the
	 * request arrives. `priority` also opts out of waiting for running compaction;
	 * that branch deliberately does not forward `interrupt`.
	 */
	const submitMessage = async (
		msg: string,
		images: File[] = [],
		textFiles: File[] = [],
		signal?: AbortSignal,
		priority?: boolean,
		fileReferences: FileReference[] = [],
		interrupt?: boolean,
		queueMode: QueueMode = interrupt ? "interrupt" : priority ? "tool" : "turn",
		composerDocument?: ComposerDocument,
		media: File[] = [],
	) => {
		if (REMOTE_BUILD) {
			// Leave 1 MiB for multipart boundaries, filenames and transport metadata.
			const metadataBytes = new TextEncoder().encode(
				JSON.stringify({ text: msg, fileReferences, composerDocument }),
			).byteLength;
			const fileBytes = [...images, ...textFiles, ...media].reduce(
				(bytes, file) => bytes + file.size,
				0,
			);
			if (metadataBytes + fileBytes > 7 * 1024 * 1024)
				throw new Error(t("remote:attachmentTooLarge"));
		}
		if (interrupt) priority = true;
		const optimisticBlocks: ContentBlock[] = [
			...fileReferences.map((reference) => ({ type: "file_reference", reference })),
			...images.map((f) => ({
				type: "image",
				filename: f.name,
				mediaType: f.type,
				previewUrl: URL.createObjectURL(f),
			})),
			...textFiles.map((f) => ({
				type: "text_file",
				filename: f.name,
				size: f.size,
			})),
			...media.map((file) => ({
				type: file.type.startsWith("video/") ? "video" : "audio",
				filename: file.name,
				mediaType: file.type,
				size: file.size,
				previewUrl: URL.createObjectURL(file),
			})),
			{ type: "text", text: msg },
		];
		scrollToBottom(true);
		try {
			const result = await sendMessageWithReceipt(
				narratorId,
				msg,
				images.length > 0 ? images : undefined,
				textFiles.length > 0 ? textFiles : undefined,
				priority,
				reportUploadProgress,
				signal,
				fileReferences,
				interrupt,
				queueMode,
				composerDocument ? { composerDocument } : undefined,
				media.length ? media : undefined,
			);
			if (!isCurrentSendScope()) return;
			// Handle /load tool response — not a real message, just a tool load confirmation
			if (result?.loaded) {
				const toolName = toolDisplayName(result.toolName ?? "tool");
				notifications.show({
					title: result.alreadyLoaded ? t("toolAlreadyLoaded") : t("toolLoaded"),
					message: toolName,
					color: result.alreadyLoaded ? "yellow" : "green",
				});
			} else if (result?.type === "bash" && result?.id) {
				// /bash command — WS broadcasts will provide real messages
				scrollToBottom(true);
			} else if (result?.specGoal) {
				// /goal added a protected task; the real user message arrives via WS.
				const words = result.taskBackend ?? "spec";
				notifications.show({
					title: result.added ? t(`spec.${words}GoalAdded`) : t(`spec.${words}GoalExists`),
					message: result.objective ?? undefined,
					color: result.added ? "green" : "yellow",
					autoClose: 4000,
				});
				// /goal now launches a Spec continuation. Mirror normal sends' optimistic
				// working state so a missed early WS frame cannot make the loop look idle.
				if (result.started) {
					setNarratorWorking();
					setTimeout(() => narratorWSManager.checkSync(narratorId), 500);
				}
				scrollToBottom(true);
			} else if (result?.buffered) {
				// Message was buffered — show it in the queue immediately.
				// The WS buffer_set event can be missed when the subscription is not
				// fully caught up, so also reconcile with REST.
				applyBufferedSendResult(result, msg, images.length, priority, fileReferences, queueMode);
				scrollToBottom(true);
			} else if (result?.id) {
				// Normal message — set narrator status to "working" optimistically.
				// This guards against the race where the WS subscribe message hasn't
				// been processed by the server yet when the backend broadcasts the
				// status_change event.
				setNarratorWorking();
				// Safety net: trigger a sync_check shortly after sending so that
				// even if the WS subscription was delayed, we catch up on any
				// missed events from the server.
				setTimeout(() => narratorWSManager.checkSync(narratorId), 500);
			}
		} catch (err) {
			// The request may have reached the server even when the response was lost.
			// Never force the narrator back to idle; reconcile from the authoritative session.
			void narratorWSManager.checkSync(narratorId);
			throw err;
		} finally {
			revokeContentBlockPreviewUrls(optimisticBlocks);
		}
	};

	/** Shared logic for sending a buffered message (normal or priority). */
	const doSendBuffered = async (
		msg: string,
		priority?: boolean,
		signal?: AbortSignal,
		references?: FileReference[],
		interrupt?: boolean,
		queueMode: QueueMode = interrupt ? "interrupt" : priority ? "tool" : "turn",
		composerDocument?: ComposerDocument,
		attachmentSnapshot?: { images: File[]; textFiles: File[]; media: File[] },
		preserveComposerDraft = false,
	): Promise<boolean> => {
		if (interrupt) priority = true;
		const draft = trimFileReferenceInput({
			text: composerRef.current?.getText() ?? "",
			fileReferences: composerRef.current?.getFileReferences() ?? [],
			composerDocument: composerRef.current?.getDocument?.(),
		});
		if (!attachmentSnapshot)
			composerDocument ??= draft.text === msg ? draft.composerDocument : undefined;
		const fileReferences = references ?? (draft.text === msg ? draft.fileReferences : []);
		const files =
			attachmentSnapshot ??
			snapshotComposerFiles(composerDocument, attachedImages, attachedTextFiles, attachedMedia);
		if (!files) throw new Error(t("composerMissingAssets"));
		const images = files.images;
		const textFiles = files.textFiles;
		const result = await sendMessageWithReceipt(
			narratorId,
			msg,
			images.length > 0 ? images : undefined,
			textFiles.length > 0 ? textFiles : undefined,
			priority,
			reportUploadProgress,
			signal,
			fileReferences,
			interrupt,
			queueMode,
			composerDocument ? { composerDocument } : undefined,
			files.media.length ? files.media : undefined,
		);
		if (!isCurrentSendScope()) return false;
		const buffered = applyBufferedSendResult(
			result,
			msg,
			images.length,
			priority,
			fileReferences,
			queueMode,
		);
		if (!preserveComposerDraft) {
			composerRef.current?.hideTextForSend();
			composerRef.current?.commitDraftAfterSend();
			clearAttachedFilesAndDraft();
		}
		// Both buffered (202) and direct (201) sends expose accepted content.
		scrollToBottom(true);
		return buffered;
	};

	/**
	 * Latest `doSendBuffered`, for callers registered once with the dock bridge.
	 *
	 * `doSendBuffered` is redefined every render (it closes over the live
	 * attachments), so a bridge that captured it directly would keep calling a
	 * stale closure with stale attachment state.
	 */
	const doSendBufferedRef = useRef(doSendBuffered);
	doSendBufferedRef.current = doSendBuffered;

	/**
	 * Core send handler. When the narrator is active, `mode` selects the queue
	 * behavior:
	 *   - "turn": normal queue — wait for the current turn to finish
	 *   - "tool": priority queue — cut in after the current tool call completes
	 *   - "interrupt": priority queue + immediate interrupt (auto-resume consumes it)
	 *
	 * An idle narrator that is COMPACTING is a third state, not a busy one: there is
	 * no turn to cut into, but starting one now would race the summary that is about
	 * to replace the history. The server queues it by default and consumes the queue
	 * when the compact settles, so the only meaningful choice is wait-or-not — which
	 * is what the compact queue modes (see SendOptionsSplitButton) offer. `mode` maps
	 * onto it as "turn" = wait, anything else = run now (`priority` opts out of the
	 * server-side queue).
	 *
	 * When fully idle, preserve `mode` for any pending queue or newer server-side
	 * turn: only primary narrators carry the hard-interrupt intent. `/new` while
	 * active always uses the normal queue regardless of mode — spawning a new
	 * narrator should not interrupt the current turn.
	 */
	const handleSendWithMode = async (mode: "turn" | "tool" | "interrupt") => {
		if (!composerVisible || !isCurrentSendScope() || blockWhileIngesting()) return;
		// IndexedDB can finish before the composer adopts the files. Accepting a text-only
		// snapshot here would also clear those unsent files from the draft.
		if (composerRef.current?.hasPendingAttachmentLayout?.()) {
			notifications.show({ color: "yellow", message: t("composerRestoringAssets") });
			return;
		}
		const composerText = composerRef.current?.getText() ?? "";
		const liveDocument = composerRef.current?.getDocument?.();
		const document = liveDocument ? parseComposerDocument(liveDocument) : undefined;
		const {
			text: msg,
			fileReferences,
			composerDocument,
		} = document
			? { ...composerDocumentText(document), composerDocument: document }
			: trimFileReferenceInput({
					text: composerText,
					fileReferences: composerRef.current?.getFileReferences() ?? [],
				});
		const isPlainCommand =
			!composerDocument ||
			composerDocument.paragraphs.every((p) =>
				p.children.every((n) => n.type === "text" || n.type === "break"),
			);
		if (sendingRef.current) return;
		const files = snapshotComposerFiles(
			composerDocument,
			attachedImages,
			attachedTextFiles,
			attachedMedia,
		);
		if (!files || composerRef.current?.hasMissingAssets?.()) {
			notifications.show({
				color: "red",
				title: t("sendFailed"),
				message: t("composerMissingAssets"),
			});
			return;
		}
		const attachmentCount =
			files.images.length + files.textFiles.length + files.media.length + fileReferences.length;
		// An attachment-only message is a valid turn: images (and text files) carry the
		// content by themselves, so an empty textarea must not block the send.
		if (
			!hasSendableComposerContent({
				text: composerText,
				imageCount: files.images.length,
				textFileCount: files.textFiles.length,
				mediaCount: files.media.length,
				fileReferenceCount: fileReferences.length,
			}) ||
			sendingRef.current
		)
			return;
		sendingRef.current = true;
		lastProgressPercentRef.current = -1;
		const abortController = new AbortController();
		sendAbortRef.current = abortController;
		const sendRecord: ComposerSendRecord = {
			controller: abortController,
			userId,
			narratorId,
			composerText,
			files,
			// A request without files is a small JSON body, out of the browser at once.
			bodySent: files.images.length + files.textFiles.length + files.media.length === 0,
			detached: false,
			// Set only around requests that deliver this composer's message here.
			detachable: false,
		};
		/** The owner changed while the request ran; settle a delivered send's draft. */
		const finishedDetached = () => {
			if (isCurrentSendScope()) return false;
			settleDetachedSend(sendRecord);
			return true;
		};
		composerSendRef.current = sendRecord;
		// Only offer cancellation when there's an upload worth aborting.
		setSendingState({
			attachmentCount,
			progress: attachmentCount > 0 ? 0 : null,
			canCancel: attachmentCount > 0,
		});
		try {
			if (REMOTE_BUILD && isPlainCommand && /^\/(?:new|fork|save_dump)(?:\s|$)/i.test(msg)) {
				throw new Error(t("remote:unsupported"));
			}
			// This one-shot control never becomes parent model input, even while busy.
			const modelTraceText = composerDocument
				? composerDocumentText({
						...composerDocument,
						paragraphs: composerDocument.paragraphs.map((p) => ({
							children: p.children.filter((n) => n.type !== "attachment"),
						})),
					}).text.trim()
				: msg;
			if (/^\/modeltrace(?:\s|$)/i.test(modelTraceText)) {
				if (REMOTE_BUILD) throw new Error(t("remote:unsupported"));
				if (fileReferences.length) throw new Error(t("fileReferences.controlCommand"));
				setSendingState({ attachmentCount: 0, progress: null, canCancel: false });
				await startModelTrace(modelTraceText);
				if (!isCurrentSendScope()) return;
				// Never clear staged resources or a newer draft, including layout-only edits.
				if (
					composerRef.current?.getText() === composerText &&
					JSON.stringify(composerRef.current?.getDocument?.()) === JSON.stringify(liveDocument)
				) {
					if (composerDocument) {
						const remaining = {
							...composerDocument,
							paragraphs: composerDocument.paragraphs.map((p) => ({
								children: p.children.filter((n) => n.type === "attachment"),
							})),
						};
						const projection = composerDocumentText(remaining);
						composerRef.current.restoreInput(projection.text, projection.fileReferences, remaining);
					} else composerRef.current.restoreInput("", []);
				}
				return;
			}
			// This diagnostic control is never model input, queued guidance or an interrupt,
			// including while working/compacting. Leave drafts untouched until acceptance.
			if (isPlainCommand && /^\/save_dump(?:\s|$)/i.test(msg)) {
				let commandText = msg;
				for (const ref of [...fileReferences].sort(
					(a, b) => (b.inputRange?.[0] ?? 0) - (a.inputRange?.[0] ?? 0),
				)) {
					if (ref.inputRange) {
						commandText =
							commandText.slice(0, ref.inputRange[0]) + commandText.slice(ref.inputRange[1]);
					}
				}
				if (commandText.trim().toLowerCase() !== "/save_dump") throw new Error(t("saveDump.usage"));
				setSendingState({ attachmentCount: 0, progress: null, canCancel: false });
				const recording = await api.saveRequestRecording(
					narratorId,
					AbortSignal.any([abortController.signal, AbortSignal.timeout(30_000)]),
				);
				if (!isCurrentSendScope()) return;
				// Do not erase a newer draft typed while the save was pending. Preserve file
				// reference tokens as well as staged images/text files for the next message.
				if (composerRef.current?.getText() === composerText) {
					const remaining = trimFileReferenceInput(
						editFileReferenceInput({ text: msg, fileReferences }, msg.slice("/save_dump".length)),
					);
					if (remaining.text || remaining.fileReferences.length) {
						composerRef.current.restoreInput(remaining.text, remaining.fileReferences);
					} else {
						composerRef.current.clearTextAndDraft();
					}
				}
				recordingSavedRef.current?.(recording);
				return;
			}
			composerRef.current?.noteSent(
				msg,
				fileReferences,
				...(composerDocument ? [composerDocument] : []),
			);

			// /fork and /compact are client-side control commands mirroring the
			// manual actions (fork from the latest message; compact now). They are
			// not model input and never queue: clear just the text and run the
			// action immediately, keeping any staged attachments for the next
			// message. File references still cannot attach to a control command.
			const controlCommand = msg.trim();
			if (isPlainCommand && (controlCommand === "/fork" || controlCommand === "/compact")) {
				if (fileReferences.length) throw new Error(t("fileReferences.controlCommand"));
				composerRef.current?.hideTextForSend();
				composerRef.current?.commitDraftAfterSend();
				if (controlCommand === "/fork") onForkCommand?.();
				else onCompactCommand?.();
				return;
			}

			const newMatch = isPlainCommand ? msg.match(/^\/new(?:\s+([\s\S]*))?$/) : null;
			if (newMatch) {
				if (fileReferences.length) throw new Error(t("fileReferences.newSessionFirst"));
				if (isActive) {
					// /new while active: always normal queue (never interrupt to spawn).
					sendRecord.detachable = true;
					await doSendBuffered(
						msg,
						undefined,
						abortController.signal,
						fileReferences,
						undefined,
						"turn",
						composerDocument,
						files,
					);
					finishedDetached();
					return;
				}

				const initialMessage = newMatch[1]?.trim() ?? "";
				const images = files.images;
				const textFiles = files.textFiles;

				const currentCwd = fetchedNarrator?.cwd ?? narrator?.cwd ?? undefined;
				const newNarrator = await createNarrator.mutateAsync({
					model: fetchedNarrator?.model ?? narrator?.model ?? undefined,
					systemPrompt: fetchedNarrator?.systemPrompt ?? narrator?.systemPrompt ?? undefined,
					permissionMode: fetchedNarrator?.permissionMode ?? narrator?.permissionMode ?? undefined,
					reasoningEffort:
						fetchedNarrator?.reasoningEffort ?? narrator?.reasoningEffort ?? undefined,
					fastModeOverride: normalizeFastModeOverride(
						fetchedNarrator?.fastModeOverride ?? narrator?.fastModeOverride,
					),
					relaxedPlan: fetchedNarrator?.relaxedPlan ?? narrator?.relaxedPlan ?? undefined,
					planReflectionAutoApproveOverride: normalizeBooleanOverride(
						fetchedNarrator?.planReflectionAutoApproveOverride ??
							narrator?.planReflectionAutoApproveOverride,
					),
					dangerReflectionOverride: normalizeDangerReflectionOverride(
						fetchedNarrator?.dangerReflectionOverride ?? narrator?.dangerReflectionOverride,
					),
					questionReflectionOverride: normalizeBooleanOverride(
						fetchedNarrator?.questionReflectionOverride ?? narrator?.questionReflectionOverride,
					),
					cwd: currentCwd,
				});

				if (!isCurrentSendScope()) return;
				abortController.signal.throwIfAborted();
				if (initialMessage || images.length > 0 || textFiles.length > 0 || files.media.length > 0) {
					const initialInput = editFileReferenceInput(
						{ text: msg, fileReferences, composerDocument },
						initialMessage,
					);
					const sendArgs: Parameters<typeof api.sendNarratorMessage> = [
						newNarrator.id,
						initialMessage,
						images.length > 0 ? images : undefined,
						textFiles.length > 0 ? textFiles : undefined,
						undefined,
						reportUploadProgress,
						abortController.signal,
					];
					if (initialInput.composerDocument) {
						sendArgs[7] = initialInput.fileReferences;
						sendArgs[10] = { composerDocument: initialInput.composerDocument };
					}
					if (files.media.length) sendArgs[11] = files.media;
					await sendMessageWithReceipt(...sendArgs);
				}

				if (!isCurrentSendScope()) return;
				composerRef.current?.hideTextForSend();
				composerRef.current?.commitDraftAfterSend();
				clearAttachedFilesAndDraft();
				navigateToNarrator(newNarrator.id);
				return;
			}

			if (isActive) {
				// The server owns admission and runner identity for both primary and
				// child narrators. All modes travel in the same durable send request.
				sendRecord.detachable = true;
				await doSendBuffered(
					msg,
					mode !== "turn",
					abortController.signal,
					fileReferences,
					mode === "interrupt" ? true : undefined,
					mode,
					composerDocument,
				);
				finishedDetached();
				return;
			}
			// Idle but compacting: the server decides queue-or-send, so this only has to
			// carry the user's intent. "turn" (wait) leaves `priority` off and lets the
			// server queue it; any other mode sets `priority` to run now. The response
			// tells us which happened — a 202 lands in the queued-messages area, a 201
			// starts a turn — so both outcomes are handled by `submitMessage` already.
			if (showCompactQueueChoice) {
				const images = files.images;
				const textFiles = files.textFiles;
				sendRecord.detachable = true;
				await submitMessage(
					msg,
					images,
					textFiles,
					abortController.signal,
					mode !== "turn",
					fileReferences,
					undefined,
					mode,
					composerDocument,
					files.media,
				);
				if (finishedDetached()) return;
				composerRef.current?.hideTextForSend();
				composerRef.current?.commitDraftAfterSend();
				clearAttachedFilesAndDraft();
				return;
			}
			const images = files.images;
			const textFiles = files.textFiles;
			// Keep the full draft during upload. In-flight draft-save/WS replies
			// must never persist a temporary empty document as the recovery draft.
			sendRecord.detachable = true;
			await submitMessage(
				msg,
				images,
				textFiles,
				abortController.signal,
				mode !== "turn",
				fileReferences,
				mode === "interrupt" ? true : undefined,
				mode,
				composerDocument,
				files.media,
			);
			if (finishedDetached()) return;
			composerRef.current?.hideTextForSend();
			composerRef.current?.commitDraftAfterSend();
			clearAttachedFilesAndDraft();
		} catch (err) {
			if (!isCurrentSendScope()) {
				retainDetachedFiles(sendRecord);
				return;
			}
			// Expired, or unconfirmed under other content: only the user may abandon the old ID.
			if (
				err instanceof SubmissionOutcomeUnknown &&
				(err.reason === "expired" || err.reason === "changed")
			) {
				notifications.show({
					title: t("sendFailed"),
					color: "yellow",
					autoClose: false,
					message: createElement(
						"div",
						null,
						t(err.message),
						createElement(
							"button",
							{
								type: "button",
								style: {
									display: "block",
									marginTop: 8,
									minHeight: 44,
									cursor: "pointer",
									color: "var(--mantine-color-text)",
									background: "var(--mantine-color-default)",
									border: "1px solid var(--mantine-color-default-border)",
									borderRadius: 4,
									padding: "4px 12px",
								},
								onClick: () => {
									if (!isCurrentSendScope()) return;
									if (
										submissionReconciler.current?.startNewSubmission(
											JSON.stringify([userId, narratorId]),
										)
									)
										// The live handler: files attached while this notice stayed open count.
										void handleSendWithModeRef.current(mode);
								},
							},
							t("submissionReceipt_sendNew"),
						),
					),
				});
				return;
			}
			// The original draft stays visible and persisted until acceptance. Do not
			// restore an old snapshot over a newer remotely synchronized draft.
			// A user-initiated cancel is not a failure — show a gentle notice, not an error.
			if (isAbortError(err)) {
				notifications.show({ message: t("sendCancelled"), color: "gray", autoClose: 2000 });
				return;
			}
			notifications.show({
				title: t("sendFailed"),
				message:
					err instanceof SubmissionOutcomeUnknown
						? submissionUnknownMessage(err, t)
						: describeApiError(err, t, String(err)).message,
				color: "red",
			});
		} finally {
			// A late completion must not unlock or clear the next owner's send.
			if (composerSendRef.current === sendRecord) composerSendRef.current = null;
			if (isCurrentSendScope() && sendAbortRef.current === abortController) {
				sendingRef.current = false;
				sendAbortRef.current = null;
				setSendingState(null);
			}
		}
	};

	/**
	 * Default send action for the main send/queue button click.
	 * Follows the queue behavior bound to the Enter key (`enterQueueMode`).
	 */
	const handleSend = async () => {
		await handleSendWithMode(enterQueueMode);
	};
	const handleSendRef = useRef(handleSend);
	handleSendRef.current = handleSend;

	/**
	 * Submit externally-supplied text as a user message (the user-chat panel's
	 * "send to narrator").
	 *
	 * Routed through `doSendBuffered` — the composer's own send path — rather than
	 * calling the REST endpoint directly, so a forward that lands mid-turn is
	 * QUEUED exactly like anything typed here, and the draft / attachment
	 * bookkeeping stays consistent. The current draft is deliberately preserved:
	 * the forwarded text is its own message, not an edit of what the user was
	 * composing.
	 *
	 * ONE implementation shared by both hosts that offer forwarding: the dock
	 * bridge (`registerSubmitToNarrator`) and the mobile Drawer host's
	 * `onForwardToNarrator` prop. An explicit empty attachment snapshot and the
	 * preserve-draft flag keep both hosts independent of the operator's draft.
	 */
	// stable refs from hook
	const forwardTextToNarrator = useCallback(
		(text: string) => {
			if (!isCurrentSendScope() || blockWhileIngesting()) return;
			const trimmed = text.trim();
			if (!trimmed || sendingRef.current) return;
			sendingRef.current = true;
			const controller = new AbortController();
			sendAbortRef.current = controller;
			setSendingState({ attachmentCount: 0, progress: null, canCancel: false });
			void (async () => {
				try {
					if (REMOTE_BUILD && /^\/(?:new|fork|save_dump|modeltrace)(?:\s|$)/i.test(trimmed)) {
						throw new Error(t("remote:unsupported"));
					}
					if (/^\/modeltrace(?:\s|$)/i.test(trimmed)) {
						await startModelTrace(trimmed);
						return;
					}
					if (/^\/save_dump(?:\s|$)/i.test(trimmed)) {
						if (trimmed.toLowerCase() !== "/save_dump") throw new Error(t("saveDump.usage"));
						const recording = await api.saveRequestRecording(
							narratorId,
							AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
						);
						if (isCurrentSendScope()) recordingSavedRef.current?.(recording);
						return;
					}
					// Forwarding is an independent message. Never temporarily replace the
					// operator's input: an in-flight draft-save/WS reply can persist it.
					await doSendBufferedRef.current(
						trimmed,
						false,
						controller.signal,
						[],
						undefined,
						"turn",
						undefined,
						{ images: [], textFiles: [], media: [] },
						true,
					);
				} catch (err) {
					if (!isCurrentSendScope()) return;
					notifications.show({
						color: "red",
						title: t(/^\/save_dump(?:\s|$)/i.test(trimmed) ? "saveDump.failed" : "sendFailed"),
						message: err instanceof Error ? err.message : String(err),
					});
				} finally {
					if (isCurrentSendScope() && sendAbortRef.current === controller) {
						sendingRef.current = false;
						sendAbortRef.current = null;
						setSendingState(null);
					}
				}
			})();
		},
		[narratorId, t, blockWhileIngesting, isCurrentSendScope, startModelTrace],
	);

	useEffect(() => {
		if (!registerSubmitToNarrator) return;
		return registerSubmitToNarrator(forwardTextToNarrator);
	}, [registerSubmitToNarrator, forwardTextToNarrator]);

	// The active queue button mirrors the keyboard shortcuts: a short press uses
	// Enter's mode, while a long press uses Ctrl/Cmd+Enter's mode.
	const handleSendWithModeRef = useRef(handleSendWithMode);
	handleSendWithModeRef.current = handleSendWithMode;
	// Stable entry points handed to <NarratorComposer>: it re-renders per
	// keystroke, so every prop must be referentially stable to keep its own
	// memoized children (popovers) from thrashing.
	const composerSendWithMode = useCallback((mode: "turn" | "tool" | "interrupt") => {
		void handleSendWithModeRef.current(mode);
	}, []);
	const ctrlEnterQueueModeRef = useRef(ctrlEnterQueueMode);
	ctrlEnterQueueModeRef.current = ctrlEnterQueueMode;

	const handleRetry = async () => {
		if (!canRetryLastUserMessage) return;
		try {
			await api.retryLastMessage(narratorId);
		} catch (err) {
			const message = err instanceof Error ? err.message : "Failed to retry";
			notifications.show({ title: "Error", message, color: "red" });
		}
	};

	const handleContinue = async () => {
		if (!canContinueNarrator) return;
		try {
			await api.continueNarrator(narratorId);
		} catch (err) {
			const message = err instanceof Error ? err.message : "Failed to continue";
			notifications.show({ title: "Error", message, color: "red" });
		}
	};

	return {
		sendingState,
		isSending,
		cancelSending,
		reportUploadProgress,
		handleSend,
		handleSendRef,
		handleSendWithModeRef,
		ctrlEnterQueueModeRef,
		composerSendWithMode,
		forwardTextToNarrator,
		handleRetry,
		handleContinue,
	};
}
