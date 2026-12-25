import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { GeneralSection } from "../../components/settings/GeneralSection";

export const Route = createFileRoute("/settings/general")({
	component: SettingsGeneralPage,
});

function SettingsGeneralPage() {
	const { t } = useTranslation("settings");

	return (
		<Stack>
			<Title order={3}>{t("generalSection")}</Title>
			<GeneralSection />
		</Stack>
	);
}
