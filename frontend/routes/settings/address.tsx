import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { AddressSection } from "../../components/settings/AddressSection";

export const Route = createFileRoute("/settings/address")({
	component: SettingsAddressPage,
});

function SettingsAddressPage() {
	const { t } = useTranslation("settings");

	return (
		<Stack>
			<Title order={3}>{t("addressSection")}</Title>
			<AddressSection />
		</Stack>
	);
}
