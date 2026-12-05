import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { Badge, Button, Code, Divider, Group, Stack, Text } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../../lib/api";
import { narratorWSManager } from "../../../lib/narrator-ws-manager";

/** Separate from background processes: a message receipt is not process completion. */
export function MessageTasksSection({ narratorId }: { narratorId: string }) {
	const { t } = useTranslation("narrator");
	const [cursor, setCursor] = useState<string | null>(null);
	const client = useQueryClient();
	const page = useQuery({
		queryKey: ["agent-message-tasks", narratorId, cursor],
		queryFn: ({ signal }) => api.listAgentMessageTasks(narratorId, cursor, signal),
		enabled: !REMOTE_BUILD,
		refetchOnMount: "always",
		gcTime: 30_000,
	});
	useEffect(() => {
		if (REMOTE_BUILD) return;
		const queryKey = ["agent-message-tasks", narratorId];
		let timer: ReturnType<typeof setTimeout> | undefined;
		let disposed = false;
		// The enclosing background panel already holds a scoped list subscription.
		// Coalesce mailbox bursts, invalidate all pages, and only refetch visible ones.
		const changed = () => {
			if (timer !== undefined) return;
			timer = setTimeout(async () => {
				timer = undefined;
				await client.cancelQueries({ queryKey });
				if (!disposed) void client.invalidateQueries({ queryKey });
			}, 100);
		};
		const handle = narratorWSManager.addListener(
			{ narratorIds: [narratorId], types: ["agent_inbox_changed"] },
			changed,
		);
		const offConnection = narratorWSManager.onConnectionChange((connected) => {
			if (connected) changed();
		});
		const offRecovery = narratorWSManager.onControlPlaneRecovery(changed);
		return () => {
			disposed = true;
			clearTimeout(timer);
			narratorWSManager.removeListener(handle);
			offConnection();
			offRecovery();
		};
	}, [client, narratorId]);
	const data = page.data;
	if (!page.isError && !cursor && !data?.tasks.length) return null;
	return (
		<Stack gap="xs" data-message-tasks style={{ overflowWrap: "anywhere" }}>
			<Divider label={t("messageTasks.title")} labelPosition="left" />
			{page.isError ? (
				<Text size="sm" c="red">
					{t("messageTasks.error")}
				</Text>
			) : (
				data?.tasks.map((task) => (
					<Stack key={task.sourceMessageId} gap={2}>
						<Group gap="xs">
							<Text size="xs" fw={600}>
								{t(task.direction === "received" ? "messageTasks.from" : "messageTasks.to", {
									peer: task.peerId,
								})}
							</Text>
							<Badge size="xs" color={task.receiptMessageId ? "green" : "yellow"}>
								{t(task.receiptMessageId ? "messageTasks.resolved" : "messageTasks.open")}
							</Badge>
						</Group>
						<Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
							{task.text}
						</Text>
						<Text size="xs" c="dimmed">
							{task.direction === "received" && !task.receiptMessageId ? (
								<Code>{`Send({resolve: ${JSON.stringify(task.sourceMessageId)}, message: "…"})`}</Code>
							) : (
								<>
									{t("messageTasks.sourceId")}: <Code>{task.sourceMessageId}</Code>
								</>
							)}
						</Text>
					</Stack>
				))
			)}
			<Group gap="xs">
				{cursor && (
					<Button size="compact-xs" variant="subtle" onClick={() => setCursor(null)}>
						{t("messageTasks.latest")}
					</Button>
				)}
				{!page.isError && data?.nextCursor && (
					<Button size="compact-xs" variant="subtle" onClick={() => setCursor(data.nextCursor)}>
						{t("messageTasks.older")}
					</Button>
				)}
			</Group>
		</Stack>
	);
}
