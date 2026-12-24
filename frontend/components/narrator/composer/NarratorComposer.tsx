import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { Box, Button, Group, Text } from "@mantine/core";
import { useDisclosure, useFocusTrap, useMergedRef } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import {
	type ComposerAsset,
	type ComposerDocument,
	type ComposerInlineNode,
	legacyComposerDocumentText,
	parseComposerDocument,
	readComposerDocument,
} from "@shared/composer-document";
import type { FileReference, FileReferenceCandidate } from "@shared/file-reference";
import { MAX_NARRATOR_DRAFT_CHARS } from "@shared/narrator-limits";
import { MAX_EDIT_TEXT_FILES_PER_MESSAGE } from "@shared/text-file-types";
import { useQueryClient } from "@tanstack/react-query";
import {
	forwardRef,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../../hooks/useAuth";
import { useDraftComposerCommands, useNarratorCommands } from "../../../hooks/useCommands";
import { useInputHistory, writeInputHistoryEntries } from "../../../hooks/useInputHistory";
import { useLocalPref } from "../../../hooks/useLocalPref";
import { useNarratorMentionCandidates } from "../../../hooks/useNarratorMentionCandidates";
import { usePromptOptimize } from "../../../hooks/usePromptOptimize";
import { useUserPreferences } from "../../../hooks/useUserPreferences";
import { api } from "../../../lib/api";
import { getToken, onTokenChange } from "../../../lib/api/client";
import {
	createNarratorPanelReadScope,
	type NarratorPanelReadScope,
} from "../../../lib/api/narrators";
import { listenComposerAppend } from "../../../lib/composer-append-queue";
import { useFullscreenEscape } from "../../../lib/fullscreen-escape";
import { formatLocaleNumber } from "../../../lib/intl-format";
import { shouldFallbackPanelState } from "../../../lib/narrator-panel-state";
import {
	PANEL_DROP_PRIORITY,
	type PanelDragState,
	registerPanelDropTarget,
} from "../../../lib/panel-drag";
import { Z } from "../../../lib/z-index";
import { useImageViewer } from "../../common/image-viewer-context";
import { useNarratorDockContext } from "../dock/NarratorDockContext";
import { enterOwnedByTarget } from "../interaction/enter-ownership";
import type { AskSelectionInput } from "../interaction/use-ask-selection-in-passing";
import type { AttachmentInsertionBookmark } from "../interaction/use-composer-file-ingest";
import { useEditorPanelVisible } from "../narrator-panel-visibility";
import { CommandParamHelper } from "./CommandParamHelper";
import { type CommandItem, CommandPopover } from "./CommandPopover";
import {
	composerAssetsFromFiles,
	composerInputFromDocument,
	composerNodeId,
	importComposerInput,
	missingComposerAssets,
} from "./composer-document-adapter";
import { getComposerFileOrder } from "./composer-file-order";
import { withImagePasteText } from "./composer-image-paste";
import { composerOptimizeTarget } from "./composer-optimize-target";
import {
	type ComposerQuote,
	joinQuotedComposerInput,
	MAX_COMPOSER_QUOTES,
} from "./composer-quotes";
import { ComposerTextAttachmentPreview } from "./ComposerTextAttachmentPreview";
import { getComposerAssetId } from "./draft-image-attachments";
import {
	copyFileReferences,
	editFileReferenceInput,
	type FileReferenceInput,
	fileReferenceKeyAction,
	getFileReferenceQuery,
	readFileReferences,
	readInputComposerDocument,
	rememberFileReference,
	sameFileReferenceInput,
} from "./file-reference-input";
import { FileReferencePopover } from "./FileReferencePopover";
import { useFileReferenceScope } from "./FileReferenceScope";
import {
	InlineComposerEditor,
	type InlineComposerEditorHandle,
	type InlineComposerTextContext,
} from "./InlineComposerEditor";
import { getMentionQuery, type MentionCandidate, MentionPopover } from "./MentionPopover";
import {
	canHydrateNarratorDraftFromMeta,
	cleanupLegacyNarratorInputStorage,
	createNarratorDraftSourceId,
	getNarratorDraftStorageId,
	isAcknowledgedNarratorDraft,
	isThisTabNarratorDraftSource,
	persistNarratorInputDraft,
	purgeLegacyNarratorInputStorage,
	readNarratorInputDraft,
	resolveHydratedNarratorDraft,
} from "./narrator-draft-storage";
import { revealComposerQuote, revealQuotedFile } from "./quote-jump";
import { QuoteDetailModal } from "./QuoteDetailModal";
import { QuoteSelectionButton } from "./QuoteSelectionButton";
import { TextareaOptimizeControls } from "./TextareaOptimizeControls";
import { type QuoteCandidate, useQuoteCandidate } from "./use-quote-candidate";
import classes from "./NarratorComposer.module.css";

const INPUT_DRAFT_SYNC_DEBOUNCE_MS = 800;
const EMPTY_FILES: File[] = [];

function sameTextContext(a: InlineComposerTextContext | null, b: InlineComposerTextContext | null) {
	return a?.text === b?.text && a?.start === b?.start && a?.end === b?.end && a?.caret === b?.caret;
}

// A native selection may move before ProseMirror consumes selectionchange.
function captureNativeSelectionCheck(doc: Document) {
	const selection = doc.getSelection();
	const anchor = selection?.anchorNode;
	const anchorOffset = selection?.anchorOffset;
	const focus = selection?.focusNode;
	const focusOffset = selection?.focusOffset;
	return () => {
		const current = doc.getSelection();
		return (
			current?.anchorNode === anchor &&
			current?.anchorOffset === anchorOffset &&
			current?.focusNode === focus &&
			current?.focusOffset === focusOffset
		);
	};
}

function isDraftWithinSyncLimit(input: string): boolean {
	return input.length <= MAX_NARRATOR_DRAFT_CHARS;
}

function splitDocumentInput(document: ComposerDocument) {
	// Quote blocks are a projection of quote atoms, not a second parser for literal text.
	// A quote-looking text node after a real quote must remain in the editable body.
	const quotes = document.paragraphs.flatMap((paragraph) =>
		paragraph.children.filter((node) => node.type === "quote"),
	);
	const bodyDocument: ComposerDocument = {
		...document,
		paragraphs: document.paragraphs.map((paragraph) => ({
			children: paragraph.children.filter((node) => node.type !== "quote"),
		})),
	};
	// The editor's body offsets exclude attachments, so read the placeholder-free projection.
	const { text, fileReferences } = legacyComposerDocumentText(bodyDocument);
	return { quotes, body: { text, fileReferences } };
}

export interface NarratorRemoteDraft {
	hasDraft: boolean;
	text: string;
	fileReferences?: FileReference[];
	composerDocument?: ComposerDocument;
	hasComposerDocument?: boolean;
	revision: number;
	updatedAt: string | null;
	updatedBy: string | null;
	sourceId: string | null;
	/** The writer had seen the revision this write replaced (server `continues`). */
	continues?: boolean;
}

export type ComposerQueueMode = "turn" | "tool" | "interrupt";

/**
 * Imperative surface the panel uses to drive the composer from its send/queue/
 * restore flows. Reads go through refs so they always see the latest value,
 * even synchronously after a `setText` within the same tick.
 */
export interface NarratorComposerHandle {
	/** Current raw textarea value (untrimmed). */
	getText(): string;
	getDocument(): ComposerDocument | undefined;
	/** Restored files still waiting for a server layout or legacy insertion. */
	hasPendingAttachmentLayout(): boolean;
	hasMissingAssets(): boolean;
	captureAttachmentSelection(): void;
	captureAttachmentInsertion(
		origin: "picker" | "paste" | "drop" | "direct",
	): ReturnType<InlineComposerEditorHandle["captureSelectionBookmark"]> | undefined;
	insertAcceptedFiles(files: File[], bookmark?: AttachmentInsertionBookmark): boolean;
	/** True when both text and file references are empty (other attachments are panel-owned). */
	isTextEmpty(): boolean;
	/** True when `target` is this composer's textarea element. */
	ownsTextarea(target: unknown): boolean;
	focus(): void;
	setText(text: string): void;
	getFileReferences(): FileReference[];
	setFileReferences(refs: FileReference[]): void;
	restoreInput(text: string, refs: FileReference[], document?: ComposerDocument): void;
	addFileReference(ref: FileReference): void;
	appendText(text: string): void;
	/** Clear text and references and, when ready, sync the empty draft tombstone. */
	clearTextAndDraft(): void;
	/** Clear only the on-screen text for an in-flight send; the draft record is
	 * left untouched so a failed send can restore it. */
	hideTextForSend(): void;
	/** Post-send draft bookkeeping (sync the empty tombstone). */
	commitDraftAfterSend(): void;
	/** Record a sent message in the up-arrow input history. */
	noteSent(text: string, refs?: FileReference[], document?: ComposerDocument): void;
	/** Forward a WS `draft_changed` event into the draft state machine. */
	handleDraftChanged(draft: NarratorRemoteDraft): void;
	/** Forward reconnect/page-load draft metadata; the body is fetched only when newer. */
	handleDraftMeta(meta: { hasDraft: boolean; revision: number; updatedAt: string | null }): void;
}

export interface NarratorComposerProps {
	narratorId: string;
	readScope?: NarratorPanelReadScope;
	sendingRef: RefObject<boolean>;
	appendInputRef?: RefObject<((text: string) => void) | null>;
	permEnterActive: boolean;
	hasAttachments: boolean;
	enterMode: "turn" | "tool" | "interrupt";
	ctrlEnterMode: "turn" | "tool" | "interrupt";
	onSendWithMode: (mode: "turn" | "tool" | "interrupt") => void | Promise<void>;
	onTextFlagsChange: (has: boolean) => void;
	onPasteImages?: (files: File[], imagePasteText?: readonly string[]) => void;
	attachedImages?: File[];
	attachedTextFiles?: File[];
	attachedMedia?: File[];
	attachmentsHydrating?: boolean;
	attachmentsRestoreFailed?: boolean;
	onRetryAttachments?: () => void;
	restoredAttachmentResources?: ReadonlyMap<string, File>;
	onAttachmentsChange?: (images: File[], textFiles: File[], media: File[]) => void;
	onDocumentAssetsChange?: (ids: readonly string[]) => void;
	controls?: React.ReactNode;
	actions?: React.ReactNode;
	sending?: boolean;
	/**
	 * Session-less composer (the dashboard). `narratorId` is then only a local key:
	 * the draft persists in this browser only, the slash menu resolves from
	 * `draft.cwd`, and session-bound features (server draft sync, prompt
	 * optimization) are off.
	 *
	 * `sessionId` names a real session behind a local-only draft (a bot's chat):
	 * file search and prompt optimization then run against it, while the draft
	 * still never touches that session's own composer. `commands: false` hides
	 * the slash menu where the text is delivered literally.
	 */
	draft?: { cwd: string | null; sessionId?: string; commands?: boolean };
	/**
	 * False keeps the editor in its expanded layout (multi-line box, controls on a
	 * row below) instead of collapsing to one line while short.
	 */
	adaptive?: boolean;
	/** 顺便提问 from a message-list selection; absent hides the action. */
	onAskSelection?: (input: AskSelectionInput) => Promise<void>;
}

/**
 * The narrator chat text input and everything derived from it per keystroke:
 * draft hydration/sync, input history, slash-command and @mention
 * popovers, and the draft warning banners.
 *
 * WHY THIS EXISTS AS A SEPARATE COMPONENT
 * ---------------------------------------
 * `input` changes on every keystroke. When it lived in NarratorPanel, each
 * keystroke re-rendered the whole panel body (banners, toolbar, drawers, and —
 * via any unstable prop — the message list), which measured ~110ms per key in
 * a dev trace. Keeping the state here confines keystroke renders to this small
 * subtree; the panel learns nothing until the empty↔non-empty flag flips or a
 * send is requested.
 */
export const NarratorComposer = forwardRef<NarratorComposerHandle, NarratorComposerProps>(
	function NarratorComposer(
		{
			narratorId,
			readScope: parentReadScope,
			sendingRef,
			appendInputRef,
			permEnterActive,
			hasAttachments,
			enterMode,
			ctrlEnterMode,
			onSendWithMode,
			onTextFlagsChange,
			onPasteImages,
			attachedImages = EMPTY_FILES,
			attachedTextFiles = EMPTY_FILES,
			attachedMedia = EMPTY_FILES,
			attachmentsHydrating = false,
			attachmentsRestoreFailed = false,
			onRetryAttachments,
			restoredAttachmentResources,
			onAttachmentsChange,
			onDocumentAssetsChange,
			controls,
			actions,
			sending = false,
			draft,
			adaptive = true,
			onAskSelection,
		},
		ref,
	) {
		const { t } = useTranslation("narrator");
		const qc = useQueryClient();
		const { data: currentUser } = useCurrentUser();
		// Read here rather than in the editor: the editor stays free of React Query so a
		// fixture can render it alone, and every composer owner gets the same value.
		const { data: userPreferences } = useUserPreferences();
		const pasteAttachmentChars = userPreferences?.composerPasteAttachmentChars;
		const currentUserId = currentUser?.id ? String(currentUser.id) : null;
		const token = useSyncExternalStore(onTokenChange, getToken, () => null);
		// Standalone composers get the same isolation, without borrowing any panel's read.
		// identity changes retire the scope.
		const ownReadScope = useMemo(
			() => createNarratorPanelReadScope(),
			[token, currentUserId, narratorId],
		);
		const readScope = parentReadScope ?? ownReadScope;
		const currentDraftScope = currentUserId
			? getNarratorDraftStorageId(currentUserId, narratorId)
			: null;
		const dock = useNarratorDockContext();
		const fileScope = useFileReferenceScope();
		const fileCacheScope =
			currentUserId && fileScope.context
				? JSON.stringify([
						currentUserId,
						narratorId,
						fileScope.context.deviceId,
						fileScope.context.cwd,
					])
				: null;

		const attachmentPreviewScope = JSON.stringify([currentUserId, narratorId]);
		const [attachmentPreview, setAttachmentPreview] = useState<{
			scope: string;
			asset: ComposerAsset;
		} | null>(null);
		const activeAttachmentPreview =
			attachmentPreview?.scope === attachmentPreviewScope ? attachmentPreview : null;
		useEffect(() => {
			setAttachmentPreview((current) =>
				current?.scope === attachmentPreviewScope ? current : null,
			);
		}, [attachmentPreviewScope]);

		// Fullscreen modal state
		const [fullscreenOpened, { open: openFullscreen, close: closeFullscreen }] =
			useDisclosure(false);
		// Quote chip click opens its full text; the jump is a button inside it.
		const [quoteDetail, setQuoteDetail] = useState<ComposerQuote | null>(null);
		const fullscreenTrap = useFocusTrap(
			fullscreenOpened && !activeAttachmentPreview && !quoteDetail,
		);
		// 全屏是原地 position: fixed(见 NarratorComposer.module.css 的 .fullscreen),
		// 必须把焦点陷阱以外的 ref 也挂到同一个 Box 上,供祖先层叠逃逸使用。
		const fullscreenBoxRef = useRef<HTMLDivElement>(null);
		const fullscreenBoxMergedRef = useMergedRef(fullscreenTrap, fullscreenBoxRef);
		useFullscreenEscape(fullscreenBoxRef, fullscreenOpened);
		useEffect(() => {
			if (!fullscreenOpened || activeAttachmentPreview) return;
			const owner = textareaRef.current?.ownerDocument;
			const close = (event: KeyboardEvent) => {
				if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
				// Popovers own their first Escape. Otherwise intercept before ProseMirror's
				// native Escape/select-parent handler can stop the bubbling event.
				if (
					Array.from(owner?.querySelectorAll('[role="menu"], [role="listbox"]') ?? []).some(
						(menu) => menu.getClientRects().length > 0,
					)
				)
					return;
				event.preventDefault();
				event.stopPropagation();
				closeFullscreen();
			};
			owner?.addEventListener("keydown", close, true);
			return () => owner?.removeEventListener("keydown", close, true);
		}, [fullscreenOpened, closeFullscreen, activeAttachmentPreview]);

		// Text and reference occurrences have one source of truth, local to this subtree.
		const [inputState, setInputState] = useState<FileReferenceInput>({
			text: "",
			fileReferences: [],
		});
		const { text: input, fileReferences } = inputState;
		const document = useMemo(() => importComposerInput(inputState), [inputState]);
		// Leading quote blocks are shown as chips; the textarea and its popovers
		// only ever see the body after them (see composer-quotes.ts).
		const { quotes, body: bodyInput } = useMemo(() => splitDocumentInput(document), [document]);
		const bodyText = bodyInput.text;
		const inputStateRef = useRef(inputState);
		const [draftHydrated, setDraftHydrated] = useState(false);
		const localDraftOnly = !!draft;
		// "local": a session-less composer whose draft never syncs to the server.
		const [draftSyncState, setDraftSyncState] = useState<"loading" | "ready" | "error" | "local">(
			"loading",
		);
		/*
		 * A draft version this composer set aside, offered back until the user edits,
		 * restores or dismisses it. "remote": another editor replaced what was shown
		 * here. "stale": this device's unsynced edits lost to a newer server draft.
		 * Held in memory rather than in the server's undo slot, which only remembers
		 * the newest overwrite and so drifts once the other editor keeps typing.
		 */
		const [displacedDraft, setDisplacedDraft] = useState<{
			kind: "remote" | "stale";
			input: FileReferenceInput;
		} | null>(null);
		const [draftLoadAttempt, setDraftLoadAttempt] = useState(0);
		const inputRef = useRef(input);
		// Lazily created once per mount: every id joins this tab's registry.
		const draftSourceIdRef = useRef("");
		if (!draftSourceIdRef.current) draftSourceIdRef.current = createNarratorDraftSourceId();
		const lastSyncedDraftRef = useRef<FileReferenceInput | null>(null);
		// Unknown local snapshots can detect edits, but cannot serve as acknowledged baselines.
		const unacknowledgedDraftRef = useRef<{
			input: FileReferenceInput;
			unsynced: boolean;
		} | null>(null);
		const lastDraftRevisionRef = useRef<number | null>(null);
		/*
		 * Highest revision reached from the one shown here by an unbroken run of
		 * continuing writes (each writer had seen the revision it replaced). Nothing
		 * up to it overwrote a version unseen by its writer, so following it needs no
		 * "replaced by another tab or device" offer.
		 */
		const continuedThroughRef = useRef<number | null>(null);
		// Local edits were kept over another tab's or device's write whose body was never
		// shown here. The next save replaces it unseen, so it must not claim to continue it.
		const keptOverUnseenRef = useRef(false);
		// Highest revision announced to this composer, including summaries whose body is still loading.
		const seenDraftRevisionRef = useRef<number | null>(null);
		// Revision known when the current unsynced edits began; edits begun before a remote
		// revision are older than it, edits begun after it are newer.
		const unsyncedBaseRevisionRef = useRef<number | null>(null);
		const lastDraftUpdatedAtRef = useRef<string | null>(null);
		const draftSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
		const draftSyncSeqRef = useRef(0);
		const draftReadEpochRef = useRef(0);
		const hydrationEpochRef = useRef<number | null>(null);
		const pendingDraftMetaRef = useRef<
			Parameters<NarratorComposerHandle["handleDraftMeta"]>[0] | null
		>(null);
		const metaReadRef = useRef<AbortController | null>(null);
		const drainDraftMetaRef = useRef<() => void>(() => {});
		const draftOwnerScopeRef = useRef<string | null>(null);
		const textareaRef = useRef<HTMLDivElement>(null);
		const editorRef = useRef<InlineComposerEditorHandle>(null);
		const dropTargetId = useId();
		const [editorElement, setEditorElement] = useState<HTMLDivElement | null>(null);
		const [editorFocused, setEditorFocused] = useState(false);
		useEffect(() => {
			editorElement?.setAttribute("data-narrator-composer", narratorId);
		}, [editorElement, narratorId]);
		const openImageViewer = useImageViewer();
		const previewURLsRef = useRef(new Map<File, string>());
		useEffect(() => {
			if (!currentDraftScope) return;
			const urls = previewURLsRef.current;
			return () => {
				for (const url of urls.values()) URL.revokeObjectURL(url);
				urls.clear();
			};
		}, [currentDraftScope]);
		// The live resource cache outlives node deletion so undo can restore its File.
		const resourceCacheRef = useRef(new Map<string, File>());
		const resourceOwnerRef = useRef(currentDraftScope);
		const authoritativeAssetsRef = useRef<Set<string> | null>(null);
		// IndexedDB can beat the server for large drafts without a local text mirror. Until
		// the layout arrives, neither adopt one chip per File nor let typing discard those Files.
		const awaitingAttachmentLayout =
			!!currentUserId &&
			!localDraftOnly &&
			draftSyncState === "loading" &&
			attachedImages.length + attachedTextFiles.length + attachedMedia.length > 0;
		const attachmentRecoveryRef = useRef({ attachmentsHydrating, attachmentsRestoreFailed });
		attachmentRecoveryRef.current = {
			attachmentsHydrating: attachmentsHydrating || awaitingAttachmentLayout,
			attachmentsRestoreFailed,
		};
		const hasUnconfirmedLegacyAttachments = useCallback(
			() =>
				authoritativeAssetsRef.current === null &&
				(attachmentRecoveryRef.current.attachmentsHydrating ||
					attachmentRecoveryRef.current.attachmentsRestoreFailed),
			[],
		);
		const readPersistableDocument = useCallback(
			(value: ComposerDocument | null | undefined) =>
				hasUnconfirmedLegacyAttachments() ? undefined : (value ?? undefined),
			[hasUnconfirmedLegacyAttachments],
		);
		if (resourceOwnerRef.current !== currentDraftScope) {
			resourceCacheRef.current.clear();
			authoritativeAssetsRef.current = null;
			resourceOwnerRef.current = currentDraftScope;
		}
		// Successfully recovered but deleted files stay available to this owner's undo history.
		// They are not live attachments and never drive legacy adoption or persistence by themselves.
		for (const [id, file] of restoredAttachmentResources ?? [])
			if (!resourceCacheRef.current.has(id)) resourceCacheRef.current.set(id, file);
		for (const file of [...attachedImages, ...attachedTextFiles, ...attachedMedia])
			resourceCacheRef.current.set(getComposerAssetId(file), file);
		const resources = new Map(resourceCacheRef.current);
		const documentRef = useRef(document);
		documentRef.current = document;
		const releaseUnusedResources = useCallback(() => {
			const keep = new Set(documentRef.current.assets.map((asset) => asset.id));
			for (const [id, file] of resourceCacheRef.current) {
				if (keep.has(id)) continue;
				resourceCacheRef.current.delete(id);
				const url = previewURLsRef.current.get(file);
				if (url) URL.revokeObjectURL(url);
				previewURLsRef.current.delete(file);
			}
		}, []);
		const pickerBookmarkRef = useRef<ReturnType<
			InlineComposerEditorHandle["captureSelectionBookmark"]
		> | null>(null);
		const reconcileAssetsRef = useRef(onDocumentAssetsChange);
		reconcileAssetsRef.current = onDocumentAssetsChange;
		useEffect(() => {
			void currentDraftScope; // A different owner must not inherit an open file picker's bookmark.
			return () => {
				pickerBookmarkRef.current?.cancel();
				pickerBookmarkRef.current = null;
			};
		}, [currentDraftScope]);
		const attachmentStateRef = useRef({
			images: attachedImages,
			textFiles: attachedTextFiles,
			media: attachedMedia,
			onChange: onAttachmentsChange,
		});
		attachmentStateRef.current = {
			images: attachedImages,
			textFiles: attachedTextFiles,
			media: attachedMedia,
			onChange: onAttachmentsChange,
		};
		// null until the user is known: recall is keyed per `(user, narrator)`, and a
		// placeholder key would both consume a slot in the bounded history namespace and
		// strand whatever was typed before hydration in a list nothing reads again.
		const inputHistory = useInputHistory(
			currentUserId ? getNarratorDraftStorageId(currentUserId, narratorId) : null,
		);

		const declareDocumentAssets = useCallback((ids: readonly string[]) => {
			authoritativeAssetsRef.current = new Set(ids);
			reconcileAssetsRef.current?.(ids);
		}, []);

		/** Synchronous ref updates make restore→send in the same tick atomic. */
		const applyInput = useCallback((next: FileReferenceInput) => {
			const nextDocument = importComposerInput(next);
			// Placeholders can push an otherwise valid draft past the server's text limit.
			// Keep the acknowledged snapshot and local comparisons in the same projection;
			// send reprojects the full document, including repeated image positions.
			if (
				!isDraftWithinSyncLimit(next.text) &&
				readInputComposerDocument(next.composerDocument, next.text, next.fileReferences)
			) {
				const { text, fileReferences } = legacyComposerDocumentText(nextDocument);
				next = { text, fileReferences, composerDocument: nextDocument };
			}
			inputStateRef.current = next;
			inputRef.current = next.text;
			documentRef.current = nextDocument;
			setInputState(next);
		}, []);
		const setText = useCallback(
			(text: string) => {
				applyInput(editFileReferenceInput(inputStateRef.current, text));
			},
			[applyInput],
		);
		const readQuotedInput = useCallback(() => splitDocumentInput(documentRef.current), []);
		const applyBody = useCallback(
			(body: FileReferenceInput) => {
				applyInput(joinQuotedComposerInput(readQuotedInput().quotes, body));
			},
			[applyInput, readQuotedInput],
		);
		const setBodyText = useCallback(
			(text: string) => {
				const previous = readQuotedInput().body.text;
				if (previous === text) return;
				if (editorRef.current) {
					let start = 0;
					while (start < previous.length && start < text.length && previous[start] === text[start])
						start++;
					let end = previous.length;
					let nextEnd = text.length;
					while (end > start && nextEnd > start && previous[end - 1] === text[nextEnd - 1]) {
						end--;
						nextEnd--;
					}
					editorRef.current.setSelection(start, end);
					editorRef.current.insertNodes(
						text.slice(start, nextEnd) ? [{ type: "text", text: text.slice(start, nextEnd) }] : [],
					);
				} else applyBody(editFileReferenceInput(readQuotedInput().body, text));
			},
			[applyBody, readQuotedInput],
		);
		const restoreInput = useCallback(
			(text: string, refs: FileReference[], composerDocument?: ComposerDocument) => {
				const next = { text, fileReferences: copyFileReferences(refs, text), composerDocument };
				// Validate/apply before committing refs: a failed restore must keep the local draft intact.
				const restored = parseComposerDocument(importComposerInput(next));
				editorRef.current?.setDocument(restored);
				applyInput(next);
				// Local acknowledged snapshots need the same ownership contract as remote detail.
				// An absent legacy layout is still unknown until its old blobs have been imported.
				if (readComposerDocument(composerDocument))
					declareDocumentAssets(restored.assets.map((asset) => asset.id));
			},
			[applyInput, declareDocumentAssets],
		);
		/** Remote documents are authoritative about membership, not just text/layout. */
		const restoreRemoteInput = useCallback(
			(text: string, refs: FileReference[], composerDocument?: ComposerDocument) => {
				restoreInput(text, refs, composerDocument);
				const ids = composerDocument?.assets.map((asset) => asset.id) ?? [];
				declareDocumentAssets(ids);
				if (!reconcileAssetsRef.current) {
					const keep = new Set(ids);
					const current = attachmentStateRef.current;
					const images = current.images.filter((file) => keep.has(getComposerAssetId(file)));
					const textFiles = current.textFiles.filter((file) => keep.has(getComposerAssetId(file)));
					const media = current.media.filter((file) => keep.has(getComposerAssetId(file)));
					if (
						images.length !== current.images.length ||
						textFiles.length !== current.textFiles.length ||
						media.length !== current.media.length
					)
						current.onChange?.(images, textFiles, media);
				}
			},
			[restoreInput, declareDocumentAssets],
		);
		const captureAttachmentSelection = useCallback(() => {
			pickerBookmarkRef.current?.cancel();
			pickerBookmarkRef.current = editorRef.current?.captureSelectionBookmark() ?? null;
		}, []);
		const captureAttachmentInsertion = useCallback(
			(origin: "picker" | "paste" | "drop" | "direct") => {
				const pending = pickerBookmarkRef.current;
				pickerBookmarkRef.current = null;
				if (origin === "picker" && pending) return pending;
				pending?.cancel();
				return editorRef.current?.captureSelectionBookmark();
			},
			[],
		);
		const setFileReferences = useCallback(
			(refs: FileReference[]) => {
				restoreInput(inputRef.current, refs);
			},
			[restoreInput],
		);
		const appendText = useCallback(
			(text: string) => {
				const previous = readQuotedInput().body.text;
				setBodyText(previous ? `${previous}\n${text}` : text);
			},
			[readQuotedInput, setBodyText],
		);
		const addFileReference = useCallback(
			(reference: FileReference) => {
				try {
					editorRef.current?.insertNodes([{ type: "fileReference", id: reference.id, reference }]);
					if (fileCacheScope) rememberFileReference(fileCacheScope, reference);
				} catch (error) {
					notifications.show({
						title: t("fileReferences.addFailed"),
						message: error instanceof Error ? error.message : String(error),
						color: "red",
					});
				}
			},
			[fileCacheScope, t],
		);

		const syncAttachedFiles = useCallback((next: ComposerDocument) => {
			const files = next.assets.flatMap((asset) => {
				const file = resourceCacheRef.current.get(asset.id);
				return file ? [{ file, kind: asset.kind }] : [];
			});
			const images = files.filter((item) => item.kind === "image").map((item) => item.file);
			const textFiles = files.filter((item) => item.kind === "textFile").map((item) => item.file);
			const media = files
				.filter((item) => item.kind === "audio" || item.kind === "video")
				.map((item) => item.file);
			const previous = attachmentStateRef.current;
			if (
				images.length !== previous.images.length ||
				textFiles.length !== previous.textFiles.length ||
				media.length !== previous.media.length ||
				images.some((file, index) => file !== previous.images[index]) ||
				textFiles.some((file, index) => file !== previous.textFiles[index]) ||
				media.some((file, index) => file !== previous.media[index])
			)
				previous.onChange?.(images, textFiles, media);
		}, []);
		const applyDocument = useCallback(
			(next: ComposerDocument) => {
				// Initialization/selection-only transactions must not create a dirty rich draft.
				if (
					JSON.stringify(readComposerDocument(next)) ===
					JSON.stringify(readComposerDocument(documentRef.current))
				)
					return;
				applyInput(composerInputFromDocument(next));
				if (!hasUnconfirmedLegacyAttachments()) {
					declareDocumentAssets(next.assets.map((asset) => asset.id));
					syncAttachedFiles(next);
				}
				inputHistory.reset();
			},
			[
				applyInput,
				inputHistory.reset,
				syncAttachedFiles,
				hasUnconfirmedLegacyAttachments,
				declareDocumentAssets,
			],
		);

		const insertAcceptedFiles = useCallback(
			(files: File[], bookmark?: AttachmentInsertionBookmark) => {
				const editor = editorRef.current;
				if (files.length && hasUnconfirmedLegacyAttachments()) {
					bookmark?.cancel();
					notifications.show({
						color: "yellow",
						message: t(
							attachmentRecoveryRef.current.attachmentsRestoreFailed
								? "composerAttachmentsRestoreFailed"
								: "composerRestoringAssets",
						),
					});
					return false;
				}
				if (!files.length || !editor?.getElement() || sendingRef.current) {
					bookmark?.cancel();
					return false;
				}
				if (!bookmark?.restore()) {
					notifications.show({ message: t("composerAttachmentInsertionExpired"), color: "yellow" });
					return false;
				}
				const assets = composerAssetsFromFiles(
					files.filter((file) => file.type.startsWith("image/")),
					files.filter(
						(file) =>
							!file.type.startsWith("image/") &&
							!file.type.startsWith("audio/") &&
							!file.type.startsWith("video/"),
					),
					files.filter((file) => file.type.startsWith("audio/") || file.type.startsWith("video/")),
				);
				for (const file of files) resourceCacheRef.current.set(getComposerAssetId(file), file);
				const nodes: ComposerInlineNode[] = files.map((file) => ({
					type: "attachment",
					id: composerNodeId(),
					assetId: getComposerAssetId(file),
				}));
				try {
					editor.insertNodes(withImagePasteText(nodes, bookmark.imagePasteText), assets);
					const used = new Set(editor.getDocument().assets.map((asset) => asset.id));
					if (!assets.every((asset) => used.has(asset.id)))
						throw new Error(t("fileReferences.addFailed"));
					return true;
				} catch (error) {
					const used = new Set(documentRef.current.assets.map((asset) => asset.id));
					for (const asset of assets)
						if (!used.has(asset.id)) resourceCacheRef.current.delete(asset.id);
					notifications.show({
						title: t("fileReferences.addFailed"),
						message: error instanceof Error ? error.message : String(error),
						color: "red",
					});
					return false;
				}
			},
			[sendingRef, t, hasUnconfirmedLegacyAttachments],
		);

		// Legacy/local hydration only. New uploads are inserted through per-batch bookmarks.
		// Late hydration must never replace the user's current selection.
		useEffect(() => {
			if (awaitingAttachmentLayout) return;
			let cancelled = false;
			queueMicrotask(() => {
				if (cancelled) return;
				if (sendingRef.current) return;
				const current = documentRef.current;
				const known = new Set(current.assets.map((asset) => asset.id));
				const fresh = composerAssetsFromFiles(
					attachedImages,
					attachedTextFiles,
					attachedMedia,
				).filter(
					(asset) =>
						!known.has(asset.id) &&
						(!authoritativeAssetsRef.current || authoritativeAssetsRef.current.has(asset.id)),
				);
				fresh.sort((a, b) => {
					const left = resourceCacheRef.current.get(a.id);
					const right = resourceCacheRef.current.get(b.id);
					return (
						(left ? getComposerFileOrder(left) : Number.MAX_SAFE_INTEGER) -
						(right ? getComposerFileOrder(right) : Number.MAX_SAFE_INTEGER)
					);
				});
				if (!fresh.length) return;
				const nodes: ComposerInlineNode[] = fresh.map((asset) => ({
					type: "attachment",
					id: composerNodeId(),
					assetId: asset.id,
				}));
				if (editorRef.current?.getElement()) {
					const selection = editorRef.current.captureSelectionBookmark();
					// Their position was never recorded; ahead of the text is how they were sent.
					editorRef.current.setSelection(0, 0);
					editorRef.current.insertNodes(nodes, fresh);
					selection.restore();
				} else {
					const paragraphs = current.paragraphs.map((paragraph) => ({
						children: [...paragraph.children],
					}));
					paragraphs[0].children.unshift(...nodes);
					applyInput(
						composerInputFromDocument({
							...current,
							paragraphs,
							assets: [...current.assets, ...fresh],
						}),
					);
				}
			});
			return () => {
				cancelled = true;
			};
		}, [
			attachedImages,
			attachedTextFiles,
			attachedMedia,
			applyInput,
			sendingRef,
			awaitingAttachmentLayout,
		]);

		// Prompt optimization hook
		const optimizeHook = usePromptOptimize({
			narratorId: draft?.sessionId ?? narratorId,
			ready: draftHydrated && draftOwnerScopeRef.current === currentDraftScope,
			textareaRef: useRef<HTMLTextAreaElement>(null),
			target: (snapshot) => composerOptimizeTarget(editorRef.current, snapshot),
			onOptimized: (text) => {
				// Fallback: if execCommand fails, update state directly
				setBodyText(text);
			},
		});

		const hasUnsyncedLocalInput = useCallback(() => {
			if (lastSyncedDraftRef.current)
				return !sameFileReferenceInput(inputStateRef.current, lastSyncedDraftRef.current);
			const unknown = unacknowledgedDraftRef.current;
			return !!(
				inputRef.current ||
				inputStateRef.current.fileReferences.length ||
				unknown?.unsynced ||
				(unknown && !sameFileReferenceInput(inputStateRef.current, unknown.input))
			);
		}, []);

		useEffect(() => {
			if (
				!currentUserId ||
				!draftHydrated ||
				sendingRef.current ||
				draftOwnerScopeRef.current !== currentDraftScope
			)
				return;
			if (!hasUnsyncedLocalInput()) unsyncedBaseRevisionRef.current = null;
			else
				unsyncedBaseRevisionRef.current ??= Math.max(
					lastDraftRevisionRef.current ?? -1,
					seenDraftRevisionRef.current ?? -1,
				);
			const unknown = unacknowledgedDraftRef.current;
			const unknownEdited =
				unknown &&
				(unknown.unsynced || !sameFileReferenceInput(inputStateRef.current, unknown.input));
			// Without a trusted server baseline, reverting to the restored value cannot acknowledge edits.
			if (unknownEdited) unknown.unsynced = true;
			// Editing resumes: the displaced-draft notice and its restore offer are stale.
			if (
				lastSyncedDraftRef.current &&
				!sameFileReferenceInput(inputState, lastSyncedDraftRef.current)
			)
				setDisplacedDraft(null);
			persistNarratorInputDraft(
				currentUserId,
				narratorId,
				input,
				lastDraftRevisionRef.current,
				lastDraftUpdatedAtRef.current,
				fileReferences,
				lastSyncedDraftRef.current ?? (unknownEdited ? null : undefined),
				readPersistableDocument(inputState.composerDocument),
			);
		}, [
			currentUserId,
			currentDraftScope,
			draftHydrated,
			input,
			inputState,
			fileReferences,
			narratorId,
			sendingRef,
			readPersistableDocument,
			hasUnsyncedLocalInput,
		]);

		const syncDraftNow = useCallback(
			async (
				text: string,
				references = inputStateRef.current.fileReferences,
				composerDocument: ComposerDocument | null = inputStateRef.current.composerDocument ?? null,
			) => {
				const refs = copyFileReferences(references, text);
				if (!currentUserId || getToken() !== token) throw new Error("Current user is unavailable");
				if (draftOwnerScopeRef.current !== currentDraftScope)
					throw new Error("Draft belongs to a previous account or narrator");
				if (lastDraftRevisionRef.current == null)
					throw new Error("Draft has not been loaded from the server");
				if (!isDraftWithinSyncLimit(text)) {
					throw new Error(`Draft exceeds the ${MAX_NARRATOR_DRAFT_CHARS} character sync limit`);
				}
				if (draftSyncTimerRef.current) {
					clearTimeout(draftSyncTimerRef.current);
					draftSyncTimerRef.current = null;
				}
				const seq = ++draftSyncSeqRef.current;
				const result = await api.updateNarratorDraft(
					narratorId,
					text,
					draftSourceIdRef.current,
					refs,
					readPersistableDocument(composerDocument),
					keptOverUnseenRef.current ? undefined : lastDraftRevisionRef.current,
				);
				if (
					seq === draftSyncSeqRef.current &&
					getToken() === token &&
					qc.getQueryData<{ id?: string }>(["auth", "me"])?.id === currentUserId
				) {
					lastSyncedDraftRef.current = {
						text: result.text,
						fileReferences: readFileReferences(result.fileReferences, result.text),
						composerDocument: readComposerDocument(result.composerDocument),
					};
					lastDraftRevisionRef.current = result.revision;
					lastDraftUpdatedAtRef.current = result.updatedAt;
					keptOverUnseenRef.current = false;
					// Typing that continued during the save builds on it, not on an older base.
					unsyncedBaseRevisionRef.current = sameFileReferenceInput(
						inputStateRef.current,
						lastSyncedDraftRef.current,
					)
						? null
						: result.revision;
					setDraftSyncState("ready");
					persistNarratorInputDraft(
						currentUserId,
						narratorId,
						inputRef.current,
						result.revision,
						result.updatedAt,
						inputStateRef.current.fileReferences,
						lastSyncedDraftRef.current,
						readPersistableDocument(inputStateRef.current.composerDocument),
					);
					qc.setQueryData(["narrators", narratorId], (old: Record<string, unknown> | undefined) =>
						old ? { ...old, traits: result.traits, hasDraft: result.hasDraft } : old,
					);
				}
				return result;
			},
			[currentUserId, currentDraftScope, narratorId, qc, readPersistableDocument, token],
		);

		const clearTextAndDraft = useCallback(() => {
			restoreInput("", []);
			declareDocumentAssets([]);
			releaseUnusedResources();
			attachmentStateRef.current.onChange?.([], [], []);
			if (draftSyncState === "ready") void syncDraftNow("", [], null).catch(() => {});
		}, [draftSyncState, syncDraftNow, restoreInput, releaseUnusedResources, declareDocumentAssets]);

		const hideTextForSend = useCallback(() => {
			restoreInput("", []);
		}, [restoreInput]);

		// Reclaim pre-facade draft/history keys once per tab.
		//
		// Those keys were unbounded in count and up to 512k characters each, and
		// nothing ever enumerated the area to expire them — so a tab that already
		// accumulated dozens carries their quota cost until it is closed, which is the
		// state that made typing (and the desktop) stutter. The per-narrator cleanup in
		// the hydration effect below only reaches ids this tab happens to reopen, so a
		// sweep is what actually frees an already-degraded session.
		// Input history is MIGRATED rather than dropped: unlike a draft it has no server
		// copy, so deleting it would silently cost the user their up-arrow recall.
		useEffect(() => {
			purgeLegacyNarratorInputStorage(writeInputHistoryEntries);
		}, []);

		useEffect(() => {
			void draftLoadAttempt;
			// An old account/narrator's in-flight save must not overwrite the newly hydrated pair.
			draftSyncSeqRef.current++;
			const readEpoch = ++draftReadEpochRef.current;
			hydrationEpochRef.current = readEpoch;
			metaReadRef.current?.abort();
			metaReadRef.current = null;
			pendingDraftMetaRef.current = null;
			draftOwnerScopeRef.current = null;
			seenDraftRevisionRef.current = null;
			unsyncedBaseRevisionRef.current = null;
			continuedThroughRef.current = null;
			keptOverUnseenRef.current = false;
			if (!currentUserId) {
				restoreInput("", []);
				lastDraftRevisionRef.current = null;
				lastDraftUpdatedAtRef.current = null;
				lastSyncedDraftRef.current = null;
				unacknowledgedDraftRef.current = null;
				setDraftHydrated(false);
				setDraftSyncState("loading");
				return;
			}
			let cancelled = false;
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 15_000);
			const isCurrent = () =>
				!cancelled &&
				getToken() === token &&
				draftReadEpochRef.current === readEpoch &&
				qc.getQueryData<{ id?: string }>(["auth", "me"])?.id === currentUserId;
			const alive = () => isCurrent() && !controller.signal.aborted;
			setDraftHydrated(false);
			setDraftSyncState("loading");
			setDisplacedDraft(null);
			lastSyncedDraftRef.current = null;
			unacknowledgedDraftRef.current = null;
			lastDraftRevisionRef.current = null;
			if (draftSyncTimerRef.current) {
				clearTimeout(draftSyncTimerRef.current);
				draftSyncTimerRef.current = null;
			}
			cleanupLegacyNarratorInputStorage(currentUserId, narratorId);
			const localDraft = readNarratorInputDraft(currentUserId, narratorId);
			lastDraftRevisionRef.current = localDraft.serverRevision;
			lastDraftUpdatedAtRef.current = localDraft.serverUpdatedAt;
			restoreInput(localDraft.text, localDraft.fileReferences ?? [], localDraft.composerDocument);
			const localDraftAtRequest = inputStateRef.current;
			// Restore trusted text AND references before the persist effect is enabled.
			// A dirty clear or a legacy/unknown CAS base must not be stamped synchronized.
			if (isAcknowledgedNarratorDraft(localDraft)) {
				lastSyncedDraftRef.current = localDraftAtRequest;
			} else {
				unacknowledgedDraftRef.current = {
					input: localDraftAtRequest,
					unsynced: !!localDraft.unsynced,
				};
				unsyncedBaseRevisionRef.current = localDraft.serverRevision;
			}
			draftOwnerScopeRef.current = currentDraftScope;
			setDraftHydrated(true);
			if (localDraftOnly) {
				hydrationEpochRef.current = null;
				clearTimeout(timer);
				setDraftSyncState("local");
				return;
			}

			const loadDraft = async () => {
				try {
					const panel = await api.getNarratorPanelState(narratorId, {
						readScope,
						signal: controller.signal,
						fresh: draftLoadAttempt > 0,
					});
					if (!alive()) return;
					seenDraftRevisionRef.current = Math.max(
						seenDraftRevisionRef.current ?? -1,
						panel.draft.revision,
					);
					if (canHydrateNarratorDraftFromMeta(localDraft, panel.draft)) {
						// The local snapshot is acknowledged. Keep any text/references typed while metadata loaded.
						lastSyncedDraftRef.current = {
							text: localDraft.text,
							fileReferences: readFileReferences(localDraft.fileReferences, localDraft.text),
							composerDocument: localDraft.composerDocument,
						};
						lastDraftRevisionRef.current = panel.draft.revision;
						lastDraftUpdatedAtRef.current = panel.draft.updatedAt;
						setDraftSyncState("ready");
						persistNarratorInputDraft(
							currentUserId,
							narratorId,
							inputRef.current,
							panel.draft.revision,
							panel.draft.updatedAt,
							inputStateRef.current.fileReferences,
							lastSyncedDraftRef.current,
							readPersistableDocument(inputStateRef.current.composerDocument),
						);
						return;
					}
					if (!panel.draft.hasDraft) {
						// A tombstone has no body, references or rich document to retrieve.
						return {
							...panel.draft,
							text: "",
							fileReferences: [],
							sourceId: null,
							updatedBy: null,
						};
					}
				} catch (error) {
					if (!alive() || !shouldFallbackPanelState(error)) throw error;
				}
				if (!alive()) return;
				return api.getNarratorDraft(narratorId, controller.signal);
			};

			loadDraft()
				.then((draft) => {
					if (!alive() || !draft) return;
					const serverText = draft.hasDraft ? draft.text : "";
					const serverFileReferences = draft.hasDraft
						? readFileReferences(draft.fileReferences, serverText)
						: [];
					const currentInput = inputRef.current;
					const resolved = resolveHydratedNarratorDraft({
						local: localDraft,
						serverText,
						serverFileReferences,
						serverRevision: draft.revision,
						serverComposerDocument: readComposerDocument(draft.composerDocument),
						currentComposerDocument: readPersistableDocument(
							inputStateRef.current.composerDocument,
						),
						currentInput,
						currentFileReferences: inputStateRef.current.fileReferences,
						localChangedSinceRequest:
							!sameFileReferenceInput(inputStateRef.current, localDraftAtRequest) ||
							(!!unacknowledgedDraftRef.current?.unsynced && !localDraft.unsynced),
						serverWrittenHere: isThisTabNarratorDraftSource(draft.sourceId),
					});
					if (resolved.composerDocument || localDraft.composerDocument)
						restoreRemoteInput(
							resolved.text,
							resolved.fileReferences ?? [],
							resolved.composerDocument,
						);
					else
						restoreInput(resolved.text, resolved.fileReferences ?? [], resolved.composerDocument);
					if (resolved.staleLocal)
						setDisplacedDraft({
							kind: "stale",
							input: {
								text: resolved.staleLocal.text,
								fileReferences: resolved.staleLocal.fileReferences ?? [],
								composerDocument: resolved.staleLocal.composerDocument,
							},
						});
					const serverInput = {
						text: serverText,
						fileReferences: serverFileReferences,
						composerDocument: readComposerDocument(draft.composerDocument),
					};
					lastSyncedDraftRef.current = serverInput;
					/*
					 * Input kept over a server version this composer never showed (typed while
					 * the body loaded, or unsynced edits over another tab's or device's write):
					 * the next save replaces it unseen, so it must not claim to continue it.
					 */
					keptOverUnseenRef.current =
						localDraft.serverRevision !== draft.revision &&
						!isThisTabNarratorDraftSource(draft.sourceId) &&
						!sameFileReferenceInput(
							{
								text: resolved.text,
								fileReferences: resolved.fileReferences ?? [],
								composerDocument: resolved.composerDocument,
							},
							serverInput,
						);
					lastDraftRevisionRef.current = draft.revision;
					lastDraftUpdatedAtRef.current = draft.updatedAt;
					persistNarratorInputDraft(
						currentUserId,
						narratorId,
						resolved.text,
						draft.revision,
						draft.updatedAt,
						resolved.fileReferences ?? [],
						lastSyncedDraftRef.current,
						readPersistableDocument(inputStateRef.current.composerDocument),
					);
					setDraftSyncState("ready");
				})
				.catch(() => {
					// A timeout is an actionable error, not a lifecycle cancellation.
					if (isCurrent()) setDraftSyncState("error");
				})
				.finally(() => {
					clearTimeout(timer);
					if (hydrationEpochRef.current !== readEpoch) return;
					hydrationEpochRef.current = null;
					if (!cancelled && getToken() === token) drainDraftMetaRef.current();
				});
			return () => {
				cancelled = true;
				if (hydrationEpochRef.current === readEpoch) hydrationEpochRef.current = null;
				metaReadRef.current?.abort();
				metaReadRef.current = null;
				clearTimeout(timer);
				draftSyncSeqRef.current++;
				controller.abort();
			};
		}, [
			currentUserId,
			currentDraftScope,
			readScope,
			token,
			draftLoadAttempt,
			localDraftOnly,
			narratorId,
			restoreInput,
			restoreRemoteInput,
			readPersistableDocument,
			qc,
		]);

		useEffect(() => {
			if (!draftHydrated || !currentUserId || draftSyncState !== "ready" || sendingRef.current)
				return;
			if (!isDraftWithinSyncLimit(input)) return;
			if (
				lastSyncedDraftRef.current &&
				sameFileReferenceInput(inputState, lastSyncedDraftRef.current)
			)
				return;
			if (draftSyncTimerRef.current) clearTimeout(draftSyncTimerRef.current);
			draftSyncTimerRef.current = setTimeout(() => {
				draftSyncTimerRef.current = null;
				void syncDraftNow(inputRef.current).catch((err) => {
					if (import.meta.env.DEV) console.warn("[NarratorComposer] draft sync failed:", err);
				});
			}, INPUT_DRAFT_SYNC_DEBOUNCE_MS);
			return () => {
				if (draftSyncTimerRef.current) {
					clearTimeout(draftSyncTimerRef.current);
					draftSyncTimerRef.current = null;
				}
			};
		}, [currentUserId, draftHydrated, draftSyncState, input, inputState, syncDraftNow, sendingRef]);

		const retryDraftHydration = useCallback(() => {
			setDraftLoadAttempt((attempt) => attempt + 1);
		}, []);

		const commitDraftAfterSend = useCallback(() => {
			if (draftSyncState === "ready") {
				setDraftSyncState("loading");
				// The clear is an ordinary save: on failure the composer stays empty and
				// unsynced, so the debounced autosave retries it. "error" means the server
				// draft could not be read and paused syncing until a manual retry.
				const scope = draftOwnerScopeRef.current;
				void syncDraftNow("", [], null).catch(() => {
					if (draftOwnerScopeRef.current !== scope || hydrationEpochRef.current !== null) return;
					setDraftSyncState((state) => (state === "loading" ? "ready" : state));
				});
			}
			releaseUnusedResources();
		}, [draftSyncState, syncDraftNow, releaseUnusedResources]);

		/** Bring back the set-aside version; the debounced save then makes it the draft. */
		const restoreDisplacedDraft = useCallback(() => {
			if (!displacedDraft) return;
			const { text, fileReferences: refs, composerDocument } = displacedDraft.input;
			restoreRemoteInput(text, refs, composerDocument);
			setDisplacedDraft(null);
		}, [displacedDraft, restoreRemoteInput]);

		const remoteDraftHandlerRef = useRef<(draft: NarratorRemoteDraft) => void>(() => {});
		const handleDraftChanged = useCallback(
			(draft: NarratorRemoteDraft) => {
				if (getToken() !== token) return;
				const currentRevision = lastDraftRevisionRef.current;
				if (currentRevision != null && draft.revision < currentRevision) return;
				seenDraftRevisionRef.current = Math.max(seenDraftRevisionRef.current ?? -1, draft.revision);
				const fromThisEditor = draft.sourceId === draftSourceIdRef.current;
				// Another composer of this tab: an earlier mount's save landing late, or a
				// second view of the same narrator. Never "another tab or device".
				const fromThisTab = !fromThisEditor && isThisTabNarratorDraftSource(draft.sourceId);
				if (!fromThisEditor && draft.continues) {
					const chainBase = Math.max(continuedThroughRef.current ?? -1, currentRevision ?? -1);
					if (draft.revision - 1 <= chainBase)
						continuedThroughRef.current = Math.max(chainBase, draft.revision);
				}
				/*
				 * Unsynced edits here are newer than a write from elsewhere in this tab: the
				 * user is typing here, and that write is an older save (or a view they left).
				 * Keep them on screen and let the next debounced save supersede the remote.
				 * Only the bookkeeping advances. "ready" matters when this event discarded
				 * the in-flight hydration: without it the save would stay gated on "loading".
				 */
				const keepLocalEdits = () => {
					if (!fromThisTab) keptOverUnseenRef.current = true;
					lastDraftRevisionRef.current = draft.revision;
					lastDraftUpdatedAtRef.current = draft.updatedAt;
					setDraftSyncState("ready");
				};
				if (draft.hasDraft && draft.hasComposerDocument && !draft.composerDocument) {
					// The echo of this composer's own save: its PUT response carries the whole
					// draft. Fetching the body again only added a read whose failure or delay
					// (a busy server, a reconnect) paused syncing with a false error.
					if (fromThisEditor) return;
					if (hydrationEpochRef.current !== null || metaReadRef.current) {
						if (
							!pendingDraftMetaRef.current ||
							draft.revision > pendingDraftMetaRef.current.revision
						)
							pendingDraftMetaRef.current = draft;
						return;
					}
					if (fromThisTab && hasUnsyncedLocalInput()) {
						draftReadEpochRef.current++;
						keepLocalEdits();
						return;
					}
					const epoch = ++draftReadEpochRef.current;
					const scope = draftOwnerScopeRef.current;
					void api
						.getNarratorDraft(narratorId, AbortSignal.timeout(15_000))
						.then((detail) => {
							if (
								getToken() !== token ||
								epoch !== draftReadEpochRef.current ||
								scope !== draftOwnerScopeRef.current ||
								detail.revision < draft.revision ||
								detail.revision < (lastDraftRevisionRef.current ?? 0)
							)
								return;
							// A newer save may legitimately clear the draft or come from a legacy text client.
							// Only the same nonempty revision is bound by this summary's layout promise.
							if (
								detail.hasDraft &&
								detail.revision === draft.revision &&
								!readComposerDocument(detail.composerDocument)
							)
								throw new Error("Draft detail is missing the announced layout");
							remoteDraftHandlerRef.current({
								...detail,
								hasComposerDocument: false,
								// The summary's continuation applies only to the revision it announced.
								...(detail.revision === draft.revision && draft.continues
									? { continues: true }
									: {}),
							});
						})
						.catch(() => {
							if (
								getToken() === token &&
								epoch === draftReadEpochRef.current &&
								scope === draftOwnerScopeRef.current &&
								// PUT already returns the full draft after broadcasting its summary.
								// A failed redundant GET cannot invalidate that acknowledged snapshot.
								!(
									(lastDraftRevisionRef.current ?? -1) >= draft.revision &&
									lastSyncedDraftRef.current
								)
							)
								setDraftSyncState("error");
						});
					return;
				}
				draftReadEpochRef.current++;
				const remoteText = draft.hasDraft ? draft.text : "";
				const remoteRefs = draft.hasDraft
					? readFileReferences(draft.fileReferences, remoteText)
					: [];
				const remoteInput = {
					text: remoteText,
					fileReferences: remoteRefs,
					composerDocument: draft.composerDocument,
				};
				const hasLocalUnsyncedChanges = hasUnsyncedLocalInput();
				const unsyncedBase = unsyncedBaseRevisionRef.current ?? currentRevision ?? -1;
				if (
					!fromThisEditor &&
					hasLocalUnsyncedChanges &&
					// Edits begun after this revision was announced (typed while its body
					// loaded) are newer than it, as are edits racing this tab's own saves.
					(fromThisTab || unsyncedBase >= draft.revision)
				) {
					keepLocalEdits();
					return;
				}
				const hasContent = (value: FileReferenceInput) =>
					!!(value.text || value.fileReferences.length || value.composerDocument?.assets.length);
				if (!fromThisEditor) {
					/*
					 * Another editor wrote a revision newer than any unsynced edits here. One
					 * user does not type on two devices at once, so those edits are stale: a
					 * backgrounded phone tab resuming with a pending save, say. Keeping them
					 * would push them over the newer draft on the next debounced save, so the
					 * remote body is shown and the local edits are only offered back.
					 */
					const displaced = {
						kind: hasLocalUnsyncedChanges ? ("stale" as const) : ("remote" as const),
						input: inputStateRef.current,
					};
					/*
					 * A clean composer loses nothing its writer had not seen when the write came
					 * from this tab, or continued (directly or through a run of continuing
					 * writes) the very revision shown here: typing that moved to another tab,
					 * or a send there that cleared the draft. Only a write from a stale base,
					 * one that overwrote a version unseen by its writer, earns the offer back.
					 */
					const followsSilently =
						!hasLocalUnsyncedChanges &&
						(fromThisTab || draft.revision <= (continuedThroughRef.current ?? -1));
					restoreRemoteInput(remoteText, remoteRefs, draft.composerDocument);
					setDisplacedDraft((previous) => {
						// A write that brings back the set-aside version settles it.
						if (previous && sameFileReferenceInput(previous.input, remoteInput)) return null;
						// Keep the earliest version: it is the one this composer actually showed.
						if (previous) return previous;
						if (followsSilently) return null;
						return hasContent(displaced.input) &&
							!sameFileReferenceInput(displaced.input, remoteInput)
							? displaced
							: null;
					});
				}
				lastSyncedDraftRef.current = remoteInput;
				lastDraftRevisionRef.current = draft.revision;
				lastDraftUpdatedAtRef.current = draft.updatedAt;
				setDraftSyncState("ready");
				const nextInput = fromThisEditor ? inputStateRef.current : remoteInput;
				if (currentUserId) {
					persistNarratorInputDraft(
						currentUserId,
						narratorId,
						nextInput.text,
						draft.revision,
						draft.updatedAt,
						nextInput.fileReferences,
						lastSyncedDraftRef.current,
						readPersistableDocument(nextInput.composerDocument),
					);
				}
			},
			[
				currentUserId,
				narratorId,
				restoreRemoteInput,
				readPersistableDocument,
				hasUnsyncedLocalInput,
				token,
			],
		);

		remoteDraftHandlerRef.current = handleDraftChanged;

		/*
		 * Reconnect reconcile entry point. The panel-state snapshot carries draft
		 * metadata but never a body; when it proves the live event stream missed a
		 * write (WS gap), pull the body and run it through the normal state machine.
		 * The local-keystrokes-win rule inside handleDraftChanged still applies.
		 */
		const drainDraftMeta = useCallback(() => {
			if (
				localDraftOnly ||
				hydrationEpochRef.current !== null ||
				metaReadRef.current ||
				getToken() !== token
			)
				return;
			if (!pendingDraftMetaRef.current) return;
			if (pendingDraftMetaRef.current.revision <= (lastDraftRevisionRef.current ?? -1)) {
				pendingDraftMetaRef.current = null;
				return;
			}
			const controller = new AbortController();
			metaReadRef.current = controller;
			const scope = draftOwnerScopeRef.current;
			const unsubscribe = onTokenChange(() => {
				if (getToken() !== token) controller.abort();
			});
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, 15_000);
			void (async () => {
				// Coalesce all announcements during hydration/in-flight reads. A busy
				// remote editor cannot create an unbounded catch-up request loop.
				for (let reads = 0; reads < 3; reads++) {
					const meta = pendingDraftMetaRef.current;
					if (!meta || meta.revision <= (lastDraftRevisionRef.current ?? -1)) {
						pendingDraftMetaRef.current = null;
						return;
					}
					const epoch = draftReadEpochRef.current;
					const detail = await api.getNarratorDraft(narratorId, controller.signal);
					if (
						controller.signal.aborted ||
						getToken() !== token ||
						scope !== draftOwnerScopeRef.current
					)
						return;
					if (epoch !== draftReadEpochRef.current) continue;
					if (detail.revision < meta.revision)
						throw new Error("Draft detail predates announced revision");
					if (detail.revision > (lastDraftRevisionRef.current ?? -1))
						remoteDraftHandlerRef.current({ ...detail, hasComposerDocument: false });
				}
				if ((pendingDraftMetaRef.current?.revision ?? -1) > (lastDraftRevisionRef.current ?? -1))
					throw new Error("Draft recovery budget exceeded");
			})()
				.catch(() => {
					if (
						(timedOut || !controller.signal.aborted) &&
						getToken() === token &&
						scope === draftOwnerScopeRef.current
					)
						setDraftSyncState("error");
				})
				.finally(() => {
					clearTimeout(timer);
					unsubscribe();
					if (metaReadRef.current === controller) metaReadRef.current = null;
				});
		}, [localDraftOnly, narratorId, token]);
		drainDraftMetaRef.current = drainDraftMeta;
		const handleDraftMeta = useCallback(
			(meta: { hasDraft: boolean; revision: number; updatedAt: string | null }) => {
				if (
					localDraftOnly ||
					getToken() !== token ||
					meta.revision <= (lastDraftRevisionRef.current ?? -1)
				)
					return;
				seenDraftRevisionRef.current = Math.max(seenDraftRevisionRef.current ?? -1, meta.revision);
				if (!pendingDraftMetaRef.current || meta.revision > pendingDraftMetaRef.current.revision)
					pendingDraftMetaRef.current = meta;
				drainDraftMeta();
			},
			[drainDraftMeta, localDraftOnly, token],
		);

		// --- Command popover ---
		// A quoted message is never a slash command: the quote prefix leads its text.
		const commandInput = document.paragraphs.some((paragraph) =>
			paragraph.children.some((node) => node.type !== "text" && node.type !== "break"),
		)
			? ""
			: bodyText;
		// Only fetch commands when user starts typing "/" to avoid unnecessary API call on page load
		const typingCommand = commandInput.startsWith("/") && draft?.commands !== false;
		const { data: sessionCommands } = useNarratorCommands(
			typingCommand && !draft ? narratorId : undefined,
		);
		const { data: draftCommands } = useDraftComposerCommands(
			draft?.cwd ?? null,
			typingCommand && !!draft,
		);
		const commandsList =
			draft?.commands === false ? undefined : draft ? draftCommands : sessionCommands;
		// Show command popover only when typing command name (no space yet),
		// or when typing optional tool sub-completion (/load <tool>, /unload <tool>).
		// Suppress when browsing input history so arrow keys keep navigating history.
		const commandPopoverVisible =
			typingCommand &&
			editorFocused &&
			commandInput.startsWith("/") &&
			!commandInput.includes("\n") &&
			(!commandInput.includes(" ") ||
				// /load <tool>, /unload <tool>, and the skill sub-completions
				// (/load skill <name>, /unload all_skills, ...).
				/^\/(?:load|unload)\s(?:skill(?:\s\S*)?|\S*)$/i.test(commandInput)) &&
			(commandsList?.length ?? 0) > 0 &&
			!inputHistory.isBrowsing;
		// Matched command for param helper (after space is typed)
		const matchedCommand = useMemo(() => {
			if (!commandInput.startsWith("/") || !commandsList?.length) return null;
			const spaceIdx = commandInput.indexOf(" ");
			if (spaceIdx === -1) return null;
			const cmdName = commandInput.slice(1, spaceIdx);
			return (
				commandsList.find(
					(c) => c.name.toLowerCase() === cmdName.toLowerCase() && c.type === "command",
				) ?? null
			);
		}, [commandInput, commandsList]);
		const handleCommandSelect = useCallback(
			(cmd: CommandItem) => {
				if (cmd.type === "skill") {
					// Skill selected — use /skill command so backend injects content directly
					setBodyText(`/skill ${cmd.name} `);
				} else if (cmd.type === "tool" && !cmd.name.includes(" ")) {
					// Parent /load entry — expand to show sub-items
					setBodyText(`/${cmd.name} `);
				} else {
					// Always keep command format — user can continue typing or press space for params
					setBodyText(`/${cmd.name}`);
				}
			},
			[setBodyText],
		);
		const closeCommandPopover = useCallback(() => {
			clearTextAndDraft();
		}, [clearTextAndDraft]);

		// === Authored narrator references (ordinary @text is never promoted) =========
		const composerVisible = useEditorPanelVisible();
		const [mentionCaret, setMentionCaret] = useState<number | null>(null);
		const [queryContext, setQueryContext] = useState<InlineComposerTextContext | null>(null);
		const mentionContextRef = useRef<InlineComposerTextContext | null>(null);
		const mentionComposing = useRef(false);
		const mentionQuery = useMemo(() => {
			if (mentionCaret === null || !queryContext) return null;
			// Atom boundaries must never be joined into a mention token.
			if (commandInput.startsWith("/")) return null;
			return getMentionQuery(queryContext.text, queryContext.caret - queryContext.start);
		}, [commandInput, mentionCaret, queryContext]);
		const mentionPopoverVisible =
			composerVisible &&
			editorFocused &&
			mentionQuery !== null &&
			!inputHistory.isBrowsing &&
			!draft;
		const {
			candidates: mentionCandidates,
			loading: mentionLoading,
			error: mentionError,
			verification: mentionVerification,
			verifyCandidate: verifyMentionCandidate,
			verifyExactCandidate,
			cancelVerification: cancelMentionVerification,
		} = useNarratorMentionCandidates(
			narratorId,
			mentionQuery,
			mentionPopoverVisible,
			composerVisible && !draft,
		);
		const handleComposerSelection = useCallback(
			(selection: { start: number; end: number }) => {
				const input = editorRef.current?.getElement();
				const focused = input?.contains(input.ownerDocument.activeElement);
				const next = focused ? (editorRef.current?.getTextContext() ?? null) : null;
				if (!sameTextContext(mentionContextRef.current, next)) {
					mentionContextRef.current = next;
					cancelMentionVerification();
					setQueryContext(next);
				}
				setMentionCaret(focused ? selection.start : null);
			},
			[cancelMentionVerification],
		);
		useEffect(() => {
			if (!editorElement) return;
			const start = () => {
				mentionComposing.current = true;
				cancelMentionVerification();
			};
			const end = () => {
				mentionComposing.current = false;
			};
			editorElement.addEventListener("compositionstart", start, true);
			editorElement.addEventListener("compositionend", end, true);
			return () => {
				editorElement.removeEventListener("compositionstart", start, true);
				editorElement.removeEventListener("compositionend", end, true);
				end();
			};
		}, [editorElement, cancelMentionVerification]);
		const insertNarratorReference = useCallback(
			(candidate: MentionCandidate) => {
				if (candidate.id === narratorId || candidate.canConnect === false) return;
				const editor = editorRef.current;
				if (!editor) return;
				editor.focus();
				editor.insertNodes([
					{
						type: "narratorReference",
						id: composerNodeId(),
						narratorId: candidate.id,
						label: (
							candidate.title?.replace(/\p{Cc}/gu, " ").trim() ||
							candidate.handle ||
							candidate.id
						).slice(0, 256),
					},
					{ type: "text", text: " " },
				]);
				mentionContextRef.current = null;
				setMentionCaret(null);
				setQueryContext(null);
			},
			[narratorId],
		);
		const handleMentionSelect = useCallback(
			(candidate: MentionCandidate) => {
				const editor = editorRef.current;
				const input = editor?.getElement();
				if (
					!editor ||
					!input?.contains(input.ownerDocument.activeElement) ||
					!queryContext ||
					mentionComposing.current ||
					sendingRef.current ||
					!sameTextContext(queryContext, editor.getTextContext())
				)
					return;
				const at = queryContext.text
					.slice(0, queryContext.caret - queryContext.start)
					.lastIndexOf("@");
				if (at < 0) return;
				const stillSelected = captureNativeSelectionCheck(input.ownerDocument);
				verifyMentionCandidate(candidate.id, (eligible) => {
					// Leave the token and caret untouched until authorized.
					if (
						editorRef.current?.getElement() !== input ||
						!input.contains(input.ownerDocument.activeElement) ||
						mentionComposing.current ||
						sendingRef.current ||
						!input.ownerDocument.hasFocus() ||
						!stillSelected() ||
						!sameTextContext(queryContext, editor.getTextContext())
					)
						return;
					editor.setSelection(queryContext.start + at, queryContext.caret);
					insertNarratorReference(eligible);
				});
			},
			[queryContext, sendingRef, verifyMentionCandidate, insertNarratorReference],
		);
		const handleNarratorDrop = useCallback(
			(hit: PanelDragState) => {
				if (sendingRef.current || mentionComposing.current || hit.id === narratorId) return;
				const editor = editorRef.current;
				const input = editor?.getElement();
				if (!editor || !input) return;
				cancelMentionVerification();
				// Capture the precise drop point without moving the original selection while
				// permissions are pending (or at all if the target is rejected).
				const previous = editor.captureSelectionBookmark();
				if (!editor.setSelectionAtPoint(hit.x, hit.y)) {
					previous.cancel();
					return;
				}
				const droppedAt = editor.captureSelectionBookmark();
				if (!previous.restore()) {
					droppedAt.cancel();
					return;
				}
				const doc = input.ownerDocument;
				const view = doc.defaultView;
				const focusedBefore = doc.activeElement;
				const stillSelected = captureNativeSelectionCheck(doc);
				const onKey = (event: KeyboardEvent) => {
					if (event.isComposing || event.keyCode === 229) return;
					if (event.key === "Escape") cancelMentionVerification();
					if (
						event.key === "Enter" &&
						!event.shiftKey &&
						(event.target as Node | null)?.nodeType &&
						input.contains(event.target as Node)
					) {
						event.preventDefault();
						event.stopPropagation();
					}
				};
				const stopWatching = () => {
					doc.removeEventListener("focusin", cancelMentionVerification, true);
					doc.removeEventListener("keydown", onKey, true);
					view?.removeEventListener("blur", cancelMentionVerification);
				};
				const discard = () => {
					stopWatching();
					droppedAt.cancel();
				};
				const signal = verifyExactCandidate(
					hit.id,
					(eligible) => {
						stopWatching();
						if (
							editorRef.current?.getElement() !== input ||
							doc.activeElement !== focusedBefore ||
							!doc.hasFocus() ||
							!stillSelected() ||
							mentionComposing.current ||
							sendingRef.current
						) {
							droppedAt.cancel();
							return;
						}
						if (droppedAt.restore())
							insertNarratorReference({ ...eligible, title: hit.title || eligible.title });
					},
					(status) => {
						discard();
						notifications.show({
							color: "red",
							message: t(status === "denied" ? "mentionVerifyDenied" : "mentionVerifyError"),
						});
					},
				);
				if (!signal) {
					droppedAt.cancel();
					return;
				}
				signal.addEventListener("abort", discard, { once: true });
				doc.addEventListener("focusin", cancelMentionVerification, true);
				doc.addEventListener("keydown", onKey, true);
				view?.addEventListener("blur", cancelMentionVerification);
			},
			[
				narratorId,
				sendingRef,
				cancelMentionVerification,
				verifyExactCandidate,
				insertNarratorReference,
				t,
			],
		);
		useEffect(
			() =>
				registerPanelDropTarget({
					id: `composer:${narratorId}:${dropTargetId}`,
					priority: PANEL_DROP_PRIORITY.composer,
					hitTest: (state) => {
						const element = editorRef.current?.getElement();
						if (!element || !composerVisible || draft || state.subjectKind !== "narrator")
							return null;
						const rect = element.getBoundingClientRect();
						return rect.width > 0 &&
							rect.height > 0 &&
							state.x >= rect.left &&
							state.x <= rect.right &&
							state.y >= rect.top &&
							state.y <= rect.bottom
							? state
							: null;
					},
					onDrop: (_state, hit) => handleNarratorDrop(hit),
				}),
			[narratorId, dropTargetId, composerVisible, draft, handleNarratorDrop],
		);
		const closeMentionPopover = useCallback(() => {
			cancelMentionVerification();
			setMentionCaret(null);
		}, [cancelMentionVerification]);

		const [dismissedFileQuery, setDismissedFileQuery] = useState<string | null>(null);
		const fileQuery = useMemo(() => {
			if (REMOTE_BUILD) return null;
			if (
				!editorFocused ||
				mentionCaret === null ||
				!queryContext ||
				commandInput.startsWith("/") ||
				inputHistory.isBrowsing
			)
				return null;
			const query = getFileReferenceQuery(
				bodyText,
				mentionCaret,
				bodyInput.fileReferences,
				queryContext.start,
			);
			return query && JSON.stringify([bodyText, mentionCaret]) !== dismissedFileQuery
				? query
				: null;
		}, [
			bodyText,
			bodyInput.fileReferences,
			commandInput,
			mentionCaret,
			queryContext,
			editorFocused,
			inputHistory.isBrowsing,
			dismissedFileQuery,
		]);
		const closeFilePopover = useCallback(() => {
			setDismissedFileQuery(
				JSON.stringify([readQuotedInput().body.text, editorRef.current?.getSelection().start]),
			);
		}, [readQuotedInput]);
		const moveFileCaret = useCallback((caret: number) => {
			requestAnimationFrame(() => {
				editorRef.current?.focus();
				editorRef.current?.setSelection(caret, caret);
				setMentionCaret(caret);
			});
		}, []);
		const handleFileSelect = useCallback(
			(reference: FileReference) => {
				if (!fileQuery) return;
				try {
					editorRef.current?.setSelection(fileQuery.start, fileQuery.end);
					editorRef.current?.insertNodes([
						{ type: "fileReference", id: reference.id, reference },
						{ type: "text", text: " " },
					]);
					if (fileCacheScope) rememberFileReference(fileCacheScope, reference);
					setDismissedFileQuery(null);
				} catch (error) {
					notifications.show({
						title: t("fileReferences.addFailed"),
						message: error instanceof Error ? error.message : String(error),
						color: "red",
					});
				}
			},
			[fileQuery, fileCacheScope, t],
		);
		const handleFileNavigate = useCallback(
			(candidate: FileReferenceCandidate) => {
				if (!fileQuery) return;
				const prefix = `#${candidate.relativePath.replace(/[\\/]+$/, "")}/`;
				const body = readQuotedInput().body.text;
				setBodyText(body.slice(0, fileQuery.start) + prefix + body.slice(fileQuery.end));
				moveFileCaret(fileQuery.start + prefix.length);
			},
			[fileQuery, setBodyText, moveFileCaret, readQuotedInput],
		);
		useEffect(() => dock?.registerAddFileReference?.(addFileReference), [dock, addFileReference]);

		// === Selection quotes ======================================================
		const acceptQuoteRef = useRef<(candidate: QuoteCandidate) => void>(() => {});
		const [selectionButtons] = useLocalPref("narrafork_selection_buttons");
		const quoteCandidate = useQuoteCandidate({
			textareaRef,
			element: editorElement,
			enabled: selectionButtons,
			onShortcut: (candidate) => acceptQuoteRef.current(candidate),
		});
		const acceptQuote = useCallback(
			(candidate: QuoteCandidate) => {
				if (hasUnconfirmedLegacyAttachments()) {
					notifications.show({
						color: "yellow",
						message: t(
							attachmentRecoveryRef.current.attachmentsRestoreFailed
								? "composerAttachmentsRestoreFailed"
								: "composerRestoringAssets",
						),
					});
					return;
				}
				try {
					if (candidate.kind === "file") {
						if (!candidate.reference) throw new Error(t("quote.fileUnsaved"));
						addFileReference(candidate.reference);
					} else {
						const current = documentRef.current.paragraphs
							.flatMap((paragraph) => paragraph.children)
							.filter((node) => node.type === "quote");
						if (current.length >= MAX_COMPOSER_QUOTES)
							throw new Error(t("quote.limit", { count: MAX_COMPOSER_QUOTES }));
						editorRef.current?.insertNodes([
							{ type: "quote", id: composerNodeId(), ...candidate.quote },
						]);
					}
					quoteCandidate.hide(candidate);
				} catch (error) {
					notifications.show({
						title: t("quote.addFailed"),
						message: error instanceof Error ? error.message : String(error),
						color: "red",
					});
				}
			},
			[addFileReference, quoteCandidate.hide, t, hasUnconfirmedLegacyAttachments],
		);
		acceptQuoteRef.current = acceptQuote;

		// 顺便提问 freezes the candidate: typing the question moves focus out of the
		// message list, which clears the live selection the toolbar was offered for.
		const [askCandidate, setAskCandidate] = useState<Extract<
			QuoteCandidate,
			{ kind: "text" }
		> | null>(null);
		const [askBusy, setAskBusy] = useState(false);
		const startAsk = useCallback((candidate: QuoteCandidate) => {
			if (candidate.kind === "text" && candidate.messageId) setAskCandidate(candidate);
		}, []);
		// Focusing the question already collapsed the source selection; reselecting the
		// same text offers the toolbar again.
		const cancelAsk = useCallback(() => setAskCandidate(null), []);
		// Switched off elsewhere (another tab or pane) while a question is open here.
		useEffect(() => {
			if (!selectionButtons) setAskCandidate(null);
		}, [selectionButtons]);
		const submitAsk = useCallback(
			async (question: string) => {
				const candidate = askCandidate;
				if (!candidate?.messageId || !onAskSelection) return;
				setAskBusy(true);
				try {
					await onAskSelection({
						sourceMessageId: candidate.messageId,
						quote: candidate.quote,
						question: question || t("quote.askDefault"),
					});
					setAskCandidate(null);
					candidate.range?.startContainer.ownerDocument?.getSelection()?.removeAllRanges();
				} catch (error) {
					notifications.show({
						message: error instanceof Error ? error.message : String(error),
						color: "red",
						autoClose: 5000,
					});
				} finally {
					setAskBusy(false);
				}
			},
			[askCandidate, onAskSelection, t],
		);
		const toolbarCandidate = selectionButtons ? (askCandidate ?? quoteCandidate.candidate) : null;

		useEffect(() => {
			if (appendInputRef) {
				appendInputRef.current = appendText;
			}
			// In dock mode also register the appender so a sibling terminal panel can
			// push selected text into this chat input without a shared React parent.
			const unregister = dock?.registerAppendChatInput(appendText);
			return () => {
				if (appendInputRef) appendInputRef.current = null;
				unregister?.();
			};
		}, [appendInputRef, dock, appendText]);

		// Text another surface asked to add here (a link to an outline page to discuss), taken
		// only once the draft has loaded so the draft cannot overwrite it.
		const draftSettled = draftSyncState !== "loading";
		useEffect(() => {
			if (!draftSettled) return;
			return listenComposerAppend(narratorId, appendText);
		}, [draftSettled, narratorId, appendText]);

		// Report the empty↔non-empty transition upward (the panel's send-button
		// gating and permission Enter-hint need it), never the text itself.
		const hasText = input.trim().length > 0 || fileReferences.length > 0;
		useEffect(() => {
			onTextFlagsChange(hasText);
		}, [hasText, onTextFlagsChange]);

		// Enter outside interactive controls returns focus to this visible chat input.
		useEffect(() => {
			const textarea = editorElement;
			if (!textarea || permEnterActive) return;
			const doc = textarea.ownerDocument;
			const handler = (e: KeyboardEvent) => {
				if (
					e.key !== "Enter" ||
					e.defaultPrevented ||
					e.repeat ||
					e.isComposing ||
					e.keyCode === 229 ||
					e.shiftKey ||
					e.ctrlKey ||
					e.metaKey ||
					e.altKey ||
					sendingRef.current ||
					textarea.getClientRects().length === 0
				)
					return;
				const target = e.target instanceof Element ? e.target : null;
				// The same rule as the waiting permission's Enter shortcut (`enter-ownership.ts`).
				if (enterOwnedByTarget(target, doc)) return;
				const panel = textarea.closest("[data-narrator-panel]");
				if (target && target !== doc.body && target !== doc.documentElement) {
					if (!panel?.contains(target)) return;
				} else {
					// Multiple chats can be visible in the workspace: don't pick one arbitrarily.
					const visible = Array.from(doc.querySelectorAll("[data-narrator-composer]")).filter(
						(node) => node.getClientRects().length > 0,
					);
					if (visible.length !== 1 || visible[0] !== textarea) return;
				}
				e.preventDefault();
				textarea.focus();
			};
			doc.defaultView?.addEventListener("keydown", handler);
			return () => doc.defaultView?.removeEventListener("keydown", handler);
		}, [permEnterActive, editorElement, sendingRef]);

		const handleKeyDown = (e: React.KeyboardEvent) => {
			if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || sendingRef.current) return;
			if (fileQuery && fileReferenceKeyAction(e.nativeEvent)) {
				// The scoped capture listener owns these keys, including empty/loading results.
				// Defer to the native capture listener on the editor DOM. Stopping at
				// this React ancestor would prevent FileReferencePopover from receiving it.
				return;
			}
			// Let CommandPopover handle arrow/tab/escape keys when visible,
			// but still allow Enter to reach our send handler (CommandPopover
			// calls stopPropagation when it consumes Enter for selection).
			if (commandPopoverVisible && e.key !== "Enter") return;
			// Same for the @mention popover: it consumes arrow/tab/escape/enter via a
			// capture-phase listener; guard here so navigation keys don't double-handle.
			if (mentionPopoverVisible) {
				// Even before the popover's effect installs its capture listener, a visible
				// empty/loading list owns Enter; the editor must never race it into sending.
				if (e.key === "Enter" && !e.shiftKey) {
					e.preventDefault();
					e.stopPropagation();
				}
				return;
			}

			if (e.key === "Enter" && !e.nativeEvent.isComposing) {
				// 全屏编辑模式下 Enter/Shift+Enter 一律只换行,不发送(发送走按钮或 mod+Enter)。
				// stopPropagation 挡住 window 级的权限审批 Enter 快捷键:它只在输入框为空时
				// 生效,而全屏里审批按钮被遮罩盖住,误触发审批比少一个快捷键严重得多。
				if (fullscreenOpened && !e.ctrlKey && !e.metaKey) {
					e.stopPropagation();
					return;
				}

				// Permission shortcut: when the composer holds nothing to send and a
				// permission is pending, the panel's global keydown handler owns Enter.
				// preventDefault here to stop the textarea from inserting a newline.
				// Attachments count as content: an image-only draft falls through to
				// the send below.
				if (
					permEnterActive &&
					!hasText &&
					!hasAttachments &&
					!e.shiftKey &&
					!e.ctrlKey &&
					!e.metaKey
				) {
					e.preventDefault();
					return; // action handled by global handler
				}

				// Enter and Ctrl/Cmd+Enter each send with their own configured queue
				// behavior. Shift+Enter is left to the browser for a native newline.
				if (e.ctrlKey || e.metaKey) {
					if (!e.shiftKey) {
						e.preventDefault();
						onSendWithMode(ctrlEnterMode);
					}
				} else if (!e.shiftKey) {
					e.preventDefault();
					onSendWithMode(enterMode);
				}
				return;
			}
			// Up/down follow visual lines, including soft wraps. History runs only from the
			// first line upward or the last line downward. Prevent that press before the
			// browser handles it: contenteditable otherwise jumps to the end of the last line
			// when history does not replace the text. Editor state is still the pre-key caret
			// here; selectionchange applies the browser move later.
			if (
				(e.key === "ArrowUp" || e.key === "ArrowDown") &&
				!e.shiftKey &&
				!e.ctrlKey &&
				!e.metaKey &&
				(!documentRef.current.assets.length || inputHistory.isBrowsing)
			) {
				const direction = e.key === "ArrowUp" ? "up" : "down";
				if (!editorRef.current?.isCaretOnVerticalEdge(direction)) return;
				e.preventDefault();
				const result = inputHistory.navigateEntry(
					direction,
					inputRef.current,
					inputStateRef.current.fileReferences,
					readPersistableDocument(inputStateRef.current.composerDocument),
				);
				if (!result) return;
				restoreRemoteInput(result.text, result.fileReferences, result.composerDocument);
				syncAttachedFiles(documentRef.current);
				// Layout measures on the next frame; scroll once that height is committed.
				const reveal = () => editorRef.current?.revealCaretAtEnd();
				const win = editorRef.current?.getElement()?.ownerDocument.defaultView;
				if (win) win.requestAnimationFrame(() => win.requestAnimationFrame(reveal));
				else requestAnimationFrame(() => requestAnimationFrame(reveal));
			}
		};

		useImperativeHandle(
			ref,
			(): NarratorComposerHandle => ({
				getText: () => inputRef.current,
				captureAttachmentSelection,
				captureAttachmentInsertion,
				insertAcceptedFiles,
				getDocument: () => inputStateRef.current.composerDocument,
				hasPendingAttachmentLayout: () => {
					// A completed (or failed) read still leaves a gap before legacy insertion.
					// Once membership is authoritative, excluded files are intentional deletions.
					if (authoritativeAssetsRef.current !== null) return false;
					const { images, textFiles, media } = attachmentStateRef.current;
					const ids = new Set(documentRef.current.assets.map((asset) => asset.id));
					return [...images, ...textFiles, ...media].some(
						(file) => !ids.has(getComposerAssetId(file)),
					);
				},
				hasMissingAssets: () =>
					missingComposerAssets(documentRef.current, resourceCacheRef.current),
				isTextEmpty: () =>
					inputRef.current.trim().length === 0 && inputStateRef.current.fileReferences.length === 0,
				ownsTextarea: (target) =>
					!!target &&
					typeof target === "object" &&
					"nodeType" in target &&
					!!textareaRef.current?.contains(target as Node),
				focus: () => editorRef.current?.focus(),
				setText,
				getFileReferences: () => copyFileReferences(inputStateRef.current.fileReferences),
				setFileReferences,
				restoreInput,
				addFileReference,
				appendText,
				clearTextAndDraft,
				hideTextForSend,
				commitDraftAfterSend,
				noteSent: (text, refs, document) => inputHistory.push(text, refs, document),
				handleDraftChanged,
				handleDraftMeta,
			}),
			[
				captureAttachmentSelection,
				captureAttachmentInsertion,
				insertAcceptedFiles,
				setText,
				setFileReferences,
				restoreInput,
				addFileReference,
				appendText,
				clearTextAndDraft,
				hideTextForSend,
				commitDraftAfterSend,
				inputHistory,
				handleDraftChanged,
				handleDraftMeta,
			],
		);

		return (
			<Box
				ref={fullscreenBoxMergedRef}
				className={fullscreenOpened ? classes.fullscreen : undefined}
				style={
					fullscreenOpened
						? { zIndex: Z.fullscreenEditor }
						: { position: "relative", flex: 1, minWidth: 0 }
				}
				role={fullscreenOpened ? "dialog" : undefined}
				aria-modal={fullscreenOpened || undefined}
				aria-label={fullscreenOpened ? t("fullscreenComposerTitle") : undefined}
			>
				<QuoteSelectionButton
					candidate={toolbarCandidate}
					anchor={editorElement?.closest<HTMLElement>("[data-inline-composer]") ?? null}
					placement={quoteCandidate.showShortcut ? "selection" : "touch"}
					showShortcut={quoteCandidate.showShortcut}
					disabled={sending || hasUnconfirmedLegacyAttachments()}
					onAccept={acceptQuote}
					onDismiss={quoteCandidate.hide}
					onAskStart={
						onAskSelection &&
						!draft &&
						toolbarCandidate?.kind === "text" &&
						toolbarCandidate.messageId
							? startAsk
							: undefined
					}
					asking={!!askCandidate}
					askBusy={askBusy}
					onAskSubmit={submitAsk}
					onAskCancel={cancelAsk}
				/>
				<QuoteDetailModal
					quote={quoteDetail}
					onClose={() => setQuoteDetail(null)}
					onJump={(quote) => revealComposerQuote(dock, quote, editorElement)}
				/>
				{activeAttachmentPreview && (
					<ComposerTextAttachmentPreview
						key={`${attachmentPreviewScope}:${activeAttachmentPreview.asset.id}`}
						file={resourceCacheRef.current.get(activeAttachmentPreview.asset.id)}
						name={activeAttachmentPreview.asset.name}
						mediaKind={
							activeAttachmentPreview.asset.kind === "audio" ||
							activeAttachmentPreview.asset.kind === "video"
								? activeAttachmentPreview.asset.kind
								: undefined
						}
						onClose={() => setAttachmentPreview(null)}
					/>
				)}
				<CommandPopover
					anchorRef={textareaRef}
					commands={commandsList ?? []}
					input={commandInput}
					visible={commandPopoverVisible}
					onSelect={handleCommandSelect}
					onClose={closeCommandPopover}
				/>
				<MentionPopover
					anchorRef={textareaRef}
					candidates={mentionCandidates}
					query={mentionQuery}
					visible={mentionPopoverVisible}
					loading={mentionLoading}
					error={mentionError}
					verification={mentionVerification?.status}
					onSelect={handleMentionSelect}
					onClose={closeMentionPopover}
				/>
				<FileReferencePopover
					narratorId={draft?.sessionId ?? narratorId}
					context={fileScope.context}
					cacheScope={fileCacheScope}
					query={fileQuery}
					selection={
						fileScope.selection !== undefined ? fileScope.selection : dock?.fileReferenceSelection
					}
					textareaRef={textareaRef}
					onSelect={handleFileSelect}
					onNavigate={handleFileNavigate}
					onClose={closeFilePopover}
				/>
				{matchedCommand && (
					<CommandParamHelper
						anchorRef={textareaRef}
						command={matchedCommand}
						input={commandInput}
						visible={!commandPopoverVisible}
					/>
				)}
				{attachmentsRestoreFailed && (
					<Group gap="xs" mb={4} wrap="nowrap" data-attachment-restore-error>
						<Text size="xs" c="orange" style={{ flex: 1 }}>
							{t("composerAttachmentsRestoreFailed")}
						</Text>
						{onRetryAttachments && (
							<Button
								size="compact-xs"
								variant="light"
								onClick={onRetryAttachments}
								disabled={sending}
							>
								{t("draftRetry")}
							</Button>
						)}
					</Group>
				)}
				{draftSyncState === "error" && (
					<Group gap="xs" mb={4} wrap="nowrap">
						<Text size="xs" c="orange" style={{ flex: 1 }}>
							{t("draftLoadFailed")}
						</Text>
						<Button size="compact-xs" variant="light" onClick={retryDraftHydration}>
							{t("draftRetry")}
						</Button>
					</Group>
				)}
				{displacedDraft && (
					<Group gap="xs" mb={4} wrap="nowrap">
						<Text size="xs" c="orange" style={{ flex: 1 }}>
							{t(
								displacedDraft.kind === "stale"
									? "draftStaleLocalSetAside"
									: "draftReplacedByRemote",
							)}
						</Text>
						<Button size="compact-xs" variant="light" onClick={restoreDisplacedDraft}>
							{t(displacedDraft.kind === "stale" ? "draftUseStaleLocal" : "draftRestorePrevious")}
						</Button>
						<Button
							size="compact-xs"
							variant="subtle"
							color="gray"
							onClick={() => setDisplacedDraft(null)}
						>
							{t("draftDismissReplace")}
						</Button>
					</Group>
				)}
				{!isDraftWithinSyncLimit(input) && (
					<Text size="xs" c="orange" mb={4}>
						{t("draftTooLong", {
							limit: formatLocaleNumber(MAX_NARRATOR_DRAFT_CHARS),
						})}
					</Text>
				)}
				<InlineComposerEditor
					ref={editorRef}
					elementRef={textareaRef}
					onElement={setEditorElement}
					value={document}
					adaptive={adaptive && !fullscreenOpened}
					leadingControls={controls}
					onChange={(next) => {
						cancelMentionVerification();
						applyDocument(next);
					}}
					resources={resources}
					attachmentsHydrating={attachmentsHydrating}
					attachmentsRestoreFailed={attachmentsRestoreFailed}
					disabled={sending}
					placeholder={t(quotes.length ? "quote.placeholder" : "sendPlaceholder")}
					onSelectionChange={handleComposerSelection}
					onFocus={() => setEditorFocused(true)}
					onBlur={() => {
						cancelMentionVerification();
						mentionContextRef.current = null;
						mentionComposing.current = false;
						setEditorFocused(false);
						setMentionCaret(null);
						setQueryContext(null);
					}}
					onKeyDown={handleKeyDown}
					onPasteFiles={onPasteImages}
					pasteAttachmentChars={pasteAttachmentChars}
					canPasteAttachment={() =>
						!hasUnconfirmedLegacyAttachments() &&
						documentRef.current.assets.filter((asset) => asset.kind === "textFile").length <
							MAX_EDIT_TEXT_FILES_PER_MESSAGE
					}
					onOpenQuote={setQuoteDetail}
					onOpenFile={(reference) => revealQuotedFile(dock, reference)}
					onOpenAttachment={(asset) => {
						if (asset.kind === "image") return;
						setAttachmentPreview({ scope: attachmentPreviewScope, asset });
					}}
					onOpenImage={(asset) => {
						const file = resourceCacheRef.current.get(asset.id);
						if (!file) return;
						let src = previewURLsRef.current.get(file);
						if (!src) {
							src = URL.createObjectURL(file);
							previewURLsRef.current.set(file, src);
						}
						openImageViewer({ src, blob: file, filename: file.name, alt: file.name });
					}}
					controls={
						<Group gap="xs" wrap="wrap" justify="flex-end">
							{fullscreenOpened && (
								<Button size="compact-xs" variant="subtle" onClick={closeFullscreen}>
									{t("richComposer.collapse")}
								</Button>
							)}
							<TextareaOptimizeControls
								optimizeAvailable={!REMOTE_BUILD && (!draft || !!draft.sessionId)}
								disabled={!bodyText.trim() || optimizeHook.loading || sending}
								loading={optimizeHook.loading}
								withContext={optimizeHook.withContext}
								onToggleContext={optimizeHook.toggleContext}
								onOptimize={optimizeHook.handleOptimize}
								onCancelOptimize={optimizeHook.cancelOptimize}
								onExpand={() => {
									optimizeHook.cancelOptimize();
									openFullscreen();
								}}
								contextMessageCount={optimizeHook.contextMessageCount}
								onContextMessageCountChange={optimizeHook.setContextMessageCount}
							/>
							{actions}
						</Group>
					}
				/>
				{!attachmentsRestoreFailed && missingComposerAssets(document, resources) && (
					<Text size="xs" c={attachmentsHydrating ? "dimmed" : "orange"}>
						{t(attachmentsHydrating ? "composerRestoringAssets" : "composerMissingAssets")}
					</Text>
				)}
			</Box>
		);
	},
);
