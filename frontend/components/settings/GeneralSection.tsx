import { Alert, Stack, Switch } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { useInstanceSettingsContext } from "../../hooks/useInstanceSettings";
import { useSettingsFeatureCapability } from "../../hooks/usePlatform";
import { useProjectDirStatus } from "../../hooks/useProjectDirStatus";
import { PathInput } from "../common/PathInput";
import { BrandingSection } from "./BrandingSection";
import { SettingsCard } from "./SettingsCard";

/** What this instance is: its name and icon, where projects go, how its settings are stored. */
export function GeneralSection() {
	const { t } = useTranslation("settings");
	const is = useInstanceSettingsContext();
	const { status: projectDirStatus } = useProjectDirStatus();
	const settingsFeatureCapability = useSettingsFeatureCapability();

	return (
		<Stack>
			<SettingsCard title={t("brandingSubSection")} description={t("brandingSubSectionDesc")}>
				<BrandingSection
					brandName={is.brandName}
					setBrandName={is.setBrandName}
					brandIconColor={is.brandIconColor}
					setBrandIconColor={is.setBrandIconColor}
				/>
			</SettingsCard>
			<SettingsCard title={t("generalProjectsCard")}>
				<PathInput
					label={t("defaultProjectDir")}
					description={t("defaultProjectDirDesc")}
					value={is.projectDir}
					onChange={is.setProjectDir}
					error={
						projectDirStatus &&
						projectDirStatus.state !== "valid" &&
						projectDirStatus.state !== "unset" &&
						is.projectDir === projectDirStatus.configured
							? t("projectDirMissing", { path: projectDirStatus.path ?? is.projectDir })
							: undefined
					}
				/>
			</SettingsCard>
			<SettingsCard title={t("generalSettingsFileCard")}>
				{settingsFeatureCapability.storagePath && (
					<Alert color="blue" variant="light" py={6} title={t("settingsStoragePathTitle")}>
						{t("settingsStoragePathDesc", { path: settingsFeatureCapability.storagePath })}
					</Alert>
				)}
				{!settingsFeatureCapability.secretMasking && (
					<Alert
						color="red"
						icon={<IconAlertTriangle size={16} />}
						variant="light"
						py={6}
						title={t("settingsSecretMaskingUnsupportedTitle")}
					>
						{t("settingsSecretMaskingUnsupportedDesc")}
					</Alert>
				)}
				<Switch
					label={t("encryptSecrets")}
					description={t("encryptSecretsDesc")}
					checked={is.encryptSecrets}
					onChange={(e) => is.setEncryptSecrets(e.currentTarget.checked)}
				/>
			</SettingsCard>
		</Stack>
	);
}
