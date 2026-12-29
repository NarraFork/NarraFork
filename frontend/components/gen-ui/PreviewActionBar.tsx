import { Button, Checkbox, Group, Text } from "@mantine/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";

export function httpUrl(value: string): string | null {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}
export type PreviewAction =
	| { kind: "link"; text: string }
	/** `remember`: offer to let canvases act without this question from now on. */
	| { kind: "prompt"; text: string; remember?: boolean }
	| { kind: "command"; text: string; remember: boolean; run: () => void }
	| { kind: "form"; text: string; submit: () => void };

/** Host controls are siblings of the scrollable iframe, never part of its zoom. */
export function PreviewActionBar({
	action,
	formFailed,
	sendFailed,
	onSend,
	onRemember,
	onDone,
}: {
	action: PreviewAction | null;
	formFailed: boolean;
	sendFailed: boolean;
	onSend: (text: string) => boolean;
	onRemember?: () => void;
	onDone: () => void;
}) {
	const { t } = useTranslation("narrator");
	const [remember, setRemember] = useState(false);
	if (!action)
		return formFailed || sendFailed ? (
			<Text
				role="alert"
				size="xs"
				c="red"
				px="xs"
				style={{ flexShrink: 0, overflow: "auto", maxHeight: "40%" }}
			>
				{t(formFailed ? "genUi.formFailed" : "genUi.sendFailed")}
			</Text>
		) : null;
	const { kind, text } = action;
	return (
		<Group
			gap="xs"
			wrap="nowrap"
			px="xs"
			mih={34}
			mah="100%"
			style={{
				flexShrink: 0,
				overflow: "auto",
				borderTop: "1px solid var(--mantine-color-default-border)",
			}}
		>
			<Text
				size="xs"
				title={text}
				style={{
					flex: 1,
					minWidth: 0,
					maxHeight: 96,
					overflow: "auto",
					whiteSpace: "pre-wrap",
					overflowWrap: "anywhere",
				}}
			>
				{kind === "link"
					? t("genUi.linkConfirm", { url: text })
					: kind === "command"
						? text
						: t(kind === "form" ? "genUi.formConfirm" : "genUi.promptConfirm", { text })}
			</Text>
			{(kind === "command" || kind === "prompt") && action.remember && (
				<Checkbox
					data-preview-remember
					size="xs"
					label={t("genUi.actDirectly")}
					checked={remember}
					onChange={(event) => setRemember(event.currentTarget.checked)}
				/>
			)}
			{kind === "link" ? (
				<Button
					size="compact-xs"
					component="a"
					href={text}
					target="_blank"
					rel="noopener noreferrer"
					onClick={onDone}
				>
					{t("genUi.linkOpen")}
				</Button>
			) : (
				<Button
					data-preview-confirm
					size="compact-xs"
					onClick={() => {
						if (remember && (kind === "command" || kind === "prompt")) onRemember?.();
						if (kind === "form") action.submit();
						else if (kind === "command") action.run();
						else if (!onSend(text)) return; // A throttled chat click leaves the bar up.
						onDone();
					}}
				>
					{t(kind === "command" ? "genUi.commandRun" : "genUi.promptSend")}
				</Button>
			)}
			<Button data-preview-cancel size="compact-xs" variant="default" onClick={onDone}>
				{t("genUi.cancel")}
			</Button>
		</Group>
	);
}
