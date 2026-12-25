import {
	Alert,
	Autocomplete,
	SegmentedControl,
	Stack,
	Switch,
	Text,
	TextInput,
} from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { AUTO_LAN_HOST } from "../../../shared/server-host";
import { readInstanceSettings, useInstanceSettingsContext } from "../../hooks/useInstanceSettings";
import { useSettingsFeatureCapability } from "../../hooks/usePlatform";
import { DraftNumberInput } from "../common/DraftNumberInput";
import { PathInput } from "../common/PathInput";
import { SettingsCard } from "./SettingsCard";
import { TlsSection } from "./TlsSection";

const HOST_PRESETS = ["localhost", AUTO_LAN_HOST, "127.0.0.1", "::1", "192.168.0.0", "0.0.0.0"];

/** 签发证书时服务端会自己存好这几项，它们没保存不算会丢的修改。 */
const FIELDS_STORED_BY_ISSUING = new Set(["tlsEnabled", "tlsCertFile", "tlsKeyFile"]);

/** Where this server listens and how browsers reach it: port, host, HTTPS. */
export function AddressSection() {
	const { t } = useTranslation("settings");
	const is = useInstanceSettingsContext();
	const settingsFeatureCapability = useSettingsFeatureCapability();
	const tlsGenerationDisabledReason = t("tlsGenerationUnsupported");
	const savedTls = is.settings?.server?.tls;
	const draft: object = is;
	const hasUnsavedChanges =
		is.isDirty &&
		Object.entries(readInstanceSettings(is.settings)).some(
			([key, saved]) =>
				!FIELDS_STORED_BY_ISSUING.has(key) &&
				JSON.stringify(Reflect.get(draft, key)) !== JSON.stringify(saved),
		);

	return (
		<Stack>
			<SettingsCard title={t("addressListenCard")}>
				<DraftNumberInput
					label={t("serverPort")}
					value={is.port}
					onCommit={is.setPort}
					min={1}
					max={65535}
					allowDecimal={false}
				/>
				<Autocomplete
					label={t("serverHost")}
					description={t("serverHostDesc")}
					value={is.host}
					onChange={is.setHost}
					data={HOST_PRESETS}
				/>
				<div>
					<Text size="sm" fw={500} mb={4}>
						{t("openBrowser")}
					</Text>
					<Text size="xs" c="dimmed" mb={6}>
						{t("openBrowserDesc")}
					</Text>
					<SegmentedControl
						value={is.openBrowser}
						onChange={is.setOpenBrowser}
						data={[
							{ label: t("openBrowserOff"), value: "off" },
							{ label: t("openBrowserBrowser"), value: "browser" },
							{ label: t("openBrowserApp"), value: "app" },
						]}
					/>
				</div>
			</SettingsCard>
			<SettingsCard id="https" title={t("addressHttpsCard")}>
				<Switch
					label={t("tlsEnabled")}
					description={t("tlsEnabledDesc")}
					checked={is.tlsEnabled}
					onChange={(e) => is.setTlsEnabled(e.currentTarget.checked)}
				/>
				{settingsFeatureCapability.tlsGeneration && (
					<Switch
						label={t("tlsAutoReissue")}
						description={t("tlsAutoReissueDesc")}
						checked={is.tlsAutoReissue}
						onChange={(e) => is.setTlsAutoReissue(e.currentTarget.checked)}
					/>
				)}
				{settingsFeatureCapability.tlsGeneration ? (
					<TlsSection
						httpsEnabled={savedTls?.enabled === true}
						savedCertFile={savedTls?.certFile ?? ""}
						hasUnsavedChanges={hasUnsavedChanges}
						onCertIssued={(tlsCertFile, tlsKeyFile) =>
							is.acceptSaved({ tlsEnabled: true, tlsCertFile, tlsKeyFile })
						}
					/>
				) : (
					<Alert color="yellow" icon={<IconAlertTriangle size={16} />} variant="light" py={6}>
						{tlsGenerationDisabledReason}
					</Alert>
				)}
				{is.tlsEnabled && (
					<>
						<PathInput
							label={t("tlsCertFile")}
							description={t("tlsCertFileDesc")}
							value={is.tlsCertFile}
							onChange={is.setTlsCertFile}
						/>
						<PathInput
							label={t("tlsKeyFile")}
							description={t("tlsKeyFileDesc")}
							value={is.tlsKeyFile}
							onChange={is.setTlsKeyFile}
						/>
						<Alert color="yellow" icon={<IconAlertTriangle size={16} />} variant="light" py={6}>
							{t("tlsPassphraseSecurityWarning") ??
								"This value is stored in plain text in settings.json. Use file permissions to restrict access."}
						</Alert>
						<TextInput
							label={t("tlsPassphrase")}
							description={t("tlsPassphraseDesc")}
							value={is.tlsPassphrase}
							onChange={(e) => is.setTlsPassphrase(e.currentTarget.value)}
							type="password"
							autoComplete="off"
							placeholder={t("tlsPassphrasePlaceholder")}
						/>
						<PathInput
							label={t("tlsCaFile")}
							description={t("tlsCaFileDesc")}
							value={is.tlsCaFile}
							onChange={is.setTlsCaFile}
						/>
					</>
				)}
			</SettingsCard>
		</Stack>
	);
}
