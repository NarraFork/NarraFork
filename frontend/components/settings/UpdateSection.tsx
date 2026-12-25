import { Button, Group, SegmentedControl, Text, TextInput } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconSearch } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useInstanceSettingsContext } from "../../hooks/useInstanceSettings";
import { api } from "../../lib/api";
import { updateCheckErrorKey, updateSettingsKey, type UpdateSource } from "../../lib/update-source";
import type { UpdateModalData } from "../UpdateModal";
import { SettingsCard } from "./SettingsCard";

const UpdateModal = lazy(() =>
	import("../UpdateModal").then((m) => ({
		default: m.UpdateModal,
	})),
);

/** Where new versions come from, and a check with the saved source. Administrators only. */
export function UpdateSection() {
	const { t } = useTranslation("settings");
	const is = useInstanceSettingsContext();
	const savedUpdateSettings = is.settings?.update;
	const [checking, setChecking] = useState(false);
	const [checkResult, setCheckResult] = useState<string | null>(null);
	const [checkFailed, setCheckFailed] = useState(false);
	const savedUpdateKey = updateSettingsKey(savedUpdateSettings);
	const savedUpdateKeyRef = useRef(savedUpdateKey);
	savedUpdateKeyRef.current = savedUpdateKey;
	const updateSourceDirty =
		!savedUpdateSettings ||
		savedUpdateKey !==
			updateSettingsKey({
				source: is.updateSource,
				githubRepository: is.updateGithubRepository,
				serverUrl: is.updateServerUrl,
				product: savedUpdateSettings?.product,
				channel: is.updateChannel,
			});
	// clear the result whenever saved update settings change
	useEffect(() => {
		setCheckResult(null);
	}, [savedUpdateKey]);
	const [updateModalOpened, { open: openUpdateModal, close: closeUpdateModal }] =
		useDisclosure(false);
	const [updateData, setUpdateData] = useState<UpdateModalData>({});

	return (
		<SettingsCard id="updates" title={t("updateServerSubSection")}>
			<Text size="xs" c={updateSourceDirty ? "orange" : "dimmed"}>
				{t(updateSourceDirty ? "updateSaveBeforeCheck" : "updateCheckSavedConfig")}
			</Text>
			<Group gap="sm">
				<Button
					leftSection={<IconSearch size={16} />}
					variant="default"
					loading={checking}
					disabled={updateSourceDirty}
					onClick={async () => {
						if (updateSourceDirty) return;
						const checkedSettingsKey = savedUpdateKey;
						setChecking(true);
						setCheckResult(null);
						setCheckFailed(false);
						try {
							const result = await api.checkUpdate();
							if (checkedSettingsKey !== savedUpdateKeyRef.current) return;
							if (result.error || result.errorCode) {
								setCheckFailed(true);
								setCheckResult(
									t(`common:${updateCheckErrorKey(result.errorCode)}`) +
										(result.retryAfter != null
											? ` ${t("common:updateCheckRetryAfter", { seconds: result.retryAfter })}`
											: ""),
								);
							} else if (result.updateAvailable && result.latestVersion) {
								setUpdateData({
									latestVersion: result.latestVersion,
									currentVersion: result.currentVersion,
									releaseInfo: result.releaseInfo,
									releaseNotes: result.releaseInfo?.releaseNotes,
									releaseNotesPerVersion: result.releaseInfo?.releaseNotesPerVersion,
									releaseDate: result.releaseInfo?.releaseDate,
									downloadSize: result.downloadSize,
									totalSize: result.totalSize,
									strategy: result.strategy,
									settingsKey: checkedSettingsKey,
								});
								openUpdateModal();
							} else {
								setCheckResult(t("noUpdateAvailable"));
							}
						} catch {
							if (checkedSettingsKey !== savedUpdateKeyRef.current) return;
							setCheckFailed(true);
							setCheckResult(t("updateCheckFailed"));
						} finally {
							setChecking(false);
						}
					}}
				>
					{checking ? t("checkingForUpdate") : t("checkForUpdate")}
				</Button>
				{checkResult && (
					<Text size="sm" c={checkFailed ? "red" : "dimmed"}>
						{checkResult}
					</Text>
				)}
			</Group>
			<Text size="sm" fw={500}>
				{t("updateSource")}
			</Text>
			<Text size="xs" c="dimmed">
				{t("updateSourceDesc")}
			</Text>
			<Button component={Link} to="/settings/proxy" variant="subtle" size="xs">
				{t("updateProxySettingsLink")}
			</Button>
			<SegmentedControl
				value={is.updateSource}
				onChange={(v) => is.setUpdateSource(v as UpdateSource)}
				data={[
					{ label: t("updateSourceGithub"), value: "github" },
					{ label: t("updateSourceServer"), value: "update-server" },
				]}
			/>
			<TextInput
				label={t("updateGithubRepository")}
				description={t("updateGithubRepositoryDesc")}
				placeholder="NarraFork/NarraFork"
				value={is.updateGithubRepository}
				onChange={(e) => is.setUpdateGithubRepository(e.currentTarget.value)}
			/>
			{is.updateSource === "update-server" && (
				<TextInput
					label={t("updateServerUrl")}
					description={t("updateServerUrlDesc")}
					placeholder="https://updates.example.com"
					value={is.updateServerUrl}
					onChange={(e) => is.setUpdateServerUrl(e.currentTarget.value)}
				/>
			)}
			<div>
				<Text size="sm" fw={500} mb={4}>
					{t("updateChannel") ?? "Update Channel"}
				</Text>
				<SegmentedControl
					value={is.updateChannel}
					onChange={(v) => is.setUpdateChannel(v as "stable" | "beta")}
					data={[
						{ label: t("updateChannelStable") ?? "Stable", value: "stable" },
						{ label: t("updateChannelBeta") ?? "Beta", value: "beta" },
					]}
				/>
			</div>
			<Suspense fallback={null}>
				<UpdateModal opened={updateModalOpened} onClose={closeUpdateModal} data={updateData} />
			</Suspense>
		</SettingsCard>
	);
}
