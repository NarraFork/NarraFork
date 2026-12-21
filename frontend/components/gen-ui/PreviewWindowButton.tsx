import {
	normalizePanelWindowDescriptor,
	openPanelInWindow,
} from "@frontend/components/window/panel-window";
import { ActionIcon } from "@mantine/core";
import { IconExternalLink } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import type { PreviewTarget } from "./preview-target";

export function PreviewWindowButton({ target }: { target: PreviewTarget }) {
	const { t } = useTranslation("narrator");
	if (target.kind === "inline" && target.live) return null;
	const { narratorId, toolUseId, toolCallId } = target;
	const descriptor = normalizePanelWindowDescriptor({
		panelType: "ui-preview",
		narratorId,
		toolUseId,
		toolCallId,
	});
	if (!descriptor) return null;
	return (
		<ActionIcon
			data-preview-window
			variant="subtle"
			size="sm"
			title={t("genUi.newWindow")}
			aria-label={t("genUi.newWindow")}
			onClick={() => openPanelInWindow(descriptor)}
		>
			<IconExternalLink size={16} />
		</ActionIcon>
	);
}
