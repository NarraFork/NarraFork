import { ActionIcon, Badge, Box, Group, Menu, Text, Tooltip, useMenuContext } from "@mantine/core";
import {
	IconCheck,
	IconDotsVertical,
	IconInfoCircle,
	IconRefresh,
	IconSettings,
} from "@tabler/icons-react";
import type { ReactNode, Ref } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactNumber } from "../../../lib/compact-number";
import type { ModelOption } from "../../../lib/constants";
import { modelSources } from "../../../lib/model-groups";
import { formatCountdown } from "../../../lib/relative-time";
import {
	autoChoiceReason,
	canAssignGlobalModelRole,
	formatReferencePrice,
	modelProviderPrefix,
} from "./model-menu-selection";
import { QuotaWindowBars } from "./QuotaWindowBars";
import type { ProviderBalanceBadge, ProviderQuotaBadge } from "./use-model-menu-provider-badges";
import type { ProviderHeaderActions } from "./use-model-menu-refresh-props";

export interface ModelMenuActions {
	onSelect: (value: string) => void;
	onShowPrice?: (model: ModelOption) => void;
	onEditDefaultModel?: () => void;
	onEditSummaryModel?: () => void;
	onSetAsDefaultModel?: (model: string) => void;
	onSetAsSummaryModel?: (model: string) => void;
	defaultModelValue?: string | null;
	summaryModelValue?: string | null;
	providerActions?: Record<string, ProviderHeaderActions>;
	onOpenProviderSettings?: (prefix: string) => void;
	providerBadges?: Record<string, ProviderQuotaBadge>;
	providerBalances?: Record<string, ProviderBalanceBadge>;
}

interface RowControls extends ModelMenuActions {
	byValue: ReadonlyMap<string, ModelOption>;
	providerLabels: Record<string, string>;
	/** Runtime observation only. Neither the selected pin nor the first candidate counts. */
	observedModel?: string;
	expanded: string | null;
	toggleActions: (value: string) => void;
}

export function ProviderBadges({
	prefix,
	controls,
}: {
	prefix: string;
	controls: ModelMenuActions;
}) {
	const badge = controls.providerBadges?.[prefix];
	const balance = controls.providerBalances?.[prefix];
	if (!badge && !balance) return null;
	return (
		<Group gap={4} wrap="nowrap" style={{ minWidth: 0 }}>
			{badge && (
				<Tooltip
					label={badge.tooltip}
					disabled={!badge.tooltip}
					multiline
					withinPortal
					style={{ whiteSpace: "pre-line" }}
				>
					{badge.bars?.length ? (
						<span role="img" aria-label={badge.text} style={{ display: "inline-flex" }}>
							<QuotaWindowBars bars={badge.bars} size="xs" stale={badge.stale} />
						</span>
					) : (
						<Badge size="xs" variant="light" color={badge.color} tt="none">
							{badge.text}
						</Badge>
					)}
				</Tooltip>
			)}
			{balance && (
				<Tooltip
					label={balance.tooltip}
					disabled={!balance.tooltip}
					multiline
					withinPortal
					maw={360}
					style={{ whiteSpace: "pre-line" }}
				>
					<Text
						span
						size="xs"
						c="dimmed"
						data-provider-balance={prefix}
						truncate
						maw={140}
						opacity={balance.stale ? 0.6 : undefined}
						tt="none"
						fw={400}
					>
						{balance.text}
					</Text>
				</Tooltip>
			)}
		</Group>
	);
}

/** The same independent controls apply to standalone models and pins inside an auto row. */
export function ModelMenuRow({
	model,
	details,
	controls,
	selected,
	selectedRef,
	browse,
	source,
	children,
}: {
	model: ModelOption;
	details?: ModelOption;
	controls: RowControls;
	selected: boolean;
	selectedRef?: Ref<HTMLButtonElement>;
	browse?: ReactNode;
	source?: boolean;
	children?: ReactNode;
}) {
	const { t } = useTranslation("narrator");
	const { t: ts } = useTranslation("settings");
	const menu = useMenuContext();
	const { value, catalogMissing, autoSources } = model;
	const { onShowPrice, onOpenProviderSettings, defaultModelValue, summaryModelValue } = controls;
	const provider = modelProviderPrefix(value);
	const refresh = provider ? controls.providerActions?.[provider] : undefined;
	// The source and concrete catalogs refresh independently; either can mark a binding offline.
	const candidates = autoSources?.filter((s) => {
		const binding = controls.byValue.get(s.value);
		return s.available && binding?.available !== false && !binding?.catalogMissing;
	});
	const unavailable = model.available === false || candidates?.length === 0;
	const isRole = !canAssignGlobalModelRole(value);
	// A delisted role must point somewhere else, never be promoted back to the same dead pin.
	const setDefault = catalogMissing
		? controls.onEditDefaultModel
		: !unavailable && controls.onSetAsDefaultModel;
	const setSummary = catalogMissing
		? controls.onEditSummaryModel
		: !unavailable && controls.onSetAsSummaryModel;
	const hasActions =
		!isRole &&
		(setDefault || setSummary || (provider && (refresh?.onRefresh || onOpenProviderSettings)));
	const expanded = !!hasActions && controls.expanded === value;
	const infoLabel = details && t("modelMenuDetails", { model: details.label });
	return (
		<>
			<Group gap={2} wrap="nowrap">
				<Menu.Item
					ref={selectedRef}
					data-model-option={value}
					data-model-source={source && !autoSources ? value : undefined}
					data-model-auto={source && autoSources ? value : undefined}
					py={isRole ? 2 : 6}
					style={{ flex: 1, minWidth: 0 }}
					styles={{ itemLabel: { minWidth: 0, whiteSpace: "normal", overflowWrap: "anywhere" } }}
					fw={selected ? 600 : 400}
					disabled={unavailable || catalogMissing}
					onClick={() => controls.onSelect(value)}
					rightSection={selected && <IconCheck size={14} />}
				>
					{children ?? (
						<Text size={isRole ? "xs" : "sm"} fw="inherit">
							{isRole && details && model.label === details.value ? details.label : model.label}
						</Text>
					)}
					{source && candidates && !unavailable && (
						<Text size="xs" c="dimmed">
							{autoChoiceReason(candidates, controls.providerLabels, t, controls.observedModel)}
						</Text>
					)}
					{!isRole && model.contextWindow != null && model.contextWindow > 0 && (
						<Text size="xs" c="dimmed">
							{t("modelMenuContext", { size: formatCompactNumber(model.contextWindow).compact })}
						</Text>
					)}
					{model.rateMultiplier != null && (
						<Badge size="xs" variant="outline" color="gray">
							×{model.rateMultiplier}
						</Badge>
					)}
					{controls.observedModel === value && (
						<Text size="xs" c="teal">
							{t("autoSourceLastUsed")}
						</Text>
					)}
					{unavailable && !catalogMissing && (
						<Text size="xs" c="yellow">
							{t(autoSources ? "autoReasonNoneAvailable" : "modelTemporarilyUnavailable")}
						</Text>
					)}
					{catalogMissing && (
						<Text size="xs" c="orange">
							{t("modelCatalogMissing")} ·{" "}
							{model.pinnedAs?.length
								? t("modelCatalogMissingHint", {
										roles: model.pinnedAs
											.map((role) => (role === "default" ? ts("defaultModel") : ts("summaryModel")))
											.join(" / "),
									})
								: t("modelCatalogMissingHintGeneric")}
						</Text>
					)}
				</Menu.Item>
				{browse}
				{onShowPrice && details && (
					<ActionIcon
						size="sm"
						variant="subtle"
						color="gray"
						data-model-details={details.value}
						aria-label={infoLabel}
						title={infoLabel}
						onClick={() => {
							menu.closeDropdown();
							onShowPrice(details);
						}}
					>
						<IconInfoCircle size={15} />
					</ActionIcon>
				)}
				{hasActions && (
					<ActionIcon
						size="sm"
						variant="subtle"
						color="gray"
						aria-expanded={expanded}
						aria-label={t("modelActions")}
						title={t("modelActions")}
						onClick={() => controls.toggleActions(value)}
					>
						<IconDotsVertical size={14} />
					</ActionIcon>
				)}
			</Group>
			{expanded && (
				<Box data-model-role-actions={value} pl="md">
					{setDefault && (
						<Menu.Item
							rightSection={defaultModelValue === value && <IconCheck size={14} />}
							onClick={() => setDefault(value)}
						>
							{t(catalogMissing ? "editDefaultModel" : "setAsDefaultModel")}
						</Menu.Item>
					)}
					{setSummary && (
						<Menu.Item
							rightSection={summaryModelValue === value && <IconCheck size={14} />}
							onClick={() => setSummary(value)}
						>
							{t(catalogMissing ? "editSummaryModel" : "setAsSummaryModel")}
						</Menu.Item>
					)}
					{refresh?.onRefresh && (
						<Menu.Item
							leftSection={<IconRefresh size={14} />}
							closeMenuOnClick={false}
							disabled={refresh.refreshing}
							onClick={refresh.onRefresh}
						>
							{t("refreshProviderModels")}
						</Menu.Item>
					)}
					{provider && onOpenProviderSettings && (
						<Menu.Item
							leftSection={<IconSettings size={14} />}
							onClick={() => onOpenProviderSettings(provider)}
						>
							{t("openProviderSettings")}
						</Menu.Item>
					)}
				</Box>
			)}
		</>
	);
}

/** Browsing a logical model is read-only until the user explicitly chooses a row. */
export function ModelSourceBrowser({
	model,
	controls,
	currentModel,
}: {
	model: ModelOption;
	controls: RowControls;
	currentModel: string;
}) {
	const { t } = useTranslation("narrator");
	const bindings = modelSources(model, controls.byValue);
	return (
		<>
			<ModelMenuRow
				model={model}
				details={model}
				controls={controls}
				selected={currentModel === model.value}
				source
			>
				<Text size="sm" fw="inherit">
					{t("autoSourceAuto")}
				</Text>
			</ModelMenuRow>
			<Menu.Divider />
			{model.autoSources?.map((source, index) => {
				const option = bindings[index];
				const price = formatReferencePrice(source.referencePrice);
				return (
					<ModelMenuRow
						key={source.value}
						model={option}
						details={option}
						controls={controls}
						selected={currentModel === source.value}
						source
					>
						<Group gap={5}>
							<Text size="sm" fw="inherit">
								{controls.providerLabels[source.provider] ?? source.provider}
							</Text>
							{source.subscription && (
								<Badge variant="light" size="xs" color="teal">
									{t("autoSourceSubscription")}
								</Badge>
							)}
							<ProviderBadges prefix={source.provider} controls={controls} />
						</Group>
						<Text size="xs" c="dimmed">
							{source.value}
						</Text>
						{price && (
							<Text size="xs" c="dimmed">
								{t("autoSourcePrice", { price })}
							</Text>
						)}
						{source.credentialLabel && (
							<Text size="xs" c="dimmed">
								{t("autoSourceCredential", { label: source.credentialLabel })}
							</Text>
						)}
						{!source.available && source.resetsAt && (
							<Text size="xs" c="dimmed">
								{t("autoSourceResetsIn", { time: formatCountdown(source.resetsAt) })}
							</Text>
						)}
					</ModelMenuRow>
				);
			})}
		</>
	);
}
