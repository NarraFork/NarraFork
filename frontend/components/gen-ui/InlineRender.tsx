import { subscribeHostPresentation } from "@frontend/components/plugins/host-presentation";
import { api } from "@frontend/lib/api";
import { getAuthSnapshot } from "@frontend/lib/api/client";
import { Alert, Box, Group, Loader, Text } from "@mantine/core";
import { parseUiMarkup } from "@shared/gen-ui-markup";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { readSubmittedForm, submittedText, useFormDelivery } from "./form-delivery";
import { loadUiRuntime, type UiRuntime } from "./kit-client";
import { httpUrl, type PreviewAction, PreviewActionBar } from "./PreviewActionBar";
import { PreviewViewport, previewFrameStyle } from "./PreviewViewport";
import { createPreviewShell, readPreviewTheme } from "./preview-shell";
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
	/** The exact tool-call row that owns the waiting form. */
	toolCallId?: string;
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
	const [sendFailed, setSendFailed] = useState(false);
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
	// biome-ignore lint/correctness/useExhaustiveDependencies: srcDoc is the trigger, not an input.
	useLayoutEffect(() => {
		ready.current = false;
		loads.current = 0;
		setNavigated(false);
	}, [srcDoc]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: never retarget a confirmation when the call stops waiting or is replaced.
	useLayoutEffect(() => {
		confirming.current = false;
		setAction(null);
	}, [srcDoc, narratorId, formToolUseId, toolCallId, stateKey]);

	const send = useCallback(
		(text: string): boolean => {
			// A new account's token can be visible before its storage event arrives.
			if (getAuthSnapshot().generation !== generation) return false;
			// One click is one message; a double click or a held key is not two.
			if (Date.now() - lastSent.current < 1000) return false;
			lastSent.current = Date.now();
			setSendFailed(false);
			void api.sendNarratorMessage(narratorId, text.slice(0, 2000)).catch(() => {
				// The UI the reader was using stays; only the failed send is reported.
				lastSent.current = 0;
				setSendFailed(true);
			});
			return true;
		},
		[generation, narratorId],
	);

	const post = useCallback(() => {
		const target = frame.current?.contentWindow;
		if (!ready.current || !target) return;
		const { nodes } = parseUiMarkup(latest.current.source, { complete: !latest.current.live });
		// The frame has an opaque origin; "*" is the only target that reaches it, and the
		// payload is the conversation's own markup.
		target.postMessage({ type: "narrafork:ui-tree", nodes }, "*");
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: source and live are read through `latest`; they are listed so each change schedules one coalesced post.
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
			// Streaming arguments may not yet include wait:true. Do not route a premature
			// submission to chat while its destination is unknown.
			if (data.action === "submit" && latest.current.live) return;
			if (data.action === "submit" && formToolUseId !== undefined) {
				setSendFailed(false);
				const answer = prepareForm(data);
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
			if (data.action !== "sendPrompt" && data.action !== "submit") return;
			const form = data.action === "submit" ? readSubmittedForm(data) : null;
			const text = form ? submittedText(form) : data.value.trim();
			if (!text) return;
			if (current.kit) {
				confirming.current = true;
				setAction({ kind: "prompt", text: text.slice(0, 2000) });
			} else send(text);
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [
		srcDoc,
		navigated,
		onReady,
		send,
		stateKey,
		formToolUseId,
		prepareForm,
		submitting,
		onRequestSubmit,
	]);

	useEffect(() => {
		if (!sendFailed) return;
		const timer = setTimeout(() => setSendFailed(false), 6000);
		return () => clearTimeout(timer);
	}, [sendFailed]);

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
				<Text size="xs" c="dimmed">
					{t("genUi.loading")}
				</Text>
			</Group>
		);
	return (
		<Box style={{ height, display: "flex", flexDirection: "column", minHeight: 0 }}>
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
			<PreviewActionBar
				action={action}
				formFailed={formFailed}
				sendFailed={sendFailed}
				onSend={send}
				onDone={() => {
					confirming.current = false;
					setAction(null);
				}}
			/>
		</Box>
	);
}
