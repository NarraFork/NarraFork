import { Alert, Button, Stack, Text } from "@mantine/core";
import { useTranslation } from "react-i18next";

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
