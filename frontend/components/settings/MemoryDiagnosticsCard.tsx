import { api } from "@frontend/lib/api";
import { copyTextToClipboard } from "@frontend/lib/clipboard";
import { formatFullLocaleDateTime } from "@frontend/lib/format";
import { formatLocaleNumber } from "@frontend/lib/intl-format";
import { Button, Group, Paper, Stack, Table, Text } from "@mantine/core";
import type { MemoryAccount, MemoryParts, MemoryReport } from "@shared/memory-diagnostics";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";

const ROWS_SHOWN = 10;
const MIB = 1024 * 1024;

const mib = (bytes: number) => `${formatLocaleNumber(Math.round((bytes / MIB) * 10) / 10)} MiB`;

/** Row order of the breakdown, and what each part is called. */
const PARTS: readonly (readonly [part: keyof MemoryParts, label: string])[] = [
	["mainHeap", "memoryPartMainHeap"],
	["mainHeapFree", "memoryPartMainHeapFree"],
	["workerHeaps", "memoryPartWorkerHeaps"],
	["workerHeapsFree", "memoryPartWorkerHeapsFree"],
	["sqlitePages", "memoryPartSqlitePages"],
	["nativeOther", "memoryPartNativeOther"],
	["allocatorFree", "memoryPartAllocatorFree"],
	["jitCode", "memoryPartJitCode"],
	["structures", "memoryPartStructures"],
	["stacks", "memoryPartStacks"],
	["files", "memoryPartFiles"],
	["unattributed", "memoryPartUnattributed"],
];

function Rows({ head, rows }: { head: readonly string[]; rows: readonly (readonly string[])[] }) {
	const cells = (Cell: typeof Table.Th | typeof Table.Td, row: readonly string[]): ReactNode =>
		row.map((text, index) => (
			<Cell key={head[index]} ta={index ? "right" : undefined}>
				{text}
			</Cell>
		));
	return (
		<Table fz="xs" verticalSpacing={2}>
			<Table.Thead>
				<Table.Tr>{cells(Table.Th, head)}</Table.Tr>
			</Table.Thead>
			<Table.Tbody>
				{rows.map((row, index) => (
					<Table.Tr key={`${index} ${row[0]}`}>{cells(Table.Td, row)}</Table.Tr>
				))}
			</Table.Tbody>
		</Table>
	);
}

/**
 * Settings > Maintenance & diagnostics: measure where the server's memory is on request, and copy the report.
 * Nothing is read until a button is pressed: counting objects pauses the server briefly.
 */
export function MemoryDiagnosticsCard() {
	const { t } = useTranslation("settings");
	const [copied, setCopied] = useState(false);
	const [copyError, setCopyError] = useState<string | null>(null);
	const measure = useMutation({
		mutationFn: (gc: boolean) => api.collectMemoryReport({ gc }),
		onMutate: () => {
			setCopied(false);
			setCopyError(null);
		},
	});
	const report: MemoryReport | undefined = measure.data;

	const copy = async (value: MemoryReport) => {
		setCopyError(null);
		try {
			await copyTextToClipboard(JSON.stringify(value, null, 1));
			setCopied(true);
		} catch (error) {
			setCopyError(error instanceof Error ? error.message : String(error));
		}
	};

	const breakdown = (now: MemoryAccount, before: MemoryAccount | undefined) => [
		...PARTS.map(([part, label]) => [
			t(label),
			...(before ? [mib(before.parts[part])] : []),
			mib(now.parts[part]),
		]),
		[t("memoryTotal"), ...(before ? [mib(before.totalBytes)] : []), mib(now.totalBytes)],
	];
	const seconds = (ms: number) => t("memorySeconds", { value: formatLocaleNumber(ms / 1000) });
	const totals = report?.samples.map((sample) => sample.totalBytes) ?? [];
	const error = copyError ?? measure.error?.message;

	return (
		<Paper p="sm" withBorder radius="sm" data-memory-diagnostics>
			<Stack gap="xs" style={{ overflowWrap: "anywhere" }}>
				<div>
					<Text fw={500} size="sm">
						{t("memoryTitle")}
					</Text>
					<Text size="xs" c="dimmed">
						{t("memoryDescription")}
					</Text>
				</div>
				<Group gap="xs">
					<Button
						size="xs"
						loading={measure.isPending && !measure.variables}
						disabled={measure.isPending}
						onClick={() => measure.mutate(false)}
					>
						{t("memoryMeasure")}
					</Button>
					<Button
						size="xs"
						variant="light"
						loading={measure.isPending && measure.variables}
						disabled={measure.isPending}
						onClick={() => measure.mutate(true)}
					>
						{t("memoryMeasureGc")}
					</Button>
					{report && (
						<Button size="xs" variant="subtle" onClick={() => void copy(report)}>
							{t("memoryCopy")}
						</Button>
					)}
					{copied && (
						<Text size="xs" c="green">
							{t("memoryCopied")}
						</Text>
					)}
				</Group>
				{error && (
					<Text size="xs" c="red" role="alert">
						{t("memoryError", { error })}
					</Text>
				)}
				{report && (
					<>
						<Rows
							head={[
								t("memoryPart"),
								...(report.gc ? [t("memoryBeforeGc"), t("memoryAfterGc")] : [t("memorySize")]),
							]}
							rows={breakdown(report.account, report.gc?.before)}
						/>
						{report.source === "footprint" && (
							<Text size="xs" c="dimmed">
								{t("memoryFootprintOnly")}
							</Text>
						)}
						{totals.length > 1 && (
							<Text size="xs">
								{t("memoryTrend", {
									since: formatFullLocaleDateTime(new Date(report.samples[0].at)),
									low: mib(Math.min(...totals)),
									high: mib(Math.max(...totals)),
								})}
							</Text>
						)}

						<Rows
							head={[t("memoryHolder"), t("memoryLimit"), t("memorySize")]}
							rows={[
								...report.holders.items
									.slice(0, ROWS_SHOWN)
									.map((item) => [
										item.name,
										item.limitBytes === undefined ? "" : mib(item.limitBytes),
										mib(item.bytes),
									]),
								[t("memoryUnlisted"), "", mib(report.holders.unlistedBytes)],
							]}
						/>
						<Text size="xs" c="dimmed">
							{t(report.holders.stopped ? "memoryHoldersStopped" : "memoryHoldersNote")}
						</Text>

						{report.sessions.length > 0 && (
							<Rows
								head={[t("memorySession"), t("memorySize")]}
								rows={report.sessions
									.slice(0, ROWS_SHOWN)
									.map((session) => [session.narratorId, mib(session.bytes)])}
							/>
						)}

						<Rows
							head={[t("memoryWorker"), t("memoryAge"), t("memoryMessages"), t("memorySize")]}
							rows={report.workers.map((worker) => [
								worker.name,
								seconds(Math.round(worker.ageMs / 1000) * 1000),
								formatLocaleNumber(worker.messages),
								worker.heap ? mib(worker.heap.usedBytes) : t("memoryBusy"),
							])}
						/>
					</>
				)}
			</Stack>
		</Paper>
	);
}
