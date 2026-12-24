import { Stack, Title } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { DataDirectorySecurityCheckButton } from "../../components/DataDirectorySecurityAlert";
import { MainThreadProfilerCard } from "../../components/settings/MainThreadProfilerCard";
import { MemoryDiagnosticsCard } from "../../components/settings/MemoryDiagnosticsCard";
import { ServerSystemSection } from "../../components/settings/ServerSystemSection";
import { useInstanceSettingsContext } from "../../hooks/useInstanceSettings";

export const Route = createFileRoute("/settings/server")({
	component: SettingsServerPage,
});

function SettingsServerPage() {
	const { t } = useTranslation("settings");
	const is = useInstanceSettingsContext();
	const [pwaUpdating, setPwaUpdating] = useState(false);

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
				updateAutoDownload={is.updateAutoDownload}
				setUpdateAutoDownload={is.setUpdateAutoDownload}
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
