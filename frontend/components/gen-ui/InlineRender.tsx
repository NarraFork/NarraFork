import { subscribeHostPresentation } from "@frontend/components/plugins/host-presentation";
import { ApiError, getAuthSnapshot } from "@frontend/lib/api/client";
import { SubmissionOutcomeUnknown } from "@frontend/lib/narrator-submission";
import { Alert, Group, Loader, Stack, Text } from "@mantine/core";
import { isCanvasNarratorId, isCanvasRef } from "@shared/canvas";
import { parseUiMarkup } from "@shared/gen-ui-markup";
import { REQUEST_FIELD_LIMITS } from "@shared/gen-ui-request";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { sendCanvasMessage } from "./canvas-actions";
import { submittedText, useFormDelivery } from "./form-delivery";
import { loadUiRuntime, type UiRuntime } from "./kit-client";
import { createPreviewShell, readPreviewTheme } from "./preview-shell";
import { useCanvasView } from "./preview-target";
import { httpUrl, type PreviewAction, PreviewActionBar } from "./PreviewActionBar";
import { previewFrameStyle, PreviewViewport } from "./PreviewViewport";
import { readUiState, subscribeUiState, writeUiState } from "./shared-state";

/**
 * Renders UI markup in the chat row, re-rendering as the markup grows.
 *
 * The frame is created once per runtime and never reloaded for new content: each update
 * parses the text received so far and posts the resulting tree, which the frame's React
 * root reconciles. That is what keeps already-drawn components (and any state the reader
 * put into them) in place while the rest of the UI is still arriving.
 */
export function InlineRender({
	narratorId,
	source,
	live,
	height,
	title,
	runtime: recorded,
	formToolUseId,
	toolCallId,
	toolUseId,
	canvasId,
	stateKey,
	onSubmitted,
	onRequestSubmit,
}: {
	narratorId: string;
	source: string;
	/** The markup is still streaming: an unfinished tail is expected, not an error. */
	live: boolean;
	height: number | string;
	title: string;
	/** The runtime the finished call was drawn with; absent while it is still streaming. */
	runtime?: "builtin" | "project";
	/** A `wait: true` call is holding open for this UI: submit() answers it. */
	formToolUseId?: string;
	/** Only a published markup receipt, never iframe data or a provisional draft key, can send chat. */
	toolCallId?: string;
	toolUseId?: string;
	canvasId?: string;
	/** Identifies the card: frames with the same key share what the reader entered. */
	stateKey?: string;
	/** The answer reached the waiting call: the card has nothing left to ask. */
	onSubmitted?: () => void;
	/** Dedicated request channel. Never reinterpret actions as chat or wait-form replies. */
	onRequestSubmit?: (input: { fields?: unknown; message?: unknown; value?: unknown }) => void;
}) {
	const request = !!onRequestSubmit;
	const { t } = useTranslation("narrator");
	const [runtime, setRuntime] = useState<UiRuntime | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [generation] = useState(() => getAuthSnapshot().generation);
	const [action, setAction] = useState<PreviewAction | null>(null);
	const [sendError, setSendError] = useState<
		"sendUnavailable" | "sendTooLong" | "sendFailed" | "sendUnknown" | "sendExpired"
	>();
	const { conversationId = narratorId, targetNarratorId = conversationId } = useCanvasView();
	const publication = useMemo(() => {
		const ref = { narratorId, toolUseId, toolCallId, canvasId };
		return !live &&
			!request &&
			formToolUseId === undefined &&
			canvasId &&
			isCanvasRef(ref) &&
			isCanvasNarratorId(targetNarratorId)
			? ref
			: null;
	}, [narratorId, toolUseId, toolCallId, canvasId, live, request, formToolUseId, targetNarratorId]);
	const sending = useRef<AbortSignal | null>(null);
	const [navigated, setNavigated] = useState(false);
	const loads = useRef(0);
	const frame = useRef<HTMLIFrameElement>(null);
	const ready = useRef(false);
	const pending = useRef(0);
	const lastSent = useRef(0);
	const latest = useRef({ source, live });
	// Set in the message handler, not after render: a second action in the same turn
	// must not replace the text the reader is already being asked to confirm.
	const confirming = useRef(false);
	// Read at event time, not from the listener's closure. The iframe can post during
	// commit, before the effect that binds the listener runs again, and that listener
	// would otherwise still see the previous runtime and send a project-kit prompt.
	const runtimeNow = useRef(runtime);
	runtimeNow.current = runtime;
	const { prepareForm, formFailed, submitting } = useFormDelivery({
		narratorId,
		formToolUseId,
		toolCallId,
		stateKey,
		documentKey: navigated ? null : (runtime?.id ?? null),
		onSubmitted,
	});
	latest.current = { source, live };

	useEffect(() => {
		const controller = new AbortController();
		void loadUiRuntime(narratorId, controller.signal, request ? "builtin" : recorded)
			.then((next) => {
				if (controller.signal.aborted) return;
				setError(null);
				// The result of a streamed call names the runtime it was just drawn with.
				// That is normally the one already on screen: keep the frame, and with it
				// whatever the reader has typed or toggled, instead of reloading it.
				setRuntime((current) => (current?.id === next.id ? current : next));
			})
			.catch((reason: unknown) => {
				if (!controller.signal.aborted)
					setError(reason instanceof Error ? reason.message : "Component kit unavailable");
			});
		return () => controller.abort();
	}, [narratorId, recorded, request]);

	// Fixed for the life of the frame: the document must only ever be replaced together
	// with its iframe (a runtime change), so that a "left" notice from this iframe's
	// window can only mean the UI navigated away.
	const failureMessage = useRef(t("genUi.renderFailed")).current;
	const srcDoc = useMemo(
		() =>
			runtime && !(request && runtime.kit)
				? createPreviewShell(runtime, readPreviewTheme(), failureMessage, {
						mode: "markup",
						kit: runtime.kit,
						request,
					})
				: null,
		[runtime, failureMessage, request],
	);
	// A new document has not announced itself yet, whatever the previous one did.
	// srcDoc is the trigger, not an input.
	useLayoutEffect(() => {
		ready.current = false;
		loads.current = 0;
		setNavigated(false);
	}, [srcDoc]);
	// Neither a delayed confirmation nor a late error may follow a retargeted view.
	useLayoutEffect(() => {
		confirming.current = false;
		sending.current = null;
		lastSent.current = 0;
		setAction(null);
		setSendError(undefined);
	}, [
		srcDoc,
		publication,
		conversationId,
		targetNarratorId,
		live,
		formToolUseId,
		toolCallId,
		stateKey,
	]);

	const send = useCallback(
		(text: string): boolean => {
			// A new account's token can be visible before its storage event arrives.
			if (!publication || getAuthSnapshot().generation !== generation) return false;
			// One click is one message; a double click or a held key is not two.
			if (sending.current || Date.now() - lastSent.current < 1000) return false;
			lastSent.current = Date.now();
			setSendError(undefined);
			const signal = AbortSignal.timeout(45_000);
			sending.current = signal;
			void sendCanvasMessage(publication, targetNarratorId, text, signal)
				.catch((error) => {
					if (sending.current !== signal || getAuthSnapshot().generation !== generation) return;
					lastSent.current = 0;
					if (error instanceof SubmissionOutcomeUnknown)
						setSendError(error.reason === "expired" ? "sendExpired" : "sendUnknown");
					else if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status))
						setSendError("sendUnavailable");
					else setSendError("sendFailed");
				})
				.finally(() => {
					if (sending.current === signal) sending.current = null;
				});
			return true;
		},
		[generation, publication, targetNarratorId],
	);

	const post = useCallback(() => {
		const target = frame.current?.contentWindow;
		if (!ready.current || !target) return;
		const { nodes } = parseUiMarkup(latest.current.source, { complete: !latest.current.live });
		// The frame has an opaque origin; "*" is the only target that reaches it, and the
		// payload is the conversation's own markup.
		target.postMessage({ type: "narrafork:ui-tree", nodes }, "*");
	}, []);

	// source and live are read through `latest`; they are listed so each change schedules one coalesced post.
	useEffect(() => {
		cancelAnimationFrame(pending.current);
		pending.current = requestAnimationFrame(post);
		return () => cancelAnimationFrame(pending.current);
	}, [source, live, post]);

	const sendTheme = useCallback(() => {
		frame.current?.contentWindow?.postMessage(
			{ type: "narrafork:preview-theme", theme: readPreviewTheme() },
			"*",
		);
	}, []);
	useLayoutEffect(() => {
		if (srcDoc && !navigated) return subscribeHostPresentation(sendTheme);
	}, [srcDoc, navigated, sendTheme]);
	// Reached from the frame's own announcement and from the iframe's load event: the
	// announcement can precede this component's listener, the load event cannot.
	const onReady = useCallback(() => {
		ready.current = true;
		sendTheme();
		post();
		const saved = stateKey ? readUiState(stateKey) : undefined;
		if (saved)
			frame.current?.contentWindow?.postMessage({ type: "narrafork:ui-state", values: saved }, "*");
	}, [post, sendTheme, stateKey]);

	useEffect(() => {
		if (!stateKey) return;
		return subscribeUiState(stateKey, (values, from) => {
			const target = frame.current?.contentWindow;
			if (from === target || !ready.current || !target) return;
			target.postMessage({ type: "narrafork:ui-state", values }, "*");
		});
	}, [stateKey]);
	// The document loads once. A second load means the frame went somewhere else: what is
	// in it now is not this conversation's UI and must not stay on screen as if it were.
	// Best-effort teardown, not a firewall: the navigation request has already been made.
	const onLoad = useCallback(() => {
		if (++loads.current > 1) setNavigated(true);
		else onReady();
	}, [onReady]);

	useLayoutEffect(() => {
		if (!srcDoc || navigated) return;
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.current?.contentWindow) return;
			const data = event.data as {
				type?: unknown;
				action?: unknown;
				value?: unknown;
				message?: unknown;
				fields?: unknown;
			} | null;
			if (data?.type === "narrafork:ui-ready") {
				onReady();
				return;
			}
			if (data?.type === "narrafork:preview-left") {
				setNavigated(true);
				return;
			}
			if (data?.type === "narrafork:ui-state") {
				const values = (data as { values?: unknown }).values;
				if (stateKey && values && typeof values === "object" && !Array.isArray(values))
					writeUiState(stateKey, values as Record<string, unknown>, event.source);
				return;
			}
			const current = runtimeNow.current;
			if (
				data?.type !== "narrafork:ui-action" ||
				!current ||
				submitting.current ||
				confirming.current
			)
				return;
			if (onRequestSubmit) {
				if (!current.kit && data.action === "submit") onRequestSubmit(data);
				return;
			}
			const reply = data.action === "submit" || data.action === "sendPrompt";
			// The wait flag can arrive after the button. Never infer a chat action from a stream.
			if (reply && latest.current.live) return setSendError("sendUnavailable");
			if (reply && formToolUseId !== undefined) {
				setSendError(undefined);
				const answer = prepareForm(
					data.action === "submit" ? data : { value: data.value, message: data.value, fields: {} },
				);
				if (!answer) return;
				// A project kit can post messages of its own. Confirm the actual form
				// values, and never turn the confirmation into a chat prompt.
				if (current.kit) {
					confirming.current = true;
					setAction({ kind: "form", ...answer });
				} else answer.submit();
				return;
			}
			if (typeof data.value !== "string") return;
			if (data.action === "openLink") {
				// Never navigate on the frame's say-so: the reader sees the URL first.
				const url = httpUrl(data.value);
				if (!url) return;
				confirming.current = true;
				setAction({ kind: "link", text: url });
				return;
			}
			if (!reply) return;
			if (!publication) return setSendError("sendUnavailable");
			// The bridge keeps one extra character so an overlong original is detectable.
			const message = data.action === "submit" ? data.message : data.value;
			if (typeof message !== "string") return setSendError("sendFailed");
			if (message.length > REQUEST_FIELD_LIMITS.text) return setSendError("sendTooLong");
			const text =
				data.action === "submit" ? submittedText({ message, fields: data.fields }) : message.trim();
			if (text === null) return setSendError("sendFailed");
			if (!text) return;
			if (text.length > REQUEST_FIELD_LIMITS.text) return setSendError("sendTooLong");
			if (current.kit || narratorId !== conversationId || targetNarratorId !== conversationId) {
				confirming.current = true;
				setSendError(undefined);
				setAction({ kind: "prompt", text });
			} else send(text);
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [
		srcDoc,
		navigated,
		onReady,
		send,
		publication,
		narratorId,
		conversationId,
		targetNarratorId,
		stateKey,
		formToolUseId,
		prepareForm,
		submitting,
		onRequestSubmit,
	]);

	useEffect(() => {
		if (!sendError) return;
		const timer = setTimeout(() => setSendError(undefined), 6000);
		return () => clearTimeout(timer);
	}, [sendError]);

	if (navigated)
		return (
			<Alert color="orange" p="xs" style={{ height, overflow: "auto" }}>
				<Text size="xs">{t("genUi.navigationStopped")}</Text>
			</Alert>
		);
	if (error && !srcDoc)
		return (
			<Alert color="red" p="xs" style={{ height, overflow: "auto" }}>
				<Text size="xs" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
					{t("genUi.loadFailed")}
					{"\n"}
					{error}
				</Text>
			</Alert>
		);
	if (!srcDoc)
		return (
			<Group gap="xs" style={{ height }} align="center" justify="center">
				<Loader size="xs" />
				<Text size="xs">{t("genUi.loading")}</Text>
			</Group>
		);
	return (
		<Stack gap={0} mih={0} h={typeof height === "number" ? `${height}px` : height}>
			<PreviewViewport>
				<iframe
					ref={frame}
					// Remount only for a different runtime, never for zoom or new markup.
					key={runtime?.id}
					title={title}
					sandbox="allow-scripts"
					referrerPolicy="no-referrer"
					srcDoc={srcDoc}
					onLoad={onLoad}
					style={previewFrameStyle}
				/>
			</PreviewViewport>
			{action?.kind === "prompt" && (
				<Text size="xs" px="xs" pt="xs" style={{ overflowWrap: "anywhere" }}>
					{t("genUi.promptTarget")}{" "}
					<bdi dir="ltr" data-preview-recipient>
						{targetNarratorId}
					</bdi>
				</Text>
			)}
			{!action && sendError && (
				<Text role="alert" size="xs" c="red" px="xs" style={{ maxHeight: "40%", overflow: "auto" }}>
					{t(`genUi.${sendError}`)}
				</Text>
			)}
			<PreviewActionBar
				action={action}
				formFailed={formFailed}
				sendFailed={false}
				onSend={send}
				onDone={() => {
					confirming.current = false;
					setAction(null);
				}}
			/>
		</Stack>
	);
}
