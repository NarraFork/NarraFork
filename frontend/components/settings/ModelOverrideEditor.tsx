import {
	Accordion,
	ActionIcon,
	Alert,
	Badge,
	Button,
	Group,
	Loader,
	Modal,
	MultiSelect,
	SegmentedControl,
	SimpleGrid,
	Stack,
	Switch,
	Text,
	TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { TimeOfUsePriceGroup } from "@shared/model-catalog/card";
import {
	isEmptyOverride,
	MODALITIES,
	type ModelOverride,
	normalizeOverride,
	type OverrideField,
	OverrideValidationError,
	PRICE_FIELDS,
	TOOL_LOADING_MODES,
} from "@shared/model-catalog/override";
import type { FieldOrigin, ModelDescription } from "@shared/model-catalog/schema/api";
import { IconArrowLeft } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useAuth";
import { useModelDescription, useSetModelOverride } from "../../hooks/useModelCatalog";
import { ApiError } from "../../lib/api/client";
import { formatLocaleNumber } from "../../lib/intl-format";
import { Z } from "../../lib/z-index";
import {
	asDraft,
	asOverride,
	inheritedFields,
	type ModelEditField,
	ModelOverrideBasics,
	type OverrideDraft,
	withAvailableDefault,
} from "./ModelOverrideBasics";

type Scope = "connection" | "model";

const ORIGIN_COLOR: Record<FieldOrigin, string> = {
	catalog: "gray",
	upstream: "cyan",
	provider: "grape",
	model: "indigo",
	connection: "blue",
	default: "yellow",
};

export function OriginBadge({ origin }: { origin: FieldOrigin }) {
	const { t } = useTranslation("settings");
	return (
		<Badge size="xs" variant="light" color={ORIGIN_COLOR[origin]}>
			{t(`catalog.origin.${origin}`)}
		</Badge>
	);
}

/** How an effective value reads in the editor and the models table. */
export function formatFieldValue(
	field: OverrideField,
	value: unknown,
	t: (key: string) => string,
): string {
	if (value === undefined || value === null) return t("catalog.notSet");
	if (typeof value === "number") return formatLocaleNumber(value);
	if (typeof value === "boolean") return value ? t("catalog.yes") : t("catalog.no");
	if (Array.isArray(value)) {
		if (!value.length) return t("catalog.none");
		return field === "inputModalities"
			? value.map((m) => t(`catalog.modality.${m}`)).join(" · ")
			: value.join(" · ");
	}
	if (field === "prices" && typeof value === "object")
		return PRICE_FIELDS.filter((f) => (value as Record<string, string>)[f] !== undefined)
			.map((f) => `${t(`catalog.price.${f}`)} $${(value as Record<string, string>)[f]}`)
			.join(" · ");
	return String(value);
}

/** Catalog time-of-use quotes are informational, never effective override values. */
export function TimeOfUsePrices({ groups }: { groups?: TimeOfUsePriceGroup[] }) {
	const { t } = useTranslation("settings");
	if (!groups?.length) return null;
	return (
		<Stack gap={4}>
			{groups.map(({ tier, rows }) => (
				<div key={tier}>
					<Text size="xs" fw={500}>
						{t(`card.tiers.${tier}`)}
					</Text>
					{rows.map((row) => {
						const parts = [t(`card.components.${row.component}`)];
						if (row.modality !== "text") parts.push(t(`card.modalities.${row.modality}`));
						if (row.cacheDuration === "1h") parts.push(t("card.cache.1h"));
						if (row.thresholdTokens !== null)
							parts.push(t("catalog.aboveTokens", { count: row.thresholdTokens }));
						const unit =
							row.unit === "token"
								? t("card.perTokens", { count: row.displayQuantity / 1_000_000 })
								: t(`card.units.${row.unit}`);
						return (
							<Text key={row.key} size="xs">
								{parts.join(" · ")}:{" "}
								{row.displayRate === null
									? t("catalog.unknown")
									: `${row.displayRate} ${row.currency} / ${unit}`}
							</Text>
						);
					})}
				</div>
			))}
			<Text size="xs" c="dimmed">
				{t("catalog.timeOfUseNote")}
			</Text>
		</Stack>
	);
}

function AdvancedFields({
	info,
	draft,
	onChange,
	disabled,
}: {
	info: ModelDescription;
	draft: OverrideDraft;
	onChange: (next: OverrideDraft) => void;
	disabled: boolean;
}) {
	const { t } = useTranslation("settings");
	const effective = (field: OverrideField, label = t(`catalog.field.${field}`)) => {
		const current = info.effective[field];
		return (
			<Group key={field} gap={6} wrap="nowrap">
				<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
					{label}: {formatFieldValue(field, current?.value, t)}
				</Text>
				{current && <OriginBadge origin={current.origin} />}
			</Group>
		);
	};
	const row = <K extends "nativeSearch" | "inputModalities" | "prices" | "toolLoadingModes">(
		field: K,
		fallback: ModelOverride[K],
		input: ReactNode,
	) => {
		const customized = draft[field] !== undefined;
		return (
			<Stack gap={4} data-model-field={field}>
				<Group justify="space-between" wrap="nowrap" gap="xs">
					<Text size="sm" fw={500}>
						{t(`catalog.field.${field}`)}
					</Text>
					<Switch
						size="xs"
						label={t("catalog.customize")}
						aria-label={`${t("catalog.customize")} ${t(`catalog.field.${field}`)}`}
						checked={customized}
						disabled={disabled}
						onChange={(event) =>
							onChange({
								...draft,
								[field]: event.currentTarget.checked
									? (info.effective[field]?.value ?? fallback)
									: undefined,
							})
						}
					/>
				</Group>
				{effective(field, t("catalog.effective"))}
				{customized && input}
			</Stack>
		);
	};
	return (
		<>
			<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
				{row(
					"inputModalities",
					["text"],
					<MultiSelect
						size="xs"
						aria-label={t("catalog.field.inputModalities")}
						disabled={disabled}
						comboboxProps={{ zIndex: Z.modal + 2 }}
						data={MODALITIES.map((m) => ({ value: m, label: t(`catalog.modality.${m}`) }))}
						value={draft.inputModalities ?? []}
						onChange={(value) =>
							onChange({ ...draft, inputModalities: value as ModelOverride["inputModalities"] })
						}
					/>,
				)}
				{row(
					"nativeSearch",
					false,
					<Switch
						size="sm"
						disabled={disabled}
						label={t("catalog.supported")}
						checked={draft.nativeSearch ?? false}
						onChange={(event) => onChange({ ...draft, nativeSearch: event.currentTarget.checked })}
					/>,
				)}
			</SimpleGrid>
			{row(
				"toolLoadingModes",
				[],
				<MultiSelect
					size="xs"
					aria-label={t("catalog.field.toolLoadingModes")}
					description={t("catalog.toolLoadingHint")}
					disabled={disabled}
					comboboxProps={{ zIndex: Z.modal + 2 }}
					data={TOOL_LOADING_MODES.map((mode) => ({ value: mode, label: mode }))}
					value={draft.toolLoadingModes ?? []}
					onChange={(value) =>
						onChange({ ...draft, toolLoadingModes: value as ModelOverride["toolLoadingModes"] })
					}
				/>,
			)}
			{row(
				"prices",
				{},
				<SimpleGrid cols={{ base: 2, sm: 4 }} spacing="xs">
					{PRICE_FIELDS.map((field) => (
						<TextInput
							key={field}
							size="xs"
							label={t(`catalog.price.${field}`)}
							leftSection="$"
							inputMode="decimal"
							disabled={disabled}
							value={draft.prices?.[field] ?? ""}
							onChange={(event) =>
								onChange({
									...draft,
									prices: { ...draft.prices, [field]: event.currentTarget.value.trim() },
								})
							}
						/>
					))}
				</SimpleGrid>,
			)}
			<TimeOfUsePrices groups={info.timeOfUsePrices} />
			<Stack gap={4}>
				<Text size="sm" fw={500}>
					{t("catalog.effective")}
				</Text>
				{effective("contextWindow")}
				{effective("maxOutputTokens")}
				{effective("reasoningLevels")}
				{effective("canDisableReasoning")}
				{effective("defaultReasoningLevel")}
			</Stack>
		</>
	);
}

/** Normalize before comparing so empty prices and equivalent decimal spellings are not writes. */
function changeFor(draft: OverrideDraft | undefined, saved: ModelOverride = {}) {
	if (!draft) return {};
	try {
		const fields = normalizeOverride(asOverride(draft));
		if (JSON.stringify(fields) === JSON.stringify(normalizeOverride(saved))) return {};
		return { fields: isEmptyOverride(fields) ? null : fields };
	} catch (error) {
		if (!(error instanceof OverrideValidationError)) throw error;
		return { error };
	}
}

interface ModelOverrideEditorProps {
	/** Full model value, `provider:model`. */
	model: string | undefined;
	displayName?: string;
	initialEditField?: ModelEditField;
	opened: boolean;
	onClose: () => void;
	onBack?: () => void;
	onTest?: (dirty: boolean) => void;
	extraSettings?: {
		control: ReactNode;
		dirty: boolean;
		canReset?: boolean;
		save: () => Promise<void>;
		reset: () => void;
	};
}

export function ModelOverrideEditor(props: ModelOverrideEditorProps) {
	if (!props.opened || !props.model) return null;
	return <Editor key={props.model} {...props} model={props.model} />;
}

function Editor({
	model,
	displayName,
	initialEditField,
	opened,
	onClose,
	onBack,
	onTest,
	extraSettings,
}: ModelOverrideEditorProps & { model: string }) {
	const { t, i18n } = useTranslation("settings");
	const { data: user } = useCurrentUser();
	const readOnly = user?.role !== "admin";
	const description = useModelDescription(model, opened, true);
	const info = description.data;
	const save = useSetModelOverride();
	const [selected, setSelected] = useState<Scope>("connection");
	const [drafts, setDrafts] = useState<Partial<Record<Scope, OverrideDraft>>>({});
	const [busy, setBusy] = useState<"test" | "save">();
	const [error, setError] = useState("");
	const disabled = readOnly || !!busy;
	const wideKey = info?.modelWideEditable ? info.catalogModelId : undefined;
	const scope = wideKey ? selected : "connection";
	const wide = wideKey ? (drafts.model ?? asDraft(info?.modelOverride)) : {};
	const draft = scope === "model" ? wide : (drafts.connection ?? asDraft(info?.connectionOverride));
	const inherited =
		scope === "model" ? (info?.modelAutomatic ?? {}) : info ? inheritedFields(info, wide) : {};
	const change = (next: OverrideDraft) => {
		// Only a change to the selectable tiers can invalidate a pending choice. A saved
		// default may legitimately be outside today's inherited tiers; preserve that intent.
		const tiersChanged =
			next.reasoningLevels !== draft.reasoningLevels ||
			next.canDisableReasoning !== draft.canDisableReasoning;
		const updated = {
			...drafts,
			[scope]: tiersChanged ? withAvailableDefault(next, inherited) : next,
		};
		if (tiersChanged && scope === "model" && info && drafts.connection) {
			updated.connection = withAvailableDefault(drafts.connection, inheritedFields(info, next));
		}
		setDrafts(updated);
		setError("");
	};
	const changes = {
		model: changeFor(wideKey ? drafts.model : undefined, info?.modelOverride),
		connection: changeFor(drafts.connection, info?.connectionOverride),
	};
	const wideDirty = changes.model.fields !== undefined || !!changes.model.error;
	const localDirty =
		changes.connection.fields !== undefined || !!changes.connection.error || !!extraSettings?.dirty;
	const dirty = wideDirty || localDirty;
	const invalid = changes.model.error ?? changes.connection.error;
	const resettable =
		Object.values(draft).some((value) => value !== undefined) ||
		(scope === "connection" && (extraSettings?.canReset ?? extraSettings?.dirty));
	const errorMessage = (cause: unknown) => {
		const field =
			cause instanceof OverrideValidationError
				? cause.field
				: cause instanceof ApiError && typeof cause.data?.field === "string"
					? cause.data.field
					: "";
		const key = `catalog.invalid.${field.split(".")[0]}`;
		if (field && i18n.exists(key, { ns: "settings" })) return t(key);
		return cause instanceof Error ? cause.message : String(cause);
	};

	const submit = async (action: "test" | "save") => {
		if (!info || disabled || invalid) return;
		if (!dirty) {
			if (action === "test") onTest?.(false);
			return;
		}
		setError("");
		setBusy(action);
		let stage: Scope | "extra" = "model";
		try {
			// A local default can depend on new model-wide levels. Save in inheritance order.
			for (const target of ["model", "connection"] as const) {
				const key = target === "model" ? wideKey : model;
				const fields = changes[target].fields;
				if (!key || fields === undefined) continue;
				stage = target;
				await save.mutateAsync({ scope: target, key, fields, model });
				setDrafts((previous) => ({ ...previous, [target]: undefined }));
			}
			stage = "extra";
			if (extraSettings?.dirty) await extraSettings.save();
		} catch (cause) {
			setSelected(stage === "model" ? "model" : "connection");
			const message = errorMessage(cause);
			setError(
				stage === "connection" && wideDirty
					? t("catalog.editor.partial", { error: message })
					: message,
			);
			return;
		} finally {
			setBusy(undefined);
		}
		notifications.show({ message: t("catalog.saved"), color: "green" });
		if (action === "test") onTest?.(true);
		else (onBack ?? onClose)();
	};

	return (
		<Modal
			opened={opened}
			onClose={() => {
				if (!busy) onClose();
			}}
			closeButtonProps={{ disabled: !!busy }}
			title={
				<Group wrap="nowrap" gap="xs">
					{onBack && (
						<ActionIcon
							variant="subtle"
							aria-label={t("catalog.editor.back")}
							disabled={!!busy}
							onClick={onBack}
						>
							<IconArrowLeft size={16} />
						</ActionIcon>
					)}
					<Text fw={600} style={{ overflowWrap: "anywhere" }}>
						{t(onBack ? "catalog.editor.title" : "catalog.editorTitle", {
							model: displayName ?? model,
						})}
					</Text>
				</Group>
			}
			size="lg"
			centered
			zIndex={Z.modal + 1}
		>
			{description.isLoading && <Loader size="sm" />}
			{description.error && <Alert color="red">{description.error.message}</Alert>}
			{info && (
				<Stack gap="sm">
					{readOnly && (
						<Alert color="gray" p="xs">
							{t("catalog.readOnly")}
						</Alert>
					)}
					{scope === "model" && (
						<Alert color="indigo" p="xs">
							{t("catalog.editor.wideNotice", { name: info.catalogName ?? wideKey })}
						</Alert>
					)}
					<ModelOverrideBasics
						key={scope}
						initialEditField={scope === "connection" && !readOnly ? initialEditField : undefined}
						draft={draft}
						inherited={inherited}
						legacyModel={
							scope === "model" ||
							(!wide.reasoningLevels && info.effective.reasoningLevels?.origin === "catalog")
								? info.catalogModelId
								: undefined
						}
						limits={scope === "connection" ? info.limits : undefined}
						disabled={disabled}
						onChange={change}
					/>
					<Accordion variant="default">
						<Accordion.Item value="advanced">
							<Accordion.Control>
								<Text size="sm">{t("catalog.editor.advanced")}</Text>
							</Accordion.Control>
							<Accordion.Panel>
								<Stack gap="sm">
									<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
										{displayName && (
											<Text component="span" ff="monospace" display="block">
												{model}
											</Text>
										)}
										{info.catalogModelId
											? t("catalog.matched", { name: info.catalogName ?? info.catalogModelId })
											: t("catalog.unmatched")}
									</Text>
									{wideKey ? (
										<SegmentedControl
											size="xs"
											disabled={!!busy}
											value={scope}
											onChange={(value) => setSelected(value as Scope)}
											data={[
												{ value: "connection", label: t("catalog.scope.connection") },
												{ value: "model", label: t("catalog.origin.model") },
											]}
										/>
									) : info.catalogModelId ? (
										<Text size="xs" c="dimmed">
											{t("catalog.scope.weakHint")}
										</Text>
									) : null}
									{scope === "connection" && extraSettings && !readOnly && (
										<fieldset
											disabled={!!busy}
											style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
										>
											{extraSettings.control}
										</fieldset>
									)}
									<AdvancedFields
										key={scope}
										info={info}
										draft={draft}
										onChange={change}
										disabled={disabled}
									/>
								</Stack>
							</Accordion.Panel>
						</Accordion.Item>
					</Accordion>
					{(scope === "connection" ? wideDirty : localDirty) && (
						<Text size="xs" c="dimmed">
							{wideDirty && localDirty
								? t("catalog.editor.both")
								: t("catalog.editor.pending", {
										scope: t(wideDirty ? "catalog.origin.model" : "catalog.scope.connection"),
									})}
						</Text>
					)}
					{invalid && (
						<Alert color="red" p="xs">
							{t(changes.model.error ? "catalog.origin.model" : "catalog.scope.connection")}:{" "}
							{errorMessage(invalid)}
						</Alert>
					)}
					{error && (
						<Alert color="red" p="xs">
							{error}
						</Alert>
					)}
					{!readOnly && (
						<Group justify="space-between" gap={4}>
							<Button
								variant="subtle"
								size="compact-xs"
								disabled={!resettable || !!busy}
								onClick={() => {
									change({});
									if (scope === "connection") extraSettings?.reset();
								}}
							>
								{t("catalog.editor.reset")}
							</Button>
							<Group gap={6}>
								{!onBack && (
									<Button size="xs" variant="default" disabled={!!busy} onClick={onClose}>
										{t("catalog.cancel")}
									</Button>
								)}
								{onTest && (
									<Button
										size="xs"
										variant="default"
										loading={busy === "test"}
										disabled={!!invalid || !!busy}
										onClick={() => void submit("test")}
									>
										{t(dirty ? "catalog.editor.saveTest" : "catalog.editor.test")}
									</Button>
								)}
								<Button
									size="xs"
									loading={busy === "save"}
									disabled={!!invalid || !!busy || !dirty}
									onClick={() => void submit("save")}
								>
									{t("catalog.save")}
								</Button>
							</Group>
						</Group>
					)}
				</Stack>
			)}
		</Modal>
	);
}
