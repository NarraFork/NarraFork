import { ToolPanelHeader } from "@frontend/components/narrator/panels/ToolPanelHeader";
import { useMobileDrawerHistory } from "@frontend/hooks/useMobileDrawerHistory";
import { ActionIcon, Button, Drawer, Group, Stack, Text } from "@mantine/core";
import { IconMinus, IconPlus, IconX } from "@tabler/icons-react";
import { type PointerEventHandler, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FilePreview } from "./FilePreview";
import { GenUiRequestCard } from "./GenUiRequestCard";
import { InlineRender } from "./InlineRender";
import { previewDraftKey, type PreviewTarget } from "./preview-target";
import { PreviewZoom } from "./PreviewViewport";
import { PreviewWindowButton } from "./PreviewWindowButton";

const LEVELS = [25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300];
const ORIGINAL = LEVELS.indexOf(100);

/** Only for hosts without a dock, using the same drawer as other mobile tools. */
export function PreviewDrawer({ target, onClose }: { target: PreviewTarget; onClose: () => void }) {
	useMobileDrawerHistory(true, onClose);
	return (
		<Drawer
			opened
			position="right"
			size="100%"
			onClose={onClose}
			withCloseButton={false}
			aria-label={target.title}
			padding={0}
			styles={{ body: { height: "100%", minHeight: 0 } }}
		>
			<PreviewSurface target={target} onClose={onClose} />
		</Drawer>
	);
}

/** The panel owns the layout. Only the preview's content and actions live here. */
export function PreviewSurface({
	target,
	standalone = false,
	onClose,
	onHeaderPointerDown,
}: {
	target: PreviewTarget;
	standalone?: boolean;
	onClose: () => void;
	onHeaderPointerDown?: PointerEventHandler;
}) {
	const { t } = useTranslation("narrator");
	const [level, setLevel] = useState(ORIGINAL);
	const reload = useRef<() => void>(null);
	const [limited, setLimited] = useState(false);
	const label = target.title || t("genUi.title");
	const title = limited ? t("genUi.offlineTitle", { title: label }) : label;
	const props = {
		narratorId: target.narratorId,
		formToolUseId: target.formToolUseId,
		stateKey: previewDraftKey(target),
		onSubmitted: onClose,
	};
	const actions = (
		<>
			{target.kind === "file" && (
				<Button
					data-preview-refresh
					size="compact-xs"
					variant="subtle"
					onClick={() => reload.current?.()}
				>
					{t("genUi.reload")}
				</Button>
			)}
			<ActionIcon
				data-zoom-out
				aria-label={t("genUi.zoomOut")}
				title={t("genUi.zoomOut")}
				variant="subtle"
				disabled={level === 0}
				onClick={() => setLevel(level - 1)}
			>
				<IconMinus size={16} />
			</ActionIcon>
			<Button
				data-zoom-reset
				variant="subtle"
				size="compact-xs"
				miw={52}
				aria-label={t("genUi.zoomReset")}
				title={t("genUi.zoomReset")}
				onClick={() => setLevel(ORIGINAL)}
			>
				{LEVELS[level]}%
			</Button>
			<ActionIcon
				data-zoom-in
				aria-label={t("genUi.zoomIn")}
				title={t("genUi.zoomIn")}
				variant="subtle"
				disabled={level === LEVELS.length - 1}
				onClick={() => setLevel(level + 1)}
			>
				<IconPlus size={16} />
			</ActionIcon>
		</>
	);
	return (
		<Stack
			data-preview-surface
			role="region"
			aria-label={title}
			gap={0}
			h="100%"
			style={{ minHeight: 0, overflow: "hidden" }}
		>
			{onHeaderPointerDown ? (
				<ToolPanelHeader
					title={title}
					actions={actions}
					onPointerDown={onHeaderPointerDown}
					onClose={onClose}
				/>
			) : (
				<Group
					gap={4}
					px={6}
					mih={38}
					wrap="nowrap"
					justify="flex-end"
					style={{ flexShrink: 0, borderBottom: "1px solid var(--mantine-color-default-border)" }}
				>
					<Text size="sm" fw={600} truncate title={title} style={{ flex: 1, minWidth: 0 }}>
						{title}
					</Text>
					{actions}
					{!standalone && <PreviewWindowButton target={target} />}
					<ActionIcon
						data-preview-close
						aria-label={t("genUi.closePreview")}
						title={t("genUi.closePreview")}
						variant="subtle"
						color="gray"
						onClick={onClose}
					>
						<IconX size={16} />
					</ActionIcon>
				</Group>
			)}
			<PreviewZoom.Provider value={LEVELS[level]}>
				{target.kind === "request" ? (
					<GenUiRequestCard
						narratorId={target.narratorId}
						requestId={target.requestId}
						toolUseId={target.toolUseId}
						toolCallId={target.toolCallId}
						standalone
						onDecided={standalone ? undefined : onClose}
					/>
				) : target.kind === "file" ? (
					<FilePreview {...props} reloadRef={reload} onLimited={setLimited} file={target.file} />
				) : (
					<InlineRender
						{...props}
						toolCallId={target.toolCallId || undefined}
						source={target.source}
						live={target.live}
						title={title}
						runtime={target.runtime}
						height="100%"
					/>
				)}
			</PreviewZoom.Provider>
		</Stack>
	);
}
