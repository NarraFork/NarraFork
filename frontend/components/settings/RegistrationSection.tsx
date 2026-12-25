import { Paper, Stack, Switch, Title } from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { RegistrationCodesSection } from "./RegistrationCodesSection";

/** Who may create an account here. Administrators only. */
export function RegistrationSection() {
	const { t } = useTranslation("common");
	const qc = useQueryClient();
	const { data: settings } = useQuery({
		queryKey: ["admin", "settings"],
		queryFn: api.getSettings,
		gcTime: 60_000,
	});
	const updateAdminSettings = useMutation({
		mutationFn: api.updateAdminSettings,
		onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "settings"] }),
	});

	return (
		<>
			<Paper withBorder p="md">
				<Stack>
					<Title order={4} size="h5">
						{t("registrationSettings")}
					</Title>
					<Switch
						label={t("registrationOpen")}
						description={t("registrationOpenDescription")}
						checked={settings?.auth?.registrationOpen ?? true}
						onChange={(e) =>
							updateAdminSettings.mutate({
								registrationOpen: e.currentTarget.checked,
							})
						}
					/>
				</Stack>
			</Paper>
			<RegistrationCodesSection />
		</>
	);
}
