import {
	Accordion,
	Alert,
	Badge,
	Button,
	Group,
	Loader,
	Modal,
	Radio,
	Stack,
	Text,
	UnstyledButton,
} from "@mantine/core";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../../hooks/useAuth";
import {
	invalidateModelCatalog,
	useModelDescription,
	useModelDescriptions,
} from "../../../hooks/useModelCatalog";
import { useAllModels } from "../../../hooks/useModels";
import { RUNTIME_SETTINGS_QUERY_KEY } from "../../../hooks/useRuntimeSettings";
import { api } from "../../../lib/api";
import { isAutoModelOptionValue, type ModelOption } from "../../../lib/constants";
import { isModelUnavailable, modelSources, modelSourceStatus } from "../../../lib/model-groups";
import { previewModelSource } from "../../../lib/model-routing";
import { modelProviderPrefix } from "../../../lib/model-search";
import { Z } from "../../../lib/z-index";
import { formatWindow } from "../../providers/ContextWindowField";
import { MODEL_PROTOCOL_OPTIONS, ModelProtocolSelect } from "../../providers/ModelProtocolSelect";
import type { CustomApiProtocol } from "../../providers/types";
import type { ModelEditField } from "../../settings/ModelOverrideBasics";
import { ModelOverrideEditor } from "../../settings/ModelOverrideEditor";
import { ModelBillingDetails } from "./ModelBillingDetails";

const CreateNarratorModal = lazy(() =>
	import("../CreateNarratorModal").then((m) => ({ default: m.CreateNarratorModal })),
);
const ModelTestDialog = lazy(() =>
	import("../../providers/ModelTestDialog").then((m) => ({ default: m.ModelTestDialog })),
);

interface DetailsProps {
	model: ModelOption | null;
	opened: boolean;
	onClose: () => void;
	/** An explicitly requested concrete source, not a change to the session's selection. */
	initialEditModel?: string;
	initialEditField?: ModelEditField;
	observedModel?: string;
	onUseModel?: (value: string) => void;
	onSetAsDefaultModel?: (value: string) => void;
	onSetAsSummaryModel?: (value: string) => void;
	/** Hidden or retired entries remain inspectable. */
	readOnlySelection?: boolean;
	hasUnsavedChanges?: boolean;
	defaultModel?: string;
	summaryModel?: string;
}

/** Keep the existing entry point for the picker and provider list. No catalog reads while closed. */
export function ModelPriceModal(props: DetailsProps) {
	if (!props.opened || !props.model) return null;
	return <Details key={props.model.value} {...props} model={props.model} />;
}

function Details({
	model,
	onClose,
	initialEditModel,
	initialEditField,
	observedModel,
	onUseModel,
	onSetAsDefaultModel,
	onSetAsSummaryModel,
	readOnlySelection,
	hasUnsavedChanges,
	defaultModel,
	summaryModel,
}: DetailsProps & { model: ModelOption }) {
	const { t } = useTranslation("settings");
	const { t: tn } = useTranslation("narrator");
	const { data: user } = useCurrentUser();
	const admin = user?.role === "admin";
	const {
		allModels,
		autoModels,
		settingsData,
		providerLabels,
		readiness,
		defaultModelValue,
		summaryModelValue,
		modelsLoading,
		modelsError,
		autoModelsLoading,
		autoModelsError,
		hiddenModels,
		disabledProviders,
	} = useAllModels();
	const navigate = useNavigate();
	const [selection, setSelection] = useState(model.value);
	// undefined follows the shortcut; null means Back returned to the regular details page.
	const [editTarget, edit] = useState<string | null>();
	const [testing, test] = useState<string>();
	const [creating, create] = useState<string>();
	const byValue = useMemo(() => new Map(allModels.map((m) => [m.value, m])), [allModels]);
	const auto = autoModels.find(
		(row) =>
			row.value === model.value ||
			row.autoSources?.some((s) => s.value === model.value) ||
			row.manualSources?.includes(model.value),
	);
	const logical = auto ?? model;
	// An unresolved role or auto reference must never become the key of a connection override.
	const sources = useMemo(
		() =>
			auto
				? modelSources(auto, byValue)
				: modelProviderPrefix(model.value)
					? modelSources(model, byValue)
					: [],
		[auto, byValue, model],
	);
	const observed = sources.find((s) => s.value === observedModel);
	// A preview predicts the next route, but it is not permission to edit that connection.
	const shortcut = modelProviderPrefix(initialEditModel)
		? initialEditModel
		: initialEditField
			? modelProviderPrefix(model.value)
				? model.value
				: observed?.value
			: undefined;
	const editing = editTarget === undefined ? shortcut : editTarget;
	const choosingSource = !!initialEditField && editTarget === undefined && !editing;
	const descriptions = useModelDescriptions(
		editing || choosingSource ? [] : sources.map((s) => s.value),
	);
	const status = (s: ModelOption) =>
		disabledProviders.has(s.provider ?? "") ? "unavailable" : modelSourceStatus(s, readiness);
	const usable = (s: ModelOption) => !isModelUnavailable(status(s)) && !hiddenModels.has(s.value);
	const automatic = selection === auto?.value;
	const preview = auto ? previewModelSource(auto, observed?.provider) : undefined;
	const expected =
		preview?.reason === "unavailable"
			? undefined
			: sources.find((s) => s.value === preview?.value && usable(s));
	const chosen = automatic ? expected : sources.find((s) => s.value === selection);
	const allowed = !readOnlySelection && chosen && usable(chosen);
	const showRouteChoice = auto && (sources.length > 1 || model.value !== auto.value);
	const applySelection = (v: string) => {
		if (onUseModel) {
			onUseModel(v);
			onClose();
		} else create(v);
	};
	const assign = (cb: (v: string) => void) => {
		cb(selection);
		onClose();
	};
	const sourceName = (s: ModelOption) => providerLabels[s.provider ?? ""] || s.provider || s.value;
	const missing = isAutoModelOptionValue(model.value) && !auto;
	if (creating)
		return (
			<Suspense fallback={<Loader size="sm" />}>
				<CreateNarratorModal
					opened
					initialModel={creating}
					onClose={onClose}
					onCreated={({ id }) =>
						void navigate({ to: "/narrators/$narratorId", params: { narratorId: id } })
					}
				/>
			</Suspense>
		);
	if (testing)
		return (
			<Suspense fallback={<Loader size="sm" />}>
				<ModelTestDialog opened modelValue={testing} onClose={() => test(undefined)} />
			</Suspense>
		);
	if (editing && modelProviderPrefix(editing))
		return (
			<SourceSettings
				key={editing}
				model={editing}
				displayName={`${logical.label} · ${sourceName(sources.find((s) => s.value === editing) ?? model)}`}
				settingsData={settingsData}
				initialEditField={initialEditField}
				admin={admin}
				onClose={onClose}
				onBack={() => edit(null)}
				onTest={() => test(editing)}
			/>
		);
	return (
		<Modal
			opened
			onClose={onClose}
			centered
			size="lg"
			zIndex={Z.modal}
			title={<Text fw={600}>{logical.label}</Text>}
		>
			<Stack gap="sm">
				{modelsError && <Alert color="red">{modelsError.message}</Alert>}
				{missing && autoModelsError && <Alert color="orange">{autoModelsError.message}</Alert>}
				{modelsLoading || (missing && autoModelsLoading) ? (
					<Loader size="sm" />
				) : !sources.length ? (
					<Text size="sm" c="dimmed">
						{t("modelFlow.noSource")}
					</Text>
				) : choosingSource ? (
					<>
						<Text size="sm" fw={500}>
							{tn("modelChooseEditSource")} ·{" "}
							{t(
								initialEditField === "reasoningLevels"
									? "catalog.editor.available"
									: "catalog.editor.contextWindow",
							)}
						</Text>
						{sources.map((source) => (
							<UnstyledButton
								key={source.value}
								p="xs"
								style={{
									border: "1px solid var(--mantine-color-default-border)",
									borderRadius: "var(--mantine-radius-sm)",
								}}
								onClick={() => edit(source.value)}
							>
								<Text size="sm" fw={500}>
									{sourceName(source)}
								</Text>
								<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
									{source.value}
								</Text>
							</UnstyledButton>
						))}
					</>
				) : (
					<>
						<Group gap="xs">
							<Text size="sm" fw={500}>
								{t("modelFlow.sources")}
							</Text>
							{chosen && (
								<Text size="xs" c="dimmed">
									{t(automatic ? "modelFlow.expected" : "modelFlow.pinned", {
										name: sourceName(chosen),
									})}
								</Text>
							)}
						</Group>
						<Radio.Group
							value={selection}
							onChange={setSelection}
							aria-label={t("modelFlow.sources")}
						>
							<Stack gap={0}>
								{showRouteChoice && (
									<Radio
										size="sm"
										p="xs"
										value={auto.value}
										label={t("modelFlow.auto")}
										disabled={!expected}
										styles={{
											root: {
												background: automatic ? "var(--mantine-color-indigo-light)" : undefined,
											},
											body: { alignItems: "center" },
											labelWrapper: { flex: 1 },
											label: { display: "block", cursor: "pointer" },
										}}
									/>
								)}
								{sources.map((s, index) => {
									const info = descriptions[index]?.data;
									const fields = info?.effective;
									const tiers = fields?.reasoningLevels?.value.filter(
										(level) => level !== "none" || fields.canDisableReasoning?.value !== false,
									);
									const price = fields?.prices?.value;
									const facts = [
										fields?.contextWindow &&
											fields.contextWindow.origin !== "default" &&
											formatWindow(fields.contextWindow.value),
										fields?.inputModalities?.value.includes("image") && t("catalog.modality.image"),
										fields?.nativeSearch?.value && t("modelFlow.web"),
										auto?.autoSources?.find((entry) => entry.value === s.value)?.subscription
											? tn("autoSourceSubscription")
											: price?.input != null && price.output != null
												? t("modelFlow.rates", { input: price.input, output: price.output })
												: null,
									].filter(Boolean);
									const last = observedModel === s.value;
									const text = (
										<Stack gap={2} miw={0}>
											<Group gap={6}>
												<Text size="sm" fw={500}>
													{sourceName(s)}
												</Text>
												<Badge
													size="xs"
													variant="light"
													color={
														status(s) === "ready"
															? "teal"
															: status(s) === "unknown"
																? "gray"
																: "orange"
													}
												>
													{t(`modelFlow.${status(s)}`)}
												</Badge>
												{auto?.manualSources?.includes(s.value) && (
													<Badge size="xs" variant="light" color="gray">
														{tn("modelMenuManualOnly")}
													</Badge>
												)}
												{last && (
													<Badge size="xs" variant="light">
														{t("modelFlow.last")}
													</Badge>
												)}
											</Group>
											{facts.length > 0 && <Text size="xs">{facts.join(" · ")}</Text>}
											{tiers && (
												<Text size="xs" c="dimmed">
													{t("modelFlow.efforts", {
														values:
															[
																...new Set([
																	...(fields?.canDisableReasoning?.value ? ["none"] : []),
																	...tiers,
																]),
															]
																.map((level) => tn(`reasoning_${level}`, { defaultValue: level }))
																.join(" / ") || t("catalog.none"),
													})}
												</Text>
											)}
											{descriptions[index]?.error && (
												<Text c="red" size="xs">
													{descriptions[index].error?.message}
												</Text>
											)}
										</Stack>
									);
									return (
										<Group
											key={s.value}
											p="xs"
											gap="xs"
											wrap="nowrap"
											style={{
												borderBottom: "1px solid var(--mantine-color-default-border)",
												background:
													selection === s.value && sources.length > 1
														? "var(--mantine-color-indigo-light)"
														: undefined,
											}}
										>
											{showRouteChoice ? (
												<Radio
													size="sm"
													value={s.value}
													disabled={!usable(s)}
													label={text}
													style={{ flex: 1, minWidth: 0 }}
													styles={{
														body: { alignItems: "center" },
														labelWrapper: { minWidth: 0, flex: 1 },
														label: { display: "block", cursor: "pointer" },
													}}
												/>
											) : (
												<UnstyledButton
													style={{ flex: 1, minWidth: 0 }}
													onClick={() => edit(s.value)}
												>
													{text}
												</UnstyledButton>
											)}
											<Button variant="subtle" size="compact-xs" onClick={() => edit(s.value)}>
												{admin ? t("modelFlow.configure") : t("modelFlow.parameters")}
											</Button>
										</Group>
									);
								})}
							</Stack>
						</Radio.Group>
						{!allowed && !readOnlySelection && (
							<Text c="orange" size="sm">
								{t("modelFlow.noSource")}
							</Text>
						)}
						{chosen && (
							<Accordion keepMounted={false} variant="default" chevronSize={14}>
								<Accordion.Item value="billing">
									<Accordion.Control py={0}>
										<Text size="sm">{t("modelFlow.billing")}</Text>
									</Accordion.Control>
									<Accordion.Panel>
										<ModelBillingDetails key={chosen.value} model={chosen} onClose={onClose} />
									</Accordion.Panel>
								</Accordion.Item>
							</Accordion>
						)}
						{!readOnlySelection && (
							<Group justify="space-between" gap="xs">
								<Group gap={6}>
									{admin && onSetAsDefaultModel && (
										<Button
											variant="light"
											size="xs"
											disabled={!allowed || selection === (defaultModel ?? defaultModelValue)}
											onClick={() => assign(onSetAsDefaultModel)}
										>
											{selection === (defaultModel ?? defaultModelValue)
												? t("modelFlow.default")
												: tn("setAsDefaultModel")}
										</Button>
									)}
									{admin && onSetAsSummaryModel && (
										<Button
											variant="subtle"
											size="xs"
											disabled={!allowed || selection === (summaryModel ?? summaryModelValue)}
											onClick={() => assign(onSetAsSummaryModel)}
										>
											{tn("setAsSummaryModel")}
										</Button>
									)}
								</Group>
								<Button
									size="xs"
									disabled={!allowed || !!hasUnsavedChanges}
									onClick={() => applySelection(selection)}
								>
									{t(onUseModel ? "modelFlow.use" : "modelFlow.create")}
								</Button>
							</Group>
						)}
						{hasUnsavedChanges && (
							<Text size="xs" c="dimmed">
								{t("modelFlow.unsaved")}
							</Text>
						)}
					</>
				)}
			</Stack>
		</Modal>
	);
}

function SourceSettings({
	model,
	displayName,
	settingsData,
	initialEditField,
	admin,
	onBack,
	onClose,
	onTest,
}: {
	model: string;
	displayName: string;
	settingsData: ReturnType<typeof useAllModels>["settingsData"];
	initialEditField?: ModelEditField;
	admin: boolean;
	onBack: () => void;
	onClose: () => void;
	onTest: () => void;
}) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const { data } = useModelDescription(model, true, true);
	const protocol: CustomApiProtocol | null =
		settingsData?.agent?.modelProtocolOverrides?.[model] ??
		settingsData?.agent?.modelProtocols?.[model] ??
		null;
	const [draft, set] = useState<{
		expected: CustomApiProtocol | null;
		next: CustomApiProtocol | null;
	}>();
	const options = MODEL_PROTOCOL_OPTIONS.filter((p) => data?.protocols?.includes(p));
	const value = draft ? draft.next : protocol;
	const change = (next: CustomApiProtocol | null) =>
		set({ expected: draft ? draft.expected : protocol, next });
	const save = async () => {
		if (!draft) return;
		try {
			const next = await api.updateSettings({
				modelProtocolChange: { model, protocol: draft.next, expected: draft.expected },
			});
			qc.setQueryData(["settings"], next);
			await Promise.all([
				invalidateModelCatalog(qc),
				qc.invalidateQueries({ queryKey: RUNTIME_SETTINGS_QUERY_KEY }),
				qc.invalidateQueries({ queryKey: ["admin", "settings"] }),
			]);
			set(undefined);
		} catch (error) {
			void qc.invalidateQueries({ queryKey: ["settings"] });
			throw new Error(
				t("modelFlow.protocolFailed", {
					error: error instanceof Error ? error.message : String(error),
				}),
			);
		}
	};
	return (
		<ModelOverrideEditor
			model={model}
			displayName={displayName}
			initialEditField={initialEditField}
			opened
			onBack={onBack}
			onClose={onClose}
			onTest={admin ? onTest : undefined}
			extraSettings={
				admin && settingsData && data?.protocols && (options.length > 0 || protocol)
					? {
							control: (
								<Stack gap={4}>
									<Text size="sm" fw={500}>
										{t("modelProtocol")}
									</Text>
									<ModelProtocolSelect
										value={value}
										onChange={change}
										protocols={options}
										dropdownZIndex={Z.modal + 2}
									/>
								</Stack>
							),
							dirty: !!draft && draft.next !== draft.expected,
							canReset: value !== null,
							save,
							reset: () => change(null),
						}
					: undefined
			}
		/>
	);
}
