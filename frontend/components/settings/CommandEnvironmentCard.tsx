import { Switch } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { useInstanceSettingsContext } from "../../hooks/useInstanceSettings";
import { SettingsCard } from "./SettingsCard";

/** How agents run commands and read files on this machine. */
export function CommandEnvironmentCard() {
	const { t } = useTranslation("settings");
	const is = useInstanceSettingsContext();
	return (
		<SettingsCard title={t("environmentCommandsCard")}>
			<Switch
				label={t("legacyEncoding")}
				description={t("legacyEncodingDesc")}
				checked={is.legacyEncoding}
				onChange={(e) => is.setLegacyEncoding(e.currentTarget.checked)}
			/>
			<Switch
				label={t("freshShellEnv")}
				description={t("freshShellEnvDesc")}
				checked={is.freshShellEnv}
				onChange={(e) => is.setFreshShellEnv(e.currentTarget.checked)}
			/>
		</SettingsCard>
	);
}
