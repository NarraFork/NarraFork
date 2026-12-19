import { useMobileDrawerHistory } from "@frontend/hooks/useMobileDrawerHistory";
import { ActionIcon, Box, Button, Group, Stack, Text } from "@mantine/core";
import {
	IconArrowsMaximize,
	IconArrowsMinimize,
	IconMinus,
	IconPlus,
	IconX,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FilePreview } from "./FilePreview";
import { GenUiRequestCard } from "./GenUiRequestCard";
import { InlineRender } from "./InlineRender";
import { PreviewZoom } from "./PreviewViewport";
import { PreviewWindowButton } from "./PreviewWindowButton";
import { type PreviewTarget, previewDraftKey } from "./preview-target";

const LEVELS = [25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300];
const ORIGINAL = LEVELS.indexOf(100);

/** Shared by the chat split and a separately authenticated browser window. */
export function PreviewSurface({
	target,
	standalone = false,
	overlay = false,
	onClose,
	onToggleSize,
}: {
	target: PreviewTarget;
	standalone?: boolean;
	overlay?: boolean;
	onClose: () => void;
	onToggleSize?: () => void;
}) {
	const { t } = useTranslation("narrator");
	const [level, setLevel] = useState(ORIGINAL);
	const container = useRef<HTMLDivElement>(null);
	useMobileDrawerHistory(overlay && !standalone, onClose);
	useEffect(() => {
		const previous = document.activeElement;
		const view = container.current;
		view?.focus({ preventScroll: true });
		return () => {
			if (
				previous instanceof HTMLElement &&
				previous.isConnected &&
				(!document.activeElement ||
					document.activeElement === document.body ||
					view?.contains(document.activeElement))
			)
				previous.focus({ preventScroll: true });
		};
	}, []);
	const title = target.title || t("genUi.title");
	const props = {
		narratorId: target.narratorId,
		formToolUseId: target.formToolUseId,
		stateKey: previewDraftKey(target),
		onSubmitted: onClose,
	};
	const sizeLabel = t(overlay ? "genUi.restore" : "genUi.maximize");
	return (
		<Stack
			ref={container}
			data-preview-surface
			role={overlay ? "dialog" : "region"}
			aria-label={title}
			tabIndex={-1}
			gap={0}
			h="100%"
			bg="var(--mantine-color-body)"
			style={{ minHeight: 0, overflow: "hidden", outline: "none" }}
			onKeyDown={(event) => {
				event.stopPropagation();
				if (event.key === "Escape" && !event.nativeEvent.isComposing && !standalone) {
					event.preventDefault();
					onClose();
				}
			}}
		>
			<Group
				gap={4}
				p={6}
				wrap="nowrap"
				justify="flex-end"
				style={{ flexShrink: 0, borderBottom: "1px solid var(--mantine-color-default-border)" }}
			>
				{target.kind !== "request" && (
					<Text size="sm" fw={600} px={4} truncate title={title} style={{ flex: 1, minWidth: 0 }}>
						{title}
					</Text>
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
				{onToggleSize && (
					<ActionIcon
						data-preview-size
						aria-label={sizeLabel}
						title={sizeLabel}
						variant="subtle"
						onClick={onToggleSize}
					>
						{overlay ? <IconArrowsMinimize size={16} /> : <IconArrowsMaximize size={16} />}
					</ActionIcon>
				)}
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
					<Box p="xs" style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
						<FilePreview {...props} file={target.file} />
					</Box>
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
