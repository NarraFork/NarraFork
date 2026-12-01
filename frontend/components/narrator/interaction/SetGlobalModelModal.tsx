import {
	Button,
	type ComboboxData,
	type ComboboxItemGroup,
	Group,
	Modal,
	type OptionsFilter,
	Select,
	Stack,
} from "@mantine/core";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAllModels } from "../../../hooks/useModels";

type ModelComboboxItem = string | { value: string; label: string };
type ModelComboboxItemGroup = ComboboxItemGroup<ModelComboboxItem, string>;

/**
 * Modal with a searchable Select to change the global default or summary model.
 * The grouped catalog is read only while the modal is open, unless the caller
 * passes one. Excludes meta sentinels (follow-default / follow-summary) to avoid
 * self/circular references.
 */
export function SetGlobalModelModal({
	opened,
	mode,
	groupedModels,
	modelOptionsFilter,
	currentValue,
	saving,
	onClose,
	onConfirm,
	title,
	confirmLabel,
	children,
}: {
	opened: boolean;
	mode: "default" | "summary" | null;
	/** Grouped options; empty reads the catalog through `useAllModels` while open. */
	groupedModels: ComboboxData;
	/** From `useAllModels()`; lets the search match provider display names. */
	modelOptionsFilter?: OptionsFilter<string>;
	currentValue: string | null | undefined;
	saving: boolean;
	onClose: () => void;
	onConfirm: (model: string) => void;
	title?: ReactNode;
	confirmLabel?: ReactNode;
	children?: ReactNode;
}) {
	const { t } = useTranslation("narrator");
	const [selected, setSelected] = useState<string | null>(null);
	const ownCatalog = groupedModels.length === 0;
	const catalog = useAllModels(opened && ownCatalog);
	const sourceModels = ownCatalog ? catalog.groupedModels : groupedModels;
	const filter = modelOptionsFilter ?? catalog.modelOptionsFilter;

	// Reset the selection to the current value whenever the modal (re)opens.
	useEffect(() => {
		if (opened) setSelected(currentValue ?? null);
	}, [opened, currentValue]);

	// Default picker must exclude both sentinels (summary follows default →
	// circular); summary picker only excludes the summary sentinel.
	const data = useMemo<ComboboxData>(() => {
		const exclude =
			mode === "default"
				? ["__default__", "__summary__"]
				: mode === "summary"
					? ["__summary__"]
					: [];
		if (exclude.length === 0) return sourceModels;
		return (sourceModels as ModelComboboxItemGroup[]).filter(
			(g) => !g.items?.some?.((i) => exclude.includes(typeof i === "string" ? i : i.value)),
		);
	}, [sourceModels, mode]);

	return (
		<Modal
			opened={opened}
			onClose={onClose}
			title={title ?? (mode === "summary" ? t("editSummaryModel") : t("editDefaultModel"))}
			centered
			size="md"
		>
			<Stack gap="md">
				{children}
				<Select
					data={data}
					searchable
					filter={filter}
					limit={100}
					placeholder={t("modelFilterPlaceholder")}
					value={selected}
					onChange={setSelected}
					comboboxProps={{ withinPortal: true }}
					nothingFoundMessage={t("noModelMatches")}
				/>
				<Group justify="flex-end">
					<Button variant="default" onClick={onClose} disabled={saving}>
						{t("cancel")}
					</Button>
					<Button
						onClick={() => selected && onConfirm(selected)}
						disabled={!selected || saving}
						loading={saving}
					>
						{confirmLabel ?? t("confirm")}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}
