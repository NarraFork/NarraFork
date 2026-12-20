import { ActionIcon, Group, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { IconEye, IconEyeOff, IconSearch } from "@tabler/icons-react";
import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ModelOption } from "../../lib/constants";
import { InlineCustomModels } from "./InlineCustomModels";
import { type ModelAction, ModelRow } from "./ModelRow";
import type { CustomModelEntry } from "./providers-reducer";

const MAX_VISIBLE_MODEL_ROWS = 200;

export interface ModelListProps {
	models: ModelOption[];
	hiddenModels: Set<string>;
	onToggleHidden: (modelVal: string) => void;
	onBatchToggleHidden?: (modelValues: string[], hidden: boolean) => void;
	onModelAction?: ModelAction;
	/** Catalog-only providers (TokenDance) cannot route arbitrary model IDs. */
	prefix?: string;
	customModels?: CustomModelEntry[];
	onCustomModelsChange?: (models: CustomModelEntry[]) => void;
}

export const ModelList = React.memo(function ModelList({
	models,
	hiddenModels,
	onToggleHidden,
	onBatchToggleHidden,
	onModelAction,
	prefix,
	customModels,
	onCustomModelsChange,
}: ModelListProps) {
	const { t } = useTranslation("settings");
	const [query, setQuery] = useState("");
	const normalizedQuery = query.trim().toLowerCase();
	const { all, manual } = useMemo(() => {
		const all = new Map<string, ModelOption>();
		const manual = new Set<string>();
		for (const model of customModels ?? []) {
			if (!prefix || !model.value.startsWith(`${prefix}:`)) continue;
			all.set(model.value, model);
			manual.add(model.value);
		}
		// If discovery catches up with a manual entry, keep its metadata and one row.
		for (const model of models) all.set(model.value, model);
		return { all, manual };
	}, [models, customModels, prefix]);
	const matches = useMemo(() => {
		const filtered = [...all.values()].filter(
			(model) =>
				!normalizedQuery ||
				model.value.toLowerCase().includes(normalizedQuery) ||
				model.label.toLowerCase().includes(normalizedQuery),
		);
		return filtered.sort(
			(a, b) => Number(hiddenModels.has(a.value)) - Number(hiddenModels.has(b.value)),
		);
	}, [all, hiddenModels, normalizedQuery]);
	const visibleModels = matches.slice(0, MAX_VISIBLE_MODEL_ROWS);
	const hiddenRowCount = matches.length - visibleModels.length;
	const allHidden = matches.every((model) => hiddenModels.has(model.value));
	const batchLabel = normalizedQuery
		? t(allHidden ? "providerFlowShowMatches" : "providerFlowHideMatches")
		: t(allHidden ? "showAllModels" : "hideAllModels");

	return (
		<Stack gap="xs">
			{(all.size > 0 || query) && (
				<Group gap="xs" wrap="nowrap">
					<TextInput
						size="xs"
						style={{ flex: 1, minWidth: 0 }}
						leftSection={<IconSearch size={14} />}
						placeholder={t("modelListSearchPlaceholder")}
						aria-label={t("modelListSearchPlaceholder")}
						value={query}
						onChange={(event) => setQuery(event.currentTarget.value)}
					/>
					{onBatchToggleHidden && matches.length > 0 && (
						<Tooltip label={batchLabel}>
							<ActionIcon
								variant="subtle"
								aria-label={batchLabel}
								color={allHidden ? "gray" : "blue"}
								onClick={() =>
									onBatchToggleHidden(
										matches.map((model) => model.value),
										!allHidden,
									)
								}
							>
								{allHidden ? <IconEyeOff size={16} /> : <IconEye size={16} />}
							</ActionIcon>
						</Tooltip>
					)}
				</Group>
			)}
			{matches.length === 0 && (
				<Text size="xs" c="dimmed">
					{t(normalizedQuery ? "providerFlowNoMatches" : "providerFlowNoModels")}
				</Text>
			)}
			{prefix && customModels && onCustomModelsChange && (
				<InlineCustomModels
					key={prefix}
					prefix={prefix}
					existing={all}
					onAdd={(model) => {
						onCustomModelsChange([model, ...customModels]);
						setQuery("");
					}}
				/>
			)}
			{visibleModels.map((model) => (
				<ModelRow
					key={model.value}
					model={model}
					isHidden={hiddenModels.has(model.value)}
					onToggleHidden={onToggleHidden}
					onModelAction={onModelAction}
					onRemove={
						manual.has(model.value) && customModels && onCustomModelsChange
							? () =>
									onCustomModelsChange(customModels.filter((item) => item.value !== model.value))
							: undefined
					}
				/>
			))}
			{hiddenRowCount > 0 && (
				<Text size="xs" c="dimmed" ta="center">
					{t("modelListItemsTruncated", { shown: visibleModels.length, hidden: hiddenRowCount })}
				</Text>
			)}
		</Stack>
	);
});
