import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ConversationSection } from "../../components/settings/ConversationSection";
import { FileOpenSettingsCard } from "../../components/settings/FileOpenSettingsCard";
import { GitIdentitiesSection } from "../../components/settings/GitIdentitiesSection";
import { SettingsCard } from "../../components/settings/SettingsCard";
import { TraitLayerEditor } from "../../components/settings/TraitLayerEditor";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import {
	useUpdateUserPreferencesDetail as useUpdateUserPreferences,
	useUserPreferencesDetail as useUserPreferences,
} from "../../hooks/useUserPreferences";

export const Route = createFileRoute("/settings/conversation")({
	component: SettingsConversationPage,
});

function SettingsConversationPage() {
	const { t } = useTranslation("settings");
	const { data: currentUser } = useCurrentUser();
	const { data: userPrefs } = useUserPreferences();
	const updateUserPref = useUpdateUserPreferences();

	return (
		<Stack>
			<Title order={3}>{t("conversationSection")}</Title>
			<ConversationSection userPrefs={userPrefs} updateUserPref={updateUserPref} />
			<FileOpenSettingsCard />
			<GitIdentitiesSection />
			{currentUser?.id && (
				<SettingsCard
					id="my-defaults"
					title={t("traitLayerUserTitle")}
					description={t("traitLayerUserDesc")}
				>
					<TraitLayerEditor layer="user" ownerId={currentUser.id} />
				</SettingsCard>
			)}
		</Stack>
	);
}
