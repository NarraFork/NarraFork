import { api, type SessionCleanupJob } from "@frontend/lib/api";
import { Alert, Button, Group, Loader, Paper, Progress, Stack, Text } from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export const SESSION_CLEANUP_QUERY_KEY = ["storage", "session-cleanup"] as const;

/** Progress or result of the server's session cleanup job. It keeps going without this page. */
export function SessionCleanupCard({ onSettled }: { onSettled: () => void }) {
	const { t } = useTranslation("settings");
	const client = useQueryClient();
	const [dismissedId, setDismissedId] = useState<number | null>(null);
	const { data } = useQuery({
		queryKey: SESSION_CLEANUP_QUERY_KEY,
		queryFn: ({ signal }) => api.getSessionCleanup(signal),
		// Also finds a cleanup started in another browser.
		refetchInterval: (query) => (query.state.data?.job?.status === "running" ? 1_000 : 5_000),
	});
	const stop = useMutation({
		mutationFn: () => api.cancelSessionCleanup(),
		// A poll already in flight must not put back the state from before the stop.
		onMutate: () => client.cancelQueries({ queryKey: SESSION_CLEANUP_QUERY_KEY }),
		onSuccess: (result) => client.setQueryData(SESSION_CLEANUP_QUERY_KEY, result),
	});
	const job = data?.job ?? null;

	// Refresh only for a job seen running here: a result from before this visit changed nothing now.
	const runningId = useRef<number | null>(null);
	useEffect(() => {
		if (!job) return;
		if (job.status === "running") {
			runningId.current = job.id;
		} else if (runningId.current === job.id) {
			runningId.current = null;
			void client.invalidateQueries({ queryKey: ["narrators"] });
			onSettled();
		}
	}, [job, client, onSettled]);

	if (!job || job.id === dismissedId) return null;
	const target = t(`storageDatabaseTarget_${job.target}`);

	if (job.status !== "running") {
		return (
			<Alert
				color={job.status === "error" ? "red" : job.status === "cancelled" ? "yellow" : "green"}
				title={t(`storageSessionCleanup_${job.status}`, { target })}
				withCloseButton
				closeButtonLabel={t("storageDatabaseClose")}
				onClose={() => setDismissedId(job.id)}
				data-session-cleanup={job.status}
			>
				<Stack gap={4}>
					<Text size="sm">{cleanupResult(job)}</Text>
					{job.error && <Text size="sm">{job.error}</Text>}
				</Stack>
			</Alert>
		);
	}

	return (
		<Paper p="sm" radius="sm" withBorder data-session-cleanup="running">
			<Stack gap="xs">
				<Group justify="space-between" wrap="nowrap">
					<Group gap="xs" wrap="nowrap" aria-live="polite">
						<Loader size={12} />
						<Text size="sm" fw={500}>
							{job.total === null
								? t("storageSessionCleanupPreparing", { target })
								: t("storageSessionCleanupProgress", {
										target,
										done: job.done,
										total: job.total,
									})}
						</Text>
					</Group>
					<Button
						size="compact-xs"
						variant="subtle"
						color="gray"
						loading={stop.isPending}
						disabled={job.cancelling}
						onClick={() => stop.mutate()}
					>
						{t(job.cancelling ? "storageSessionCleanupStopping" : "storageSessionCleanupStop")}
					</Button>
				</Group>
				<Progress value={job.total ? (job.done / job.total) * 100 : 0} size="sm" />
				<Text size="xs" c={stop.error ? "red" : "dimmed"}>
					{stop.error?.message ?? t("storageSessionCleanupLeaveHint")}
				</Text>
			</Stack>
		</Paper>
	);

	function cleanupResult(finished: SessionCleanupJob): string {
		const parts = [t("storageSessionCleanupRemoved", { count: finished.removed })];
		if (finished.kept > 0) {
			parts.push(t("storageDatabaseCleanupSkippedChanged", { count: finished.kept }));
		}
		if (finished.removed > 0) parts.push(t("storageSessionCleanupSpaceHint"));
		return parts.join(" ");
	}
}
