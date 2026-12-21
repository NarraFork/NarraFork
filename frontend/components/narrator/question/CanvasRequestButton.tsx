import { useOpenCanvas } from "@frontend/components/gen-ui/canvas-navigation";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { Button, Text } from "@mantine/core";
import type { CanvasRef } from "@shared/canvas";
import { useTranslation } from "react-i18next";

/** Opening the resource is navigation only, not a request submission. */
export function CanvasRequestButton({
	canvas,
	conversationId,
	requestId,
	assignmentVersion,
	label,
	onOpen,
	primary,
}: {
	canvas: CanvasRef;
	conversationId: string;
	requestId: string;
	assignmentVersion: number | undefined;
	label: string;
	onOpen?: () => void;
	primary?: boolean;
}) {
	const { t } = useTranslation("nav");
	const openCanvas = useOpenCanvas();
	if (REMOTE_BUILD) return <Text size="xs">{t("attention.remoteCanvas")}</Text>;
	return (
		<Button
			data-handle-canvas
			size="xs"
			aria-label={`${t("attention.handleCanvas")} · ${label}`}
			variant={primary ? undefined : "default"}
			disabled={assignmentVersion == null}
			onClick={() => {
				if (assignmentVersion == null) return;
				openCanvas(canvas, { conversationId, requestId, assignmentVersion });
				onOpen?.();
			}}
		>
			{t("attention.handleCanvas")}
		</Button>
	);
}
