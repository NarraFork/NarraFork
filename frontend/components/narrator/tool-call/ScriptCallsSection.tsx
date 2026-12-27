import { Group, Stack, Text, UnstyledButton } from "@mantine/core";
import { SCRIPT_TOOL_NAME } from "@shared/nested-tool-call";
import { toolDisplayName } from "@shared/tool-display-name";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../../lib/api";
import { formatDurationText } from "../../../lib/format";
import { ToolCallInspector } from "./ToolCallInspector";
import {
	resolveToolRowStatusMark,
	TRACE_ROW_STATUS_SLOT_STYLE,
	TraceRowStatusGlyph,
} from "./trace-row-status";

const RUNNING = new Set(["initializing", "pending", "running"]);

/** The calls a script made; each opens in an inspector of its own. */
export function ScriptCallsSection({
	narratorId,
	toolCall,
}: {
	narratorId: string;
	toolCall: { id?: string; toolUseId?: string; toolName?: string; status?: string };
}) {
	const { t } = useTranslation("narrator");
	const [opened, setOpened] = useState<{ id: string; toolUseId: string } | null>(null);
	const { id, toolUseId = "" } = toolCall;
	const running = RUNNING.has(toolCall.status ?? "");
	const { data } = useQuery({
		queryKey: ["narrators", narratorId, "script-calls", toolUseId, id],
		queryFn: ({ signal }) => api.getScriptCalls(narratorId, toolUseId, id, signal),
		enabled: toolCall.toolName === SCRIPT_TOOL_NAME && !!toolUseId,
		refetchInterval: running ? 2000 : false,
	});
	if (!data?.calls.length) return null;
	return (
		<Stack gap={6}>
			<Text size="sm" fw={600}>
				{t("toolCallInspector.scriptCalls", { count: data.calls.length })}
			</Text>
			<Stack gap={2} mah={280} style={{ overflow: "auto" }}>
				{data.calls.map((call) => {
					const mark = resolveToolRowStatusMark(call.status);
					return (
						<UnstyledButton
							key={call.toolCallId}
							onClick={() => setOpened({ id: call.toolCallId, toolUseId: call.toolUseId })}
						>
							<Group gap="xs" wrap="nowrap">
								<span style={TRACE_ROW_STATUS_SLOT_STYLE}>
									{mark && <TraceRowStatusGlyph mark={mark} />}
								</span>
								<Text size="xs" fw={600} style={{ flexShrink: 0 }}>
									{toolDisplayName(call.toolName)}
								</Text>
								<Text size="xs" c="dimmed" ff="monospace" truncate style={{ flex: 1 }}>
									{call.errorMessage ?? call.inputPreview}
								</Text>
								{call.durationMs != null && (
									<Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
										{formatDurationText(call.durationMs)}
									</Text>
								)}
							</Group>
						</UnstyledButton>
					);
				})}
			</Stack>
			{data.truncated && (
				<Text size="xs" c="dimmed">
					{t("toolCallInspector.scriptCallsTruncated", { count: data.calls.length })}
				</Text>
			)}
			{opened && (
				<ToolCallInspector
					narratorId={narratorId}
					toolUseId={opened.toolUseId}
					toolCallId={opened.id}
					opened
					onClose={() => setOpened(null)}
				/>
			)}
		</Stack>
	);
}
