import { Button, Group, Text } from "@mantine/core";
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
	| { kind: "prompt" | "link"; text: string }
	| { kind: "form"; text: string; submit: () => void };

/** Host controls are siblings of the scrollable iframe, never part of its zoom. */
export function PreviewActionBar({
	action,
	formFailed,
	sendFailed,
	onSend,
	onDone,
}: {
	action: PreviewAction | null;
	formFailed: boolean;
	sendFailed: boolean;
	onSend: (text: string) => boolean;
	onDone: () => void;
}) {
	const { t } = useTranslation("narrator");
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
					: t(kind === "form" ? "genUi.formConfirm" : "genUi.promptConfirm", { text })}
			</Text>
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
						if (kind === "form") action.submit();
						else if (!onSend(text)) return; // A throttled chat click leaves the bar up.
						onDone();
					}}
				>
					{t("genUi.promptSend")}
				</Button>
			)}
			<Button data-preview-cancel size="compact-xs" variant="subtle" onClick={onDone}>
				{t("genUi.cancel")}
			</Button>
		</Group>
	);
}
