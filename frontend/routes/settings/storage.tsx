import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { BlockBackfillCard } from "../../components/settings/BlockBackfillCard";
import { CredentialTransferCard } from "../../components/settings/CredentialTransferCard";
import { DatabaseIntegrityCard } from "../../components/settings/DatabaseIntegrityCard";
import { DatabaseLockDiagnosticsCard } from "../../components/settings/DatabaseLockDiagnosticsCard";
import { DataPortabilityCard } from "../../components/settings/DataPortabilityCard";
import { DiskSafetyCard } from "../../components/settings/DiskSafetyCard";
import { StorageRetentionSection } from "../../components/settings/StorageRetentionSection";
import { StorageSection } from "../../components/settings/StorageSection";
import { TableRetentionSection } from "../../components/settings/TableRetentionSection";

export const Route = createFileRoute("/settings/storage")({
	component: SettingsStoragePage,
});

function SettingsStoragePage() {
	const { t } = useTranslation("settings");
	const [refreshToken, setRefreshToken] = useState(0);
	const refreshStorage = useCallback(() => setRefreshToken((value) => value + 1), []);

	return (
		<Stack>
			<Title order={3}>{t("storageSection")}</Title>
			<DiskSafetyCard />
			<StorageRetentionSection onSettled={refreshStorage} />
			<TableRetentionSection />
			<DatabaseIntegrityCard />
			<DatabaseLockDiagnosticsCard />
			<BlockBackfillCard />
			<StorageSection refreshToken={refreshToken} />
			<DataPortabilityCard />
			<CredentialTransferCard />
		</Stack>
	);
}
