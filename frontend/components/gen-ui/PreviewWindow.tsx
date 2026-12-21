import { useDockviewPanelVisible } from "@frontend/components/narrator/narrator-panel-visibility";
import {
	uiPreviewPanelId,
	type UiPreviewPanelParams,
} from "@frontend/components/narrator/panels/panel-kind";
import { usePanelHeaderDrag } from "@frontend/components/narrator/panels/shared";
import { ToolPanelHeader } from "@frontend/components/narrator/panels/ToolPanelHeader";
import { normalizeUiPreviewPanelParams } from "@frontend/components/narrator/panels/ui-preview";
import { api } from "@frontend/lib/api";
import { type AuthSnapshot, getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { Button, Center, Loader, Stack, Text } from "@mantine/core";
import { readGenUiFileReference } from "@shared/gen-ui-files";
import { UI_MARKUP_LIMITS } from "@shared/gen-ui-markup";
import { GEN_UI_TOOL_NAME } from "@shared/gen-ui-public";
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
import type { PreviewWindowDescriptor } from "../window/panel-window";
import {
	previewFileTitle,
	type PreviewIdentity,
	previewIdentity,
	type PreviewTarget,
} from "./preview-target";
import { PreviewSurface } from "./PreviewSurface";

type PreviewResult = PreviewTarget | "unavailable" | "formEnded";

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Only the private tool-detail response supplies content. It is a ledger row, not a chat card. */
function resolvePreview(
	{ narratorId, toolUseId, toolCallId }: PreviewIdentity,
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
		row.toolName !== GEN_UI_TOOL_NAME ||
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
	const identity = { narratorId, toolUseId, toolCallId, formToolUseId: body.formToolUseId };
	if (input.action === "request") {
		if (
			row.status !== "success" ||
			row.narratorId !== narratorId ||
			row.executionOriginToolCallId ||
			!body.requestId
		)
			return "unavailable";
		return { ...identity, kind: "request", requestId: body.requestId, title: fallbackTitle };
	}
	if (body.text !== undefined) {
		if (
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
		file = { ...stored, toolCallId };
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
	const visible = useDockviewPanelVisible(panel);
	const descriptor = normalizeUiPreviewPanelParams(props.params);
	const drag = usePanelHeaderDrag(props, "__ui-preview__", "tool");
	const close = useCallback(() => panel.close(), [panel]);
	return <PreviewById descriptor={descriptor} dock={{ panel, visible, drag, close }} />;
}

type PreviewDock = {
	panel: IDockviewPanelProps<UiPreviewPanelParams>["api"];
	visible: boolean;
	drag: PointerEventHandler;
	close: () => void;
};

/** Temporary workspace panels have no native tab strip to drag or close. */
function PreviewStatus({
	dock,
	error,
	retry,
}: {
	dock?: PreviewDock;
	error?: "unavailable" | "formEnded" | null;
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
		error === "unavailable" && retry ? (
			<Button size="compact-xs" variant="subtle" onClick={retry}>
				{t("genUi.reload")}
			</Button>
		) : null;
	return (
		<Stack h="100%" gap={0}>
			{dock && (
				<ToolPanelHeader
					title={title}
					actions={refresh}
					onPointerDown={dock.drag}
					onClose={dock.close}
				/>
			)}
			<Center flex={1}>
				{error ? (
					<Stack align="center" gap="xs">
						<Text role="alert">
							{t(error === "formEnded" ? "genUi.formEnded" : "genUi.unavailable")}
						</Text>
						{!dock && refresh}
					</Stack>
				) : (
					<Loader size="sm" />
				)}
			</Center>
		</Stack>
	);
}

export function PreviewWindow({ descriptor }: { descriptor: PreviewWindowDescriptor }) {
	return <PreviewById descriptor={descriptor} />;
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
			key={`${identity}:${attempt}`}
			descriptor={descriptor}
			dock={dock}
			owner={owner}
			retry={() => setAttempt((current) => current + 1)}
		/>
	);
}

function AuthorizedPreview({
	descriptor,
	owner,
	dock,
	retry,
}: {
	descriptor: PreviewWindowDescriptor;
	dock?: PreviewDock;
	owner: AuthSnapshot;
	retry: () => void;
}) {
	const { t } = useTranslation("narrator");
	const [result, setResult] = useState<PreviewResult | null>(null);
	const { narratorId, toolUseId, toolCallId } = descriptor;
	const fallbackTitle = t("genUi.title");
	// Dockview hides the mounted tab. Only gate the initial read, not the iframe or form
	// subscriptions: a reopened tab must retain even app state that has never been persisted.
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
		void api
			.getToolCallDetail(narratorId, toolUseId, { toolCallId }, signal)
			.then((row: unknown) => {
				signal.throwIfAborted();
				if (getAuthSnapshot() === owner)
					setResult(resolvePreview({ narratorId, toolUseId, toolCallId }, row, fallbackTitle));
			})
			.catch(() => {
				if (!controller.signal.aborted && getAuthSnapshot() === owner) setResult("unavailable");
			});
		return () => controller.abort();
	}, [canRead, owner, narratorId, toolUseId, toolCallId, fallbackTitle]);

	if (!result || typeof result === "string")
		return <PreviewStatus dock={dock} error={result} retry={retry} />;
	return (
		<PreviewSurface
			target={result}
			standalone={!dock}
			onHeaderPointerDown={dock?.drag}
			onClose={dock?.close ?? closeWindow}
		/>
	);
}
