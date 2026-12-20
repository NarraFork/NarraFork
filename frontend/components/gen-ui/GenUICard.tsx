import { useRenderInteractive } from "@frontend/components/narrator/lod/RenderLodCtx";
import { getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { Box, Button, Group, Loader, Text } from "@mantine/core";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import type { GenUiKitNotice } from "@shared/gen-ui-kit";
import type { GenUiRequestDetail } from "@shared/gen-ui-request";
import {
	lazy,
	Suspense,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useFormDelivery } from "./form-delivery";
import { previewDraftKey, previewIdentity, type PreviewTarget } from "./preview-target";
import { useDismissEndedForm, usePreview } from "./PreviewHost";
import { PreviewWindowButton } from "./PreviewWindowButton";
import { readUiState, writeUiState } from "./shared-state";

const GenUiRequestCard = lazy(() =>
	import("./GenUiRequestCard").then((module) => ({ default: module.GenUiRequestCard })),
);
const InlineRender = lazy(() =>
	import("./InlineRender").then((module) => ({ default: module.InlineRender })),
);
const FilePreview = lazy(() =>
	import("./FilePreview").then((module) => ({ default: module.FilePreview })),
);
const KitNoticeBar = lazy(() =>
	import("./KitNoticeBar").then((module) => ({ default: module.KitNoticeBar })),
);

/** Header row of an inline card; the frame gets the rest of the reserved height. */
const INLINE_HEADER = 28;
/** Reserved for the kit confirmation row, so it never moves the frame when it appears. */
const NOTICE_ROW = 26;

export interface GenUICardProps {
	narratorId?: string;
	toolCallId?: string;
	/** Only an attested, successful request tool result supplies this identity. */
	request?: {
		requestId: string;
		toolUseId: string;
		onStatusChange?: (status: GenUiRequestDetail["status"]) => void;
	};
	endedForm?: { title?: string; toolUseId?: string };
	file: GenUiFileReference | null;
	publicSummary?: boolean;
	historyUnavailable?: boolean;
	height: number;
	/** `render` markup, drawn in the row itself and re-drawn as it streams. */
	inline?: {
		/** Absent for a render({path}) app: its body comes from the file, not from markup. */
		source?: string;
		live: boolean;
		title?: string;
		/** What the finished call was drawn with; old UI keeps that runtime. */
		runtime?: "builtin" | "project";
		/** Set while a `wait: true` call is holding open for this form. */
		formToolUseId?: string;
		/** The tool call: frames of this card share what the reader entered. */
		stateKey?: string;
	};
	/** The kit this result used, and any build the user is being asked to confirm. */
	kit?: GenUiKitNotice;
	/** A `show` call: the app runs in the card, and when it was shown decides if it starts. */
	appShownAt?: string;
}

/** List rows and public shares never mount a preview, fetch source or execute an iframe. */
export function GenUICard(props: GenUICardProps) {
	const interactive = useRenderInteractive();
	const { t } = useTranslation("narrator");
	const [liveShownAt] = useState(() => new Date().toISOString());
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	const [generation] = useState(auth.generation);
	const { narratorId, toolCallId, request, endedForm, inline, file, kit, height } = props;
	useDismissEndedForm(narratorId, endedForm?.toolUseId, toolCallId);
	// A previous user's rows may outlive their credentials. Do not show their title or controls.
	const usable =
		interactive && !props.publicSummary && auth.hasToken && auth.generation === generation;
	if (!usable || !narratorId)
		return (
			<Box h={height} p="xs">
				<Text size="xs" c="dimmed">
					{t("genUi.staticPreview")}
				</Text>
			</Box>
		);
	if (request) {
		// An incomplete request must never fall through to the ordinary chat renderer.
		if (!toolCallId || !request.toolUseId)
			return (
				<Text h={height} p="xs" size="xs" c="dimmed">
					{t("genUi.request.unavailable")}
				</Text>
			);
		return (
			<Suspense fallback={<Box h={height} />}>
				<GenUiRequestCard
					{...request}
					narratorId={narratorId}
					toolCallId={toolCallId}
					height={height}
				/>
			</Suspense>
		);
	}
	if (endedForm)
		return (
			<Box h={height} p="xs" style={{ overflow: "hidden" }}>
				<Text fw={600} size="sm" truncate>
					{endedForm.title || t("genUi.title")}
				</Text>
				<Text size="xs" c="dimmed">
					{t("genUi.formEnded")}
				</Text>
			</Box>
		);
	if (inline?.source !== undefined) {
		const target: PreviewTarget = {
			kind: "inline",
			narratorId,
			toolUseId: inline.stateKey ?? "",
			toolCallId: toolCallId ?? "",
			title: inline.title || t("genUi.title"),
			source: inline.source,
			live: inline.live,
			runtime: inline.runtime,
			formToolUseId: inline.formToolUseId,
		};
		return (
			<InlineCard
				key={JSON.stringify([narratorId, target.toolUseId])}
				target={target}
				kit={kit}
				height={height}
			/>
		);
	}
	if (file) {
		const target: PreviewTarget = {
			kind: "file",
			narratorId,
			toolUseId: file.toolUseId,
			toolCallId: file.toolCallId,
			file,
			title: file.title || t("genUi.title"),
			formToolUseId: inline?.formToolUseId,
		};
		return (
			<FileCard
				target={target}
				key={previewIdentity(target)}
				shownAt={props.appShownAt ?? (inline ? liveShownAt : undefined)}
				live={inline?.live}
				historyUnavailable={props.historyUnavailable}
				kit={kit}
				height={height}
			/>
		);
	}
	if (kit?.request) {
		return (
			<Box h={height} p="xs" style={{ overflow: "hidden" }}>
				<Text fw={600} size="sm">
					{t("genUi.kit.title")}
				</Text>
				<Text size="xs" c="dimmed" truncate>
					{t(`genUi.kit.state.${kit.state}`)}
				</Text>
				<Suspense fallback={null}>
					<KitNoticeBar narratorId={narratorId} notice={kit} />
				</Suspense>
			</Box>
		);
	}
	return (
		<Text h={height} p="xs" size="xs" c="dimmed">
			{t("genUi.unavailable")}
		</Text>
	);
}

interface CardProps<T extends PreviewTarget["kind"]> {
	target: Extract<PreviewTarget, { kind: T }>;
	kit?: GenUiKitNotice;
	height: number;
}

function PreviewButtons({ target, open }: { target: PreviewTarget; open?: () => void }) {
	const { t } = useTranslation("narrator");
	return (
		<>
			{open && (
				<Button size="compact-xs" variant="subtle" onClick={open}>
					{t("genUi.expand")}
				</Button>
			)}
			<PreviewWindowButton target={target} />
		</>
	);
}

/** InlineCard is scoped to a single narrator and tool use. Only an unbound frame
 * can become a bound one in place. Leaving a real row always starts a fresh frame. */
function useInlineDraft(target: CardProps<"inline">["target"]) {
	const { toolCallId, toolUseId } = target;
	const [row, setRow] = useState({ id: toolCallId, frame: 0 });
	if (row.id !== toolCallId) {
		const handoff = !row.id && !!toolUseId;
		setRow({ id: toolCallId, frame: handoff ? row.frame : row.frame + 1 });
	}
	// A provisional key belongs to this mount only, never to a reused provider ID.
	const provisional = `stream:${useId()}:${row.frame}`;
	const stateKey = toolCallId ? previewDraftKey(target) : provisional;
	const previous = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		if (previous.current === provisional && stateKey && stateKey !== provisional) {
			const values = readUiState(provisional);
			if (values) writeUiState(stateKey, values, null);
		}
		previous.current = stateKey;
	}, [provisional, stateKey]);
	return { frame: row.frame, stateKey };
}

function InlineCard({ target, kit, height }: CardProps<"inline">) {
	const { t } = useTranslation("narrator");
	const { narratorId, title, formToolUseId: form } = target;
	const preview = usePreview(target);
	const { frame, stateKey } = useInlineDraft(target);
	const {
		closeForm,
		status,
		formFailed: failed,
	} = useFormDelivery({
		narratorId,
		formToolUseId: form,
		toolCallId: target.toolCallId,
		documentKey: stateKey ?? null,
		onSubmitted: preview.submitted,
	});
	const ready = !target.live && !!target.toolCallId;
	const notice = kit?.request ? NOTICE_ROW : 0;
	return (
		<Box key={frame} h={height} style={{ overflow: "hidden" }}>
			<Group h={INLINE_HEADER} px="xs" gap="xs" wrap="nowrap" justify="space-between">
				<Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
					{target.live && <Loader size={12} />}
					<Text fw={600} size="xs" truncate title={title}>
						{target.live
							? t("genUi.streaming", { title })
							: status === "answered"
								? t("genUi.formEnded")
								: form
									? t("genUi.formWaiting", { title })
									: title}
					</Text>
				</Group>
				<Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
					{form && ready && (
						<Button
							size="compact-xs"
							variant="subtle"
							color="gray"
							loading={status === "pending"}
							disabled={status === "answered"}
							onClick={closeForm}
						>
							{t("genUi.formClose")}
						</Button>
					)}
					{ready && !status && <PreviewButtons target={target} open={preview.open} />}
				</Group>
			</Group>
			{kit?.request && (
				<Box px="xs">
					<Suspense fallback={<Box h={NOTICE_ROW} />}>
						<KitNoticeBar narratorId={narratorId} notice={kit} />
					</Suspense>
				</Box>
			)}
			{form && failed && (
				<Text role="alert" size="xs" h={NOTICE_ROW} c="red" truncate title={t("genUi.formFailed")}>
					{t("genUi.formFailed")}
				</Text>
			)}
			<Suspense fallback={null}>
				<InlineRender
					narratorId={narratorId}
					toolCallId={target.toolCallId || undefined}
					source={target.source}
					live={target.live}
					height={Math.max(60, height - INLINE_HEADER - notice - (form && failed ? NOTICE_ROW : 0))}
					title={title}
					runtime={target.runtime}
					formToolUseId={form}
					stateKey={stateKey}
					onSubmitted={preview.submitted}
				/>
			</Suspense>
		</Box>
	);
}

/** An app shown longer ago than this waits for a click, even as the newest. */
const AUTO_RUN_WINDOW_MS = 15 * 60_000;
const newestShown = new Map<string, number>();

/**
 * Only the newest app in a conversation starts by itself, and only while it is recent:
 * scrolling back through history must not build and run every app it passes, nor run
 * code the agent has long since moved on from. Every card registers when it mounts and
 * decides once the rows mounted with it have registered too, so of two cards drawn
 * together only the newer one starts.
 */
function registerShown(narratorId: string, shownAt: string): void {
	const at = Date.parse(shownAt);
	newestShown.set(narratorId, Math.max(newestShown.get(narratorId) ?? 0, at));
	if (newestShown.size > 50) newestShown.delete(newestShown.keys().next().value as string);
}

function startsByItself(narratorId: string, shownAt: string): boolean {
	const at = Date.parse(shownAt);
	return at === newestShown.get(narratorId) && Date.now() - at < AUTO_RUN_WINDOW_MS;
}

function FileCard({
	target,
	shownAt,
	live,
	height,
	historyUnavailable,
	kit,
}: CardProps<"file"> & { shownAt?: string; live?: boolean; historyUnavailable?: boolean }) {
	const { t } = useTranslation("narrator");
	const { narratorId, file, title, formToolUseId } = target;
	const preview = usePreview(target);
	const [running, setRunning] = useState(false);
	useEffect(() => {
		if (!shownAt) return;
		registerShown(narratorId, shownAt);
		const timer = setTimeout(() => {
			if (startsByItself(narratorId, shownAt)) setRunning(true);
		}, 0);
		return () => clearTimeout(timer);
	}, [narratorId, shownAt]);
	const [run, setRun] = useState(0);
	const collapseAfterSubmit = () => {
		setRunning(false);
		preview.submitted();
	};
	const path = `${file.directory.replace(/[\\/]$/, "")}/${file.entry}`;
	const notice = kit?.request ? NOTICE_ROW : 0;
	const bodyHeight = Math.max(60, height - INLINE_HEADER - notice);
	if (!shownAt) {
		return (
			<Box h={height} p="xs" style={{ overflow: "hidden" }}>
				<Group gap="xs" wrap="nowrap">
					<Text fw={600} size="sm" truncate style={{ flex: 1, minWidth: 0 }} title={title}>
						{title}
					</Text>
					{preview.open && (
						<Button
							size="compact-xs"
							variant="light"
							onClick={preview.open}
							style={{ flexShrink: 0 }}
						>
							{t("genUi.open")}
						</Button>
					)}
					<PreviewWindowButton target={target} />
				</Group>
				<Text size="xs" c="dimmed" truncate title={path}>
					{path}
				</Text>
				{kit?.request ? (
					<Suspense fallback={null}>
						<KitNoticeBar narratorId={narratorId} notice={kit} />
					</Suspense>
				) : (
					<Text size="xs" c={historyUnavailable ? "orange" : "dimmed"} truncate>
						{t(historyUnavailable ? "genUi.historyUnavailable" : "genUi.currentFiles")}
					</Text>
				)}
			</Box>
		);
	}
	return (
		<Box h={height} style={{ overflow: "hidden" }}>
			<Group h={INLINE_HEADER} px="xs" gap="xs" wrap="nowrap" justify="space-between">
				<Text fw={600} size="xs" truncate title={title} style={{ minWidth: 0 }}>
					{title}
				</Text>
				<Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
					<Button
						size="compact-xs"
						variant="subtle"
						onClick={() => {
							// Run again from the files as they are now.
							setRunning(true);
							setRun((value) => value + 1);
						}}
					>
						{t(running ? "genUi.reload" : "genUi.run")}
					</Button>
					{!live && <PreviewButtons target={target} open={preview.open} />}
				</Group>
			</Group>
			{kit?.request && (
				<Box px="xs">
					<Suspense fallback={<Box h={NOTICE_ROW} />}>
						<KitNoticeBar narratorId={narratorId} notice={kit} />
					</Suspense>
				</Box>
			)}
			{running ? (
				<Suspense fallback={null}>
					<FilePreview
						key={run}
						narratorId={narratorId}
						file={file}
						height={bodyHeight}
						formToolUseId={formToolUseId}
						onSubmitted={collapseAfterSubmit}
						stateKey={previewDraftKey(target)}
					/>
				</Suspense>
			) : (
				<Box px="xs" h={bodyHeight}>
					<Text size="xs" c="dimmed" truncate title={path}>
						{path}
					</Text>
					<Text size="xs" c={historyUnavailable ? "orange" : "dimmed"}>
						{t(historyUnavailable ? "genUi.historyUnavailable" : "genUi.notRunning")}
					</Text>
				</Box>
			)}
		</Box>
	);
}
