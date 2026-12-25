import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { CredentialTransferCard } from "../../components/settings/CredentialTransferCard";
import { DataPortabilityCard } from "../../components/settings/DataPortabilityCard";

export const Route = createFileRoute("/settings/data")({
	component: SettingsDataPage,
});

function SettingsDataPage() {
	const { t } = useTranslation("settings");

	return (
		<Stack>
			<Title order={3}>{t("dataSection")}</Title>
			<DataPortabilityCard />
			<CredentialTransferCard />
		</Stack>
	);
}
