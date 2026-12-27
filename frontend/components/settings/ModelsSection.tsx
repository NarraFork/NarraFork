import {
	Accordion,
	ActionIcon,
	Alert,
	Button,
	type ComboboxItem,
	Divider,
	Group,
	Modal,
	MultiSelect,
	NumberInput,
	Select,
	SimpleGrid,
	Stack,
	Switch,
	Text,
} from "@mantine/core";
import { autoModelValue, parseAutoModelValue } from "@shared/auto-model";
import { parseModelSelection } from "@shared/model-selection";
import { PROMPT_OPTIMIZE_CONTEXT_MESSAGES } from "@shared/prompt-optimize";
import { REASONING_EFFORT_VALUES } from "@shared/reasoning-effort";
import {
	isSubagentReasoningEffort,
	SUBAGENT_POOL_TYPES,
	type SubagentPoolType,
} from "@shared/subagent-model-policy";
import { IconCheck, IconChevronRight, IconRoute } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import type { UseInstanceSettingsReturn } from "../../hooks/useInstanceSettings";
import { getAuthSnapshot } from "../../lib/api/client";
import { modelRoutingApi } from "../../lib/api/model-routing";
import { FOLLOW_DEFAULT_MODEL, FOLLOW_SUMMARY_MODEL, type ModelOption } from "../../lib/constants";
import { groupSelectableModels, modelSources } from "../../lib/model-groups";
import {
	createModelOptionsFilter,
	modelProviderPrefix,
	modelSearchText,
} from "../../lib/model-search";
import { CmdListEditor } from "../common/CmdListEditor";
import {
	SubagentReasoningEffortSection,
	SubagentReasoningEffortSelect,
} from "../common/SubagentReasoningEffortSelect";
import { ModelRoutingEditor } from "../narrator/model/ModelRoutingEditor";
import {
	removeDeselectedPoolEfforts,
	setPoolReasoningEffort,
} from "../narrator/model/subagent-model-pool-state";
import { ModelRoutingGrant } from "./ModelRoutingGrant";

const BrokenModelMigrationModal = lazy(() =>
	import("./BrokenModelMigrationModal").then((m) => ({ default: m.BrokenModelMigrationModal })),
);

const MODEL_SELECT_OPTION_LIMIT = 100;
const POOL_LABELS = {
	explore: "subagentAllowedModelsExplore",
	plan: "subagentAllowedModelsPlan",
	search: "subagentAllowedModelsSearch",
	review: "subagentAllowedModelsReview",
	general: "subagentAllowedModelsGeneral",
} as const;

export type { SubagentAllowedModels } from "@shared/subagent-model-policy";

export interface ModelsSectionProps {
	settings: UseInstanceSettingsReturn;
	models: readonly ModelOption[];
	providerLabels: Record<string, string>;
	catalogMissingModels?: readonly ModelOption[];
	children: ReactNode;
	catalogStatus: ReactNode;
}

function isFollow(value: string) {
	return value === FOLLOW_DEFAULT_MODEL || value === FOLLOW_SUMMARY_MODEL;
}

/** The picker has one row per logical model. Pools can still restrict a type to a specific pin. */
function useModelChoices({ models, settings, providerLabels }: ModelsSectionProps) {
	const { t } = useTranslation("settings");
	const { t: tn } = useTranslation("narrator");
	const { hiddenModels, defaultModel, summaryModel } = settings;
	const catalog = useMemo(() => {
		const selectable = models.filter((model) => parseModelSelection(model.value));
		const grouped = groupSelectableModels(selectable, new Set(hiddenModels));
		const concrete = new Map(
			selectable
				.filter((model) => !model.autoSources && !isFollow(model.value))
				.map((model) => [model.value, model]),
		);
		const byValue = new Map<string, ModelOption>();
		const labels = new Map<string, string>();
		const rows: ComboboxItem[] = [];
		const unavailable = new Set<string>();
		const sourceText = new Map<string, string>();
		const auto = tn("autoSourceAuto");
		const fixedLabel = (model: Pick<ModelOption, "value">) => {
			const prefix = modelProviderPrefix(model.value);
			return t("modelSettingsFixedSource", {
				provider:
					prefix && Object.hasOwn(providerLabels, prefix)
						? providerLabels[prefix]
						: (prefix ?? model.value),
			});
		};
		for (const model of grouped) {
			if (isFollow(model.value)) continue;
			const suffix = model.autoSources ? auto : fixedLabel(model);
			const label = `${model.label} · ${suffix}`;
			byValue.set(model.value, model);
			labels.set(model.value, label);
			const sources = modelSources(model, concrete);
			for (const source of sources) {
				if (source.catalogMissing || source.available === false) unavailable.add(source.value);
				if (!model.autoSources) continue;
				byValue.set(source.value, model);
				labels.set(source.value, `${model.label} · ${fixedLabel(source)}`);
			}
			if (model.autoSources) {
				// A provider alias or bare upstream id still finds the merged logical row.
				sourceText.set(model.value, sources.map((source) => modelSearchText(source)).join(" "));
			}
			const disabled = sources.every((source) => unavailable.has(source.value));
			if (disabled) unavailable.add(model.value);
			rows.push({ value: model.value, label, disabled });
		}
		return { grouped, concrete, byValue, labels, rows, unavailable, fixedLabel, sourceText };
	}, [models, hiddenModels, providerLabels, t, tn]);

	return useMemo(() => {
		// Follow labels and search use the current draft, not a stale saved role or a sentinel.
		const main = isFollow(defaultModel) ? "" : defaultModel;
		const summary = !summaryModel || isFollow(summaryModel) ? main : summaryModel;
		const follow = (value: string, label: string, target: string) => {
			if (!target) return { value, label };
			const name = parseModelSelection(target)
				? (catalog.labels.get(target) ?? target)
				: t("modelFlow.unavailable");
			return { value, label: `${label} · ${name}` };
		};
		const followDefault = follow(FOLLOW_DEFAULT_MODEL, t("modelSettingsFollowDefault"), main);
		const followSummary = follow(FOLLOW_SUMMARY_MODEL, t("modelSettingsFollowSummary"), summary);
		const poolRows = [followDefault, followSummary];
		for (const [value, label] of catalog.labels) poolRows.push({ value, label });
		const filter = createModelOptionsFilter(
			{
				providerLabels,
				defaultModelValue: main,
				summaryModelValue: summary,
				extraText: (value) => catalog.sourceText.get(value),
			},
			[...catalog.grouped.filter((model) => model.autoSources), ...catalog.concrete.values()],
		);
		return { ...catalog, followDefault, followSummary, poolRows, filter };
	}, [catalog, defaultModel, summaryModel, providerLabels, t]);
}

type ModelChoices = ReturnType<typeof useModelChoices>;

/** Rules have their own revision and save action, independent of the model role draft. */
function RoutingControls({ choices }: { choices: ModelChoices }) {
	const { t } = useTranslation("settings");
	const user = useCurrentUser();
	const { generation, hasToken, userId } = getAuthSnapshot();
	const admin = hasToken && !user.isPlaceholderData && user.data?.role === "admin";
	const [opened, setOpened] = useState(false);
	const [editor, setEditor] = useState<{ modelId?: string }>();
	const overrides = useQuery({
		queryKey: ["routing-overrides", generation],
		queryFn: async ({ signal }) => (await modelRoutingApi.get({}, signal)).overrides,
		enabled: admin && opened,
		retry: false,
	});
	const options = useMemo(() => {
		const rows = new Map<string, string>();
		// Put exceptions first. Even a hidden or retired model must be resettable.
		for (const id of overrides.data ?? []) {
			const value = autoModelValue(id);
			rows.set(value, t("routing.exception", { model: choices.byValue.get(value)?.label ?? id }));
		}
		for (const model of choices.grouped) {
			if (model.autoSources && !rows.has(model.value)) rows.set(model.value, model.label);
		}
		return Array.from(rows, ([value, label]) => ({ value, label }));
	}, [choices, overrides.data, t]);
	if (!admin) return null;
	return (
		<Group gap="xs">
			<Button
				leftSection={<IconRoute size={14} />}
				size="xs"
				variant="light"
				onClick={() => setEditor({})}
			>
				{t("routing.defaults")}
			</Button>
			<Select
				size="xs"
				aria-label={t("routing.byModel")}
				placeholder={t("routing.byModel")}
				searchable
				data={overrides.isLoading ? [] : options}
				value={null}
				filter={choices.filter}
				limit={MODEL_SELECT_OPTION_LIMIT}
				nothingFoundMessage={
					overrides.isLoading ? t("common:loading") : t("narrator:noModelMatches")
				}
				onDropdownOpen={() => setOpened(true)}
				onDropdownClose={() => setOpened(false)}
				onChange={(value) => {
					const modelId = parseAutoModelValue(value);
					if (modelId) setEditor({ modelId });
				}}
			/>
			{userId && userId === user.data?.id && !user.isError && (
				<ModelRoutingGrant
					key={`${generation}:${userId}`}
					generation={generation}
					userId={userId}
				/>
			)}
			{opened && overrides.error && (
				<Text size="xs" c="red" role="alert">
					{overrides.error.message}
				</Text>
			)}
			{editor && (
				<Modal
					opened
					centered
					size="sm"
					padding="xs"
					withCloseButton={false}
					closeOnClickOutside={false}
					closeOnEscape={false}
					aria-label={editor.modelId ? t("routing.byModel") : t("routing.defaults")}
					onClose={() => setEditor(undefined)}
				>
					<ModelRoutingEditor modelId={editor.modelId} onClose={() => setEditor(undefined)} />
				</Modal>
			)}
		</Group>
	);
}

function RoleModelSelect({
	choices,
	label,
	description,
	value,
	onChange,
	modelRole: role,
	inheritParent,
}: {
	choices: ModelChoices;
	label: string;
	description?: string;
	value: string;
	onChange: (value: string) => void;
	modelRole?: "default" | "summary";
	inheritParent?: boolean;
}) {
	const { t } = useTranslation("settings");
	const { t: tn } = useTranslation("narrator");
	const [sourceFor, setSourceFor] = useState<string>();
	const inspecting = sourceFor ? choices.byValue.get(sourceFor) : undefined;
	const selected = choices.byValue.get(value);
	const invalid = !!value && !parseModelSelection(value);
	const options = useMemo(() => {
		const rows = [...choices.rows];
		if (role !== "default") rows.unshift(choices.followDefault);
		if (!role) rows.unshift(choices.followSummary);
		if (selected && selected.value !== value) {
			// A fixed source is still the same logical row. Show the actual pin, not “auto”.
			const index = rows.findIndex((row) => row.value === selected.value);
			rows[index] = { ...rows[index], label: choices.labels.get(value) ?? value };
		} else if (value && !selected && !isFollow(value)) {
			// The catalog can be partial during refresh. Keep the stored value visible only in
			// its own field, without clearing the draft or making it a new choice elsewhere.
			rows.unshift({ value, label: invalid ? t("modelFlow.unavailable") : value, disabled: true });
		}
		return rows;
	}, [choices, role, selected, value, invalid, t]);
	const selectSource = (next: string) => {
		setSourceFor(undefined);
		onChange(next);
	};
	return (
		<>
			<Group align="flex-end" wrap="nowrap" gap={4}>
				<Select
					flex={1}
					miw={0}
					label={label}
					description={description}
					error={invalid ? t("modelSettingsUnavailable") : undefined}
					data={options}
					value={(selected?.value ?? value) || null}
					placeholder={
						inheritParent
							? t("subagentModelInherit")
							: role === "default"
								? tn("followDefaultUnset")
								: undefined
					}
					allowDeselect={false}
					clearable={inheritParent}
					searchable
					filter={choices.filter}
					limit={MODEL_SELECT_OPTION_LIMIT}
					nothingFoundMessage={tn("noModelMatches")}
					onChange={(next) => {
						if (next) onChange(next);
						else if (inheritParent) onChange("");
					}}
					renderOption={({ option, checked }) => {
						const model = choices.byValue.get(option.value);
						return (
							<Group gap={4} wrap="nowrap" w="100%">
								{checked && <IconCheck size={14} style={{ flexShrink: 0 }} />}
								<Text size="sm" flex={1} style={{ overflowWrap: "anywhere" }}>
									{option.label}
								</Text>
								{model?.autoSources && (
									<Button
										variant="subtle"
										size="compact-xs"
										rightSection={<IconChevronRight size={12} />}
										aria-label={t("modelSettingsSources", { model: model.label })}
										onClick={(event) => {
											event.stopPropagation();
											setSourceFor(model.value);
										}}
									>
										{t("modelSettingsSourceCount", { count: model.autoSources.length })}
									</Button>
								)}
							</Group>
						);
					}}
				/>
				{selected?.autoSources && (
					<ActionIcon
						variant="subtle"
						size="lg"
						title={t("modelSettingsSources", { model: selected.label })}
						aria-label={t("modelSettingsSources", { model: selected.label })}
						onClick={() => setSourceFor(selected.value)}
					>
						<IconRoute size={16} />
					</ActionIcon>
				)}
			</Group>
			{inspecting && (
				<Modal
					opened
					onClose={() => setSourceFor(undefined)}
					centered
					size="sm"
					title={t("modelSettingsSources", { model: inspecting.label })}
				>
					<Stack gap={4}>
						{[inspecting, ...modelSources(inspecting, choices.concrete)].map((source) => (
							<Button
								key={source.value}
								justify="space-between"
								variant={source.value === value ? "light" : "subtle"}
								rightSection={source.value === value ? <IconCheck size={14} /> : undefined}
								disabled={choices.unavailable.has(source.value)}
								onClick={() => selectSource(source.value)}
								title={source.value}
							>
								{source === inspecting ? t("modelFlow.auto") : choices.fixedLabel(source)}
								{choices.unavailable.has(source.value) && ` · ${t("modelFlow.unavailable")}`}
							</Button>
						))}
					</Stack>
				</Modal>
			)}
		</>
	);
}

export function ModelsSection(props: ModelsSectionProps) {
	const { settings: is, children, catalogStatus, catalogMissingModels } = props;
	const { t } = useTranslation("settings");
	const { t: tn } = useTranslation("narrator");
	const [migrationOpened, setMigrationOpened] = useState(false);
	const choices = useModelChoices(props);
	const { subagentAllowedModels: pools, subagentModelReasoningEfforts: efforts } = is;
	const effortPools = SUBAGENT_POOL_TYPES.map((type) => ({
		type,
		models: (pools[type] ?? []).filter((model) => parseModelSelection(model)),
	}));
	const fixedCount = effortPools.reduce(
		(count, { type, models }) =>
			count + models.filter((model) => isSubagentReasoningEffort(efforts[type]?.[model])).length,
		0,
	);
	const changePoolModels = (type: SubagentPoolType, selected: string[]) => {
		is.setSubagentAllowedModels({ ...pools, [type]: selected });
		const next = removeDeselectedPoolEfforts(efforts, type, pools[type] ?? [], selected);
		if (next !== efforts) is.setSubagentModelReasoningEfforts(next);
	};
	const missingPinAlert = (value: string, role: "default" | "summary") => {
		const entry = catalogMissingModels?.find((model) => model.value === value);
		const missing = entry && (!entry.pinnedAs?.length || entry.pinnedAs.includes(role));
		if (!missing && !choices.unavailable.has(value)) return null;
		return (
			<Alert color="orange" variant="light" mt={4} p="xs">
				{missing
					? tn("modelCatalogMissingHint", {
							roles: role === "default" ? t("defaultModel") : t("summaryModel"),
						})
					: t("modelFlow.noSource")}
			</Alert>
		);
	};
	return (
		<Stack>
			<SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
				<div>
					<RoleModelSelect
						choices={choices}
						modelRole="default"
						label={t("defaultModel")}
						value={isFollow(is.defaultModel) ? "" : is.defaultModel}
						onChange={is.setDefaultModel}
					/>
					{missingPinAlert(is.defaultModel, "default")}
				</div>
				<div>
					<RoleModelSelect
						choices={choices}
						modelRole="summary"
						label={t("summaryModel")}
						value={
							!is.summaryModel || is.summaryModel === FOLLOW_SUMMARY_MODEL
								? FOLLOW_DEFAULT_MODEL
								: is.summaryModel
						}
						onChange={is.setSummaryModel}
					/>
					{missingPinAlert(is.summaryModel, "summary")}
				</div>
			</SimpleGrid>
			<RoutingControls choices={choices} />
			<Divider />
			{children}
			<Accordion
				keepMounted={false}
				chevronSize={15}
				styles={{
					label: { fontSize: "var(--mantine-font-size-sm)" },
					control: { paddingInline: 6 },
				}}
			>
				<Accordion.Item value="roles">
					<Accordion.Control>{t("modelSettingsOtherRoles")}</Accordion.Control>
					<Accordion.Panel>
						<Stack gap="sm">
							<Select
								label={t("agentDefaultReasoningEffort")}
								description={t("modelSettingsEffortHint")}
								data={["auto", ...REASONING_EFFORT_VALUES].map((value) => ({
									value,
									label: tn(`reasoning_${value}`),
								}))}
								value={is.agentDefaultReasoningEffort || "auto"}
								allowDeselect={false}
								onChange={(v) => is.setAgentDefaultReasoningEffort(v === "auto" ? "" : (v ?? ""))}
							/>
							<RoleModelSelect
								choices={choices}
								label={t("translationModel")}
								description={t("translationModelDesc")}
								value={is.translationModel}
								onChange={is.setTranslationModel}
							/>
							<Switch
								label={t("translateReasoning")}
								description={t("translateReasoningDesc")}
								checked={is.translateReasoning}
								onChange={(e) => is.setTranslateReasoning(e.currentTarget.checked)}
							/>
							<RoleModelSelect
								choices={choices}
								label={t("promptOptimizeModel")}
								description={t("promptOptimizeModelDesc")}
								value={is.promptOptimizeModel}
								onChange={is.setPromptOptimizeModel}
							/>
							<NumberInput
								label={t("promptOptimizeContextMaxMessages")}
								description={t("promptOptimizeContextMaxMessagesDesc")}
								value={is.promptOptimizeContextMaxMessages}
								onChange={(v) =>
									is.setPromptOptimizeContextMaxMessages(
										typeof v === "number" ? v : PROMPT_OPTIMIZE_CONTEXT_MESSAGES.default,
									)
								}
								min={PROMPT_OPTIMIZE_CONTEXT_MESSAGES.min}
								max={PROMPT_OPTIMIZE_CONTEXT_MESSAGES.max}
								step={1}
								clampBehavior="strict"
								allowDecimal={false}
							/>
							<Stack gap={4}>
								<Text size="sm" fw={500}>
									{t("reasoningEffortBlocklist")}
								</Text>
								<Text size="xs" c="dimmed">
									{t("modelSettingsBlocklistHint")}
								</Text>
								<CmdListEditor
									commands={is.reasoningEffortBlocklist}
									onChange={is.setReasoningEffortBlocklist}
									mode="whitelist"
									labels={{
										empty: t("modelSettingsBlocklistEmpty"),
										add: t("reasoningEffortBlocklistAdd"),
										placeholder: t("reasoningEffortBlocklistPlaceholder"),
									}}
								/>
							</Stack>
						</Stack>
					</Accordion.Panel>
				</Accordion.Item>
				<Accordion.Item value="subagents">
					<Accordion.Control>{t("subagentModels")}</Accordion.Control>
					<Accordion.Panel>
						<Stack gap="xs">
							<Text size="xs" c="dimmed">
								{t("subagentModelsDesc")}
							</Text>
							{(
								[
									["subagentExploreModel", is.subagentExploreModel, is.setSubagentExploreModel],
									["subagentPlanModel", is.subagentPlanModel, is.setSubagentPlanModel],
									["subagentSearchModel", is.subagentSearchModel, is.setSubagentSearchModel],
									["subagentReviewModel", is.subagentReviewModel, is.setSubagentReviewModel],
								] as const
							).map(([key, value, setValue]) => (
								<RoleModelSelect
									key={key}
									choices={choices}
									label={t(key)}
									inheritParent
									value={value}
									onChange={setValue}
								/>
							))}
						</Stack>
					</Accordion.Panel>
				</Accordion.Item>
				<Accordion.Item value="pools">
					<Accordion.Control>{t("subagentAllowedModels")}</Accordion.Control>
					<Accordion.Panel>
						<Stack gap="xs">
							<Text size="xs" c="dimmed">
								{t("subagentAllowedModelsDesc")}
							</Text>
							{SUBAGENT_POOL_TYPES.map((type) => {
								const selected = pools[type] ?? [];
								const missing = selected.filter(
									(value) => !isFollow(value) && !choices.byValue.has(value),
								);
								// Keep unavailable restrictions removable. An empty pool would grant every model.
								const extra = [...new Set(missing)].map((value) => ({
									value,
									label: parseModelSelection(value) ? value : t("modelFlow.unavailable"),
								}));
								return (
									<MultiSelect
										key={type}
										label={t(POOL_LABELS[type])}
										error={
											missing.some((value) => !parseModelSelection(value))
												? t("modelSettingsPoolUnavailable")
												: undefined
										}
										data={extra.length ? [...choices.poolRows, ...extra] : choices.poolRows}
										searchable
										filter={choices.filter}
										limit={MODEL_SELECT_OPTION_LIMIT}
										clearable
										placeholder={t("subagentAllowedModelsPlaceholder")}
										value={selected}
										onChange={(v) => changePoolModels(type, v)}
									/>
								);
							})}
							<SubagentReasoningEffortSection
								count={fixedCount}
								help={t("subagentPoolReasoningEffortHelp")}
							>
								{effortPools.map(
									({ type, models }) =>
										models.length > 0 && (
											<Stack key={type} gap={6}>
												<Text size="xs" fw={600}>
													{tn(`details.subagentType_${type}`)}
												</Text>
												{models.map((model) => (
													<SubagentReasoningEffortSelect
														key={model}
														model={model}
														value={efforts[type]?.[model]}
														onChange={(effort) =>
															is.setSubagentModelReasoningEfforts(
																setPoolReasoningEffort(efforts, type, model, effort),
															)
														}
													/>
												))}
											</Stack>
										),
								)}
							</SubagentReasoningEffortSection>
						</Stack>
					</Accordion.Panel>
				</Accordion.Item>
				<Accordion.Item value="migration">
					<Accordion.Control>{t("modelSettingsMigration")}</Accordion.Control>
					<Accordion.Panel>
						<Stack gap="sm">
							<Text size="xs" c="dimmed">
								{t("brokenModelMigrationEntryDesc")}
							</Text>
							<Button variant="light" onClick={() => setMigrationOpened(true)}>
								{t("brokenModelMigrationEntry")}
							</Button>
						</Stack>
					</Accordion.Panel>
				</Accordion.Item>
				<Accordion.Item value="catalog">
					<Accordion.Control>{t("modelSettingsMaintenance")}</Accordion.Control>
					<Accordion.Panel>{catalogStatus}</Accordion.Panel>
				</Accordion.Item>
			</Accordion>
			{migrationOpened && (
				<Suspense fallback={null}>
					<BrokenModelMigrationModal
						opened={migrationOpened}
						onClose={() => setMigrationOpened(false)}
					/>
				</Suspense>
			)}
		</Stack>
	);
}
