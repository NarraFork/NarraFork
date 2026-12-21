import { LeftTruncatedPathText } from "@frontend/components/common/TruncatedPath";
import { filePanelBaseName } from "@frontend/components/narrator/panels/panel-kind";
import { subscribeHostPresentation } from "@frontend/components/plugins/host-presentation";
import { useGenUI } from "@frontend/hooks/useGenUI";
import { useMobileDrawerHistory } from "@frontend/hooks/useMobileDrawerHistory";
import { getAuthSnapshot } from "@frontend/lib/api/client";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import {
	SAFE_AREA_DEFAULT_DRAWER_HEADER_STYLE,
	SAFE_AREA_DRAWER_BODY_STYLE,
	safeAreaDrawerBodyHeight,
} from "@frontend/lib/safe-area";
import { Alert, Center, Drawer, Group, Input, Loader, Stack, Text } from "@mantine/core";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import {
	lazy,
	type Ref,
	Suspense,
	useCallback,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { type CanvasAction, useCanvasActions } from "./canvas-actions";
import { useFormDelivery } from "./form-delivery";
import type { PreviewBundle } from "./preview-loader";
import { createIsolatedAppShell, readPreviewTheme } from "./preview-shell";
import { trackCanvasPanel } from "./preview-updates";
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

type Actions = ReturnType<typeof useCanvasActions>;
const FilePanelContent = REMOTE_BUILD
	? null
	: lazy(() =>
			import("@frontend/components/narrator/file-panel/FilePanelContent").then((module) => ({
				default: module.FilePanelContent,
			})),
		);

/** The ordinary file viewer keeps its router, query and file-authority contexts in this drawer. */
function CanvasFileDrawer({
	narratorId,
	viewer,
}: {
	narratorId: string;
	viewer: Actions["viewer"];
}) {
	const target = viewer.internalFileViewerTarget;
	const [opened, setOpened] = useState(true);
	const close = () => {
		if (!viewer.canExitFileEditor()) return false;
		setOpened(false);
		return true;
	};
	useMobileDrawerHistory(opened, close, viewer.canExitFileEditor);
	if (!target || !FilePanelContent) return null;
	return (
		<Drawer
			opened={opened}
			onClose={close}
			onExitTransitionEnd={() => viewer.setInternalFileViewerPath(null)}
			position="right"
			size="min(100%, 48rem)"
			title={
				<LeftTruncatedPathText
					path={filePanelBaseName(target.path)}
					fw="var(--mantine-font-weight-bold)"
				/>
			}
			styles={{
				header: SAFE_AREA_DEFAULT_DRAWER_HEADER_STYLE,
				title: { minWidth: 0, flex: 1 },
				body: {
					height: safeAreaDrawerBodyHeight(60),
					padding: 0,
					display: "flex",
					flexDirection: "column",
					...SAFE_AREA_DRAWER_BODY_STYLE,
				},
			}}
		>
			<Suspense
				fallback={
					<Center h="100%">
						<Loader size="sm" />
					</Center>
				}
			>
				<FilePanelContent
					filePath={target.path}
					narratorId={narratorId}
					deviceId={target.deviceId}
					referenceOrigin
					selection={target.selection}
					navigationRequestId={target.highlightRequestId}
					onOpenFileTarget={viewer.handleOpenReferencedFile}
					onDirtyChange={viewer.onFileEditorDirtyChange}
				/>
			</Suspense>
		</Drawer>
	);
}

export function FilePreview(props: FilePreviewProps) {
	const { t } = useTranslation("narrator");
	const view = useRef<HTMLDivElement>(null);
	const { bundle, error, reload, revision } = useGenUI(props.narratorId, props.file, view);
	const actions = useCanvasActions(
		props.narratorId,
		bundle?.canvasId && !props.file.canvasId
			? { ...props.file, canvasId: bundle.canvasId }
			: props.file,
		bundle?.sourceHash,
		props.stateKey,
		props.formToolUseId,
	);
	const { status, viewer } = actions;
	useImperativeHandle(props.reloadRef, () => reload, [reload]);
	useLayoutEffect(() => {
		if (props.height === undefined && !props.formToolUseId)
			return trackCanvasPanel(props.narratorId, props.file);
	}, [props.narratorId, props.file, props.height, props.formToolUseId]);
	return (
		<Stack
			ref={view}
			gap={0}
			h={props.height === undefined ? undefined : `${props.height}px`}
			flex={props.height === undefined ? 1 : undefined}
			mih={0}
			miw={0}
		>
			{error ? (
				<Alert
					variant="default"
					color="red"
					title={t("genUi.loadFailed")}
					style={{ overflow: "auto" }}
				>
					<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
						{error}
					</Text>
				</Alert>
			) : bundle ? (
				<PreviewFrame
					key={JSON.stringify([revision, actions.decision.key, props.formToolUseId])}
					{...props}
					actions={actions}
					bundle={bundle}
				/>
			) : (
				<Group gap="xs" justify="center" flex={1}>
					<Loader size="xs" />
					<Text size="xs">{t("genUi.loading")}</Text>
				</Group>
			)}
			{status &&
				(status === "sending" ||
				status === "sent" ||
				status === "filled" ||
				status === "request.answered" ? (
					<Text role="status" aria-live="polite" size="xs" px="sm" py="xs">
						{t(`genUi.${status}`)}
					</Text>
				) : (
					<Input.Error role="alert" px="sm" py="xs">
						{t(`genUi.${status}`)}
					</Input.Error>
				))}
			{viewer.internalFileViewerTarget && (
				<CanvasFileDrawer narratorId={props.narratorId} viewer={viewer} />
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
	actions: { dispatch, busy, decision, owner, conversationId, targetNarratorId },
}: FilePreviewProps & { bundle: PreviewBundle; actions: Actions }) {
	const { t, i18n } = useTranslation("narrator");
	const [request, setRequest] = useState<PreviewAction | null>(null);
	const pending = useRef(false);
	const frame = useRef<HTMLIFrameElement>(null);
	const loads = useRef(0);
	const loadProbe = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [navigated, setNavigated] = useState(false);
	// Theme changes update only tokens/provider state, never recreate the user's open UI.
	const [srcDoc] = useState(() =>
		createIsolatedAppShell(bundle, readPreviewTheme(), t("genUi.renderFailed"), {
			kit: bundle.kitRuntime,
			locale: i18n.resolvedLanguage,
			restored: decision.restore(),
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
	// A delayed legacy confirmation must never follow a retargeted view.
	useLayoutEffect(() => {
		pending.current = false;
		setRequest(null);
	}, [narratorId, formToolUseId, toolCallId, stateKey, conversationId, targetNarratorId]);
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
			if (event.source !== frame.current?.contentWindow || owner !== getAuthSnapshot()) return;
			if (event.data?.type === "narrafork:preview-left") setNavigated(true);
			if (event.data?.type === "narrafork:preview-limited") onLimited(true);
			const data = event.data as (CanvasAction & { type?: unknown }) | null;
			// The relay forwards trusted actions only from its private port. Legacy
			// postMessage requests and external links still require host confirmation.
			const direct = data?.type === "narrafork:canvas-action";
			if (
				(direct || data?.type === "narrafork:ui-action") &&
				!pending.current &&
				!submitting.current &&
				!busy.current
			) {
				if (direct && data.action !== "openLink") {
					void dispatch(data);
					return;
				}
				if (data.action === "submit" && formToolUseId !== undefined) {
					// A waiting submit is only a form answer, even when the app sent bad data.
					const answer = prepareForm(data);
					if (!answer) return;
					pending.current = true;
					setRequest({ kind: "form", ...answer });
					return;
				}
				if (typeof data.value !== "string") return;
				const text = data.value.trim().slice(0, direct ? 4096 : 2000);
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
				if (values && typeof values === "object" && !Array.isArray(values))
					decision.persist(values as Record<string, unknown>);
				return;
			}
			if (event.data?.type === "narrafork:preview-present" && event.data.id === loads.current)
				clearTimeout(loadProbe.current);
		};
		window.addEventListener("message", onNavigation);
		return () => window.removeEventListener("message", onNavigation);
	}, [
		navigated,
		formToolUseId,
		prepareForm,
		submitting,
		decision,
		owner,
		onLimited,
		busy,
		dispatch,
	]);
	const send = (text: string) => {
		if (getAuthSnapshot() !== owner || busy.current) return false;
		void dispatch({ action: "sendPrompt", value: text }, true);
		return true;
	};
	if (navigated)
		return (
			<Alert variant="default" color="yellow">
				{t("genUi.navigationStopped")}
			</Alert>
		);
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
				sendFailed={false}
				onSend={send}
				onDone={() => {
					pending.current = false;
					setRequest(null);
				}}
			/>
		</>
	);
}
