/**
 * ContentInspector.tsx — a generic "what the model actually saw" viewer.
 *
 * The tool-call inspector answers "what did this tool call do" with a structured dump.
 * A system injection needs the sibling question: "what text did the model actually
 * receive here". The bubble body shows a READER projection (boilerplate stripped,
 * structure projected); this shows the verbatim model-facing copy, so the reader can
 * audit what the agent was told without trusting the projection to be faithful.
 *
 * Deliberately NOT a reuse of ToolCallInspector: that one is bound to a toolUseId and
 * fetches a raw tool dump. This one takes plain text the caller already holds, except for a
 * host `context_update` row: that row holds only part names, so the inspector reads the text
 * the model got from the row's snapshot when it opens, and shows the held text until then.
 */

import { ActionIcon, Group, Loader, Modal, ScrollArea, Text, Tooltip } from "@mantine/core";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "../../../lib/api";
import { CopyButton } from "../../common/CopyButton";
import type { InspectContent } from "./content-inspect";

export interface ContentInspectorProps {
	opened: boolean;
	onClose: () => void;
	/** What produced the content (e.g. the localized source label). */
	title: string;
	/** The verbatim model-facing text (for a context update, the fallback while it loads). */
	content: string;
	/** A host `context_update` row: its full model text is read when the inspector opens. */
	contextUpdate?: InspectContent["contextUpdate"];
}

export function ContentInspector({
	opened,
	onClose,
	title,
	content,
	contextUpdate,
}: ContentInspectorProps) {
	const { t } = useTranslation("narrator");
	// A snapshot never changes once written, so one read per row is enough.
	const detail = useQuery({
		queryKey: ["context-update-detail", contextUpdate?.narratorId, contextUpdate?.messageId],
		queryFn: ({ signal }) =>
			api.getContextUpdateDetail(
				contextUpdate?.narratorId ?? "",
				contextUpdate?.messageId ?? "",
				signal,
			),
		enabled: opened && contextUpdate !== undefined,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const shown = detail.data?.text ?? content;
	return (
		<Modal
			opened={opened}
			onClose={onClose}
			title={t("contentInspector.title")}
			size="xl"
			overlayProps={{ backgroundOpacity: 0.55, blur: 2 }}
		>
			<Group justify="space-between" align="center" gap="xs" mb="sm">
				<Text fw={600} size="sm" truncate>
					{title}
				</Text>
				<CopyButton value={shown} timeout={1500}>
					{({ copied, copy }) => (
						<Tooltip
							label={copied ? t("contentInspector.copied") : t("contentInspector.copy")}
							withArrow
						>
							<ActionIcon
								size="sm"
								variant="subtle"
								color={copied ? "teal" : "gray"}
								onClick={copy}
								aria-label={t("contentInspector.copy")}
							>
								{copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
							</ActionIcon>
						</Tooltip>
					)}
				</CopyButton>
			</Group>
			{contextUpdate && detail.isPending && (
				<Group gap="xs" mb="xs">
					<Loader size="xs" />
					<Text size="xs" c="dimmed">
						{t("contentInspector.loading")}
					</Text>
				</Group>
			)}
			{contextUpdate && detail.isError && (
				<Text size="xs" c="red" mb="xs">
					{t("contentInspector.loadFailed")}
				</Text>
			)}
			{detail.data?.truncated && (
				<Text size="xs" c="dimmed" mb="xs">
					{t("contentInspector.truncated")}
				</Text>
			)}
			<ScrollArea.Autosize mah={480}>
				<Text
					component="pre"
					size="xs"
					style={{
						margin: 0,
						whiteSpace: "pre-wrap",
						overflowWrap: "anywhere",
						fontFamily: "monospace",
					}}
				>
					{shown}
				</Text>
			</ScrollArea.Autosize>
		</Modal>
	);
}
