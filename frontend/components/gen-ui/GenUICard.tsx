import { useRenderInteractive } from "@frontend/components/narrator/lod/RenderLodCtx";
import { getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { Anchor, Box, Button, Group, Input, Loader, Text } from "@mantine/core";
import {
	GEN_UI_CARD_HEADER as INLINE_HEADER,
	GEN_UI_NOTICE_ROW as NOTICE_ROW,
	type GenUiFileReference,
} from "@shared/gen-ui-files";
import type { GenUiKitNotice } from "@shared/gen-ui-kit";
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
import {
	previewDraftKey,
	previewFileTitle,
	previewIdentity,
	type PreviewTarget,
} from "./preview-target";
import { useDismissEndedForm, usePreview } from "./PreviewHost";
import { PreviewWindowButton } from "./PreviewWindowButton";
import type { RequestCallbacks } from "./request-state";
import { readUiState, writeUiState } from "./shared-state";
import classes from "./GenUICard.module.css";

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

export interface GenUICardProps {
	narratorId?: string;
	canvasId?: string;
	toolCallId?: string;
	/** Only an attested, successful request tool result supplies this identity. */
	request?: {
		requestId: string;
		toolUseId: string;
		onStatusChange?: RequestCallbacks["onStatusChange"];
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
	/** The persisted show marker distinguishes an app from a create receipt, not a freshness limit. */
	appShownAt?: string;
	display?: "panel" | "link" | "inline";
}

/** List rows and public shares never mount a preview, fetch source or execute an iframe. */
export function GenUICard(props: GenUICardProps) {
	const interactive = useRenderInteractive();
	const { t } = useTranslation("narrator");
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
				<Text size="xs">{t("genUi.staticPreview")}</Text>
			</Box>
		);
	if (request) {
		// An incomplete request must never fall through to the ordinary chat renderer.
		if (!toolCallId || !request.toolUseId)
			return (
				<Text h={height} p="xs" size="xs">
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
			<Box h={height} p="xs" className={classes.card}>
				<Text className={classes.title} size="sm" truncate>
					{endedForm.title || t("genUi.title")}
				</Text>
				<Text size="xs">{t("genUi.formEnded")}</Text>
			</Box>
		);
	if (inline?.source !== undefined) {
		const target: PreviewTarget = {
			kind: "inline",
			narratorId,
			canvasId: props.canvasId,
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
			canvasId: file.canvasId ?? props.canvasId,
			toolUseId: file.toolUseId,
			toolCallId: file.toolCallId,
			file,
			title: previewFileTitle(file) || t("genUi.title"),
			formToolUseId: inline?.formToolUseId,
		};
		return (
			<FileCard
				target={target}
				key={previewIdentity(target)}
				display={inline ? "inline" : (props.display ?? (props.appShownAt ? "inline" : undefined))}
				live={inline?.live}
				historyUnavailable={props.historyUnavailable}
				kit={kit}
				height={height}
			/>
		);
	}
	if (kit?.request) {
		return (
			<Box h={height} p="xs" className={classes.card}>
				<Text className={classes.title} size="sm">
					{t("genUi.kit.title")}
				</Text>
				<Text size="xs" truncate>
					{t(`genUi.kit.state.${kit.state}`)}
				</Text>
				<Suspense fallback={null}>
					<KitNoticeBar narratorId={narratorId} notice={kit} />
				</Suspense>
			</Box>
		);
	}
	return (
		<Text h={height} p="xs" size="xs">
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
				<Button size="compact-xs" variant="default" onClick={open}>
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
		<Box key={frame} h={height} className={classes.card}>
			<Group h={INLINE_HEADER} px="xs" gap="xs" wrap="nowrap" justify="space-between">
				<Group gap={6} wrap="nowrap" miw={0}>
					{target.live && <Loader size="xs" />}
					{ready && !form && target.canvasId && preview.open ? (
						<Anchor
							component="button"
							type="button"
							size="xs"
							truncate
							title={t("genUi.expand")}
							onClick={preview.open}
						>
							{title}
						</Anchor>
					) : (
						<Text className={classes.title} size="xs" truncate title={title}>
							{target.live
								? t("genUi.streaming", { title })
								: status === "answered"
									? t("genUi.formEnded")
									: form
										? t("genUi.formWaiting", { title })
										: title}
						</Text>
					)}
				</Group>
				<Group gap={6} wrap="nowrap" flex="0 0 auto">
					{form && ready && (
						<Button
							size="compact-xs"
							variant="default"
							loading={status === "pending"}
							disabled={status === "answered"}
							onClick={closeForm}
						>
							{t("genUi.formClose")}
						</Button>
					)}
					{ready && !status && (
						<PreviewButtons
							target={target}
							open={target.canvasId && !form ? undefined : preview.open}
						/>
					)}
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
				<Input.Error
					role="alert"
					size="xs"
					h={NOTICE_ROW}
					className={classes.error}
					title={t("genUi.formFailed")}
				>
					{t("genUi.formFailed")}
				</Input.Error>
			)}
			<Suspense fallback={null}>
				<InlineRender
					narratorId={narratorId}
					canvasId={target.canvasId}
					toolUseId={target.toolUseId}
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

/** Wait for the actual viewport, not the virtual list's overscan. Once mounted, keep
 * the frame (including unpersisted input) until the list recycles its row. */
function useVisibleApp(app: boolean) {
	const ref = useRef<HTMLDivElement>(null);
	const [started, setStarted] = useState(false);
	useEffect(() => {
		if (!app || started || !ref.current) return;
		if (typeof IntersectionObserver === "undefined") {
			setStarted(true);
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const observer = new IntersectionObserver((entries) => {
			clearTimeout(timer);
			// Skip cards that only flash past during a fast scroll or scroll restoration.
			if (entries.at(-1)?.isIntersecting) timer = setTimeout(() => setStarted(true), 100);
		});
		observer.observe(ref.current);
		return () => {
			clearTimeout(timer);
			observer.disconnect();
		};
	}, [app, started]);
	return { ref, started };
}

function FileCard({
	target,
	display,
	live,
	height,
	historyUnavailable,
	kit,
}: CardProps<"file"> & {
	display?: GenUICardProps["display"];
	live?: boolean;
	historyUnavailable?: boolean;
}) {
	const { t } = useTranslation("narrator");
	const app = display === "inline";
	const compact = display === "link" || display === "panel";
	const { narratorId, file, title, formToolUseId } = target;
	const preview = usePreview(
		target,
		!file.previewOnly && (compact || (app && !live && !!file.workspaceKey)),
	);
	const { ref, started } = useVisibleApp(app);
	const reload = useRef<() => void>(null);
	const [limited, setLimited] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const path = `${file.directory.replace(/[\\/]$/, "")}/${file.entry}`;
	const notice = kit?.request ? NOTICE_ROW : 0;
	if (submitted)
		return (
			<Text p="xs" size="xs">
				{t("genUi.formEnded")}
			</Text>
		);
	return (
		<Box ref={ref} h={height} className={classes.card}>
			<Group h={INLINE_HEADER} px="xs" gap="xs" wrap="nowrap" justify="space-between">
				{compact && preview.open ? (
					<Anchor
						component="button"
						type="button"
						size="sm"
						truncate
						title={t("genUi.expand")}
						onClick={preview.open}
					>
						{title}
					</Anchor>
				) : (
					<>
						<Text className={classes.title} size="xs" truncate title={path}>
							{limited ? t("genUi.offlineTitle", { title }) : title}
						</Text>
						<Group gap={6} wrap="nowrap" flex="0 0 auto">
							{app && (
								<Button size="compact-xs" variant="default" onClick={() => reload.current?.()}>
									{t("genUi.reload")}
								</Button>
							)}
							{!live && <PreviewButtons target={target} open={preview.open} />}
						</Group>
					</>
				)}
			</Group>
			{kit?.request && (
				<Box px="xs">
					<Suspense fallback={<Box h={NOTICE_ROW} />}>
						<KitNoticeBar narratorId={narratorId} notice={kit} />
					</Suspense>
				</Box>
			)}
			{!app && historyUnavailable && !kit?.request && (
				<Text size="xs" px="xs" c="orange" truncate>
					{t("genUi.historyUnavailable")}
				</Text>
			)}
			{app && started && (
				<Suspense fallback={<Loader size="xs" />}>
					<FilePreview
						reloadRef={reload}
						onLimited={setLimited}
						narratorId={narratorId}
						file={file}
						height={Math.max(60, height - INLINE_HEADER - notice)}
						formToolUseId={formToolUseId}
						onSubmitted={() => {
							setSubmitted(true);
							preview.submitted();
						}}
						stateKey={previewDraftKey(target)}
					/>
				</Suspense>
			)}
		</Box>
	);
}
