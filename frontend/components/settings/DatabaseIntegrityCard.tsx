import { api } from "@frontend/lib/api";
import { formatDurationText } from "@frontend/lib/format";
import { Button, Group, Loader, NativeSelect, Paper, Stack, Text } from "@mantine/core";
import type { DatabaseIntegrityMode, DatabaseIntegrityState } from "@shared/database-integrity";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";

const QUERY_KEY = ["storage", "database-integrity"] as const;

function isActive(state?: DatabaseIntegrityState) {
	return state?.status === "running" || state?.status === "cancelling";
}

/** The server owns the check. Opening the card only observes it; leaving never cancels it. */
export function DatabaseIntegrityCard() {
	const { t } = useTranslation("settings");
	const client = useQueryClient();
	const [mode, setMode] = useState<DatabaseIntegrityMode>("quick");
	const operation = useMutation({
		mutationFn: (input: { mode: DatabaseIntegrityMode } | { id: string }) =>
			"mode" in input
				? api.startDatabaseIntegrityCheck(input.mode)
				: api.cancelDatabaseIntegrityCheck(input.id),
		// Never enqueue an offline click for automatic execution on reconnect.
		networkMode: "always",
		retry: false,
		onMutate: () => client.cancelQueries({ queryKey: QUERY_KEY }),
		onSuccess: ({ state }) => client.setQueryData(QUERY_KEY, state),
		// An accepted start or cancellation may have lost its response. Re-read, never replay.
		onError: () => client.invalidateQueries({ queryKey: QUERY_KEY }),
	});
	const query = useQuery({
		queryKey: QUERY_KEY,
		queryFn: async ({ signal }) => (await api.getDatabaseIntegrityStatus(signal)).state,
		enabled: !operation.isPending,
		retry: false,
		// Don't replace a refused start with the previous job when the query is re-enabled.
		staleTime: 2_000,
		refetchOnMount: "always",
		refetchInterval: (query) => (isActive(query.state.data) ? 2_000 : false),
	});
	const state = query.data;
	const active = isActive(state);
	const failed = state?.status === "corrupt" || state?.status === "unavailable";
	// dataUpdatedAt advances with each poll, even when the server snapshot is unchanged.
	const end = state?.finishedAt ?? (active ? query.dataUpdatedAt : null);
	const elapsed = state?.startedAt != null && end != null ? end - state.startedAt : null;

	return (
		<Paper p="sm" withBorder radius="sm" data-database-integrity>
			<Stack gap="xs" style={{ overflowWrap: "anywhere" }}>
				<div>
					<Text fw={500} size="sm">
						{t("storageIntegrityTitle")}
					</Text>
					{state?.status !== "unsupported" && (
						<Text size="xs" c="dimmed">
							{t("storageIntegrityDescription")}
						</Text>
					)}
				</div>
				{query.isPending && <Loader size="xs" />}
				{state && !query.isError && (
					<Group gap="xs">
						{active && <Loader size={12} />}
						<Text
							size="sm"
							c={failed ? "red" : state.status === "ok" ? "green" : "dimmed"}
							aria-live="polite"
						>
							{state.mode && `${t(`storageIntegrityMode_${state.mode}`)} · `}
							{t(`storageIntegrityStatus_${state.status}`)}
						</Text>
						{elapsed != null && (
							<Text size="xs" c="dimmed">
								{t("storageIntegrityElapsed", {
									duration: formatDurationText(elapsed, { style: "precise" }),
								})}
							</Text>
						)}
					</Group>
				)}
				{state?.repair && (
					<Text size="sm" c="orange">
						{t(`storageIntegrityRepair_${state.repair}`)}
					</Text>
				)}
				{state?.details && (
					<Text size="xs" c="dimmed" mah={160} style={{ whiteSpace: "pre-wrap", overflow: "auto" }}>
						{state.details}
					</Text>
				)}
				{operation.error && (
					<Text size="xs" c="red" role="alert">
						{t("storageIntegrityActionError", { error: operation.error.message })}
					</Text>
				)}
				{query.error && (
					<Group gap="xs">
						<Text size="xs" c="red" role="alert">
							{t("storageIntegrityLoadError", { error: query.error.message })}
						</Text>
						<Button
							size="xs"
							variant="subtle"
							loading={query.isFetching}
							onClick={() => void query.refetch()}
						>
							{t("storageIntegrityRefresh")}
						</Button>
					</Group>
				)}
				{state && state.status !== "unsupported" && (
					<Group gap="xs">
						{active ? (
							<Button
								size="xs"
								variant="light"
								color="gray"
								loading={operation.isPending}
								disabled={!state.id || state.status === "cancelling"}
								onClick={() => state.id && operation.mutate({ id: state.id })}
							>
								{t("storageIntegrityCancel")}
							</Button>
						) : (
							<>
								<NativeSelect
									size="xs"
									aria-label={t("storageIntegrityMode")}
									value={mode}
									disabled={operation.isPending || query.isError}
									onChange={(event) => setMode(event.currentTarget.value as DatabaseIntegrityMode)}
									data={[
										{ value: "quick", label: t("storageIntegrityMode_quick") },
										{ value: "full", label: t("storageIntegrityMode_full") },
									]}
								/>
								<Button
									size="xs"
									loading={operation.isPending}
									disabled={query.isError}
									onClick={() => operation.mutate({ mode })}
								>
									{t("storageIntegrityStart")}
								</Button>
							</>
						)}
					</Group>
				)}
			</Stack>
		</Paper>
	);
}
