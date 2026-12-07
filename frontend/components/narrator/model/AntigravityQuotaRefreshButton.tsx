import { Button } from "@mantine/core";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { quotaSnapshotsKey } from "../../../hooks/useQuotaSnapshots";
import { request } from "../../../lib/api/client";

/**
 * Trigger a live Antigravity quota fetch (`agy usage --json`) for the currently active account.
 */
export function AntigravityQuotaRefreshButton({ onDone }: { onDone?: () => void }) {
	const { t } = useTranslation("narrator");
	const queryClient = useQueryClient();
	const [refreshing, setRefreshing] = useState(false);

	return (
		<Button
			size="compact-xs"
			variant="light"
			loading={refreshing}
			onClick={() => {
				if (refreshing) return;
				setRefreshing(true);
				void request("/settings/antigravity/quota/refresh", { method: "POST" })
					.catch(() => undefined)
					.then(() =>
						Promise.all([
							queryClient.invalidateQueries({ queryKey: quotaSnapshotsKey }),
							queryClient.invalidateQueries({ queryKey: ["admin", "antigravity"] }),
						]),
					)
					.finally(() => {
						setRefreshing(false);
						onDone?.();
					});
			}}
		>
			{t("quotaRefreshAction")}
		</Button>
	);
}
