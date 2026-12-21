import { Alert, Button, Group, Modal, Stack, Text, Title } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconPlus } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useBlocker } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ModelAggregationsSection } from "../../components/settings/ModelAggregationsSection";
import {
	CatalogStatusCard,
	ModelCatalogSection,
} from "../../components/settings/ModelCatalogSection";
import { ModelsSection } from "../../components/settings/ModelsSection";
import { useInstanceSettingsContext } from "../../hooks/useInstanceSettings";
import { useAllModels } from "../../hooks/useModels";
import { useSettingsFeatureCapability } from "../../hooks/usePlatform";
import { api } from "../../lib/api";
import type { ModelAggregation } from "../../lib/constants";

export const Route = createFileRoute("/settings/models")({
	component: SettingsModelsPage,
});

function ModelSettingsLeaveGuard() {
	const { t } = useTranslation("settings");
	const { isDirty, isSaving, save, discard } = useInstanceSettingsContext();
	const { patchSupported } = useSettingsFeatureCapability();
	// Other instance pages share this draft. Providers has its own form and save button.
	const blocker = useBlocker({
		disabled: !isDirty,
		enableBeforeUnload: isDirty,
		withResolver: true,
		shouldBlockFn: ({ next }) =>
			!/^\/settings(?:\/|$)/.test(next.pathname) ||
			/^\/settings\/providers(?:\/|$)/.test(next.pathname),
	});
	// Saving is asynchronous. Only leave once the shared draft is clean, never on failure.
	useEffect(() => {
		if (!isDirty) blocker.proceed?.();
	}, [blocker.proceed, isDirty]);
	return (
		<Modal
			opened={blocker.status === "blocked"}
			onClose={() => blocker.reset?.()}
			title={t("modelSettingsLeaveTitle")}
			centered
			size="sm"
		>
			<Stack>
				<Text size="sm">{t("modelSettingsLeaveHint")}</Text>
				<Group justify="flex-end" gap="xs">
					<Button size="xs" variant="subtle" onClick={() => blocker.reset?.()}>
						{t("common:cancel")}
					</Button>
					<Button size="xs" color="red" variant="light" disabled={isSaving} onClick={discard}>
						{t("unsavedDiscard")}
					</Button>
					<Button size="xs" loading={isSaving} disabled={!patchSupported} onClick={save}>
						{t("unsavedSave")}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}

function SettingsModelsPage() {
	const { t } = useTranslation("settings");
	const {
		visibleWithDefault,
		allModels,
		visibleModels,
		providerLabels,
		aggregations,
		agentModeUnsupportedProviders,
		catalogMissingModels,
	} = useAllModels();
	const is = useInstanceSettingsContext();
	// Include previously hidden entries: restoring them must work before saving the draft.
	const models = useMemo(
		() => [...visibleWithDefault, ...allModels],
		[visibleWithDefault, allModels],
	);
	const qc = useQueryClient();
	const [localAggregations, setLocalAggregations] = useState<ModelAggregation[]>(aggregations);
	const serverAggregationsRef = useRef(aggregations);
	const saveInFlightRef = useRef(false);
	const pendingSaveRef = useRef<ModelAggregation[] | null>(null);
	const mountedRef = useRef(true);

	useEffect(() => {
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		serverAggregationsRef.current = aggregations;
		if (!saveInFlightRef.current && pendingSaveRef.current === null) {
			setLocalAggregations(aggregations);
		}
	}, [aggregations]);

	const flushAggregationSave = useCallback(async () => {
		if (saveInFlightRef.current) return;
		const next = pendingSaveRef.current;
		if (!next) return;
		pendingSaveRef.current = null;
		saveInFlightRef.current = true;
		try {
			const data = await api.updateSettings({ agent: { modelAggregations: next } });
			serverAggregationsRef.current = next;
			qc.setQueryData(["settings"], data);
		} catch (err) {
			pendingSaveRef.current = null;
			if (mountedRef.current) {
				setLocalAggregations(serverAggregationsRef.current);
				notifications.show({
					title: t("modelAggregationsSaveError"),
					message: err instanceof Error ? err.message : String(err),
					color: "red",
				});
			}
		} finally {
			saveInFlightRef.current = false;
			if (pendingSaveRef.current) void flushAggregationSave();
		}
	}, [qc, t]);

	const handleAggregationsChange = useCallback(
		(aggs: ModelAggregation[]) => {
			setLocalAggregations(aggs);
			pendingSaveRef.current = aggs;
			void flushAggregationSave();
		},
		[flushAggregationSave],
	);

	return (
		<Stack>
			<ModelSettingsLeaveGuard />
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
				legacyAggregations={
					localAggregations.length > 0 && (
						<ModelAggregationsSection
							aggregations={localAggregations}
							onChange={handleAggregationsChange}
							allModels={visibleModels}
							providerLabels={providerLabels}
						/>
					)
				}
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
