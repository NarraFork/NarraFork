import { Alert, Anchor, Button, Paper, Stack, Text } from "@mantine/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

// Let the first two automatic retries (250 ms, 500 ms) finish without flashing a notice.
const SYNC_NOTICE_DELAY_MS = 1_500;

/** Mounted once per ongoing retry, beside the scrollport rather than inside its content. */
export function HistorySyncNotice({ onRetry }: { onRetry: () => void }) {
	const { t } = useTranslation("narrator");
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setVisible(true), SYNC_NOTICE_DELAY_MS);
		return () => clearTimeout(timer);
	}, []);
	if (!visible) return null;
	return (
		<Paper
			role="status"
			withBorder
			radius="xl"
			shadow="xs"
			px="xs"
			style={{
				position: "absolute",
				top: 6,
				right: 24,
				zIndex: 2,
				display: "flex",
				alignItems: "center",
				gap: 8,
				maxWidth: "calc(100% - 32px)",
				pointerEvents: "none",
			}}
		>
			<Text size="xs" truncate>
				{t("historyRecoveryRetrying")}
			</Text>
			<Anchor
				component="button"
				type="button"
				size="xs"
				py={4}
				style={{ pointerEvents: "auto", flexShrink: 0 }}
				onClick={onRetry}
			>
				{t("common:retry")}
			</Anchor>
		</Paper>
	);
}

/** A failed read is not evidence that any individual message should be deleted. */
export function HistoryRecoveryPanel({
	loadError,
	onRecovered,
}: {
	loadError: unknown;
	onRecovered: () => void;
}) {
	const { t } = useTranslation("narrator");
	if (
		(loadError as { data?: { code?: string } } | null)?.data?.code !==
		"HISTORY_AGGREGATE_UNAVAILABLE"
	)
		return null;
	return (
		<Alert color="yellow" title={t("historyRecovery.title")}>
			<Stack gap="sm" align="start">
				<Text size="sm">{t("historyRecovery.description")}</Text>
				<Button variant="default" size="xs" onClick={onRecovered}>
					{t("historyRecovery.retryLoad")}
				</Button>
			</Stack>
		</Alert>
	);
}
