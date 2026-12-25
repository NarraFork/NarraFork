import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { DataDirectorySecurityCheckButton } from "../../components/DataDirectorySecurityAlert";
import { BlockBackfillCard } from "../../components/settings/BlockBackfillCard";
import { DatabaseIntegrityCard } from "../../components/settings/DatabaseIntegrityCard";
import { DatabaseLockDiagnosticsCard } from "../../components/settings/DatabaseLockDiagnosticsCard";
import { MainThreadProfilerCard } from "../../components/settings/MainThreadProfilerCard";
import { MemoryDiagnosticsCard } from "../../components/settings/MemoryDiagnosticsCard";
import { RequestEvidenceCard } from "../../components/settings/RequestEvidenceCard";
import { SettingsGroup } from "../../components/settings/SettingsCard";
import { SystemShutdownCard } from "../../components/settings/SystemShutdownCard";
import { UnattendedModeCard } from "../../components/settings/UnattendedModeCard";

export const Route = createFileRoute("/settings/maintenance")({
	component: SettingsMaintenancePage,
});

function SettingsMaintenancePage() {
	const { t } = useTranslation("settings");

	return (
		<Stack gap="lg">
			<Title order={3}>{t("maintenanceSection")}</Title>
			<SettingsGroup title={t("maintenanceShutdownCard")}>
				<SystemShutdownCard />
				<UnattendedModeCard />
			</SettingsGroup>
			<SettingsGroup title={t("maintenanceDataCard")}>
				<DatabaseIntegrityCard />
				<DatabaseLockDiagnosticsCard />
				<BlockBackfillCard />
				<DataDirectorySecurityCheckButton />
			</SettingsGroup>
			<SettingsGroup title={t("maintenancePerformanceCard")}>
				<MainThreadProfilerCard />
				<MemoryDiagnosticsCard />
			</SettingsGroup>
			<RequestEvidenceCard />
		</Stack>
	);
}
