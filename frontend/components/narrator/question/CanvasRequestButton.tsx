import { useOpenCanvas } from "@frontend/components/gen-ui/canvas-navigation";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { Button, Text } from "@mantine/core";
import type { CanvasRef } from "@shared/canvas";
import { useTranslation } from "react-i18next";
import { SessionQuestionAction } from "./SessionQuestionAction";

/** Opening the resource is navigation only, not a request submission. */
export function CanvasRequestButton({
	canvas,
	conversationId,
	requestId,
	assignmentVersion,
	label,
	onOpen,
	primary,
	inSession,
}: {
	canvas: CanvasRef;
	conversationId: string;
	requestId: string;
	assignmentVersion: number | undefined;
	label: string;
	onOpen?: () => void;
	primary?: boolean;
	inSession?: boolean;
}) {
	const { t } = useTranslation("nav");
	const openCanvas = useOpenCanvas();
	if (REMOTE_BUILD)
		return (
			<Text size="xs">
				{inSession && `${label} · `}
				{t("attention.remoteCanvas")}
			</Text>
		);
	const action = t("attention.handleCanvas");
	const open = () => {
		if (assignmentVersion == null) return;
		openCanvas(canvas, { conversationId, requestId, assignmentVersion });
		onOpen?.();
	};
	const props = { "data-handle-canvas": true, disabled: assignmentVersion == null, onClick: open };
	return inSession ? (
		<SessionQuestionAction {...props} label={label} action={action} primary={primary} />
	) : (
		<Button
			{...props}
			size="xs"
			aria-label={`${action} · ${label}`}
			variant={primary ? undefined : "default"}
		>
			{action}
		</Button>
	);
}
