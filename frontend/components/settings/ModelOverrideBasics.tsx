import {
	Badge,
	Button,
	Checkbox,
	Group,
	NativeSelect,
	NumberInput,
	SimpleGrid,
	Stack,
	Text,
} from "@mantine/core";
import type { ModelOverride } from "@shared/model-catalog/override";
import type { ModelDescription } from "@shared/model-catalog/schema/api";
import {
	displayReasoningEffort,
	localReasoningEffort,
	REASONING_EFFORT_VALUES,
} from "@shared/reasoning-effort";
import { useTranslation } from "react-i18next";
import { useRuntimeSettings } from "../../hooks/useRuntimeSettings";

const budgets = ["contextWindow", "maxOutputTokens"] as const;
type Budget = (typeof budgets)[number];
export type ModelEditField = "contextWindow" | "reasoningLevels";

/** Mantine keeps partial decimals as strings. Three decimal places in K preserve exact token counts. */
export type OverrideDraft = Omit<ModelOverride, Budget> & Partial<Record<Budget, number | string>>;

export function asDraft(fields: ModelOverride = {}): OverrideDraft {
	const draft: OverrideDraft = { ...fields };
	for (const key of budgets) {
		if (fields[key] !== undefined) draft[key] = fields[key] / 1_000;
	}
	return draft;
}

function tokens(value: number | string | undefined) {
	return value === undefined || value === "" ? undefined : Math.round(Number(value) * 1_000);
}

export function asOverride(draft: OverrideDraft): ModelOverride {
	return {
		...draft,
		contextWindow: tokens(draft.contextWindow),
		maxOutputTokens: tokens(draft.maxOutputTokens),
	};
}

function choicesFor(draft: OverrideDraft, inherited: ModelOverride) {
	const levels = draft.reasoningLevels ?? inherited.reasoningLevels;
	const canDisable =
		draft.canDisableReasoning ?? inherited.canDisableReasoning ?? levels?.length !== 0;
	return REASONING_EFFORT_VALUES.filter((level) =>
		level === "none" ? canDisable : !levels || levels.includes(level),
	);
}

/** A change to either layer can invalidate an explicit default in a pending draft. */
export function withAvailableDefault(
	draft: OverrideDraft,
	inherited: ModelOverride,
): OverrideDraft {
	const level = draft.defaultReasoningLevel;
	if (!level) return draft;
	if (
		level === "minimal" &&
		(draft.reasoningLevels ?? inherited.reasoningLevels)?.includes(level)
	) {
		return draft;
	}
	const selected = localReasoningEffort(level, "local-connection");
	const next = selected && choicesFor(draft, inherited).includes(selected) ? selected : undefined;
	return level === next ? draft : { ...draft, defaultReasoningLevel: next };
}

/** A connection without its own settings follows the (possibly still unsaved) model-wide draft. */
export function inheritedFields(info: ModelDescription, wide: OverrideDraft): ModelOverride {
	const base = info.automatic ?? {
		contextWindow: info.effective.contextWindow?.value,
		maxOutputTokens: info.effective.maxOutputTokens?.value,
		reasoningLevels: info.effective.reasoningLevels?.value,
		canDisableReasoning: info.effective.canDisableReasoning?.value,
	};
	return {
		contextWindow: tokens(wide.contextWindow) ?? base.contextWindow,
		maxOutputTokens: tokens(wide.maxOutputTokens) ?? base.maxOutputTokens,
		reasoningLevels: wide.reasoningLevels ?? base.reasoningLevels,
		canDisableReasoning: wide.canDisableReasoning ?? base.canDisableReasoning,
		defaultReasoningLevel: wide.defaultReasoningLevel,
	};
}

export function ModelOverrideBasics({
	draft,
	inherited,
	limits,
	legacyModel,
	initialEditField,
	disabled,
	onChange,
}: {
	initialEditField?: ModelEditField;
	draft: OverrideDraft;
	inherited: ModelOverride;
	limits?: ModelDescription["limits"];
	legacyModel?: string;
	disabled: boolean;
	onChange: (draft: OverrideDraft) => void;
}) {
	const { t } = useTranslation("settings");
	const { t: tn } = useTranslation("narrator");
	const { data: settings } = useRuntimeSettings();
	const choices = choicesFor(draft, inherited);
	const manual = draft.reasoningLevels !== undefined || draft.canDisableReasoning !== undefined;
	const selected = localReasoningEffort(draft.defaultReasoningLevel, "local-connection");
	const retained = selected && !choices.includes(selected) ? selected : undefined;
	const modelDefault = localReasoningEffort(inherited.defaultReasoningLevel, "local-model");
	const desired = modelDefault ?? (settings?.agent.defaultReasoningEffort || "max");
	const resolved = displayReasoningEffort(
		desired,
		choices,
		draft.reasoningLevels ? undefined : legacyModel,
	);
	// Mantine's focus trap reads data-autofocus on open. A cold description can
	// mount these fields afterwards, in which case React must focus the input.
	const focusProps = { autoFocus: true, "data-autofocus": true };
	const label = (level: string) => tn(`reasoning_${level}`);
	const changeChoices = (values?: string[]) => {
		const next: OverrideDraft = {
			...draft,
			reasoningLevels: values
				? REASONING_EFFORT_VALUES.filter((level) => level !== "none" && values.includes(level))
				: undefined,
			canDisableReasoning: values?.includes("none"),
		};
		onChange(next);
	};

	return (
		<>
			<SimpleGrid cols={2} spacing="sm">
				{budgets.map((field) => {
					const automatic = inherited[field];
					const limit = limits?.[field];
					const count = tokens(draft[field]);
					return (
						<Stack key={field} gap={4} data-model-field={field}>
							<NumberInput
								{...(field === initialEditField ? focusProps : {})}
								label={t(`catalog.editor.${field}`)}
								placeholder={
									automatic
										? t("catalog.editor.autoValue", { value: automatic / 1_000 })
										: tn("reasoning_auto")
								}
								min={0.001}
								decimalScale={3}
								suffix="K"
								allowNegative={false}
								clampBehavior="none"
								disabled={disabled}
								value={draft[field] ?? ""}
								onChange={(value) =>
									onChange({ ...draft, [field]: value === "" ? undefined : value })
								}
							/>
							{limit !== undefined && count !== undefined && count > limit && (
								<Text size="xs" c="orange">
									{t("catalog.editor.overLimit", { value: limit / 1_000 })}
								</Text>
							)}
						</Stack>
					);
				})}
			</SimpleGrid>
			<Stack gap={7} data-model-field="reasoningLevels">
				<Group justify="space-between" gap={6} wrap="nowrap">
					<Text size="sm" fw={500}>
						{t("catalog.editor.available")}
					</Text>
					{manual ? (
						<Button
							size="compact-xs"
							variant="subtle"
							disabled={disabled}
							onClick={() => changeChoices()}
						>
							{t("catalog.editor.restoreAuto")}
						</Button>
					) : (
						<Badge size="xs" variant="light" color="gray">
							{t("catalog.editor.detected")}
						</Badge>
					)}
				</Group>
				<Checkbox.Group
					aria-label={t("catalog.editor.available")}
					value={choices}
					onChange={changeChoices}
				>
					<SimpleGrid cols={{ base: 3, xs: 6 }} spacing="xs" verticalSpacing="xs">
						{REASONING_EFFORT_VALUES.map((level) => (
							<Checkbox
								key={level}
								{...(initialEditField === "reasoningLevels" && level === REASONING_EFFORT_VALUES[0]
									? focusProps
									: {})}
								value={level}
								size="sm"
								disabled={disabled}
								label={label(level)}
							/>
						))}
					</SimpleGrid>
				</Checkbox.Group>
				{choices.length === 0 ? (
					<Text size="xs" c="dimmed">
						{t("catalog.editor.noEffort")}
					</Text>
				) : (
					<>
						<NativeSelect
							data-model-field="defaultReasoningLevel"
							label={t("catalog.editor.defaultEffort")}
							disabled={disabled}
							data={[
								{
									value: "",
									label: t(
										modelDefault ? "catalog.editor.followModel" : "catalog.editor.followGlobal",
										{ level: label(resolved) },
									),
								},
								...(retained
									? [
											{
												value: retained,
												disabled: true,
												label: t("catalog.editor.retained", {
													desired: label(retained),
													actual: label(displayReasoningEffort(retained, choices)),
												}),
											},
										]
									: []),
								...choices.map((level) => ({ value: level, label: label(level) })),
							]}
							value={selected ?? ""}
							onChange={(event) =>
								onChange({
									...draft,
									defaultReasoningLevel: choices.find(
										(level) => level === event.currentTarget.value,
									),
								})
							}
						/>
						{!selected && resolved !== desired && (
							<Text size="xs" c="dimmed">
								{t("catalog.editor.fallback", { desired: label(desired), actual: label(resolved) })}
							</Text>
						)}
					</>
				)}
			</Stack>
		</>
	);
}
