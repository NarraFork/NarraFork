import { subscribeHostPresentation } from "@frontend/components/plugins/host-presentation";
import { useGenUI } from "@frontend/hooks/useGenUI";
import { api } from "@frontend/lib/api";
import { getAuthSnapshot } from "@frontend/lib/api/client";
import { Alert, Box, Button, Group, Loader, Stack, Text } from "@mantine/core";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormDelivery } from "./form-delivery";
import { httpUrl, type PreviewAction, PreviewActionBar } from "./PreviewActionBar";
import { PreviewViewport, previewFrameStyle } from "./PreviewViewport";
import type { PreviewBundle } from "./preview-loader";
import { createPreviewShell, readPreviewTheme } from "./preview-shell";
import { readAppState, writeAppState } from "./preview-state";

interface FilePreviewProps {
	narratorId: string;
	file: GenUiFileReference;
	/** Only an inline card has a fixed height and its own reload button. */
	height?: number;
	formToolUseId?: string;
	onSubmitted?: () => void;
	stateKey?: string;
}

export function FilePreview(props: FilePreviewProps) {
	const { t } = useTranslation("narrator");
	const { bundle, error, reload } = useGenUI(props.narratorId, props.file);
	return (
		<Stack gap="xs" style={{ height: props.height ?? "100%", minHeight: 0, minWidth: 0 }}>
			{props.height === undefined && (
				<Stack gap={4} style={{ maxHeight: "40%", flexShrink: 0, overflow: "auto" }}>
					<Group justify="space-between" gap="xs">
						<Text size="xs" c="dimmed">
							{t("genUi.currentFiles")}
						</Text>
						<Button size="compact-sm" variant="light" onClick={reload}>
							{t("genUi.reload")}
						</Button>
					</Group>
					{bundle && !error && (
						<Text size="xs" c="dimmed">
							{t("genUi.untrustedPreview")}
						</Text>
					)}
				</Stack>
			)}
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
		createPreviewShell(bundle, readPreviewTheme(), t("genUi.renderFailed"), {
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
	// biome-ignore lint/correctness/useExhaustiveDependencies: discard an old request before accepting actions for the new target.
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
		const unsubscribe = subscribeHostPresentation(sendTheme);
		return () => {
			clearTimeout(loadProbe.current);
			unsubscribe();
		};
	}, [navigated, sendTheme]);
	useLayoutEffect(() => {
		if (navigated) return;
		const onNavigation = (event: MessageEvent) => {
			if (event.source !== frame.current?.contentWindow) return;
			if (event.data?.type === "narrafork:preview-left") setNavigated(true);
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
	}, [navigated, formToolUseId, prepareForm, submitting, stateKey]);
	const send = (text: string) => {
		if (getAuthSnapshot().generation !== generation) return false;
		setSendFailed(false);
		void api.sendNarratorMessage(narratorId, text).catch(() => setSendFailed(true));
		return true;
	};
	if (navigated) return <Alert color="orange">{t("genUi.navigationStopped")}</Alert>;
	return (
		<Box style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
			<PreviewViewport>
				<iframe
					ref={frame}
					title={title}
					sandbox="allow-scripts"
					referrerPolicy="no-referrer"
					srcDoc={srcDoc}
					onLoad={() => {
						// Best-effort teardown, NOT a network firewall: navigation has already happened.
						if (++loads.current > 1) setNavigated(true);
						else {
							// Immediate navigation can replace srcdoc before its first load. Probe only
							// for best-effort teardown, not authentication or proof of zero external IO.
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
		</Box>
	);
}
