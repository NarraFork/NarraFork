import { Alert, Button, Group, Stack, Title } from "@mantine/core";
import { IconPlus } from "@tabler/icons-react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
	CatalogStatusCard,
	ModelCatalogSection,
} from "../../components/settings/ModelCatalogSection";
import { ModelsSection } from "../../components/settings/ModelsSection";
import { useInstanceSettingsContext } from "../../hooks/useInstanceSettings";
import { useAllModels } from "../../hooks/useModels";

export const Route = createFileRoute("/settings/models")({
	component: SettingsModelsPage,
});

function SettingsModelsPage() {
	const { t } = useTranslation("settings");
	const {
		visibleWithDefault,
		allModels,
		providerLabels,
		agentModeUnsupportedProviders,
		catalogMissingModels,
	} = useAllModels();
	const is = useInstanceSettingsContext();
	// Include previously hidden entries: restoring them must work before saving the draft.
	const models = useMemo(
		() => [...visibleWithDefault, ...allModels],
		[visibleWithDefault, allModels],
	);

	return (
		<Stack>
			<Group justify="space-between" gap="xs">
				<Title order={3}>{t("modelsSection")}</Title>
				<Group gap={6}>
					<Button component={Link} to="/settings/providers" variant="subtle" size="xs">
						{t("providersSection")}
					</Button>
					<Button
						component={Link}
						to="/settings/providers/add"
						variant="light"
						size="xs"
						leftSection={<IconPlus size={14} />}
					>
						{t("addProvider")}
					</Button>
				</Group>
			</Group>
			{agentModeUnsupportedProviders.size > 0 && (
				<Alert color="yellow" variant="light" title={t("providerAgentModeUnsupportedTitle")}>
					{t("providerAgentModeUnsupportedDesc", {
						providers: Array.from(agentModeUnsupportedProviders).join(", "),
					})}
				</Alert>
			)}
			<ModelsSection
				settings={is}
				models={models}
				providerLabels={providerLabels}
				catalogMissingModels={catalogMissingModels}
				catalogStatus={<CatalogStatusCard />}
			>
				<ModelCatalogSection
					defaultModel={is.defaultModel}
					setDefaultModel={is.setDefaultModel}
					summaryModel={is.summaryModel}
					setSummaryModel={is.setSummaryModel}
					hasUnsavedChanges={is.isDirty}
					hiddenModels={is.hiddenModels}
					setHiddenModels={is.setHiddenModels}
				/>
			</ModelsSection>
		</Stack>
	);
}
