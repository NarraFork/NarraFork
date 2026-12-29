import { LeftTruncatedPathText } from "@frontend/components/common/TruncatedPath";
import { filePanelBaseName } from "@frontend/components/narrator/panels/panel-kind";
import { subscribeHostPresentation } from "@frontend/components/plugins/host-presentation";
import { communicationSubscriptions } from "@frontend/hooks/useCommunicationTopology";
import { useGenUI } from "@frontend/hooks/useGenUI";
import { useMobileDrawerHistory } from "@frontend/hooks/useMobileDrawerHistory";
import { getAuthSnapshot } from "@frontend/lib/api/client";
import { modelCatalogApi } from "@frontend/lib/api/model-catalog";
import { narratorsApi } from "@frontend/lib/api/narrators";
import { outlineApi } from "@frontend/lib/api/outline";
import { projectsApi } from "@frontend/lib/api/projects";
import { specApi } from "@frontend/lib/api/spec";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import {
	SAFE_AREA_DEFAULT_DRAWER_HEADER_STYLE,
	SAFE_AREA_DRAWER_BODY_STYLE,
	safeAreaDrawerBodyHeight,
} from "@frontend/lib/safe-area";
import { Alert, Center, Drawer, Group, Input, Loader, Stack, Text } from "@mantine/core";
import { CANVAS_DATA_MESSAGE } from "@shared/canvas-data";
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
import { CanvasDataHost } from "./canvas-data";
import { createCanvasDataSources } from "./canvas-data-sources";
import { useFormDelivery } from "./form-delivery";
import type { PreviewBundle } from "./preview-loader";
import { createIsolatedAppShell, readPreviewTheme } from "./preview-shell";
import { trackCanvasPanel } from "./preview-updates";
import { httpUrl, type PreviewAction, PreviewActionBar } from "./PreviewActionBar";
import { previewFrameStyle, PreviewViewport } from "./PreviewViewport";
import { useOnScreen } from "./useOnScreen";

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

const dataAccess = {
	api: {
		...narratorsApi,
		listProjects: projectsApi.listProjects,
		listModels: modelCatalogApi.options,
		getSessionTaskBoard: outlineApi.getSessionTaskBoard,
		readSpecTasks: specApi.readSpecTasks,
	},
	ws: narratorWSManager,
	communication: communicationSubscriptions,
};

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
	const onScreen = useOnScreen(view);
	const actions = useCanvasActions(
		props.narratorId,
		bundle?.canvasId && !props.file.canvasId
			? { ...props.file, canvasId: bundle.canvasId }
			: props.file,
		props.file.previewOnly ? undefined : bundle?.sourceHash,
		props.stateKey,
		props.formToolUseId,
	);
	const { status, detail, viewer } = actions;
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
					onScreen={onScreen}
				/>
			) : (
				<Group gap="xs" justify="center" flex={1}>
					<Loader size="xs" />
					<Text size="xs">{t("genUi.loading")}</Text>
				</Group>
			)}
			{bundle?.publicationPending && (
				<Text role="status" size="xs" px="sm" py={4}>
					{t("genUi.publicationPending")}
				</Text>
			)}
			{status &&
				(status === "sending" ||
				status === "sent" ||
				status === "sentTo" ||
				status === "commandDone" ||
				status === "filled" ||
				status === "request.answered" ? (
					<Text
						role="status"
						aria-live="polite"
						size="xs"
						px="sm"
						py="xs"
						lineClamp={3}
						style={{ overflowWrap: "anywhere" }}
					>
						{t(`genUi.${status}`, { detail })}
					</Text>
				) : (
					<Input.Error role="alert" px="sm" py="xs">
						{t(`genUi.${status}`, { detail })}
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
	file: { title, toolCallId, previewOnly },
	bundle,
	formToolUseId,
	onSubmitted,
	stateKey,
	onScreen,
	actions: {
		dispatch,
		prepare,
		runCommand,
		recipient,
		mayReadMessages,
		mayReadToolInputs,
		actDirectly,
		busy,
		decision,
		owner,
		conversationId,
		targetNarratorId,
		messageRoute,
	},
}: FilePreviewProps & { bundle: PreviewBundle; actions: Actions; onScreen: boolean }) {
	const { t, i18n } = useTranslation("narrator");
	const [request, setRequest] = useState<
		(PreviewAction & { recipient?: string; recipientName?: string }) | null
	>(null);
	const pending = useRef(false);
	/** Outdates a lookup whose answer must not show in a view that has moved on. */
	const lookup = useRef(0);
	const frame = useRef<HTMLIFrameElement>(null);
	const loads = useRef(0);
	const loadProbe = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [navigated, setNavigated] = useState(false);
	// Theme changes update only tokens/provider state, never recreate the user's open UI.
	const [srcDoc] = useState(() =>
		createIsolatedAppShell(bundle, readPreviewTheme(), t("genUi.renderFailed"), {
			kit: bundle.kitRuntime,
			interactive: !previewOnly,
			locale: i18n.resolvedLanguage,
			restored: decision.restore(),
		}),
	);
	// One per frame: a rebuilt app starts with no open queries.
	const liveData = useRef<CanvasDataHost | null>(null);
	const access = useRef({ mayReadMessages, mayReadToolInputs });
	access.current = { mayReadMessages, mayReadToolInputs };
	useLayoutEffect(() => {
		if (previewOnly || navigated) return;
		const sources = createCanvasDataSources({
			...dataAccess,
			mayReadMessages: (row) => access.current.mayReadMessages(row),
			mayReadToolInputs: (row) => access.current.mayReadToolInputs(row),
		});
		const host = new CanvasDataHost(sources, (message) => {
			if (getAuthSnapshot() === owner) frame.current?.contentWindow?.postMessage(message, "*");
		});
		liveData.current = host;
		return () => {
			liveData.current = null;
			host.dispose();
		};
	}, [previewOnly, navigated, owner]);
	useLayoutEffect(() => {
		liveData.current?.setVisible(onScreen);
	}, [onScreen, previewOnly, navigated, owner]);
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
		lookup.current++;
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
			if (event.data?.type === CANVAS_DATA_MESSAGE) {
				liveData.current?.receive(event.data);
				return;
			}
			const data = event.data as (CanvasAction & { type?: unknown }) | null;
			// The relay forwards trusted actions only from its private port. Legacy
			// postMessage requests and external links still require host confirmation.
			const direct = data?.type === "narrafork:canvas-action";
			if (
				!previewOnly &&
				(direct || data?.type === "narrafork:ui-action") &&
				!pending.current &&
				!submitting.current &&
				!busy.current
			) {
				const reply = data.action === "submit" || data.action === "sendPrompt";
				if (reply && formToolUseId !== undefined) {
					// Both bridges answer the original wait, even if a button names a chat target.
					const answer = prepareForm(
						data.action === "submit"
							? data
							: {
									value: data.value,
									message: data.value,
									fields: {},
								},
					);
					if (!answer) return;
					pending.current = true;
					setRequest({ kind: "form", ...answer });
					return;
				}
				if (direct && data.action === "run") {
					pending.current = true;
					const current = ++lookup.current;
					void prepare(data).then((found) => {
						if (current !== lookup.current) return;
						if (!found || found.confirmed) pending.current = false;
						if (!found) return;
						const { prepared, confirmed, remember } = found;
						const text = prepared.steps
							.map(({ key, values }) => t(`genUi.command.${key}`, values))
							.join(t("genUi.command.and"));
						const run = () => void runCommand(prepared, text);
						if (confirmed) run();
						else setRequest({ kind: "command", text, remember, run });
					});
					return;
				}
				if (direct && data.action !== "openLink" && data.action !== "sendPrompt") {
					void dispatch(data);
					return;
				}
				if (typeof data.value !== "string") return;
				const text = data.value.trim();
				if (!text) return;
				if (data.action === "openLink") {
					const url = httpUrl(text.slice(0, direct ? 4096 : 2000));
					if (!url) return;
					pending.current = true;
					setRequest({ kind: "link", text: url });
				} else if (reply) {
					// Legacy actions have no target override. Never let frame text supply the
					// destination shown by the host, or re-resolve it after confirmation.
					const route = messageRoute(text, direct ? data.targetNarratorId : undefined);
					if (!route) return;
					if (direct && route.direct) {
						void dispatch(data);
						return;
					}
					pending.current = true;
					if (!direct) {
						setRequest({ kind: "prompt", text, recipient: route.target });
						return;
					}
					const current = ++lookup.current;
					void recipient(route.target).then(({ name, remember, confirmed }) => {
						if (current !== lookup.current) return;
						if (confirmed) {
							pending.current = false;
							void dispatch(data, route.target, name);
							return;
						}
						setRequest({
							kind: "prompt",
							text,
							recipient: route.target,
							recipientName: name,
							remember,
						});
					});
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
		previewOnly,
		formToolUseId,
		prepareForm,
		submitting,
		decision,
		owner,
		onLimited,
		busy,
		dispatch,
		messageRoute,
		prepare,
		runCommand,
		recipient,
		t,
	]);
	const send = (text: string) => {
		if (getAuthSnapshot() !== owner || busy.current || !request?.recipient) return false;
		void dispatch(
			{ action: "sendPrompt", value: text, targetNarratorId: request.recipient },
			request.recipient,
			request.recipientName,
		);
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
			{request?.recipient && (
				<Text size="xs" px="xs" pt="xs" style={{ overflowWrap: "anywhere" }}>
					{t("genUi.promptTarget")} {request.recipientName}{" "}
					<bdi dir="ltr" data-preview-recipient>
						{request.recipient}
					</bdi>
				</Text>
			)}
			<PreviewActionBar
				key={request ? "ask" : "idle"}
				action={request}
				formFailed={formFailed}
				sendFailed={false}
				onSend={send}
				onRemember={() => actDirectly(true)}
				onDone={() => {
					pending.current = false;
					setRequest(null);
				}}
			/>
		</>
	);
}
