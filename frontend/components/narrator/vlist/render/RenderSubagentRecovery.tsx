import { Badge, Group, Paper, Stack, Text } from "@mantine/core";
import { IconRefreshAlert } from "@tabler/icons-react";
import {
	ROW_GAP,
	rowHeight,
	type SubagentRecoveryData,
} from "../measure/measure-subagent-recovery";
import type { MeasuredElement } from "../prepared-block";

/** Historical recovery notices are records only, including unresolved offers. */
export function RenderSubagentRecovery({ measured }: { measured: MeasuredElement }) {
	const block = measured.blocks[0];
	if (block?.kind !== "fixed") return null;
	const data = block.data as unknown as SubagentRecoveryData;
	const resolved = data.kind === "resolved";
	return (
		<Paper
			p={resolved ? "xs" : "sm"}
			radius="sm"
			style={{ height: measured.height, boxSizing: "border-box" }}
		>
			<Stack gap="xs">
				<Group gap={6} wrap="nowrap">
					<IconRefreshAlert size={14} style={{ flexShrink: 0 }} />
					<Text size="xs" c="dimmed" truncate>
						{resolved ? (data.summary ?? data.title) : data.title}
					</Text>
				</Group>
				{!resolved && data.subagents.length > 0 && (
					<Stack gap={ROW_GAP}>
						{data.subagents.map((row) => (
							<Group key={row.id} gap={6} wrap="nowrap" h={rowHeight()}>
								<Text size="xs" truncate>
									{row.title}
								</Text>
								<Badge size="xs" variant="light" color="gray">
									{row.subagentType}
								</Badge>
							</Group>
						))}
					</Stack>
				)}
			</Stack>
		</Paper>
	);
}
