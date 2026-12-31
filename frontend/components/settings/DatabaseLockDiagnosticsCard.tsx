import { api } from "@frontend/lib/api";
import { copyTextToClipboard } from "@frontend/lib/clipboard";
import { formatFullLocaleDateTime } from "@frontend/lib/format";
import { Button, Group, Loader, Paper, Stack, Text } from "@mantine/core";
import {
	type DatabaseLockDiagnostics,
	type DatabaseLockErrorStat,
	type DatabaseLockVerdict,
	UNKNOWN_LOCK_SITE,
} from "@shared/database-lock-diagnostics";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";

const QUERY_KEY = ["storage", "database-lock-diagnostics"] as const;

/** Who held the lock, in one line; null when the probe did not see it held. */
function useHolderText() {
	const { t } = useTranslation("settings");
	return (verdict: DatabaseLockVerdict | undefined): string | null => {
		if (!verdict) return null;
		const seconds = Math.round(verdict.heldMs / 100) / 10;
		if (verdict.holder === "in_process_writer")
			return t("storageLockHolderInProcess", {
				writers: verdict.inProcessWriters.join(", "),
				seconds,
			});
		if (verdict.processes?.length)
			return t("storageLockHolderPrograms", {
				programs: verdict.processes.map((p) => `${p.command} (pid ${p.pid})`).join(", "),
				seconds,
			});
		return t("storageLockHolderOutside", { seconds });
	};
}

/** Lines shown for lock errors nothing retried; the copied report has them all. */
const MAX_UNRETRIED_LINES = 5;

/** Lock errors that failed their operation at once: how many, and the latest ones by name. */
function UnretriedLockErrors({ errors }: { errors: readonly DatabaseLockErrorStat[] }) {
	const { t } = useTranslation("settings");
	const newest = [...errors].sort((a, b) => b.lastAt - a.lastAt);
	const time = (at: number) => formatFullLocaleDateTime(new Date(at));
	return (
		<div data-database-lock-unretried>
			<Text size="sm" aria-live="polite">
				{t("storageLockUnretried", {
					count: errors.reduce((sum, error) => sum + error.count, 0),
					time: time(newest[0].lastAt),
				})}
			</Text>
			{newest.slice(0, MAX_UNRETRIED_LINES).map((error) => (
				<Text key={`${error.source}|${error.site}|${error.code}`} size="xs" c="dimmed">
					{t("storageLockUnretriedLine", {
						operation:
							error.site === UNKNOWN_LOCK_SITE
								? t(`storageLockSource.${error.source}`)
								: error.site,
						count: error.count,
						time: time(error.lastAt),
					})}
				</Text>
			))}
		</div>
	);
}

/**
 * When sessions end with "the database is busy", what the server knows about who held the
 * write lock, and a button that copies it for a bug report. Nothing is read until opened.
 */
export function DatabaseLockDiagnosticsCard() {
	const { t } = useTranslation("settings");
	const holderText = useHolderText();
	const [copied, setCopied] = useState(false);
	const [copyError, setCopyError] = useState<string | null>(null);
	const query = useQuery({
		queryKey: QUERY_KEY,
		queryFn: ({ signal }) => api.getDatabaseLockDiagnostics(signal),
		retry: false,
		refetchOnMount: "always",
	});
	const data: DatabaseLockDiagnostics | undefined = query.data;
	const latest = data?.recentGiveUps[0];
	const latestHolder = holderText(latest?.lockHolder);
	const unretried = data?.lockErrorsOutsideRetry ?? [];
	const others = data?.otherProcesses?.status === "found" ? data.otherProcesses.processes : [];

	// Copies what the card shows, with no request first: a clipboard write after a network
	// round trip has lost the click that allows it (Safari). Refresh reads the server again.
	const copy = async (report: DatabaseLockDiagnostics) => {
		setCopied(false);
		setCopyError(null);
		try {
			await copyTextToClipboard(JSON.stringify(report, null, 2));
			setCopied(true);
		} catch (error) {
			setCopyError(error instanceof Error ? error.message : String(error));
		}
	};

	return (
		<Paper p="sm" withBorder radius="sm" data-database-lock-diagnostics>
			<Stack gap="xs" style={{ overflowWrap: "anywhere" }}>
				<div>
					<Text fw={500} size="sm">
						{t("storageLockTitle")}
					</Text>
					<Text size="xs" c="dimmed">
						{t("storageLockDescription")}
					</Text>
				</div>
				{query.isPending && <Loader size="xs" />}
				{query.error && (
					<Text size="xs" c="red" role="alert">
						{t("storageLockLoadError", { error: query.error.message })}
					</Text>
				)}
				{data && (latest || unretried.length === 0) && (
					<Text size="sm" aria-live="polite">
						{latest
							? t("storageLockGiveUps", {
									count: data.recentGiveUps.length,
									time: formatFullLocaleDateTime(new Date(latest.at)),
								})
							: t("storageLockNoGiveUps")}
					</Text>
				)}
				{latestHolder && (
					<Text size="sm" c="orange">
						{latestHolder}
					</Text>
				)}
				{unretried.length > 0 && <UnretriedLockErrors errors={unretried} />}
				{data?.journalMode && data.journalMode !== "wal" && (
					<Text size="sm" c="orange">
						{t("storageLockNotWal", { mode: data.journalMode })}
					</Text>
				)}
				{others.length > 0 && (
					<Text size="sm">
						{t("storageLockOpenNow", {
							programs: others.map((p) => `${p.command} (pid ${p.pid})`).join(", "),
						})}
					</Text>
				)}
				<Group gap="xs">
					<Button
						size="xs"
						disabled={!data || query.isFetching}
						onClick={() => data && void copy(data)}
					>
						{t("storageLockCopy")}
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
						{t("storageLockRefresh")}
					</Button>
					{copied && (
						<Text size="xs" c="green">
							{t("storageLockCopied")}
						</Text>
					)}
					{copyError && (
						<Text size="xs" c="red" role="alert">
							{t("storageLockCopyError", { error: copyError })}
						</Text>
					)}
				</Group>
			</Stack>
		</Paper>
	);
}
