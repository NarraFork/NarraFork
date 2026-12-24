import { type AuthSnapshot, getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { ActionIcon, Box, Button, Center, Group, Loader, Menu, Stack, Text } from "@mantine/core";
import type { GenUiRequestDetail } from "@shared/gen-ui-request";
import { GEN_UI_INLINE_HEIGHTS, readGenUiInlineSize } from "@shared/gen-ui-tool-policy";
import { IconDots, IconLayoutSidebarRight } from "@tabler/icons-react";
import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useNarratorPanelVisible } from "../narrator/narrator-panel-visibility";
import { CanvasRequestButton } from "../narrator/question/CanvasRequestButton";
import { useSessionAttentionPresentation } from "../narrator/question/session-attention-context";
import { InlineRender } from "./InlineRender";
import type { PreviewTarget } from "./preview-target";
import { usePreview } from "./PreviewHost";
import { PreviewWindowButton } from "./PreviewWindowButton";
import { readRequestAnswer } from "./request-client";
import { type RequestCallbacks, useRequestState } from "./request-state";
import { readUiState, type RequestTarget, subscribeUiState } from "./shared-state";

export interface GenUiRequestCardProps extends RequestTarget, RequestCallbacks {
	height?: number;
	/** A WS update removed the inbox item before the POST returned. Hide its contents now. */
	pendingOnly?: boolean;
	/** A retired task may show only the authorized terminal receipt and this page's draft. */
	outcomeOnly?: boolean;
	/** Already inside a PreviewSurface with its own window controls and zoom. */
	standalone?: boolean;
}

function RequestPreviewButtons({ detail }: { detail: GenUiRequestDetail }) {
	const { t } = useTranslation("narrator");
	// Never put the protected definition, a draft, or a submit callback in the host.
	const target = useMemo<PreviewTarget>(
		() => ({
			kind: "request",
			narratorId: detail.narratorId,
			toolCallId: detail.toolCallId,
			toolUseId: detail.toolUseId,
			requestId: detail.requestId,
			title: t("genUi.title"),
		}),
		[detail, t],
	);
	const preview = usePreview(target);
	return (
		<>
			{preview.open && (
				<ActionIcon
					size="sm"
					variant="default"
					aria-label={t("genUi.expand")}
					title={t("genUi.expand")}
					onClick={preview.open}
				>
					<IconLayoutSidebarRight size={16} />
				</ActionIcon>
			)}
			<PreviewWindowButton target={target} />
		</>
	);
}

/** Rows are not authorization to read the form. Wait for the login to be confirmed,
 * then bind both the request and all in-flight responses to that login. */
export function GenUiRequestCard(props: GenUiRequestCardProps) {
	const { t } = useTranslation("narrator");
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	const [generation] = useState(auth.generation);
	const visible = useNarratorPanelVisible();
	if (!visible) return null;
	const { narratorId, requestId, toolCallId, toolUseId } = props;
	const unavailable =
		!auth.hasToken ||
		generation !== auth.generation ||
		!narratorId ||
		!requestId ||
		!toolCallId ||
		(toolUseId !== undefined && !toolUseId);
	if (unavailable || !auth.userId)
		return (
			<Center
				h={
					props.outcomeOnly
						? undefined
						: (props.height ?? (props.standalone ? "100%" : GEN_UI_INLINE_HEIGHTS.md))
				}
			>
				{unavailable ? (
					<Text role="alert" size="xs" p="xs">
						{t("genUi.request.unavailable")}
					</Text>
				) : (
					<Loader size="xs" />
				)}
			</Center>
		);
	return (
		<AuthorizedRequest
			key={JSON.stringify([
				narratorId,
				requestId,
				toolCallId,
				toolUseId,
				props.assignmentVersion,
				props.outcomeOnly,
			])}
			{...props}
			auth={auth}
		/>
	);
}

function AuthorizedRequest({ auth, ...props }: GenUiRequestCardProps & { auth: AuthSnapshot }) {
	const { t } = useTranslation("narrator");
	const [owner] = useState(auth);
	const presentation = useSessionAttentionPresentation();
	const { detail, draftKey, busy, answeredElsewhere, error, reload, submit } = useRequestState(
		{ ...props, onUncertain: props.onUncertain ?? presentation?.onUncertain },
		owner === auth ? owner : null,
	);
	const hidden = owner !== auth || props.pendingOnly;
	const markEditing = presentation?.markEditing;
	useLayoutEffect(() => {
		// DOM input events don't bubble out of the sandbox. Pin the queue on the first
		// real edit in any view, without a React update on every subsequent keystroke.
		if (hidden || !markEditing || !draftKey || !detail?.source) return;
		if (readUiState(draftKey)) {
			markEditing();
			return;
		}
		const unsubscribe = subscribeUiState(draftKey, () => {
			unsubscribe();
			markEditing();
		});
		return unsubscribe;
	}, [hidden, markEditing, draftKey, detail?.source]);
	if (hidden) return null;
	const height =
		props.outcomeOnly && !detail
			? undefined
			: (props.height ??
				(props.standalone
					? "100%"
					: presentation?.surface === "bar"
						? "clamp(160px, var(--attention-height, 35dvh), 300px)"
						: GEN_UI_INLINE_HEIGHTS[readGenUiInlineSize(detail?.size)]));
	if (!detail && !error)
		return (
			<Center h={height}>
				<Loader size="xs" />
			</Center>
		);
	if (detail && detail.status !== "open") {
		// The protected GET still authorized this receipt. Offer the reader's own local
		// text, not another window's answer or the private definition of a closed form.
		const draft = draftKey && readUiState(draftKey);
		const text =
			draft &&
			Object.values(draft)
				.filter((value) => typeof value === "string" && value.trim())
				.join("\n");
		return (
			<Box p="xs" mah={height} style={{ overflowY: "auto", overflowWrap: "anywhere" }}>
				<Text size="sm" role="status">
					{t(
						answeredElsewhere
							? "genUi.request.answeredElsewhere"
							: `genUi.request.${detail.status}`,
					)}
				</Text>
				{text && (
					<details>
						<Text component="summary" size="xs" style={{ cursor: "pointer", display: "list-item" }}>
							{t("questionDraftRetained")}
						</Text>
						<Text size="sm" style={{ whiteSpace: "pre-wrap", userSelect: "text" }}>
							{text}
						</Text>
					</details>
				)}
			</Box>
		);
	}
	// Canvas owns the interaction. Never mount a second form or a local skip/submit action.
	if (detail?.canvas)
		return (
			<Stack gap="xs" p="xs" align="flex-start" miw={0}>
				<Text
					size="sm"
					fw="var(--mantine-font-weight-bold)"
					maw="100%"
					truncate
					title={detail.title}
				>
					{detail.title}
				</Text>
				<CanvasRequestButton
					canvas={detail.canvas}
					conversationId={detail.narratorId}
					requestId={detail.requestId}
					assignmentVersion={detail.assignmentVersion}
					label={detail.title}
					primary
				/>
			</Stack>
		);
	const verify = error === "unconfirmed";
	return (
		<Stack
			gap={0}
			h={height}
			style={{ minWidth: 0, minHeight: 0, overflow: "hidden" }}
			onKeyDown={(event) => {
				if (event.key === "Enter") event.stopPropagation();
			}}
		>
			<Stack
				px="xs"
				py={4}
				gap={4}
				style={{ maxHeight: detail ? "55%" : "100%", flexShrink: 0, overflowY: "auto" }}
			>
				{detail && (
					<Box style={{ minHeight: 28, overflowY: "auto", overflowWrap: "anywhere" }}>
						<Group gap={4} wrap="nowrap" style={{ float: "right", marginLeft: 4 }}>
							{!props.standalone && !presentation && <RequestPreviewButtons detail={detail} />}
							<Menu position="bottom-end">
								<Menu.Target>
									<ActionIcon
										data-request-actions
										aria-label={t("moreActions")}
										variant="default"
										size="sm"
										color="gray"
										disabled={busy}
									>
										<IconDots size={16} />
									</ActionIcon>
								</Menu.Target>
								<Menu.Dropdown>
									<Menu.Item
										data-request-skip
										disabled={busy}
										onClick={() => submit({ status: "closed" })}
									>
										{t("genUi.request.skip")}
									</Menu.Item>
								</Menu.Dropdown>
							</Menu>
						</Group>
						<Text component="h3" fw={600} size="sm">
							{detail.title}
						</Text>
						{detail.context && (
							<Text size="sm" style={{ clear: "both", whiteSpace: "pre-wrap" }}>
								{detail.context}
							</Text>
						)}
					</Box>
				)}
				{detail && (
					<Text size="xs" style={{ flexShrink: 0 }}>
						{t("genUi.request.visible")}
					</Text>
				)}
				{error && (
					<Group gap="xs">
						<Text role="alert" c="red" size="xs">
							{t(
								verify
									? "questionResultUnknown"
									: error === "formFailed"
										? "genUi.formFailed"
										: `genUi.request.${error}`,
							)}
						</Text>
						{(verify ||
							error === "loadFailed" ||
							(error === "unavailable" && !props.outcomeOnly)) && (
							<Button type="button" size="compact-xs" variant="default" onClick={reload}>
								{t(verify ? "questionCheckResult" : "genUi.request.retry")}
							</Button>
						)}
					</Group>
				)}
			</Stack>
			{detail?.source && (
				<Box flex={1} mih={0} pos="relative" aria-busy={busy} inert={busy}>
					<InlineRender
						key={draftKey}
						stateKey={draftKey}
						narratorId={detail.narratorId}
						toolCallId={detail.toolCallId}
						title={detail.title}
						runtime="builtin"
						source={detail.source}
						live={false}
						height="100%"
						onRequestSubmit={(data) => submit(readRequestAnswer(data))}
					/>
					{busy && (
						<Center pos="absolute" inset={0}>
							<Loader size="sm" />
						</Center>
					)}
				</Box>
			)}
		</Stack>
	);
}
