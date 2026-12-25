import { Button, Group } from "@mantine/core";
import { IconRefresh } from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard } from "./SettingsCard";

/** Loads the app again without this browser's cached files. Affects this browser only. */
export function BrowserCacheCard() {
	const { t } = useTranslation("settings");
	const [updating, setUpdating] = useState(false);
	const handleUpdate = async () => {
		setUpdating(true);
		const { clearPwaCacheAndReload } = await import("@frontend/lib/pwa");
		// An explicit refresh clears the caches even when the worker is already current.
		await clearPwaCacheAndReload({ clearCaches: true });
	};
	return (
		<SettingsCard title={t("pwaSubSection")} description={t("pwaForceUpdateDesc")}>
			<Group>
				<Button
					leftSection={<IconRefresh size={16} />}
					variant="default"
					loading={updating}
					onClick={() => void handleUpdate()}
				>
					{updating ? t("pwaUpdating") : t("pwaForceUpdate")}
				</Button>
			</Group>
		</SettingsCard>
	);
}
