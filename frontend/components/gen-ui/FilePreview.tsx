import { subscribeHostPresentation } from "@frontend/components/plugins/host-presentation";
import { useGenUI } from "@frontend/hooks/useGenUI";
import { api } from "@frontend/lib/api";
import { getAuthSnapshot } from "@frontend/lib/api/client";
import { Alert, Group, Loader, Stack, Text } from "@mantine/core";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import {
	type Ref,
	useCallback,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useFormDelivery } from "./form-delivery";
import type { PreviewBundle } from "./preview-loader";
import { createIsolatedAppShell, readPreviewTheme } from "./preview-shell";
import { readAppState, writeAppState } from "./preview-state";
import { httpUrl, type PreviewAction, PreviewActionBar } from "./PreviewActionBar";
import { previewFrameStyle, PreviewViewport } from "./PreviewViewport";

interface FilePreviewProps {
	narratorId: string;
	file: GenUiFileReference;
	reloadRef: Ref<() => void>;
	onLimited: (limited: boolean) => void;
	height?: number;
	formToolUseId?: string;
	onSubmitted?: () => void;
	stateKey?: string;
}

export function FilePreview(props: FilePreviewProps) {
	const { t } = useTranslation("narrator");
	const { bundle, error, reload } = useGenUI(props.narratorId, props.file);
	useImperativeHandle(props.reloadRef, () => reload, [reload]);
	return (
		<Stack
			gap={0}
			style={{
				height: props.height,
				flex: props.height === undefined ? 1 : undefined,
				minHeight: 0,
				minWidth: 0,
			}}
		>
			{error ? (
				<Alert color="red" title={t("genUi.loadFailed")} style={{ overflow: "auto" }}>
					<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
						{error}
					</Text>
				</Alert>
			) : bundle ? (
				<PreviewFrame {...props} bundle={bundle} />
			) : (
				<Group gap="xs" justify="center" style={{ flex: 1 }}>
					<Loader size="xs" />
					<Text size="xs" c="dimmed">
						{t("genUi.loading")}
					</Text>
				</Group>
			)}
		</Stack>
	);
}

function PreviewFrame({
	onLimited,
	narratorId,
	file: { title, toolCallId },
	bundle,
	formToolUseId,
	onSubmitted,
	stateKey,
}: FilePreviewProps & { bundle: PreviewBundle }) {
	const { t } = useTranslation("narrator");
	// An app is code the agent wrote, running in the reader's session: nothing it sends
	// reaches the conversation, and no link opens, until the reader has seen it and said so.
	const [generation] = useState(() => getAuthSnapshot().generation);
	const [request, setRequest] = useState<PreviewAction | null>(null);
	const [sendFailed, setSendFailed] = useState(false);
	const pending = useRef(false);
	const frame = useRef<HTMLIFrameElement>(null);
	const loads = useRef(0);
	const loadProbe = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [navigated, setNavigated] = useState(false);
	// Theme changes update only tokens/provider state, never recreate the user's open UI.
	const [srcDoc] = useState(() =>
		createIsolatedAppShell(bundle, readPreviewTheme(), t("genUi.renderFailed"), {
			kit: bundle.kitRuntime,
			// 应用上次交出来的草稿；它在挂载时就能读到，晚一步注入就来不及了。
			restored: stateKey ? readAppState(stateKey) : null,
		}),
	);
	const { prepareForm, formFailed, submitting } = useFormDelivery({
		narratorId,
		formToolUseId,
		toolCallId,
		stateKey,
		documentKey: navigated ? null : srcDoc,
		onSubmitted,
	});
	// A confirmation belongs to the call that requested it.
	// discard an old request before accepting actions for the new target.
	useLayoutEffect(() => {
		pending.current = false;
		setRequest(null);
	}, [narratorId, formToolUseId, toolCallId, stateKey]);
	const sendTheme = useCallback(() => {
		frame.current?.contentWindow?.postMessage(
			{ type: "narrafork:preview-theme", theme: readPreviewTheme() },
			"*",
		);
	}, []);
	// Keep both the pending theme update and the navigation probe across view changes.
	useLayoutEffect(() => {
		if (navigated) return;
		onLimited(false);
		const unsubscribe = subscribeHostPresentation(sendTheme);
		return () => {
			clearTimeout(loadProbe.current);
			unsubscribe();
		};
	}, [navigated, sendTheme, onLimited]);
	useLayoutEffect(() => {
		if (navigated) return;
		const onNavigation = (event: MessageEvent) => {
			if (event.source !== frame.current?.contentWindow) return;
			if (event.data?.type === "narrafork:preview-left") setNavigated(true);
			if (event.data?.type === "narrafork:preview-limited") onLimited(true);
			const data = event.data as {
				type?: unknown;
				action?: unknown;
				value?: unknown;
				fields?: unknown;
				message?: unknown;
			} | null;
			if (data?.type === "narrafork:ui-action" && !pending.current && !submitting.current) {
				if (data.action === "submit" && formToolUseId !== undefined) {
					// A waiting submit is only a form answer, even when the app sent bad data.
					setSendFailed(false);
					const answer = prepareForm(data);
					if (!answer) return;
					pending.current = true;
					setRequest({ kind: "form", ...answer });
					return;
				}
				if (typeof data.value !== "string") return;
				const text = data.value.trim().slice(0, 2000);
				if (!text) return;
				if (data.action === "openLink") {
					const url = httpUrl(text);
					if (!url) return;
					pending.current = true;
					setRequest({ kind: "link", text: url });
				} else if (data.action === "sendPrompt" || data.action === "submit") {
					pending.current = true;
					setRequest({ kind: "prompt", text });
				}
			}
			if (data?.type === "narrafork:ui-persist") {
				const values = (data as { values?: unknown }).values;
				if (stateKey && values && typeof values === "object" && !Array.isArray(values))
					writeAppState(stateKey, values as Record<string, unknown>);
				return;
			}
			if (event.data?.type === "narrafork:preview-present" && event.data.id === loads.current)
				clearTimeout(loadProbe.current);
		};
		window.addEventListener("message", onNavigation);
		return () => window.removeEventListener("message", onNavigation);
	}, [navigated, formToolUseId, prepareForm, submitting, stateKey, onLimited]);
	const send = (text: string) => {
		if (getAuthSnapshot().generation !== generation) return false;
		setSendFailed(false);
		void api.sendNarratorMessage(narratorId, text).catch(() => setSendFailed(true));
		return true;
	};
	if (navigated) return <Alert color="orange">{t("genUi.navigationStopped")}</Alert>;
	return (
		<>
			<PreviewViewport>
				<iframe
					ref={frame}
					title={title}
					sandbox="allow-scripts"
					referrerPolicy="no-referrer"
					srcDoc={srcDoc}
					onLoad={() => {
						// The outer frame is a fixed relay. Its navigation is always unexpected.
						if (++loads.current > 1) setNavigated(true);
						else {
							// Check that the nested app booted as well, not just the relay.
							loadProbe.current = setTimeout(() => setNavigated(true), 1000);
							frame.current?.contentWindow?.postMessage(
								{ type: "narrafork:preview-check", id: loads.current },
								"*",
							);
							sendTheme();
						}
					}}
					style={previewFrameStyle}
				/>
			</PreviewViewport>
			<PreviewActionBar
				action={request}
				formFailed={formFailed}
				sendFailed={sendFailed}
				onSend={send}
				onDone={() => {
					pending.current = false;
					setRequest(null);
				}}
			/>
		</>
	);
}
