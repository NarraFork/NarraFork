import { type AuthSnapshot, getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { ActionIcon, Box, Button, Center, Group, Loader, Menu, Stack, Text } from "@mantine/core";
import type { GenUiRequestDetail } from "@shared/gen-ui-request";
import { GEN_UI_INLINE_HEIGHTS, readGenUiInlineSize } from "@shared/gen-ui-tool-policy";
import { IconDots, IconLayoutSidebarRight } from "@tabler/icons-react";
import { useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { CanvasRequestButton } from "../narrator/question/CanvasRequestButton";
import { InlineRender } from "./InlineRender";
import { previewDraftKey, type PreviewTarget } from "./preview-target";
import { usePreview } from "./PreviewHost";
import { PreviewWindowButton } from "./PreviewWindowButton";
import { readRequestAnswer, type RequestIdentity } from "./request-client";
import { type RequestCallbacks, useRequestState } from "./request-state";

export interface GenUiRequestCardProps extends RequestIdentity, RequestCallbacks {
	toolUseId?: string;
	height?: number;
	/** A WS update removed the inbox item before the POST returned. Hide its contents now. */
	pendingOnly?: boolean;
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
			<Center h={props.height ?? (props.standalone ? "100%" : GEN_UI_INLINE_HEIGHTS.md)}>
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
			key={JSON.stringify([narratorId, requestId, toolCallId, toolUseId])}
			{...props}
			auth={auth}
		/>
	);
}

function AuthorizedRequest({ auth, ...props }: GenUiRequestCardProps & { auth: AuthSnapshot }) {
	const { t } = useTranslation("narrator");
	const [owner] = useState(auth);
	const { detail, busy, answeredElsewhere, error, reload, submit } = useRequestState(
		props,
		owner === auth ? owner : null,
	);
	if (owner !== auth || props.pendingOnly) return null;
	const height =
		props.height ??
		(props.standalone ? "100%" : GEN_UI_INLINE_HEIGHTS[readGenUiInlineSize(detail?.size)]);
	if (!detail && !error)
		return (
			<Center h={height}>
				<Loader size="xs" />
			</Center>
		);
	if (detail && detail.status !== "open")
		return (
			<Text size="sm" p="xs" role="status">
				{t(
					answeredElsewhere ? "genUi.request.answeredElsewhere" : `genUi.request.${detail.status}`,
				)}
			</Text>
		);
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
	const draftKey =
		detail &&
		JSON.stringify([
			"request",
			previewDraftKey(detail),
			detail.requestId,
			detail.revision,
			detail.assignmentVersion,
		]);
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
							{!props.standalone && <RequestPreviewButtons detail={detail} />}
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
							{t(error === "formFailed" ? "genUi.formFailed" : `genUi.request.${error}`)}
						</Text>
						{(error === "unavailable" || error === "loadFailed") && (
							<Button size="compact-xs" variant="default" onClick={reload}>
								{t("genUi.request.retry")}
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
