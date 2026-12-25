import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { DataDirectorySecurityCheckButton } from "../../components/DataDirectorySecurityAlert";
import { MainThreadProfilerCard } from "../../components/settings/MainThreadProfilerCard";
import { MemoryDiagnosticsCard } from "../../components/settings/MemoryDiagnosticsCard";
import { ServerSystemSection } from "../../components/settings/ServerSystemSection";
import { readInstanceSettings, useInstanceSettingsContext } from "../../hooks/useInstanceSettings";

export const Route = createFileRoute("/settings/server")({
	component: SettingsServerPage,
});

/** 签发证书时服务端会自己存好这几项，它们没保存不算会丢的修改。 */
const FIELDS_STORED_BY_ISSUING = new Set(["tlsEnabled", "tlsCertFile", "tlsKeyFile"]);

function SettingsServerPage() {
	const { t } = useTranslation("settings");
	const is = useInstanceSettingsContext();
	const [pwaUpdating, setPwaUpdating] = useState(false);
	const draft: object = is;
	const hasUnsavedChanges =
		is.isDirty &&
		Object.entries(readInstanceSettings(is.settings)).some(
			([key, saved]) =>
				!FIELDS_STORED_BY_ISSUING.has(key) &&
				JSON.stringify(Reflect.get(draft, key)) !== JSON.stringify(saved),
		);

	const handlePwaUpdate = async () => {
		setPwaUpdating(true);
		const { clearPwaCacheAndReload } = await import("@frontend/lib/pwa");
		// An explicit refresh clears the caches even when the worker is already current.
		await clearPwaCacheAndReload({ clearCaches: true });
	};

	return (
		<Stack>
			<Title order={3}>{t("serverAndSystemSection")}</Title>
			<DataDirectorySecurityCheckButton />
			<ServerSystemSection
				port={is.port}
				setPort={is.setPort}
				host={is.host}
				setHost={is.setHost}
				projectDir={is.projectDir}
				setProjectDir={is.setProjectDir}
				openBrowser={is.openBrowser}
				setOpenBrowser={is.setOpenBrowser}
				pwaUpdating={pwaUpdating}
				handlePwaUpdate={handlePwaUpdate}
				tlsEnabled={is.tlsEnabled}
				setTlsEnabled={is.setTlsEnabled}
				tlsAutoReissue={is.tlsAutoReissue}
				setTlsAutoReissue={is.setTlsAutoReissue}
				tlsCertFile={is.tlsCertFile}
				setTlsCertFile={is.setTlsCertFile}
				tlsKeyFile={is.tlsKeyFile}
				setTlsKeyFile={is.setTlsKeyFile}
				tlsPassphrase={is.tlsPassphrase}
				setTlsPassphrase={is.setTlsPassphrase}
				tlsCaFile={is.tlsCaFile}
				setTlsCaFile={is.setTlsCaFile}
				savedTls={is.settings?.server?.tls}
				hasUnsavedChanges={hasUnsavedChanges}
				onTlsCertIssued={(tlsCertFile, tlsKeyFile) =>
					is.acceptSaved({ tlsEnabled: true, tlsCertFile, tlsKeyFile })
				}
				encryptSecrets={is.encryptSecrets}
				setEncryptSecrets={is.setEncryptSecrets}
				updateSource={is.updateSource}
				setUpdateSource={is.setUpdateSource}
				updateGithubRepository={is.updateGithubRepository}
				setUpdateGithubRepository={is.setUpdateGithubRepository}
				savedUpdateSettings={is.settings?.update}
				updateServerUrl={is.updateServerUrl}
				setUpdateServerUrl={is.setUpdateServerUrl}
				updateChannel={is.updateChannel}
				setUpdateChannel={is.setUpdateChannel}
				brandName={is.brandName}
				setBrandName={is.setBrandName}
				brandIconColor={is.brandIconColor}
				setBrandIconColor={is.setBrandIconColor}
			/>
			<MainThreadProfilerCard />
			<MemoryDiagnosticsCard />
		</Stack>
	);
}
