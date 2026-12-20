import { ActionIcon, Box, Button, CloseButton, Group, Menu, Text, TextInput } from "@mantine/core";
import type { SubagentModelInheritance } from "@shared/model-inheritance";
import {
	IconArrowLeft,
	IconCheck,
	IconChevronRight,
	IconPencil,
	IconSearch,
} from "@tabler/icons-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	buildAggModelValue,
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_PARENT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	isAutoModelOptionValue,
	type ModelAggregation,
	type ModelOption,
	parseAggModelValue,
} from "../../../lib/constants";
import {
	createModelQueryMatcher,
	createModelSearchIndex,
	modelSearchText,
} from "../../../lib/model-search";
import {
	type ModelMenuActions,
	ModelMenuRow,
	ModelSourceBrowser,
	ProviderBadges,
} from "./ModelSourceBrowser";
import { modelInheritanceLabel } from "./model-inheritance-label";
import {
	AUTO_FAMILY_GROUP_PREFIX,
	centerModelMenuSelection,
	familyLabel,
	groupModelOptions,
	modelMenuSelection,
	modelProviderPrefix,
	orderModelGroupEntries,
	revealModelMenuItemBelowHeader,
	shouldAutoFocusModelFilter,
} from "./model-menu-selection";

interface ModelMenuItemsProps extends ModelMenuActions {
	allModels: ModelOption[];
	aggregations?: ModelAggregation[];
	/** Includes quick reopen before the exit transition unmounts the dropdown. */
	opened?: boolean;
	currentModel: string | null | undefined;
	/** Only a concrete runtime observation may be marked as last used. */
	observedModel?: string;
	totalCostUsd: number | null | undefined;
	label?: string;
	providerLabels?: Record<string, string>;
	onPickerOpened?: () => void;
	canFollowParent?: boolean;
	inheritance?: SubagentModelInheritance | null;
}

/** One searchable list. Opening a source page is navigation, not a model change. */
export function ModelMenuItems({
	allModels,
	aggregations = [],
	opened = true,
	currentModel,
	observedModel,
	totalCostUsd,
	label,
	providerLabels,
	onPickerOpened,
	canFollowParent = false,
	inheritance,
	...actions
}: ModelMenuItemsProps) {
	const { t } = useTranslation("narrator");
	const { t: ts } = useTranslation("settings");
	const { onSelect, defaultModelValue } = actions;
	// An unset summary slot follows the configured default, just like useAllModels.
	const summaryModelValue = actions.summaryModelValue || defaultModelValue;
	const selection = modelMenuSelection(currentModel, aggregations);
	const selectedItemRef = useRef<HTMLButtonElement>(null);
	const headerRef = useRef<HTMLDivElement>(null);
	const filterInputRef = useRef<HTMLInputElement>(null);
	const backRef = useRef<HTMLButtonElement>(null);
	const [filter, setFilter] = useState("");
	const [expanded, setExpanded] = useState<string | null>(null);
	const [sourceValue, setSourceValue] = useState<string>();
	const listScrollTop = useRef<number | null>(null);
	const byValue = useMemo(() => new Map(allModels.map((m) => [m.value, m])), [allModels]);
	const sourceModel = sourceValue ? byValue.get(sourceValue) : undefined;

	// Never recenter on search or catalog refresh, including during the exit transition.
	useEffect(() => {
		if (!opened) {
			setFilter("");
			setExpanded(null);
			setSourceValue(undefined);
			listScrollTop.current = null;
			return;
		}
		const frame = window.requestAnimationFrame(() => {
			const item = selectedItemRef.current;
			const container = item?.closest<HTMLElement>("[data-model-menu-scroll]");
			if (container && item) {
				centerModelMenuSelection(container, item, headerRef.current?.offsetHeight ?? 0);
			}
		});
		return () => window.cancelAnimationFrame(frame);
	}, [opened]);
	// Keep keyboard focus from disappearing behind the sticky search header.
	useEffect(() => {
		if (!opened) return;
		const header = headerRef.current;
		const container = header?.closest<HTMLElement>("[data-model-menu-scroll]");
		if (!header || !container) return;
		const syncScrollPadding = () => {
			const headerHeight = header.offsetHeight;
			container.style.scrollPaddingTop = headerHeight > 0 ? `${headerHeight}px` : "";
		};
		syncScrollPadding();
		const frame = window.requestAnimationFrame(syncScrollPadding);
		const observer =
			typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncScrollPadding) : null;
		observer?.observe(header);
		const handleFocusIn = (event: FocusEvent) => {
			const target = event.target;
			if (!(target instanceof HTMLElement) || header.contains(target)) return;
			if (header.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_PRECEDING) return;
			syncScrollPadding();
			revealModelMenuItemBelowHeader(container, target, header.offsetHeight);
		};
		container.addEventListener("focusin", handleFocusIn);
		return () => {
			window.cancelAnimationFrame(frame);
			observer?.disconnect();
			container.removeEventListener("focusin", handleFocusIn);
			container.style.scrollPaddingTop = "";
		};
	}, [opened]);
	useEffect(() => {
		if (!opened || !shouldAutoFocusModelFilter()) return;
		const id = window.setTimeout(() => filterInputRef.current?.focus({ preventScroll: true }));
		return () => window.clearTimeout(id);
	}, [opened]);
	// Switching pages should not clear the query or jump back to the selected model.
	useLayoutEffect(() => {
		if (!opened || listScrollTop.current == null) return;
		const container = headerRef.current?.closest<HTMLElement>("[data-model-menu-scroll]");
		if (container) container.scrollTop = sourceValue ? 0 : listScrollTop.current;
		if (sourceValue) backRef.current?.focus({ preventScroll: true });
		else {
			listScrollTop.current = null;
			if (shouldAutoFocusModelFilter()) filterInputRef.current?.focus({ preventScroll: true });
		}
	}, [opened, sourceValue]);
	// An unstable inline callback must not re-trigger a refresh on every render.
	const onPickerOpenedRef = useRef(onPickerOpened);
	onPickerOpenedRef.current = onPickerOpened;
	useEffect(() => {
		if (opened) onPickerOpenedRef.current?.();
	}, [opened]);

	const groups = useMemo(() => groupModelOptions(allModels), [allModels]);
	const labels = useMemo(() => {
		const labels: Record<string, string> = {
			openai: "OpenAI",
			...providerLabels,
			__default__: t("modelGroupDefault"),
			__summary__: t("modelGroupSummary"),
			__auto__: t("modelGroupAuto"),
			__agg__: t("modelGroupAggregations"),
		};
		for (const key of groups.keys()) {
			if (!key.startsWith(AUTO_FAMILY_GROUP_PREFIX)) continue;
			const family = key.slice(AUTO_FAMILY_GROUP_PREFIX.length);
			labels[key] = family
				? t("modelGroupFamily", { family: familyLabel(family) })
				: t("modelGroupFamilyOther");
		}
		return labels;
	}, [groups, providerLabels, t]);
	const entries = useMemo(
		() => orderModelGroupEntries([...groups], (key) => labels[key] ?? key),
		[groups, labels],
	);
	// Keep concrete names, bare ids and channels searchable even when the corresponding
	// rows are represented by one auto entry. Follow rows inherit their target's index.
	const searchIndex = useMemo(
		() =>
			createModelSearchIndex(allModels, {
				providerLabels: labels,
				defaultModelValue,
				summaryModelValue,
				extraText: (value) => {
					const model = byValue.get(value);
					if (!model?.autoSources) return;
					const names = model.autoSources.map(({ value }) => {
						const source = byValue.get(value);
						return source && modelSearchText(source);
					});
					return [labels[`${AUTO_FAMILY_GROUP_PREFIX}${model.family ?? ""}`], ...names].join(" ");
				},
			}),
		[allModels, byValue, labels, defaultModelValue, summaryModelValue],
	);
	const matches = createModelQueryMatcher(filter);
	const visible = filter.trim()
		? entries
				.map(
					([key, options]) =>
						[key, options.filter((m) => matches(searchIndex.get(m.value) ?? ""))] as const,
				)
				.filter(([, options]) => options.length)
		: entries;
	const followsParent = currentModel === FOLLOW_PARENT_MODEL;
	const follow = followsParent ? modelInheritanceLabel(inheritance, t) : null;
	const followPrefix = modelProviderPrefix(follow?.model);
	const followLabel = follow && (byValue.get(follow.model)?.label ?? follow.model);
	const showParent =
		(followsParent || canFollowParent) &&
		matches(
			[t("followParent"), followLabel, follow?.model, followPrefix && labels[followPrefix]]
				.join(" ")
				.toLowerCase(),
		);
	const controls = {
		...actions,
		expanded,
		byValue,
		observedModel,
		providerLabels: labels,
		toggleActions: (value: string) => setExpanded((prev) => (prev === value ? null : value)),
	};
	function detailsFor(model: ModelOption) {
		let value: string | null | undefined = model.value;
		if (value === FOLLOW_SUMMARY_MODEL) value = summaryModelValue;
		if (value === FOLLOW_DEFAULT_MODEL) value = defaultModelValue;
		if (!value || (!modelProviderPrefix(value) && !isAutoModelOptionValue(value))) return;
		return (
			byValue.get(value) ?? { ...model, value, provider: modelProviderPrefix(value) ?? "__auto__" }
		);
	}
	function renderOption(model: ModelOption) {
		const { value, autoSources } = model;
		const pinned = autoSources?.find((s) => s.value === selection.value);
		const selected = !!pinned || selection.baseValue === value;
		const agg = selected ? parseAggModelValue(value) : null;
		const members = agg && selection.members.length ? [undefined, ...selection.members] : [];
		// Center a selected aggregation member, but keep a removed pin anchored to its root.
		const centerRow =
			!!pinned ||
			(selection.targetValue === value && (!members.length || selection.value !== value));
		const browse = autoSources && (
			<Button
				data-model-sources={value}
				aria-label={t("modelMenuBrowseSources", { model: model.label })}
				size="compact-xs"
				color="gray"
				variant="subtle"
				maw="43%"
				rightSection={<IconChevronRight size={12} />}
				onClick={() => {
					listScrollTop.current =
						headerRef.current?.closest<HTMLElement>("[data-model-menu-scroll]")?.scrollTop ?? 0;
					setExpanded(null);
					setSourceValue(value);
				}}
			>
				<Text inherit truncate>
					{pinned
						? (labels[pinned.provider] ?? pinned.provider)
						: t("modelMenuSources", { count: autoSources.length })}
				</Text>
			</Button>
		);
		return (
			<Fragment key={value}>
				<ModelMenuRow
					model={model}
					details={detailsFor(model)}
					controls={controls}
					selected={selected}
					selectedRef={centerRow ? selectedItemRef : undefined}
					browse={browse}
				/>
				{agg &&
					members.map((member) => {
						const memberValue = buildAggModelValue(agg.aggId, member);
						const checked = memberValue === selection.value;
						const prefix = member?.split(":")[0] ?? "";
						return (
							<Menu.Item
								key={memberValue}
								ref={checked ? selectedItemRef : undefined}
								pl="xl"
								fw={checked ? 600 : 400}
								onClick={() => onSelect(memberValue)}
								rightSection={checked && <IconCheck size={14} />}
							>
								{member
									? `${labels[prefix] ?? prefix} · ${byValue.get(member)?.label ?? member.slice(prefix.length + 1)}`
									: ts("aggAutoLabel")}
							</Menu.Item>
						);
					})}
			</Fragment>
		);
	}
	return (
		<>
			<Box
				ref={headerRef}
				data-model-menu-header
				px={4}
				pb={4}
				style={{
					position: "sticky",
					top: 0,
					zIndex: 2,
					backgroundColor: "var(--mantine-color-body)",
				}}
			>
				{sourceModel ? (
					<Button
						ref={backRef}
						variant="subtle"
						size="compact-sm"
						maw="100%"
						leftSection={<IconArrowLeft size={14} />}
						aria-label={t("modelMenuBack")}
						onClick={() => {
							setExpanded(null);
							setSourceValue(undefined);
						}}
					>
						<Text truncate inherit>
							{sourceModel.label}
						</Text>
					</Button>
				) : (
					<TextInput
						ref={filterInputRef}
						leftSection={<IconSearch size={14} />}
						onChange={(e) => setFilter(e.currentTarget.value)}
						onKeyDown={(e) => {
							if (e.key !== "Escape" || e.nativeEvent.isComposing) e.stopPropagation();
						}}
						placeholder={t("modelFilterPlaceholder")}
						aria-label={t("modelFilterPlaceholder")}
						rightSection={
							filter && (
								<CloseButton
									aria-label={t("clearModelFilter")}
									onClick={() => setFilter("")}
									size="xs"
								/>
							)
						}
						size="xs"
						value={filter}
					/>
				)}
			</Box>
			{sourceModel ? (
				<ModelSourceBrowser
					model={sourceModel}
					controls={controls}
					currentModel={selection.value}
				/>
			) : (
				<>
					{showParent && (
						<>
							<Menu.Label>{t("followParent")}</Menu.Label>
							<Menu.Item
								ref={followsParent ? selectedItemRef : undefined}
								rightSection={followsParent && <IconCheck size={14} />}
								fw={followsParent ? 600 : 400}
								onClick={() => {
									if (!followsParent) onSelect(FOLLOW_PARENT_MODEL);
								}}
							>
								{followPrefix && (
									<Text size="xs" c="dimmed">
										{followPrefix}
									</Text>
								)}
								{followLabel ?? t("followParent")}
								{follow?.reason && (
									<Text size="xs" c="orange">
										{follow.reason}
									</Text>
								)}
							</Menu.Item>
							<Menu.Divider />
						</>
					)}
					{totalCostUsd != null && totalCostUsd > 0 && (
						<Menu.Label ta="right">${totalCostUsd.toFixed(4)}</Menu.Label>
					)}
					{label && <Menu.Label>{label}</Menu.Label>}
					{!showParent && !visible.length && (
						<Text c="dimmed" p="xs" size="xs">
							{t("noModelMatches")}
						</Text>
					)}
					{visible.map(([key, models]) => {
						const edit =
							key === FOLLOW_DEFAULT_MODEL
								? actions.onEditDefaultModel
								: key === FOLLOW_SUMMARY_MODEL
									? actions.onEditSummaryModel
									: undefined;
						return (
							<Fragment key={key}>
								<Menu.Label>
									<Group justify="space-between" wrap="nowrap" gap={4}>
										<Text span inherit truncate>
											{labels[key] ?? key}
										</Text>
										{edit && (
											<ActionIcon
												color="gray"
												variant="subtle"
												size="sm"
												aria-label={t(
													key === FOLLOW_DEFAULT_MODEL ? "editDefaultModel" : "editSummaryModel",
												)}
												onClick={edit}
											>
												<IconPencil size={12} />
											</ActionIcon>
										)}
										{!key.startsWith("__") && <ProviderBadges prefix={key} controls={controls} />}
									</Group>
								</Menu.Label>
								{models.map(renderOption)}
							</Fragment>
						);
					})}
				</>
			)}
		</>
	);
}
