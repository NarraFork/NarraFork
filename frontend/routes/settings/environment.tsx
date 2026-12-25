import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { CommandEnvironmentCard } from "../../components/settings/CommandEnvironmentCard";
import { DependencyStatus } from "../../components/settings/DependencyStatus";
import { ExecutorRoutesSection } from "../../components/settings/ExecutorRoutesSection";
import { SettingsCard } from "../../components/settings/SettingsCard";
import { StructuralGrammarsSection } from "../../components/settings/StructuralGrammarsSection";
import { WorkspaceContainersSection } from "../../components/settings/WorkspaceContainersSection";
import { useCurrentUser } from "../../hooks/useCurrentUser";

export const Route = createFileRoute("/settings/environment")({
	component: SettingsEnvironmentPage,
});

/**
 * What agents work with on this machine. Open to everyone for the parsers, a shared cache any
 * user may fill; the rest is instance configuration and only an administrator sees it.
 */
function SettingsEnvironmentPage() {
	const { t } = useTranslation("settings");
	const { data: user } = useCurrentUser();
	const isAdmin = user?.role === "admin";

	return (
		<Stack>
			<Title order={3}>{t("environmentSection")}</Title>
			{isAdmin && (
				<>
					<SettingsCard title={t("depsSubSection")}>
						<DependencyStatus />
					</SettingsCard>
					<CommandEnvironmentCard />
					<SettingsCard
						id="containers"
						title={t("containersSubSection")}
						description={t("containersDesc")}
					>
						<WorkspaceContainersSection />
					</SettingsCard>
					<ExecutorRoutesSection />
				</>
			)}
			<SettingsCard id="grammars" title={t("grammarsSection")}>
				<StructuralGrammarsSection />
			</SettingsCard>
		</Stack>
	);
}
