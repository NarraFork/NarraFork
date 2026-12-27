import { api } from "@frontend/lib/api";
import { copyTextToClipboard } from "@frontend/lib/clipboard";
import { saveBlobAsFile } from "@frontend/lib/file-download";
import { formatFullLocaleDateTime } from "@frontend/lib/format";
import { formatLocaleNumber } from "@frontend/lib/intl-format";
import {
	Button,
	Group,
	Loader,
	NumberInput,
	Paper,
	Stack,
	Switch,
	Table,
	Text,
} from "@mantine/core";
import {
	MAIN_THREAD_STALL_THRESHOLD_DEFAULT_MS,
	MAIN_THREAD_STALL_THRESHOLD_MAX_MS,
	MAIN_THREAD_STALL_THRESHOLD_MIN_MS,
	type MainThreadDiagnostics,
	type MainThreadStall,
} from "@shared/main-thread-diagnostics";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

const QUERY_KEY = ["diagnostics", "main-thread"] as const;
const STALLS_SHOWN = 10;
const ROWS_SHOWN = 10;

const ms = (value: number) => `${formatLocaleNumber(Math.round(value))} ms`;

/** "What blocked it" in one line: the measured callback, else the sampled frame. */
function useStallCause() {
	const { t } = useTranslation("settings");
	return (stall: MainThreadStall): string => {
		const segment = stall.segments[0];
		const frame = stall.sampled?.topStacks[0]?.frames[0];
		const statement = stall.statements[0];
		const parts = [
			segment && `${segment.label}${segment.narratorId ? ` · ${segment.narratorId}` : ""}`,
			frame,
			statement &&
				`SQL ${ms(statement.overlapMs)} ×${statement.count}: ${statement.sql.slice(0, 80)}`,
		].filter(Boolean);
		return parts.length ? parts.join(" — ") : t("mainThreadNoCause");
	};
}

/**
 * Settings > Maintenance & diagnostics: switch the main-thread profiler on, see which code, request or session
 * blocked the main thread, and copy or download the evidence. Off by default.
 */
export function MainThreadProfilerCard() {
	const { t } = useTranslation("settings");
	const queryClient = useQueryClient();
	const cause = useStallCause();
	const [copied, setCopied] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const query = useQuery({
		queryKey: QUERY_KEY,
		queryFn: ({ signal }) => api.getMainThreadDiagnostics(signal),
		retry: false,
		refetchOnMount: "always",
		refetchInterval: (q) => (q.state.data?.enabled ? 15_000 : false),
	});
	const data: MainThreadDiagnostics | undefined = query.data;
	const [threshold, setThreshold] = useState<number | string>(
		MAIN_THREAD_STALL_THRESHOLD_DEFAULT_MS,
	);
	useEffect(() => {
		if (data) setThreshold(data.stallThresholdMs);
	}, [data?.stallThresholdMs]);

	const save = useMutation({
		mutationFn: (value: { enabled?: boolean; stallThresholdMs?: number }) =>
			api.updateSettings({ diagnostics: { mainThreadProfiler: value } }),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
		onError: (error) => setActionError(error.message),
	});
	const reset = useMutation({
		mutationFn: () => api.resetMainThreadDiagnostics(),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
		onError: (error) => setActionError(error.message),
	});

	// Copies what the card shows with no request first: a clipboard write after a round trip
	// loses the click that allows it (Safari). Refresh reads the server again.
	const copy = async (report: MainThreadDiagnostics) => {
		setCopied(false);
		setActionError(null);
		try {
			await copyTextToClipboard(JSON.stringify(report, null, 2));
			setCopied(true);
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		}
	};
	const download = async (id: string) => {
		setActionError(null);
		try {
			const { blob, fileName } = await api.downloadMainThreadStallProfile(id);
			saveBlobAsFile(blob, fileName);
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		}
	};
	const saveThreshold = () => {
		const value = Number(threshold);
		if (!Number.isInteger(value) || value === data?.stallThresholdMs) return;
		save.mutate({ stallThresholdMs: value });
	};

	const status = data?.status;
	const composition = data?.composition;

	return (
		<Paper p="sm" withBorder radius="sm" data-main-thread-profiler>
			<Stack gap="xs" style={{ overflowWrap: "anywhere" }}>
				<div>
					<Text fw={500} size="sm">
						{t("mainThreadTitle")}
					</Text>
					<Text size="xs" c="dimmed">
						{t("mainThreadDescription")}
					</Text>
				</div>
				{query.isPending && <Loader size="xs" />}
				{query.error && (
					<Text size="xs" c="red" role="alert">
						{t("mainThreadLoadError", { error: query.error.message })}
					</Text>
				)}
				{data && (
					<Group gap="md" align="flex-end">
						<Switch
							label={t("mainThreadEnabled")}
							checked={data.enabled}
							disabled={save.isPending}
							onChange={(event) => save.mutate({ enabled: event.currentTarget.checked })}
						/>
						<NumberInput
							size="xs"
							w={180}
							label={t("mainThreadThreshold")}
							suffix=" ms"
							min={MAIN_THREAD_STALL_THRESHOLD_MIN_MS}
							max={MAIN_THREAD_STALL_THRESHOLD_MAX_MS}
							step={50}
							allowDecimal={false}
							value={threshold}
							onChange={setThreshold}
							onBlur={saveThreshold}
						/>
					</Group>
				)}
				{status?.state === "running" && (
					<Text size="sm">
						{t("mainThreadRunning", { time: formatFullLocaleDateTime(new Date(status.since)) })}
					</Text>
				)}
				{status?.state === "unavailable" && (
					<Text size="sm" c="orange">
						{t("mainThreadUnavailable", { reason: status.reason })}
					</Text>
				)}
				{data?.enabled && !data.sqlTiming && (
					<Text size="xs" c="dimmed">
						{t("mainThreadSqlAfterRestart")}
					</Text>
				)}

				{data?.enabled && (
					<>
						<Text size="sm" fw={500}>
							{data.stalls.length
								? t("mainThreadStalls", { count: data.stalls.length })
								: t("mainThreadNoStalls", { threshold: data.stallThresholdMs })}
						</Text>
						{data.stalls.slice(0, STALLS_SHOWN).map((stall) => (
							<Group key={stall.id} gap="xs" wrap="nowrap" align="flex-start">
								<Text size="xs" style={{ whiteSpace: "nowrap" }}>
									{formatFullLocaleDateTime(new Date(stall.at))} · {ms(stall.durationMs)}
								</Text>
								<Text size="xs" c="dimmed" style={{ flex: 1 }}>
									{cause(stall)}
								</Text>
								{stall.hasProfile && (
									<Button
										size="compact-xs"
										variant="subtle"
										onClick={() => void download(stall.id)}
									>
										{t("mainThreadDownload")}
									</Button>
								)}
							</Group>
						))}
					</>
				)}

				{data?.enabled && composition && composition.sampledMs > 0 && (
					<>
						<Text size="sm" fw={500}>
							{t("mainThreadBusy", {
								busy: ms(composition.sampledMs),
								since: formatFullLocaleDateTime(new Date(composition.since)),
							})}
						</Text>
						<Table fz="xs" verticalSpacing={2}>
							<Table.Thead>
								<Table.Tr>
									<Table.Th>{t("mainThreadFunction")}</Table.Th>
									<Table.Th ta="right">{t("mainThreadSelf")}</Table.Th>
								</Table.Tr>
							</Table.Thead>
							<Table.Tbody>
								{composition.functions.slice(0, ROWS_SHOWN).map((row) => (
									<Table.Tr key={row.name}>
										<Table.Td>{row.name}</Table.Td>
										<Table.Td ta="right">{ms(row.ms)}</Table.Td>
									</Table.Tr>
								))}
							</Table.Tbody>
						</Table>
					</>
				)}

				{data?.enabled && composition && composition.entries.length > 0 && (
					<Table fz="xs" verticalSpacing={2}>
						<Table.Thead>
							<Table.Tr>
								<Table.Th>{t("mainThreadEntry")}</Table.Th>
								<Table.Th ta="right">{t("mainThreadCount")}</Table.Th>
								<Table.Th ta="right">{t("mainThreadSync")}</Table.Th>
								<Table.Th ta="right">{t("mainThreadMax")}</Table.Th>
								<Table.Th ta="right">{t("mainThreadSql")}</Table.Th>
							</Table.Tr>
						</Table.Thead>
						<Table.Tbody>
							{composition.entries.slice(0, ROWS_SHOWN).map((row) => (
								<Table.Tr key={`${row.kind} ${row.label}`}>
									<Table.Td>{row.label}</Table.Td>
									<Table.Td ta="right">{formatLocaleNumber(row.count)}</Table.Td>
									<Table.Td ta="right">{ms(row.syncMs)}</Table.Td>
									<Table.Td ta="right">{ms(row.maxSyncMs)}</Table.Td>
									<Table.Td ta="right">{ms(row.sqlMs)}</Table.Td>
								</Table.Tr>
							))}
							{composition.narrators.slice(0, 5).map((row) => (
								<Table.Tr key={row.narratorId}>
									<Table.Td>{t("mainThreadNarrator", { id: row.narratorId })}</Table.Td>
									<Table.Td ta="right">{formatLocaleNumber(row.count)}</Table.Td>
									<Table.Td ta="right">{ms(row.syncMs)}</Table.Td>
									<Table.Td />
									<Table.Td ta="right">{ms(row.sqlMs)}</Table.Td>
								</Table.Tr>
							))}
						</Table.Tbody>
					</Table>
				)}

				<Group gap="xs">
					<Button
						size="xs"
						disabled={!data || query.isFetching}
						onClick={() => data && void copy(data)}
					>
						{t("mainThreadCopy")}
					</Button>
					<Button
						size="xs"
						variant="subtle"
						loading={query.isFetching}
						onClick={() => {
							setCopied(false);
							void query.refetch();
						}}
					>
						{t("mainThreadRefresh")}
					</Button>
					{data?.enabled && (
						<Button
							size="xs"
							variant="subtle"
							loading={reset.isPending}
							onClick={() => reset.mutate()}
						>
							{t("mainThreadReset")}
						</Button>
					)}
					{copied && (
						<Text size="xs" c="green">
							{t("mainThreadCopied")}
						</Text>
					)}
					{actionError && (
						<Text size="xs" c="red" role="alert">
							{t("mainThreadActionError", { error: actionError })}
						</Text>
					)}
				</Group>
			</Stack>
		</Paper>
	);
}
