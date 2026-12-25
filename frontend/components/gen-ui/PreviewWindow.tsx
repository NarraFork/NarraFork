import {
	NarratorPanelVisibilityProvider,
	useDockviewPanelVisible,
	useNarratorPanelVisible,
} from "@frontend/components/narrator/narrator-panel-visibility";
import {
	uiPreviewPanelId,
	type UiPreviewPanelParams,
} from "@frontend/components/narrator/panels/panel-kind";
import { usePanelHeaderDrag } from "@frontend/components/narrator/panels/shared";
import { ToolPanelHeader } from "@frontend/components/narrator/panels/ToolPanelHeader";
import { normalizeUiPreviewPanelParams } from "@frontend/components/narrator/panels/ui-preview";
import { api } from "@frontend/lib/api";
import { type AuthSnapshot, getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import { Button, Center, Loader, Stack, Text } from "@mantine/core";
import { isCanvasRef } from "@shared/canvas";
import { readGenUiFileReference } from "@shared/gen-ui-files";
import { UI_MARKUP_LIMITS } from "@shared/gen-ui-markup";
import { isCanvasToolName } from "@shared/gen-ui-tool-policy";
import { classifyToolDetail } from "@shared/pretext-layout/tool-detail";
import { isClearedToolOutput } from "@shared/storage-retention";
import type { IDockviewPanelProps } from "dockview-react";
import {
	type PointerEventHandler,
	useCallback,
	useEffect,
	useLayoutEffect,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { type PreviewWindowDescriptor, previewWindowSchema } from "../window/panel-window";
import { resolveCanvasSource, resolveCanvasView } from "./canvas-navigation";
import {
	type CanvasView,
	previewFileTitle,
	type PreviewIdentity,
	previewIdentity,
	type PreviewTarget,
} from "./preview-target";
import { PreviewSurface } from "./PreviewSurface";
import { canvasReceipt } from "./useAutoOpenCanvas";

type PreviewError = "unavailable" | "formEnded" | "viewUnavailable";
type PreviewResult = PreviewTarget | PreviewError;

/** Tool detail proves access to the row, not a relationship with another session.
 * Deep links, detached windows and restored layouts all pass this same boundary. */
async function authorizeView(
	{
		canvasId,
		narratorId,
		toolUseId,
		toolCallId,
		conversationId = narratorId,
		targetNarratorId,
	}: PreviewIdentity & CanvasView,
	signal: AbortSignal,
): Promise<boolean> {
	if (
		!canvasId &&
		conversationId === narratorId &&
		(!targetNarratorId || targetNarratorId === narratorId)
	)
		return true;
	await resolveCanvasView(
		{ canvasId, narratorId, toolUseId, toolCallId, conversationId, targetNarratorId },
		signal,
	);
	return true;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Only the private tool-detail response supplies content. It is a ledger row, not a chat card. */
function resolvePreview(
	{ canvasId, narratorId, toolUseId, toolCallId }: PreviewIdentity,
	value: unknown,
	fallbackTitle: string,
): PreviewResult {
	const row = record(value);
	const input = record(row?.inputJson);
	if (
		!row ||
		row.id !== toolCallId ||
		row.toolUseId !== toolUseId ||
		typeof row.narratorId !== "string" ||
		!row.narratorId ||
		!isCanvasToolName(row.toolName) ||
		row.isError ||
		row.publicSummary ||
		row.outputCleared ||
		row.payloadCleared ||
		isClearedToolOutput(row.outputJson) ||
		!input ||
		(input.action !== "render" &&
			input.action !== "show" &&
			input.action !== "create" &&
			input.action !== "request") ||
		(input.wait !== undefined && (input.action !== "render" || typeof input.wait !== "boolean"))
	)
		return "unavailable";

	const metadata = record(record(row.outputJson)?._metadata);
	const waiting = input.action === "render" && input.wait === true;
	// A terminal wait loses formToolUseId in the ordinary classifier. Never reinterpret
	// that card's submit() as a new message, including a window opened after submission.
	if (metadata?.genUiForm || (waiting && (row.status === "success" || row.status === "fail")))
		return "formEnded";
	if (row.errorMessage || (row.status !== "success" && row.status !== "running"))
		return "unavailable";
	// The route checks visibility in the *requested* narrator. A shared historical row
	// may retain another author, but that author can never supply a live form here.
	if (
		row.status === "running" &&
		(!waiting || row.narratorId !== narratorId || row.executionOriginToolCallId || row.completedAt)
	)
		return "unavailable";

	const body = classifyToolDetail({
		toolName: row.toolName,
		toolUseId,
		toolCallId,
		category: "generic",
		status: row.status,
		inputJson: input,
		outputJson: row.outputJson,
		metadata,
	})?.sections[0]?.body;
	if (
		body?.kind !== "gen-ui" ||
		body.publicSummary ||
		body.formToolUseId !== (waiting ? toolUseId : undefined)
	)
		return "unavailable";
	const identity = {
		canvasId,
		narratorId,
		toolUseId,
		toolCallId,
		formToolUseId: body.formToolUseId,
	};
	if (input.action === "request") {
		if (
			canvasId ||
			row.status !== "success" ||
			row.narratorId !== narratorId ||
			row.executionOriginToolCallId ||
			!body.requestId
		)
			return "unavailable";
		return { ...identity, kind: "request", requestId: body.requestId, title: fallbackTitle };
	}
	if (body.text !== undefined) {
		const storedId = record(metadata?.genUiInline)?.canvasId;
		if (
			(canvasId && storedId !== undefined && canvasId !== storedId) ||
			input.action !== "render" ||
			input.path !== undefined ||
			input.source !== body.text ||
			!body.text ||
			body.text.length > UI_MARKUP_LIMITS.sourceChars
		)
			return "unavailable";
		return {
			...identity,
			kind: "inline",
			title: body.title || fallbackTitle,
			source: body.text,
			live: body.live === true,
			runtime: body.runtime,
		};
	}
	if (!body.file || body.file.toolUseId !== toolUseId || body.file.toolCallId !== toolCallId)
		return "unavailable";
	// The classifier substitutes the visible PK for COW and synthesizes a provisional
	// render({path}) card. For settled files first validate the original host reference.
	let file = body.file;
	if (row.status === "success") {
		const stored = readGenUiFileReference(metadata?.genUi);
		if (
			!stored ||
			stored.toolUseId !== toolUseId ||
			(stored.toolCallId !== toolCallId && stored.toolCallId !== row.executionOriginToolCallId)
		)
			return "unavailable";
		if (canvasId && stored.canvasId !== undefined && stored.canvasId !== canvasId)
			return "unavailable";
		file = { ...stored, toolCallId, ...(canvasId ? { canvasId } : {}) };
	}
	return {
		...identity,
		kind: "file",
		title: body.title || previewFileTitle(file) || fallbackTitle,
		file,
	};
}

const closeWindow = () => window.close();

/** A restored dock layout supplies identity, not the authorization or contents of a card. */
export function UiPreviewDockPanel(props: IDockviewPanelProps<UiPreviewPanelParams>) {
	const { api: panel } = props;
	const panelVisible = useDockviewPanelVisible(panel);
	const visible = useNarratorPanelVisible() && panelVisible;
	const descriptor = normalizeUiPreviewPanelParams(props.params);
	const drag = usePanelHeaderDrag(props, "__ui-preview__", "tool");
	const close = useCallback(() => panel.close(), [panel]);
	return (
		<NarratorPanelVisibilityProvider value={visible}>
			<PreviewById descriptor={descriptor} dock={{ panel, visible, drag, close }} />
		</NarratorPanelVisibilityProvider>
	);
}

type PreviewDock = {
	/** Drawers have close controls but no drag handle or panel API. */
	panel?: IDockviewPanelProps<UiPreviewPanelParams>["api"];
	visible: boolean;
	drag?: PointerEventHandler;
	close: () => void;
};

/** Temporary workspace panels have no native tab strip to drag or close. */
function PreviewStatus({
	dock,
	error,
	retry,
}: {
	dock?: PreviewDock;
	error?: PreviewError | null;
	retry?: () => void;
}) {
	const { t } = useTranslation("narrator");
	const title = t("genUi.title");
	const panel = dock?.panel;
	useLayoutEffect(() => {
		if (panel && panel.title !== title) panel.setTitle(title);
	}, [panel, title]);
	if (dock && !dock.visible) return null;
	const refresh =
		error && error !== "formEnded" && retry ? (
			<Button size="compact-xs" variant="default" onClick={retry}>
				{t("genUi.reload")}
			</Button>
		) : null;
	return (
		<Stack h="100%" gap={0}>
			{dock?.drag ? (
				<ToolPanelHeader
					title={title}
					actions={refresh}
					onPointerDown={dock.drag}
					onClose={dock.close}
				/>
			) : dock ? (
				<Button variant="default" onClick={dock.close}>
					{t("genUi.closePreview")}
				</Button>
			) : null}
			<Center flex={1}>
				{error ? (
					<Stack align="center" gap="xs">
						<Text role="alert">{t(`genUi.${error}`)}</Text>
						{!dock?.drag && refresh}
					</Stack>
				) : (
					<Loader size="sm" />
				)}
			</Center>
		</Stack>
	);
}

export function PreviewWindow({
	descriptor,
	onClose,
}: {
	descriptor: PreviewWindowDescriptor;
	onClose?: () => void;
}) {
	return (
		<PreviewById
			descriptor={descriptor}
			dock={onClose ? { visible: true, close: onClose } : undefined}
		/>
	);
}

function PreviewById({
	descriptor,
	dock,
}: {
	descriptor: PreviewWindowDescriptor | UiPreviewPanelParams | null;
	dock?: PreviewDock;
}) {
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	const [owner, setOwner] = useState(auth);
	const [attempt, setAttempt] = useState(0);
	const retry = useCallback(() => setAttempt((current) => current + 1), []);
	// Zoom belongs to this panel, not to the authorization for a particular source row.
	const zoom = useState<number>();
	// Only the initial /auth/me confirmation may replace the original snapshot. A different
	// user or token invalidates the whole panel, even when hidden or navigating to another row.
	const revoked =
		!auth.hasToken || auth.generation !== owner.generation || (!!owner.userId && owner !== auth);
	const close = dock?.close;
	useLayoutEffect(() => {
		if (revoked) close?.();
		else if (!owner.userId && auth.userId) setOwner(auth);
	}, [revoked, auth, owner, close]);
	if (revoked) return null;
	if (!descriptor) return <PreviewStatus dock={dock} error="unavailable" />;
	if (!owner.userId) return <PreviewStatus dock={dock} />;
	const identity =
		"hostNarratorId" in descriptor ? uiPreviewPanelId(descriptor) : previewIdentity(descriptor);
	return (
		<AuthorizedPreview
			key={JSON.stringify([
				identity,
				descriptor.narratorId,
				descriptor.toolUseId,
				descriptor.toolCallId,
				descriptor.conversationId ?? descriptor.narratorId,
				descriptor.targetNarratorId,
				descriptor.requestId,
				descriptor.assignmentVersion,
				attempt,
			])}
			descriptor={descriptor}
			dock={dock}
			owner={owner}
			retry={retry}
			zoom={zoom}
		/>
	);
}

function AuthorizedPreview({
	descriptor,
	owner,
	dock,
	retry,
	zoom,
}: {
	descriptor: PreviewWindowDescriptor;
	dock?: PreviewDock;
	owner: AuthSnapshot;
	retry: () => void;
	zoom: [number | undefined, (next: number) => void];
}) {
	const { t } = useTranslation("narrator");
	const [result, setResult] = useState<PreviewResult | null>(null);
	const {
		canvasId,
		narratorId,
		toolUseId,
		toolCallId,
		conversationId = narratorId,
		targetNarratorId,
		requestId,
		assignmentVersion,
	} = descriptor;
	const fallbackTitle = t("genUi.title");
	// Only gate the first read. Loaded hidden tabs retain input and permission subscriptions.
	const canRead = !dock || dock.visible || result !== null;
	const title = typeof result === "object" && result?.title;
	const panel = dock?.panel;
	useLayoutEffect(() => {
		if (panel && title && panel.title !== title) panel.setTitle(title);
	}, [panel, title]);
	useEffect(() => {
		if (!canRead || getAuthSnapshot() !== owner) return;
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
		const sessions = new Set([conversationId, targetNarratorId].filter((id): id is string => !!id));
		let activeCall = toolCallId;
		const listener = narratorWSManager.addListener(
			{
				narratorIds: "*",
				types: [
					"subscribe_denied",
					"narrator_access_changed",
					"permission_policy_changed",
					"project_access_changed",
					"tool_completed",
				],
			},
			(frame) => {
				if (
					controller.signal.aborted ||
					(frame.narratorId && !sessions.has(String(frame.narratorId)))
				)
					return;
				if (frame.type === "tool_completed") {
					// Detached windows and cross-chat views may have no mounted source host.
					if (
						!canvasId ||
						frame.toolCallId === activeCall ||
						canvasReceipt(frame)?.source.canvasId !== canvasId
					)
						return;
				}
				controller.abort();
				if (frame.type === "subscribe_denied") setResult("viewUnavailable");
				else retry();
			},
		);
		let subscription: ReturnType<typeof narratorWSManager.subscribe> | undefined;
		const load = async (): Promise<PreviewResult> => {
			// Serialized sources can be superseded. Resolve again with this reader's login,
			// then check the conversation and target before fetching any private content.
			const source = canvasId
				? await resolveCanvasSource(canvasId, signal)
				: { narratorId, toolUseId, toolCallId };
			signal.throwIfAborted();
			if (
				!isCanvasRef(source) ||
				!previewWindowSchema.safeParse({ ...source, panelType: "ui-preview" }).success ||
				getAuthSnapshot() !== owner
			)
				return "unavailable";
			activeCall = source.toolCallId;
			sessions.add(source.narratorId);
			subscription = narratorWSManager.subscribe([...sessions], { kind: "list" });
			const permitted = await authorizeView(
				{ ...source, conversationId, targetNarratorId },
				signal,
			).catch(() => false);
			if (!permitted || getAuthSnapshot() !== owner) return "viewUnavailable";
			signal.throwIfAborted();
			const row = await api.getToolCallDetail(
				source.narratorId,
				source.toolUseId,
				{ toolCallId: source.toolCallId },
				signal,
			);
			signal.throwIfAborted();
			const preview = resolvePreview(source, row, fallbackTitle);
			if (requestId && typeof preview !== "string" && preview.kind !== "file") return "unavailable";
			return preview;
		};
		void load()
			.catch(() => "unavailable" as const)
			.then((value) => {
				if (!controller.signal.aborted && getAuthSnapshot() === owner) setResult(value);
			});
		return () => {
			controller.abort();
			narratorWSManager.removeListener(listener);
			if (subscription) narratorWSManager.unsubscribe(subscription);
		};
	}, [
		canRead,
		owner,
		canvasId,
		narratorId,
		toolUseId,
		toolCallId,
		conversationId,
		targetNarratorId,
		requestId,
		fallbackTitle,
		retry,
	]);

	if (!result || typeof result === "string")
		return <PreviewStatus dock={dock} error={result} retry={retry} />;
	return (
		<PreviewSurface
			target={{
				...result,
				conversationId,
				targetNarratorId,
				...(requestId ? { requestId, assignmentVersion } : {}),
			}}
			zoom={zoom}
			standalone={!dock}
			onHeaderPointerDown={dock?.drag}
			onClose={dock?.close ?? closeWindow}
		/>
	);
}
