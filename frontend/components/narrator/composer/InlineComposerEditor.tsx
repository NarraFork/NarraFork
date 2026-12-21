import { assetUrl } from "@frontend/lib/base-path";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { isRemoteInlineImage } from "@frontend/lib/remote-resource-policy";
import type {
	ComposerAsset,
	ComposerDocument,
	ComposerInlineNode,
} from "@shared/composer-document";
import {
	composerNarratorReferenceText,
	legacyComposerDocumentText,
	MAX_COMPOSER_DOCUMENT_BYTES,
	MAX_COMPOSER_DOCUMENT_TEXT,
	parseComposerDocument,
} from "@shared/composer-document";
import { shouldPasteAsAttachment } from "@shared/composer-paste";
import type { FileReference } from "@shared/file-reference";
import {
	IconFileText,
	IconLoader2,
	IconMovie,
	IconMusic,
	IconPaperclip,
	IconPhoto,
	IconQuote,
	IconX,
} from "@tabler/icons-react";
import { closeHistory } from "@tiptap/pm/history";
import { Fragment, type Node as ProseMirrorNode, Slice } from "@tiptap/pm/model";
import {
	EditorState,
	NodeSelection,
	Plugin,
	type Selection,
	type SelectionBookmark,
	TextSelection,
} from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
	type Editor,
	EditorContent,
	Extension,
	type JSONContent,
	Node,
	type NodeViewProps,
	NodeViewWrapper,
	ReactNodeViewRenderer,
	useEditor,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
	createContext,
	forwardRef,
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useContext,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { AgentReferenceOpenerContext } from "../markdown/AgentReferenceLink";
import { composerNodeId } from "./composer-document-adapter";
import { readComposerImagePaste } from "./composer-image-paste";
import { fileReferenceToken } from "./file-reference-input";
import { imageCaption } from "./image-caption";
import {
	clipboardImageDataUrl,
	MAX_IMAGE_CLIPBOARD_BLOB_BYTES,
	MAX_INLINE_IMAGE_SOURCE_CHARS,
	writeComposerImageClipboard,
} from "./image-clipboard";
import { pastedTextFile } from "./paste-attachment";
import { useComposerLayout } from "./use-composer-layout";
import classes from "./InlineComposerEditor.module.css";

export interface InlineComposerSelection {
	start: number;
	end: number;
	/** Native selection metadata, non-enumerable for legacy start/end consumers. */
	empty?: boolean;
	type?: "text" | "node" | "all";
}
export interface InlineComposerTextContext {
	text: string;
	start: number;
	end: number;
	caret: number;
}
export interface InlineComposerSelectionBookmark {
	/** Single-use, mapped through editing transactions; false after cancel/reset/unmount. */
	restore(): boolean;
	cancel(): void;
}
export interface InlineComposerEditorHandle {
	focus(): void;
	getDocument(): ComposerDocument;
	/** preserveHistory=true is one undoable local replacement and emits onChange. */
	setDocument(document: ComposerDocument, preserveHistory?: boolean): void;
	insertNodes(nodes: ComposerInlineNode[], assets?: ComposerAsset[]): void;
	/** Delegates validation/resource allocation to onPasteFiles; never allocates hidden assets. */
	insertFiles(files: File[]): void;
	getSelection(): InlineComposerSelection;
	/**
	 * Collapsed caret on the first visual line (`up`) or the last (`down`), including soft wraps.
	 * Read before the key's default action; editor state lags that action until selectionchange.
	 */
	isCaretOnVerticalEdge(direction: "up" | "down"): boolean;
	/** Put the caret at the end and scroll it into the composer viewport. */
	revealCaretAtEnd(): void;
	/** The caret's contiguous text run; atoms, hard breaks and paragraphs are boundaries. */
	getTextContext(): InlineComposerTextContext | null;
	captureSelectionBookmark(): InlineComposerSelectionBookmark;
	setSelection(start: number, end: number): void;
	/** Use the editor's native atom-aware mapping for pointer drop insertion. */
	setSelectionAtPoint(x: number, y: number): boolean;
	getElement(): HTMLDivElement | null;
}
export interface InlineComposerEditorProps {
	value: ComposerDocument;
	onChange(document: ComposerDocument): void;
	resources?: ReadonlyMap<string, File | string>;
	attachmentsHydrating?: boolean;
	attachmentsRestoreFailed?: boolean;
	elementRef?: RefObject<HTMLDivElement | null>;
	onElement?: (element: HTMLDivElement | null) => void;
	/** Notification only: retain resources for undo until the editor lifecycle ends. */
	onRemoveAsset?: (assetId: string) => void;
	placeholder?: string;
	disabled?: boolean;
	onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
	onFocus?: () => void;
	onBlur?: () => void;
	onPasteFiles?: (files: File[], imagePasteText?: readonly string[]) => void;
	/**
	 * Plain-text pastes longer than this many characters become a text attachment
	 * instead of inline text; 0 disables that and the shared default applies when
	 * absent. Only used when the owner can actually accept files (`onPasteFiles`).
	 */
	pasteAttachmentChars?: number;
	/**
	 * Whether the owner can take a long paste as an attachment right now. When it says no
	 * (attachments still restoring, a full file budget) the paste stays inline text if it
	 * fits, instead of vanishing behind a warning.
	 */
	canPasteAttachment?: () => boolean;
	/** Offsets are UTF-16 in legacy body, excluding quote prefix and attachment nodes. */
	onSelectionChange?: (selection: InlineComposerSelection) => void;
	onOpenQuote?: (quote: Extract<ComposerInlineNode, { type: "quote" }>) => void;
	onOpenFile?: (reference: FileReference) => void;
	onOpenImage?: (asset: ComposerAsset) => void;
	onOpenAttachment?: (asset: ComposerAsset) => void;
	controls?: ReactNode;
	leadingControls?: ReactNode;
	adaptive?: boolean;
}

/** Bounds the unacknowledged-emission queue for a parent that never renders changes back. */
const MAX_PENDING_ECHOES = 32;

/** Only this explicit semantic channel can carry authored references; never HTML or @text. */
export const COMPOSER_CLIPBOARD_MIME = "application/x-narrafork-composer-document";

type AtomNode = Exclude<ComposerInlineNode, { type: "text" } | { type: "break" }>;
type AtomContextValue = Pick<
	InlineComposerEditorProps,
	| "resources"
	| "attachmentsHydrating"
	| "attachmentsRestoreFailed"
	| "disabled"
	| "onOpenQuote"
	| "onOpenFile"
	| "onOpenImage"
	| "onOpenAttachment"
> & { assets: ReadonlyMap<string, ComposerAsset> };
const AtomContext = createContext<AtomContextValue>({ assets: new Map() });

function inlineJSON(node: ComposerInlineNode): JSONContent {
	if (node.type === "text") return { type: "text", text: node.text };
	if (node.type === "break") return { type: "hardBreak" };
	return { type: node.type, attrs: { value: node } };
}
export function composerDocumentToEditorJSON(document: ComposerDocument): JSONContent {
	return {
		type: "doc",
		content: document.paragraphs.map((paragraph) => ({
			type: "paragraph",
			content: paragraph.children
				.filter((node) => node.type !== "text" || node.text.length > 0)
				.map(inlineJSON),
		})),
	};
}
function readEditorDocument(
	doc: ProseMirrorNode,
	assets: ReadonlyMap<string, ComposerAsset>,
): ComposerDocument {
	const used = new Set<string>();
	const paragraphs: ComposerDocument["paragraphs"] = [];
	doc.forEach((paragraph) => {
		const children: ComposerInlineNode[] = [];
		paragraph.forEach((node) => {
			if (node.isText) children.push({ type: "text", text: node.text ?? "" });
			else if (node.type.name === "hardBreak") children.push({ type: "break" });
			else {
				const value = node.attrs.value as AtomNode;
				children.push(value);
				if (value.type === "attachment") used.add(value.assetId);
			}
		});
		paragraphs.push({ children });
	});
	return {
		version: 1,
		paragraphs,
		assets: [...used].flatMap((id) => (assets.has(id) ? [assets.get(id) as ComposerAsset] : [])),
	};
}

/** One adapter for selection coordinates; never expose ProseMirror positions as body offsets. */
export function editorBodyPositions(doc: ProseMirrorNode) {
	const positions: { from: number; to: number; start: number; end: number }[] = [];
	let offset = 0;
	doc.forEach((paragraph, paragraphPosition, index) => {
		if (index) {
			positions.push({
				from: paragraphPosition - 1,
				to: paragraphPosition + 1,
				start: offset,
				end: offset + 1,
			});
			offset++;
		}
		paragraph.forEach((node, nodePosition) => {
			let length = 0;
			if (node.isText) length = node.text?.length ?? 0;
			else if (node.type.name === "hardBreak") length = 1;
			else if (node.type.name === "narratorReference")
				length = composerNarratorReferenceText(
					node.attrs.value as Extract<AtomNode, { type: "narratorReference" }>,
				).length;
			else if (node.type.name === "fileReference")
				length = fileReferenceToken(
					(node.attrs.value as Extract<AtomNode, { type: "fileReference" }>).reference,
				).length;
			const from = paragraphPosition + 1 + nodePosition;
			positions.push({ from, to: from + node.nodeSize, start: offset, end: offset + length });
			offset += length;
		});
	});
	return {
		toBody(position: number): number {
			for (const part of positions) {
				if (position < part.from) return part.start;
				if (position <= part.to)
					return (
						part.start +
						Math.round(((position - part.from) / (part.to - part.from)) * (part.end - part.start))
					);
			}
			return offset;
		},
		toEditor(bodyOffset: number, affinity: "left" | "right" = "right"): number {
			const target = Math.max(0, Math.min(offset, bodyOffset));
			for (const part of positions) {
				if (affinity === "left" && target === part.start) return part.from;
				if (affinity === "left" && target === part.end) return part.to;
				if (part.end <= target) continue;
				if (target <= part.start) return part.from;
				return (
					part.from +
					Math.round(((target - part.start) / (part.end - part.start)) * (part.to - part.from))
				);
			}
			return Math.max(1, doc.content.size - 1);
		},
	};
}

function clipboardAtomText(value: AtomNode, assets: ReadonlyMap<string, ComposerAsset>): string {
	if (value.type === "quote") return `${value.label}: ${value.text}`;
	if (value.type === "narratorReference") return composerNarratorReferenceText(value);
	if (value.type === "fileReference") return fileReferenceToken(value.reference);
	return assets.get(value.assetId)?.name ?? "[attachment]";
}

function clipboardText(slice: Slice, assets: ReadonlyMap<string, ComposerAsset>): string {
	return slice.content.textBetween(0, slice.content.size, "\n", (node) => {
		if (node.type.name === "hardBreak") return "\n";
		return clipboardAtomText(node.attrs.value, assets);
	});
}

// File-backed previews use ephemeral blob URLs. Only copy pixels rendered for the current binding.
const previewResources = new WeakMap<HTMLImageElement, File | string>();

function imageClipboardSelection(
	view: EditorView,
	selection: ComposerDocument,
	resources: InlineComposerEditorProps["resources"],
) {
	const assets = new Map(selection.assets.map((asset) => [asset.id, asset]));
	const bindings = new Map<string, File | string>();
	const sources = new Map<string, string>();
	const span = view.dom.ownerDocument.createElement("span");
	const marker = composerNodeId();
	span.dataset.composerImage = marker;
	span.style.whiteSpace = "pre-wrap";
	let remaining = MAX_INLINE_IMAGE_SOURCE_CHARS;
	for (const [index, paragraph] of selection.paragraphs.entries()) {
		if (index) span.append("\n");
		for (const node of paragraph.children) {
			if (node.type === "text" || node.type === "break") {
				span.append(node.type === "break" ? "\n" : node.text);
				continue;
			}
			const label = clipboardAtomText(node, assets);
			if (node.type !== "attachment" || assets.get(node.assetId)?.kind !== "image") {
				span.append(label);
				continue;
			}
			const id = node.assetId;
			let src = sources.get(id);
			if (!src) {
				const resource = resources?.get(id);
				if (
					!resource ||
					(typeof resource !== "string" && resource.size > MAX_IMAGE_CLIPBOARD_BLOB_BYTES)
				)
					return null;
				const preview = view.dom.querySelector<HTMLImageElement>(
					`[data-composer-asset-id="${CSS.escape(id)}"] img`,
				);
				if (!preview || previewResources.get(preview) !== resource) return null;
				const data = clipboardImageDataUrl(preview);
				if (!data) return null;
				src = data;
				sources.set(id, data);
				bindings.set(id, resource);
			}
			remaining -= src.length;
			if (remaining < 0) return null;
			const image = span.ownerDocument.createElement("img");
			image.alt = label;
			image.src = src;
			span.append(image);
		}
	}
	return { marker, bindings, html: span.outerHTML, png: sources.values().next().value };
}

/** Re-key occurrences without letting clipboard metadata create or modify any resource binding. */
function rekeyClipboardDocument(
	document: ComposerDocument,
	knownAssets: ReadonlyMap<string, ComposerAsset>,
	resources: InlineComposerEditorProps["resources"],
	includeFilenames = true,
): ComposerDocument {
	const available: ComposerAsset[] = [];
	const unavailable = new Map<string, string>();
	for (const asset of document.assets) {
		const known = knownAssets.get(asset.id);
		const resource = resources?.get(asset.id);
		if (
			known &&
			known.kind === asset.kind &&
			known.name === asset.name &&
			known.size === asset.size &&
			known.mimeType === asset.mimeType &&
			resource &&
			// Message edits also expose already-bound server resources as strings, not Files.
			(typeof resource === "string" ||
				(resource.name === asset.name &&
					resource.size === asset.size &&
					resource.type === asset.mimeType &&
					((asset.kind !== "audio" && asset.kind !== "video") ||
						resource.type.startsWith(`${asset.kind}/`))))
		) {
			available.push(known);
		} else {
			unavailable.set(asset.id, asset.name);
		}
	}
	// A repeated attachment can expand into far more text than the source budget allows.
	let remainingText =
		includeFilenames && unavailable.size
			? MAX_COMPOSER_DOCUMENT_TEXT - legacyComposerDocumentText(document).text.length
			: 0;
	return {
		...document,
		assets: available,
		paragraphs: document.paragraphs.map((paragraph) => ({
			children: paragraph.children.map((node): ComposerInlineNode => {
				if (node.type === "text" || node.type === "break") return node;
				if (node.type === "attachment") {
					const name = unavailable.get(node.assetId);
					if (name !== undefined) {
						const text = name.length <= remainingText ? name : "";
						remainingText -= text.length;
						return { type: "text", text };
					}
				}
				const id = composerNodeId();
				if (node.type === "fileReference")
					return { ...node, id, reference: { ...node.reference, id: composerNodeId() } };
				return { ...node, id };
			}),
		})),
	};
}

function warnSlowComposer(
	phase: "conversion" | "transaction",
	elapsedMs: number,
	doc: ProseMirrorNode,
) {
	if (!import.meta.env?.DEV || elapsedMs <= (phase === "conversion" ? 16 : 50)) return;
	let nodes = 0;
	doc.descendants(() => {
		nodes++;
	});
	console.warn(`[InlineComposerEditor] slow ${phase}`, { elapsedMs, nodes });
}

function safeImageSource(resource: File | string | undefined): string | undefined {
	if (typeof resource !== "string") return undefined;
	if (REMOTE_BUILD) return isRemoteInlineImage(resource) ? resource : undefined;
	if (resource.startsWith("blob:") || /^\/api\//.test(resource)) return resource;
	return undefined;
}
function ComposerAtomView({ node, selected, editor, getPos }: NodeViewProps) {
	const context = useContext(AtomContext);
	const openNarrator = useContext(AgentReferenceOpenerContext);
	const { t } = useTranslation("narrator");
	const value = node.attrs.value as AtomNode;
	const asset = value.type === "attachment" ? context.assets.get(value.assetId) : undefined;
	const resource = value.type === "attachment" ? context.resources?.get(value.assetId) : undefined;
	const [objectURL, setObjectURL] = useState<{ file: File; url: string }>();
	const [failedSource, setFailedSource] = useState<string>();
	const gesture = useRef<{ type: string; x: number; y: number; moved: boolean } | null>(null);
	const pointerType = useRef("mouse");
	useEffect(() => {
		setFailedSource(undefined);
		if (asset?.kind !== "image" || !resource || typeof resource === "string") {
			setObjectURL(undefined);
			return;
		}
		const url = URL.createObjectURL(resource);
		setObjectURL({ file: resource, url });
		return () => URL.revokeObjectURL(url);
	}, [resource, asset?.kind]);
	const image = asset?.kind === "image";
	const source =
		typeof resource === "string"
			? safeImageSource(resource)
			: objectURL?.file === resource
				? objectURL?.url
				: undefined;
	const failed = !!source && failedSource === source;
	const restoring =
		value.type === "attachment" &&
		((!resource && context.attachmentsHydrating) ||
			(image && !!resource && typeof resource !== "string" && !source));
	const label =
		value.type === "quote" || value.type === "narratorReference"
			? value.label
			: value.type === "fileReference"
				? fileReferenceToken(value.reference).replace(/^#file:/, "")
				: (asset?.name ?? t("attachments.missing", { defaultValue: "Attachment unavailable" }));
	const missing = value.type === "attachment" && !resource && !restoring;
	const select = () => {
		const position = getPos();
		if (typeof position !== "number") return;
		editor.commands.setNodeSelection(position);
		// A keyboard copy immediately after the click must target the editor, not the button.
		editor.view.focus();
	};
	const remove = () => {
		if (context.disabled) return;
		const position = getPos();
		if (typeof position !== "number") return;
		editor.view.dispatch(closeHistory(editor.state.tr).delete(position, position + node.nodeSize));
		editor.commands.focus();
	};
	const open =
		value.type === "quote"
			? context.onOpenQuote
				? () => context.onOpenQuote?.(value)
				: undefined
			: value.type === "fileReference"
				? context.onOpenFile
					? () => context.onOpenFile?.(value.reference)
					: undefined
				: asset
					? image
						? context.onOpenImage && (() => context.onOpenImage?.(asset))
						: context.onOpenAttachment && (() => context.onOpenAttachment?.(asset))
					: undefined;
	const preview = () => {
		if (!restoring && !missing) open?.();
	};
	const Icon =
		value.type === "quote"
			? IconQuote
			: value.type === "fileReference"
				? IconFileText
				: image
					? IconPhoto
					: asset?.kind === "audio"
						? IconMusic
						: asset?.kind === "video"
							? IconMovie
							: IconPaperclip;
	return (
		<NodeViewWrapper
			as="span"
			contentEditable={false}
			className={`${classes.atom} ${image ? classes.imageAtom : classes.chip} ${selected ? classes.selected : ""}`}
			data-composer-atom={value.type}
			data-composer-asset-id={value.type === "attachment" ? value.assetId : undefined}
			data-missing={missing || undefined}
			data-loading={restoring || undefined}
			aria-busy={restoring || undefined}
		>
			{value.type === "narratorReference" ? (
				<a
					className={`${classes.nodeBody} ${classes.narratorReference}`}
					href={assetUrl(`/narrators/${encodeURIComponent(value.narratorId)}`)}
					title={label}
					aria-label={`${t("narratorReferenceLabel", { defaultValue: "Session reference" })}: ${label}`}
					onClick={(event) => {
						if (
							!openNarrator ||
							event.defaultPrevented ||
							event.button !== 0 ||
							event.metaKey ||
							event.ctrlKey ||
							event.shiftKey ||
							event.altKey
						)
							return;
						event.preventDefault();
						event.stopPropagation();
						openNarrator(value.narratorId);
					}}
				>
					<span className={classes.label}>{label}</span>
				</a>
			) : (
				<button
					type="button"
					className={classes.nodeBody}
					title={value.type === "quote" ? value.text.slice(0, 600) : label}
					aria-label={label}
					onPointerDown={(event) => {
						if (!image || event.pointerType !== "mouse" || context.disabled) event.preventDefault();
						pointerType.current = event.pointerType;
						gesture.current = {
							type: event.pointerType,
							x: event.clientX,
							y: event.clientY,
							moved: false,
						};
					}}
					onPointerMove={(event) => {
						const start = gesture.current;
						if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8)
							start.moved = true;
					}}
					onPointerCancel={() => {
						gesture.current = null;
					}}
					onClick={(event) => {
						const start = gesture.current;
						gesture.current = null;
						const type = (event.nativeEvent as PointerEvent).pointerType || start?.type;
						if ((!type && event.detail === 0) || (start && !start.moved && type !== "mouse"))
							preview();
						else {
							select();
							// A quote chip opens its detail on a plain click; other atoms keep
							// click-to-select and open on double-click.
							if (value.type === "quote" && type === "mouse" && !start?.moved) preview();
						}
					}}
					onDoubleClick={() => {
						if (pointerType.current === "mouse" && value.type !== "quote") preview();
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter" || event.key === " ") {
							// Let the button generate its native keyboard click, but never submit the composer.
							event.stopPropagation();
							gesture.current = null;
						}
					}}
				>
					{image ? (
						<span
							className={classes.thumbnail}
							data-drag-handle={context.disabled ? undefined : ""}
						>
							{source && !failed ? (
								<img
									key={source}
									ref={(element) => {
										if (element && resource) previewResources.set(element, resource);
									}}
									src={source}
									alt={label}
									draggable={false}
									onError={() => setFailedSource(source)}
								/>
							) : restoring ? (
								<IconLoader2 size={22} />
							) : (
								<IconPhoto size={22} />
							)}
							{restoring || imageCaption(label) ? (
								<span className={classes.imageLabel}>
									{restoring ? t("attachments.restoring") : label}
								</span>
							) : (
								// Keep the name as text even when no caption shows. With no text in the
								// atom, Chrome cannot tell the caret before it from the caret after it and
								// cancels a composition typed right after it on its first letter.
								<span className={classes.hiddenLabel}>{label}</span>
							)}
						</span>
					) : (
						<>
							{restoring ? <IconLoader2 size={14} /> : <Icon size={14} />}
							<span className={classes.label}>{label}</span>
							{asset && <small>{Math.ceil(asset.size / 1024)} KB</small>}
						</>
					)}
				</button>
			)}
			<span className={classes.nodeActions}>
				<button
					type="button"
					className={classes.action}
					disabled={context.disabled}
					aria-label={t(
						value.type === "quote"
							? "quote.remove"
							: value.type === "fileReference" || value.type === "narratorReference"
								? "fileReferences.remove"
								: "attachments.remove",
						{ defaultValue: "Remove attachment" },
					)}
					onPointerDown={(event) => event.preventDefault()}
					onClick={remove}
				>
					<IconX size={12} />
				</button>
			</span>
			{missing && (
				<span
					className={classes.missing}
					title={
						context.attachmentsRestoreFailed
							? t("composerAttachmentsRestoreFailed")
							: t("attachments.missing", { defaultValue: "Attachment needs to be reselected" })
					}
				>
					!
				</span>
			)}
		</NodeViewWrapper>
	);
}
function atomExtension(name: AtomNode["type"]) {
	return Node.create({
		name,
		group: "inline",
		inline: true,
		atom: true,
		selectable: true,
		draggable: name === "attachment",
		addAttributes: () => ({ value: { default: null } }),
		// Only programmatic semantic inserts create atoms. External HTML is never imported.
		parseHTML: () => [],
		renderHTML: () => ["span", { "data-composer-atom": name }],
		addNodeView: () => ReactNodeViewRenderer(ComposerAtomView, { as: "span" }),
	});
}

export const InlineComposerEditor = forwardRef<
	InlineComposerEditorHandle,
	InlineComposerEditorProps
>(function InlineComposerEditor(props, ref) {
	const { t } = useTranslation("narrator");
	const propsRef = useRef(props);
	propsRef.current = props;
	const rootRef = useRef<HTMLDivElement | null>(null);
	const leadingRef = useRef<HTMLDivElement | null>(null);
	const trailingRef = useRef<HTMLDivElement | null>(null);
	// Deliberately retain asset metadata for undo, including assets no longer in the live document.
	const assetsRef = useRef(new Map(props.value.assets.map((asset) => [asset.id, asset])));
	const [assetGeneration, setAssetGeneration] = useState(0);
	const latestRef = useRef(props.value);
	const signatureRef = useRef(JSON.stringify(props.value));
	const actualSignatureRef = useRef<string | null>(null);
	const initializedEditorRef = useRef<Editor | null>(null);
	/*
	 * Documents emitted through onChange that the parent has not rendered back yet,
	 * oldest first. Under load the parent can commit an older emission after the
	 * editor moved on (an insert's render landing after the next undo); such a stale
	 * echo is not a new controlled value, and replacing the document with it would
	 * rebuild the state and wipe the undo history.
	 */
	const pendingEchoesRef = useRef<string[]>([]);
	/** A focus() that came before the editor existed (see the handle's focus). */
	const focusOnCreateRef = useRef(false);
	const receivedValueRef = useRef(props.value);
	const transactionStartedRef = useRef(0);
	const bookmarksRef = useRef(new Set<{ value: SelectionBookmark | null }>());
	const clearBookmarks = useCallback(() => {
		for (const bookmark of bookmarksRef.current) bookmark.value = null;
		bookmarksRef.current.clear();
	}, []);
	const mergeAssets = (assets: ComposerAsset[]) => {
		for (const asset of assets) assetsRef.current.set(asset.id, asset);
	};
	const selectionOf = (doc: ProseMirrorNode, selection: Selection): InlineComposerSelection => {
		const mapping = editorBodyPositions(doc);
		return Object.defineProperties(
			{ start: mapping.toBody(selection.from), end: mapping.toBody(selection.to) },
			{
				empty: { value: selection.empty },
				type: {
					value:
						selection instanceof NodeSelection
							? "node"
							: selection instanceof TextSelection
								? "text"
								: "all",
				},
			},
		);
	};
	// Async clipboard drops custom MIME. Only the originating editor can resolve this marker.
	const copiedImage = useRef<{
		marker: string;
		plain: string;
		json: string;
		bindings: Map<string, File | string>;
	} | null>(null);
	const copySelection = (view: EditorView, event: ClipboardEvent, cut = false): boolean => {
		if (!event.clipboardData || view.state.selection.empty) return false;
		try {
			const slice = view.state.selection.content();
			const content = slice.content.firstChild?.isInline
				? view.state.schema.nodes.paragraph.create(null, slice.content)
				: slice.content;
			const document = parseComposerDocument(
				readEditorDocument(view.state.schema.topNodeType.create(null, content), assetsRef.current),
			);
			const plain = clipboardText(slice, assetsRef.current);
			const json = JSON.stringify(document);
			copiedImage.current = null;
			const hasImage = document.assets.some((asset) => asset.kind === "image");
			// Never let native node serialization copy a private preview URL.
			if (hasImage) event.preventDefault();
			event.clipboardData.setData("text/plain", plain);
			try {
				event.clipboardData.setData(COMPOSER_CLIPBOARD_MIME, json);
			} catch (error) {
				if (!hasImage) throw error;
			}
			if (hasImage) {
				const image = imageClipboardSelection(view, document, propsRef.current.resources);
				// No complete, portable snapshot: leave the selection intact even on cut.
				if (!image?.png) return true;
				event.clipboardData.setData("text/html", image.html);
				copiedImage.current = { marker: image.marker, bindings: image.bindings, plain, json };
				// The synchronous HTML already carries all pixels, even on HTTP, immediate
				// paste or permission denial. Async completion never deletes a later selection.
				if (event.isTrusted)
					void writeComposerImageClipboard(image.png, image.html, plain).catch(() => {});
			}
			event.preventDefault();
			if (cut && !propsRef.current.disabled) {
				view.dispatch(closeHistory(view.state.tr).deleteSelection().scrollIntoView());
				view.dispatch(closeHistory(view.state.tr));
			}
			return true;
		} catch {
			// Never fall through to native image serialization after a failed clipboard write.
			return event.defaultPrevented;
		}
	};
	const editor = useEditor({
		immediatelyRender: false,
		shouldRerenderOnTransaction: false,
		enableInputRules: false,
		enablePasteRules: false,
		content: composerDocumentToEditorJSON(props.value),
		extensions: [
			StarterKit.configure({
				blockquote: false,
				bold: false,
				bulletList: false,
				code: false,
				codeBlock: false,
				heading: false,
				horizontalRule: false,
				italic: false,
				link: false,
				listItem: false,
				listKeymap: false,
				orderedList: false,
				strike: false,
				underline: false,
				trailingNode: false,
				gapcursor: false,
				dropcursor: { color: "var(--mantine-primary-color-filled)", width: 2 },
			}),
			atomExtension("quote"),
			atomExtension("fileReference"),
			atomExtension("narratorReference"),
			atomExtension("attachment"),
			Extension.create({
				name: "composerBoundaries",
				addProseMirrorPlugins: () => [
					new Plugin({
						state: {
							init: () => null,
							apply: (transaction) => {
								for (const bookmark of bookmarksRef.current) {
									if (bookmark.value) bookmark.value = bookmark.value.map(transaction.mapping);
								}
								return null;
							},
						},
						filterTransaction: (transaction) => {
							if (!transaction.docChanged) return true;
							const started = performance.now();
							transactionStartedRef.current = started;
							try {
								parseComposerDocument(readEditorDocument(transaction.doc, assetsRef.current));
								return true;
							} catch {
								return false;
							} finally {
								warnSlowComposer("conversion", performance.now() - started, transaction.doc);
							}
						},
					}),
				],
				addKeyboardShortcuts() {
					const selectAdjacent = (backward: boolean) => {
						const { state, view } = this.editor;
						if (
							view.composing ||
							!state.selection.empty ||
							state.selection instanceof NodeSelection
						)
							return false;
						const adjacent = backward
							? state.selection.$from.nodeBefore
							: state.selection.$from.nodeAfter;
						if (!adjacent?.isAtom || adjacent.isText || adjacent.type.name === "hardBreak")
							return false;
						view.dispatch(
							state.tr.setSelection(
								NodeSelection.create(
									state.doc,
									state.selection.from - (backward ? adjacent.nodeSize : 0),
								),
							),
						);
						return true;
					};
					return { Backspace: () => selectAdjacent(true), Delete: () => selectAdjacent(false) };
				},
			}),
		],
		editorProps: {
			attributes: (state) => ({
				role: "textbox",
				"aria-multiline": "true",
				class: classes.editable,
				"data-empty": String(
					state.doc.childCount === 1 && state.doc.firstChild?.content.size === 0,
				),
			}),
			handleKeyDown: (_view, event) => event.defaultPrevented,
			clipboardTextSerializer: (slice) => clipboardText(slice, assetsRef.current),
			handleDOMEvents: {
				copy: (view, event) => copySelection(view, event),
				cut: (view, event) => copySelection(view, event, true),
			},
			handlePaste: (view, event) => {
				if (propsRef.current.disabled) return true;
				const files = Array.from(event.clipboardData?.files ?? []);
				let semantic = event.clipboardData?.getData?.(COMPOSER_CLIPBOARD_MIME);
				const copied = copiedImage.current;
				// The optional standalone PNG duplicates only the first image. Prefer the complete
				// snapshot, but never let arbitrary HTML swallow a normal file batch.
				const html =
					!files.length || (files.length === 1 && files[0].type === "image/png")
						? (event.clipboardData?.getData?.("text/html") ?? "")
						: "";
				const localImage =
					copied &&
					html.includes(`data-composer-image="${copied.marker}"`) &&
					event.clipboardData?.getData?.("text/plain").replace(/\r\n?/g, "\n") === copied.plain &&
					[...copied.bindings].every(
						([id, resource]) => propsRef.current.resources?.get(id) === resource,
					);
				if (localImage) {
					semantic = copied.json;
				} else if (propsRef.current.onPasteFiles && html) {
					const paste = readComposerImagePaste(html);
					if (paste) {
						event.preventDefault();
						propsRef.current.onPasteFiles(paste.files, paste.text);
						return true;
					}
				}
				if (files.length && !localImage) {
					event.preventDefault();
					propsRef.current.onPasteFiles?.(files);
					return true;
				}
				if (semantic && semantic.length <= MAX_COMPOSER_DOCUMENT_BYTES) {
					try {
						const source = parseComposerDocument(JSON.parse(semantic));
						const resources = propsRef.current.resources;
						const document = rekeyClipboardDocument(source, assetsRef.current, resources);
						const buildTransaction = (insert: ComposerDocument) => {
							const doc = view.state.schema.nodeFromJSON(composerDocumentToEditorJSON(insert));
							const slice = new Slice(doc.content, 1, 1);
							// A fully degraded paste is a no-op, not a deletion of the selection.
							if (slice.size <= 0) return;
							const transaction = closeHistory(view.state.tr);
							// Native caret movement (e.g. Home immediately followed by Ctrl+V)
							// can precede ProseMirror's asynchronous selectionchange notification.
							const caret = event.isTrusted ? view.dom.ownerDocument.getSelection() : null;
							if (caret?.isCollapsed && caret.focusNode && view.dom.contains(caret.focusNode)) {
								const pos = view.posAtDOM(caret.focusNode, caret.focusOffset);
								if (pos >= 0)
									transaction.setSelection(TextSelection.near(transaction.doc.resolve(pos)));
							}
							transaction.replaceSelection(slice).scrollIntoView();
							// All pasted resources are already bound; validate the whole document before dispatch.
							parseComposerDocument(readEditorDocument(transaction.doc, assetsRef.current));
							return transaction;
						};
						let transaction: ReturnType<typeof buildTransaction>;
						try {
							transaction = buildTransaction(document);
						} catch (error) {
							if (document.assets.length === source.assets.length) throw error;
							// If filenames exhausted the target's budget, keep the remaining semantics.
							transaction = buildTransaction(
								rekeyClipboardDocument(source, assetsRef.current, resources, false),
							);
						}
						event.preventDefault();
						if (transaction) {
							view.dispatch(transaction);
							view.dispatch(closeHistory(view.state.tr));
						}
						return true;
					} catch {
						// Invalid/custom editor JSON never grants reference authority; fall back to text.
					}
				}
				const text = (event.clipboardData?.getData?.("text/plain") ?? "").replace(/\r\n?/g, "\n");
				event.preventDefault();
				if (!text) return true;
				// Content, not a sentence: the owner turns it into a text attachment at the
				// caret. Inlining it would make every transaction re-validate a huge document
				// and, past the document cap below, silently drop the paste instead.
				if (
					propsRef.current.onPasteFiles &&
					shouldPasteAsAttachment(text, propsRef.current.pasteAttachmentChars) &&
					(propsRef.current.canPasteAttachment?.() ?? true)
				) {
					propsRef.current.onPasteFiles([pastedTextFile(text)]);
					return true;
				}
				if (text.length > MAX_COMPOSER_DOCUMENT_TEXT) return true;
				const nodes: ProseMirrorNode[] = [];
				for (const [index, line] of text.split("\n").entries()) {
					if (index) nodes.push(view.state.schema.nodes.hardBreak.create());
					if (line) nodes.push(view.state.schema.text(line));
				}
				view.dispatch(
					view.state.tr
						.replaceSelection(new Slice(Fragment.fromArray(nodes), 0, 0))
						.scrollIntoView(),
				);
				return true;
			},
			handleDrop: (view, event) => {
				const files = Array.from(event.dataTransfer?.files ?? []);
				if (!files.length) return false;
				event.preventDefault();
				event.stopPropagation();
				if (propsRef.current.disabled) {
					propsRef.current.onPasteFiles?.([]);
					return true;
				}
				const position = view.posAtCoords({ left: event.clientX, top: event.clientY });
				if (position)
					view.dispatch(
						view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(position.pos))),
					);
				propsRef.current.onPasteFiles?.(files);
				return true;
			},
		},
		onCreate: ({ editor: instance }) => {
			// The imperative handle can receive restore→append before useEditor creates its instance.
			const current = readEditorDocument(instance.state.doc, assetsRef.current);
			if (JSON.stringify(current) !== signatureRef.current) {
				const doc = instance.schema.nodeFromJSON(composerDocumentToEditorJSON(latestRef.current));
				instance.view.updateState(
					EditorState.create({
						schema: instance.schema,
						doc,
						plugins: instance.state.plugins,
						selection: TextSelection.atEnd(doc),
					}),
				);
			} else instance.commands.setTextSelection(Math.max(1, instance.state.doc.content.size - 1));
			actualSignatureRef.current = JSON.stringify(
				readEditorDocument(instance.state.doc, assetsRef.current),
			);
			if (focusOnCreateRef.current) {
				focusOnCreateRef.current = false;
				instance.commands.focus();
			}
		},
		onUpdate: ({ editor: instance, transaction }) => {
			if (!transaction.docChanged) return;
			const document = readEditorDocument(instance.state.doc, assetsRef.current);
			const currentAssets = new Set(document.assets.map((asset) => asset.id));
			const removed = latestRef.current.assets.filter((asset) => !currentAssets.has(asset.id));
			latestRef.current = document;
			signatureRef.current = JSON.stringify(document);
			actualSignatureRef.current = signatureRef.current;
			pendingEchoesRef.current.push(signatureRef.current);
			if (pendingEchoesRef.current.length > MAX_PENDING_ECHOES) pendingEchoesRef.current.shift();
			propsRef.current.onChange(document);
			for (const asset of removed) propsRef.current.onRemoveAsset?.(asset.id);
			if (transactionStartedRef.current)
				warnSlowComposer(
					"transaction",
					performance.now() - transactionStartedRef.current,
					instance.state.doc,
				);
		},
		onSelectionUpdate: ({ editor: instance }) =>
			propsRef.current.onSelectionChange?.(
				selectionOf(instance.state.doc, instance.state.selection),
			),
		onFocus: ({ editor: instance }) => {
			propsRef.current.onFocus?.();
			propsRef.current.onSelectionChange?.(
				selectionOf(instance.state.doc, instance.state.selection),
			);
		},
		onBlur: ({ editor: instance }) => {
			// Keep the native selection/bookmarks, but let query UI close independently.
			propsRef.current.onSelectionChange?.(
				selectionOf(instance.state.doc, instance.state.selection),
			);
			propsRef.current.onBlur?.();
		},
	});
	useComposerLayout({ editor, adaptive: !!props.adaptive, rootRef, leadingRef, trailingRef });
	const replaceDocument = (document: ComposerDocument, preserveHistory = false) => {
		const parsed = parseComposerDocument(document);
		if (preserveHistory && propsRef.current.disabled) return;
		const nextAssets = new Map(preserveHistory ? assetsRef.current : []);
		for (const asset of parsed.assets) nextAssets.set(asset.id, asset);
		if (preserveHistory && editor && !editor.isDestroyed) {
			const previousAssets = assetsRef.current;
			assetsRef.current = nextAssets;
			try {
				const doc = editor.schema.nodeFromJSON(composerDocumentToEditorJSON(parsed));
				editor.view.dispatch(
					closeHistory(editor.state.tr).replaceWith(0, editor.state.doc.content.size, doc.content),
				);
				editor.view.dispatch(closeHistory(editor.state.tr));
			} catch (error) {
				assetsRef.current = previousAssets;
				throw error;
			}
			clearBookmarks();
			setAssetGeneration((generation) => generation + 1);
			return;
		}
		if (editor && !editor.isDestroyed) {
			const doc = editor.schema.nodeFromJSON(composerDocumentToEditorJSON(parsed));
			// A failed view application cannot clear the current draft's metadata or resources.
			editor.view.updateState(
				EditorState.create({
					schema: editor.schema,
					doc,
					plugins: editor.state.plugins,
					selection: TextSelection.atEnd(doc),
				}),
			);
		}
		assetsRef.current = nextAssets;
		copiedImage.current = null;
		latestRef.current = parsed;
		signatureRef.current = JSON.stringify(parsed);
		clearBookmarks();
		if (editor && !editor.isDestroyed) {
			actualSignatureRef.current = JSON.stringify(
				readEditorDocument(editor.state.doc, assetsRef.current),
			);
			propsRef.current.onSelectionChange?.(selectionOf(editor.state.doc, editor.state.selection));
		}
		setAssetGeneration((generation) => generation + 1);
	};
	useLayoutEffect(() => {
		if (!editor || editor.isDestroyed || initializedEditorRef.current === editor) return;
		initializedEditorRef.current = editor;
		// setDocument can arrive while useEditor still returns null. Its logical
		// signature is already current, but the asynchronously created view may
		// still contain the original content. Reconcile the actual view once, before
		// it accepts input, using the latest imperative restore/transaction rather
		// than replaying a possibly stale controlled prop or waiting for onCreate.
		const actual = JSON.stringify(readEditorDocument(editor.state.doc, assetsRef.current));
		if (actual !== signatureRef.current) replaceDocument(latestRef.current);
		else actualSignatureRef.current = actual;
	});
	useEffect(() => {
		if (!editor || receivedValueRef.current === props.value) return;
		receivedValueRef.current = props.value;
		const signature = JSON.stringify(props.value);
		const echo = pendingEchoesRef.current.indexOf(signature);
		if (echo >= 0) {
			// The parent caught up to (at least) this emission; anything older is settled.
			pendingEchoesRef.current.splice(0, echo + 1);
			return;
		}
		// Internal render/imperative restore is not a newly received controlled value.
		if (signature !== signatureRef.current) {
			pendingEchoesRef.current = [];
			replaceDocument(props.value);
		}
	});
	useEffect(() => () => clearBookmarks(), [clearBookmarks]);
	useEffect(() => {
		editor?.setEditable(!props.disabled, false);
	}, [editor, props.disabled]);
	useEffect(() => {
		if (!editor) return;
		const element = editor.view.dom as HTMLDivElement;
		if (props.elementRef) props.elementRef.current = element;
		props.onElement?.(element);
		return () => {
			if (props.elementRef) props.elementRef.current = null;
			props.onElement?.(null);
		};
	}, [editor, props.elementRef, props.onElement]);
	useEffect(() => {
		if (!editor) return;
		editor.view.dom.setAttribute(
			"aria-label",
			props.placeholder ?? t("composer.placeholder", { defaultValue: "Message" }),
		);
		editor.view.dom.setAttribute("data-placeholder", props.placeholder ?? "");
		editor.view.dom.setAttribute("aria-disabled", String(!!props.disabled));
	}, [editor, props.placeholder, props.disabled, t]);
	const isCaretOnVerticalEdge = (direction: "up" | "down") => {
		if (!editor || editor.isDestroyed || editor.view.dom.getClientRects().length === 0)
			return false;
		const selection = editor.state.selection;
		if (!selection.empty || !(selection instanceof TextSelection)) return false;
		try {
			const edge =
				direction === "up"
					? TextSelection.atStart(editor.state.doc).from
					: TextSelection.atEnd(editor.state.doc).from;
			const caret = editor.view.coordsAtPos(selection.head);
			const boundary = editor.view.coordsAtPos(edge);
			if (caret.bottom <= caret.top || boundary.bottom <= boundary.top) return false;
			const lineHeight =
				Number.parseFloat(getComputedStyle(editor.view.dom).lineHeight) ||
				boundary.bottom - boundary.top;
			return Math.abs(caret.top - boundary.top) < Math.max(4, lineHeight / 2);
		} catch {
			return false;
		}
	};
	const revealCaretAtEnd = () => {
		if (!editor || editor.isDestroyed) return;
		editor.view.dispatch(
			editor.state.tr
				.setSelection(TextSelection.atEnd(editor.state.doc))
				.scrollIntoView()
				.setMeta("addToHistory", false),
		);
	};
	useImperativeHandle(ref, () => ({
		focus: () => {
			// `useEditor` creates its instance after the first commit, so a caller focusing on
			// mount (the home page's "New session") arrives first; `onCreate` honours it then.
			if (editor && !editor.isDestroyed) editor.commands.focus();
			else focusOnCreateRef.current = true;
		},
		getDocument: () =>
			editor && actualSignatureRef.current !== null
				? readEditorDocument(editor.state.doc, assetsRef.current)
				: latestRef.current,
		setDocument: replaceDocument,
		insertNodes: (nodes, assets = []) => {
			if (!editor || propsRef.current.disabled) return;
			mergeAssets(assets);
			const content = nodes
				.filter((node) => node.type !== "text" || node.text.length > 0)
				.map(inlineJSON);
			if (!content.length) {
				if (editor.state.selection.empty) return;
				editor.view.dispatch(closeHistory(editor.state.tr).deleteSelection());
				editor.view.dispatch(closeHistory(editor.state.tr));
				return;
			}
			editor.view.dispatch(closeHistory(editor.state.tr));
			editor.chain().focus().insertContent(content).run();
			editor.view.dispatch(closeHistory(editor.state.tr));
			setAssetGeneration((generation) => generation + 1);
		},
		insertFiles: (files) => {
			if (!propsRef.current.disabled) propsRef.current.onPasteFiles?.(files);
		},
		getSelection: () =>
			editor ? selectionOf(editor.state.doc, editor.state.selection) : { start: 0, end: 0 },
		isCaretOnVerticalEdge,
		revealCaretAtEnd,
		getTextContext: () => {
			if (!editor || editor.isDestroyed) return null;
			const { selection, doc } = editor.state;
			if (!(selection instanceof TextSelection) || !selection.empty) return null;
			const { parent, parentOffset } = selection.$from;
			if (!parent.inlineContent) return null;
			const mapping = editorBodyPositions(doc);
			const caret = mapping.toBody(selection.from);
			let run: { text: string; from: number; to: number } | null = null;
			let found: { text: string; from: number; to: number } | null = null;
			parent.forEach((node, offset) => {
				if (!node.isText) {
					run = null;
					return;
				}
				if (run) {
					run.text += node.text ?? "";
					run.to = offset + node.nodeSize;
				} else run = { text: node.text ?? "", from: offset, to: offset + node.nodeSize };
				if (parentOffset >= run.from && parentOffset <= run.to) found = run;
			});
			// A caret between two atoms still has a valid empty text context.
			if (!found) return { text: "", start: caret, end: caret, caret };
			const fragment = found as { text: string; from: number; to: number };
			const start = caret - (parentOffset - fragment.from);
			return { text: fragment.text, start, end: start + fragment.text.length, caret };
		},
		captureSelectionBookmark: () => {
			const entry = {
				value: editor && !editor.isDestroyed ? editor.state.selection.getBookmark() : null,
			};
			if (entry.value) {
				if (bookmarksRef.current.size >= 64) {
					const oldest = bookmarksRef.current.values().next().value;
					if (oldest) {
						oldest.value = null;
						bookmarksRef.current.delete(oldest);
					}
				}
				bookmarksRef.current.add(entry);
			}
			const cancel = () => {
				entry.value = null;
				bookmarksRef.current.delete(entry);
			};
			return {
				cancel,
				restore: () => {
					const bookmark = entry.value;
					cancel();
					if (!bookmark || !editor || editor.isDestroyed) return false;
					try {
						editor.view.dispatch(
							editor.state.tr
								.setSelection(bookmark.resolve(editor.state.doc))
								.setMeta("addToHistory", false),
						);
						return true;
					} catch {
						return false;
					}
				},
			};
		},
		setSelectionAtPoint: (x, y) => {
			if (!editor || editor.isDestroyed || propsRef.current.disabled) return false;
			const position = editor.view.posAtCoords({ left: x, top: y });
			if (!position) return false;
			editor.view.dispatch(
				editor.state.tr
					.setSelection(TextSelection.near(editor.state.doc.resolve(position.pos)))
					.setMeta("addToHistory", false),
			);
			return true;
		},
		setSelection: (start, end) => {
			if (!editor) return;
			const mapping = editorBodyPositions(editor.state.doc);
			const native = editor.state.selection;
			if (start === end && native.empty && mapping.toBody(native.from) === start) return;
			editor.commands.setTextSelection({
				from: mapping.toEditor(start, start > end ? "left" : "right"),
				to: mapping.toEditor(end, start < end ? "left" : "right"),
			});
		},
		getElement: () => (editor?.view.dom as HTMLDivElement) ?? null,
	}));
	const atomContext = useMemo(
		() => ({
			assets: new Map(assetsRef.current),
			resources: props.resources,
			attachmentsHydrating: props.attachmentsHydrating,
			attachmentsRestoreFailed: props.attachmentsRestoreFailed,
			disabled: props.disabled,
			onOpenQuote: props.onOpenQuote,
			onOpenFile: props.onOpenFile,
			onOpenImage: props.onOpenImage,
			onOpenAttachment: props.onOpenAttachment,
			// The generation changes only for insert/load, not individual text keystrokes.
			generation: assetGeneration,
		}),
		[
			assetGeneration,
			props.resources,
			props.attachmentsHydrating,
			props.attachmentsRestoreFailed,
			props.disabled,
			props.onOpenQuote,
			props.onOpenFile,
			props.onOpenImage,
			props.onOpenAttachment,
		],
	);
	return (
		<AtomContext.Provider value={atomContext}>
			<div
				ref={rootRef}
				className={classes.root}
				data-inline-composer
				data-adaptive={props.adaptive || undefined}
				data-assets-generation={assetGeneration}
				data-disabled={props.disabled || undefined}
				onDropCapture={(event) => {
					if (!propsRef.current.disabled || !event.dataTransfer.files.length) return;
					event.preventDefault();
					event.stopPropagation();
					propsRef.current.onPasteFiles?.([]);
				}}
				onKeyDownCapture={(event) => {
					const target = event.target as HTMLElement;
					if (!editor?.view.dom.contains(target) || target.closest("button, a")) return;
					if (
						!event.nativeEvent.isComposing &&
						event.nativeEvent.keyCode !== 229 &&
						!editor.view.composing
					)
						propsRef.current.onKeyDown?.(event);
				}}
			>
				<EditorContent editor={editor} className={classes.content} data-composer-scroll />
				{(props.controls || props.leadingControls) && (
					<div className={classes.controls} data-composer-controls>
						<div ref={leadingRef} className={classes.leadingControls}>
							{props.leadingControls}
						</div>
						<div ref={trailingRef} className={classes.trailingControls}>
							{props.controls}
						</div>
					</div>
				)}
			</div>
		</AtomContext.Provider>
	);
});
