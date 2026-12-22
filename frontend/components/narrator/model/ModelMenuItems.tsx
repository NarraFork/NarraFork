import {
	ActionIcon,
	Button,
	CloseButton,
	Menu,
	Text,
	TextInput,
	useMenuContext,
} from "@mantine/core";
import type { SubagentModelInheritance } from "@shared/model-inheritance";
import {
	IconArrowLeft,
	IconCheck,
	IconChevronRight,
	IconColumns2,
	IconList,
	IconPin,
	IconSearch,
} from "@tabler/icons-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	AUTO_MODEL_VALUE_PREFIX,
	buildAggModelValue,
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_PARENT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	isAutoModelOptionValue,
	type ModelAggregation,
	type ModelOption,
	parseAggModelValue,
} from "../../../lib/constants";
import { previewModelSource } from "../../../lib/model-routing";
import { modelInheritanceLabel } from "./model-inheritance-label";
import {
	AUTO_FAMILY_GROUP_PREFIX,
	createModelMenuSearch,
	familyLabel,
	groupModelOptions,
	modelMenuOptions,
	modelMenuSelection,
	modelProviderPrefix,
	orderModelGroupEntries,
} from "./model-menu-selection";
import { ModelQuickOverlay, useModelMenuPlacement } from "./ModelMenuPanels";
import { type ModelMenuActions, ModelQuickActions } from "./ModelQuickActions";
import { ModelRoutingEditor } from "./ModelRoutingEditor";
import {
	ModelMenuRow,
	ModelSourceBrowser,
	ProviderBadges,
	type RowControls,
} from "./ModelSourceBrowser";
import { useModelMenuNavigation } from "./use-model-menu-navigation";
import classes from "./ModelMenuItems.module.css";

interface ModelMenuItemsProps extends ModelMenuActions {
	allModels: ModelOption[];
	aggregations?: ModelAggregation[];
	opened?: boolean;
	currentModel: string | null | undefined;
	totalCostUsd: number | null | undefined;
	label?: string;
	onSelect: (value: string) => void;
	onPickerOpened?: () => void;
	canFollowParent?: boolean;
	inheritance?: SubagentModelInheritance | null;
}

const preferenceKey = "narrafork_model_menu_layout";
interface Preference {
	providers: boolean;
	last?: string;
}
function readPreference(): Preference {
	try {
		const data = JSON.parse(localStorage.getItem(preferenceKey) ?? "null");
		return {
			providers: data?.providers === true,
			last: typeof data?.last === "string" ? data.last : undefined,
		};
	} catch {
		return { providers: false };
	}
}

/** Provider mode is a projection of the very same bindings, including auto-covered pins. */
function providerGroups(models: ModelOption[]) {
	const groups = new Map<string, ModelOption[]>();
	for (const model of models) {
		const prefix = modelProviderPrefix(model.value);
		if (!prefix) continue;
		const entries = groups.get(prefix);
		if (entries) entries.push(model);
		else groups.set(prefix, [model]);
	}
	for (const items of groups.values())
		items.sort((a, b) => (a.channel ?? "").localeCompare(b.channel ?? ""));
	return groups;
}

export function ModelMenuItems({
	allModels,
	aggregations = [],
	opened = true,
	currentModel,
	totalCostUsd,
	label,
	providerLabels,
	onSelect,
	onPickerOpened,
	canFollowParent = false,
	inheritance,
	...actions
}: ModelMenuItemsProps) {
	const { t } = useTranslation("narrator");
	const { t: ts } = useTranslation("settings");
	const menu = useMenuContext();
	const selection = modelMenuSelection(currentModel, aggregations);
	const root = useRef<HTMLDivElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const [filter, setFilter] = useState("");
	const [{ providers, last }, setPreference] = useState(readPreference);
	// undefined restores the last provider; null explicitly collapses it.
	const [page, setPage] = useState<string | null>();
	const [editing, edit] = useState(false);
	const [quick, setQuick] = useState<{ model: ModelOption; origin: HTMLElement; role?: string }>();
	const { defaultModelValue, observedModel } = actions;
	const summaryModelValue =
		!actions.summaryModelValue || actions.summaryModelValue === FOLLOW_DEFAULT_MODEL
			? defaultModelValue
			: actions.summaryModelValue;
	const stickyProvider = modelProviderPrefix(observedModel) ?? undefined;
	const byValue = useMemo(() => modelMenuOptions(allModels), [allModels]);
	const models = useMemo(() => [...byValue.values()], [byValue]);
	const groups = useMemo(
		() => (providers ? providerGroups(models) : groupModelOptions(models)),
		[providers, models],
	);
	const labels = useMemo(() => {
		const result: Record<string, string> = {
			openai: "OpenAI",
			...providerLabels,
			__default__: t("modelGroupDefault"),
			__summary__: t("modelGroupSummary"),
			__auto__: t("modelGroupAuto"),
			__agg__: t("modelGroupAggregations"),
		};
		// Display names are not unique: keep exact prefixes visible for ambiguous labels.
		const owners = new Map<string, string>();
		for (const [prefix, name] of Object.entries(providerLabels ?? {})) {
			const key = name.trim().toLowerCase();
			const other = owners.get(key);
			if (other) {
				result[prefix] = `${prefix} · ${name}`;
				result[other] = `${other} · ${providerLabels?.[other]}`;
			} else owners.set(key, prefix);
		}
		for (const key of groups.keys()) {
			if (!key.startsWith(AUTO_FAMILY_GROUP_PREFIX)) continue;
			const family = key.slice(AUTO_FAMILY_GROUP_PREFIX.length);
			result[key] = family
				? t("modelGroupFamily", { family: familyLabel(family) })
				: t("modelGroupFamilyOther");
		}
		return result;
	}, [groups, providerLabels, t]);
	const entries = useMemo(
		() => orderModelGroupEntries([...groups], (key) => labels[key] ?? key),
		[groups, labels],
	);
	const search = useMemo(
		() => createModelMenuSearch(byValue, { ...labels, ...providerLabels }),
		[byValue, labels, providerLabels],
	);
	const visible = useMemo(() => {
		if (!filter.trim()) return entries;
		const query = search(filter);
		// Explicit providers expose their actual pins, even ones normally covered by auto.
		if (query.concrete && !providers) {
			const concrete = providerGroups(models.filter(query.matches));
			return orderModelGroupEntries([...concrete], (key) => labels[key] ?? key);
		}
		return entries
			.map(([key, rows]) => [key, rows.filter(query.matches)] as const)
			.filter(([, rows]) => rows.length);
	}, [entries, filter, search, providers, models, labels]);
	const followed = currentModel === FOLLOW_PARENT_MODEL;
	const follow = followed ? modelInheritanceLabel(inheritance, t) : null;
	const followPrefix = modelProviderPrefix(follow?.model);
	const followLabel = follow && (byValue.get(follow.model)?.label ?? follow.model);
	const showParent = !providers && !filter.trim() && (followed || canFollowParent);
	const providerModels = providers && page ? visible.find(([key]) => key === page)?.[1] : undefined;
	const source = !providers && page ? byValue.get(page) : undefined;
	const browse = source?.autoSources || providerModels ? (page ?? undefined) : undefined;
	const wide = useModelMenuPlacement(root, panel, opened, browse, providers);
	const nav = useModelMenuNavigation({
		opened,
		wide,
		providers,
		browse,
		editing,
		root,
		panel,
		filter,
		changeFilter,
		back,
	});
	const inline = !!browse && !wide;
	const onPickerOpenedRef = useRef(onPickerOpened);
	onPickerOpenedRef.current = onPickerOpened;
	useEffect(() => {
		if (opened) onPickerOpenedRef.current?.();
		else {
			setFilter("");
			setPage(undefined);
			setQuick(undefined);
			edit(false);
		}
	}, [opened]);
	useLayoutEffect(() => {
		if (!opened || !providers || page !== undefined || !visible.length) return;
		const saved = visible.find(([key]) => key === last);
		const current = visible.find(([key]) => key === modelProviderPrefix(selection.value));
		if (saved || wide) setPage((saved ?? current ?? visible[0])[0]);
	}, [opened, providers, page, visible, wide, last, selection.value]);

	function remember(next: Preference) {
		setPreference(next);
		try {
			localStorage.setItem(preferenceKey, JSON.stringify(next));
		} catch {
			/* private browsing */
		}
	}
	function changeFilter(next: string) {
		edit(false);
		setFilter(next);
		setPage(providers && wide ? undefined : null);
		nav.scroll.current = 0;
		const menu = root.current?.closest<HTMLElement>("[data-model-menu-scroll]");
		if (menu) menu.scrollTop = 0;
	}
	function back() {
		edit(false);
		setPage(null);
	}
	function inspect(value: string) {
		if (value === browse && !providers) return back();
		if (value === browse && panel.current) nav.focusPanel(panel.current);
		nav.scroll.current =
			root.current?.closest<HTMLElement>("[data-model-menu-scroll]")?.scrollTop ?? 0;
		edit(false);
		setPage(value);
		if (providers) remember({ providers, last: value });
	}
	function dismissQuick() {
		setQuick(undefined);
		const origin = quick?.origin;
		const button = origin?.matches("button")
			? origin
			: origin?.querySelector<HTMLElement>("button:not(:disabled)");
		button?.focus({ preventScroll: true });
	}
	const controls: RowControls = {
		...actions,
		byValue,
		providerLabels: labels,
		onSelect(value) {
			menu.closeDropdownImmediately();
			if (providers && browse) remember({ providers, last: browse });
			if (!(followed && value === FOLLOW_PARENT_MODEL)) onSelect(value);
		},
		onQuick: (model, origin, role) => setQuick({ model, origin, role }),
	};
	const switchLabel = t(providers ? "modelMenuByModel" : "modelMenuByProvider");
	const layoutButton = (
		<ActionIcon
			data-model-menu-mode={providers ? "providers" : "models"}
			size="md"
			variant={providers ? "light" : "subtle"}
			color={providers ? "indigo" : "gray"}
			aria-label={switchLabel}
			title={switchLabel}
			onClick={() => {
				remember({ providers: !providers, last });
				edit(false);
				setPage(undefined);
				nav.scroll.current = 0;
			}}
		>
			{providers ? <IconList size={17} /> : <IconColumns2 size={17} />}
		</ActionIcon>
	);

	function sourceName(model?: ModelOption) {
		if (!model) return;
		const route = model.autoSources && previewModelSource(model, stickyProvider);
		if (route && (route.reason === "unavailable" || model.available === false))
			return t("modelRoutingReason.unavailable");
		const value = route ? route.value : model.value;
		const prefix = modelProviderPrefix(value);
		if (!prefix || !value) return;
		const provider = labels[prefix] ?? prefix;
		const channel = byValue.get(value)?.channel;
		return channel && channel !== provider ? `${provider} · ${channel}` : provider;
	}
	function itemLabel(model: ModelOption) {
		const prefix = model.channel && `${model.channel} · `;
		return prefix && model.label.startsWith(prefix)
			? model.label.slice(prefix.length)
			: model.label;
	}
	function renderOption(model: ModelOption, shared = false) {
		const { value, autoSources } = model;
		const role =
			value === FOLLOW_DEFAULT_MODEL || value === FOLLOW_SUMMARY_MODEL ? value : undefined;
		const roleTarget = value === FOLLOW_DEFAULT_MODEL ? defaultModelValue : summaryModelValue;
		const resolved =
			role && roleTarget && (modelProviderPrefix(roleTarget) || isAutoModelOptionValue(roleTarget))
				? (byValue.get(roleTarget) ?? {
						...model,
						value: roleTarget,
						provider: modelProviderPrefix(roleTarget) ?? "__auto__",
						available: false,
					})
				: undefined;
		const pinned =
			autoSources &&
			(autoSources.some((s) => s.value === selection.value) ||
				model.manualSources?.includes(selection.value))
				? byValue.get(selection.value)
				: undefined;
		const target = resolved ?? pinned ?? model;
		const selected = !!pinned || selection.baseValue === value;
		const agg = selected && parseAggModelValue(value);
		const members = agg && selection.members.length ? [undefined, ...selection.members] : [];
		const centerRow =
			pinned || (selection.targetValue === value && (!members.length || selection.value !== value));
		const name = sourceName(target);
		const multi = (autoSources?.length ?? 0) + (model.manualSources?.length ?? 0) > 1;
		const suffix = autoSources ? (
			<button
				type="button"
				data-model-sources={value}
				data-shared={(shared && !selected) || undefined}
				className={classes.more}
				aria-expanded={browse === value}
				aria-label={`${t("modelMenuBrowseSources", { model: model.label })} · ${name ?? ""}`}
				onClick={() => inspect(value)}
			>
				{pinned && multi && <IconPin aria-label={t("modelMenuFixed")} size={12} />}
				<span className={classes.cut}>{name}</span>
				{multi && <IconChevronRight size={13} />}
			</button>
		) : name && (!shared || selected) ? (
			<span className={classes.more}>{name}</span>
		) : null;
		return (
			<Fragment key={value}>
				<ModelMenuRow
					model={pinned ? { ...pinned, value, label: model.label } : model}
					selectionValue={pinned?.value}
					target={target}
					role={role}
					controls={controls}
					selected={selected}
					selectedRef={centerRow ? nav.selected : undefined}
					browse={suffix}
					open={browse === value}
				>
					{role && <span className={classes.role}>{labels[role]}</span>}
					<span className={classes.cut} data-model-name>
						{role && resolved && (model.label === resolved.value || model.label === resolved.label)
							? itemLabel(resolved)
							: itemLabel(model)}
					</span>
				</ModelMenuRow>
				{agg &&
					members.map((member) => {
						const memberValue = buildAggModelValue(agg.aggId, member);
						const checked = memberValue === selection.value;
						const prefix = member?.split(":")[0] ?? "";
						return (
							<button
								key={memberValue}
								type="button"
								tabIndex={-1}
								className={classes.member}
								data-menu-item
								role="menuitemradio"
								aria-checked={checked}
								ref={checked ? nav.selected : undefined}
								onClick={() => controls.onSelect(memberValue)}
							>
								{member
									? `${labels[prefix] ?? prefix} · ${byValue.get(member)?.label ?? member.slice(prefix.length + 1)}`
									: ts("aggAutoLabel")}
								{checked && <IconCheck size={14} />}
							</button>
						);
					})}
			</Fragment>
		);
	}
	// Collapse only the repeated source caption, never the rows or their exact values.
	function renderRows(key: string, rows: ModelOption[]) {
		const family =
			key.startsWith(AUTO_FAMILY_GROUP_PREFIX) && key.slice(AUTO_FAMILY_GROUP_PREFIX.length);
		if (!family || filter.trim() || rows.length < 3) return rows.map((row) => renderOption(row));
		const onlyBinding = (row: ModelOption) => {
			if (row.available === false || row.catalogMissing || row.manualSources?.length) return;
			if (!row.autoSources) return row;
			if (row.autoSources.length === 1) return byValue.get(row.autoSources[0].value);
		};
		const result = [];
		for (let i = 0; i < rows.length;) {
			const first = onlyBinding(rows[i]);
			const prefix = modelProviderPrefix(first?.value);
			let end = i + 1;
			while (prefix && end < rows.length) {
				const next = onlyBinding(rows[end]);
				if (modelProviderPrefix(next?.value) !== prefix || next?.channel !== first?.channel) break;
				end++;
			}
			const shared = end - i >= 3;
			if (shared && prefix)
				result.push(
					<div key={`heading:${i}`} className={classes.legend} data-shared-source={prefix}>
						<span>{familyLabel(family)}</span>
						<span className={classes.rule} />
						<span className={classes.cut}>{sourceName(first)}</span>
						<ProviderBadges prefix={prefix} controls={controls} />
					</div>,
				);
			for (; i < end; i++) result.push(renderOption(rows[i], shared));
		}
		return result;
	}
	const providerView = providerModels && browse;
	const showPriority =
		actions.canManageModels && source?.autoSources && source.autoSources.length > 1;
	const placeholder = t(providers ? "modelMenuProviderFilter" : "modelFilterPlaceholder");
	return (
		<div
			ref={root}
			className={classes.root}
			data-providers={providers || undefined}
			onKeyDown={nav.keyboard}
		>
			<div hidden={inline}>
				<div
					ref={nav.header}
					data-model-menu-header
					className={classes.header}
					style={{ position: "sticky", top: 0, backgroundColor: "var(--mantine-color-body)" }}
				>
					<TextInput
						ref={nav.input}
						leftSection={<IconSearch size={14} />}
						size="xs"
						value={filter}
						aria-label={placeholder}
						placeholder={placeholder}
						onCompositionStart={() => {
							nav.composing.current = true;
						}}
						onCompositionEnd={() => {
							nav.composing.current = false;
						}}
						onChange={(event) => changeFilter(event.currentTarget.value)}
						onFocus={() => {
							if (!providers && browse) back();
						}}
						rightSection={
							filter && (
								<CloseButton
									aria-label={t("clearModelFilter")}
									onClick={() => {
										changeFilter("");
										nav.input.current?.focus();
									}}
									size="xs"
								/>
							)
						}
					/>
					{layoutButton}
				</div>
				{showParent && (
					<button
						type="button"
						data-menu-item
						role="menuitemradio"
						tabIndex={-1}
						aria-checked={followed}
						className={classes.parent}
						ref={followed ? nav.selected : undefined}
						onClick={() => controls.onSelect(FOLLOW_PARENT_MODEL)}
					>
						<span>{t("followParent")}</span>
						{followLabel && <span className={classes.cut}>{followLabel}</span>}
						{followPrefix && <small>{labels[followPrefix] ?? followPrefix}</small>}
						{followed && <IconCheck size={14} />}
						{follow?.reason && <span className={classes.warn}>{follow.reason}</span>}
					</button>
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
				{visible.map(([key, rows], index) => {
					if (providers) {
						const selected = rows.some((row) => row.value === selection.value);
						return (
							<button
								key={key}
								type="button"
								role="menuitem"
								tabIndex={-1}
								data-menu-item
								data-provider={key}
								data-model-row={key}
								data-open={browse === key || undefined}
								aria-expanded={browse === key}
								ref={browse === key || (!browse && selected) ? nav.selected : undefined}
								className={classes.provider}
								onClick={() => inspect(key)}
							>
								<span className={`${classes.fill} ${classes.cut}`}>{labels[key] ?? key}</span>
								<ProviderBadges prefix={key} controls={controls} />
								{selected && <IconCheck size={14} />}
								<small>{rows.length}</small>
								<IconChevronRight size={13} />
							</button>
						);
					}
					const role = key === FOLLOW_DEFAULT_MODEL || key === FOLLOW_SUMMARY_MODEL;
					const provider = !key.startsWith("__");
					const showHeading =
						key === "__agg__" ||
						(provider && (actions.providerBadges?.[key] || actions.providerBalances?.[key]));
					return (
						<Fragment key={key}>
							{showHeading ? (
								<div className={classes.legend}>
									<span className={classes.cut}>{labels[key] ?? key}</span>
									{provider && <ProviderBadges prefix={key} controls={controls} />}
								</div>
							) : (
								!role && index > 0 && !filter.trim() && <div className={classes.divider} />
							)}
							{renderRows(key, rows)}
						</Fragment>
					);
				})}
			</div>
			{browse && (
				<div
					ref={panel}
					data-model-menu-aside={browse}
					data-floating={wide || undefined}
					className={classes.panel}
				>
					{editing && showPriority ? (
						<ModelRoutingEditor
							modelId={browse.slice(AUTO_MODEL_VALUE_PREFIX.length)}
							stickyProvider={stickyProvider}
							onClose={() => edit(false)}
						/>
					) : (
						<>
							<div className={classes.title}>
								<ActionIcon
									size="sm"
									variant="subtle"
									color="gray"
									aria-label={t(providers ? "modelMenuBackProviders" : "modelMenuBack")}
									onClick={back}
								>
									<IconArrowLeft size={14} />
								</ActionIcon>
								<strong className={`${classes.fill} ${classes.cut}`}>
									{source?.label ?? labels[browse] ?? browse}
								</strong>
								{providerView && !wide && layoutButton}
								{showPriority && (
									<Button
										variant="subtle"
										size="compact-xs"
										data-routing-priority
										onClick={() => edit(true)}
									>
										{t("modelMenuPriority")}
									</Button>
								)}
							</div>
							<div key={browse} data-model-scroll className={classes.scroll}>
								{source && (
									<ModelSourceBrowser
										model={source}
										controls={controls}
										currentModel={selection.value}
									/>
								)}
								{providerModels?.map((model, index) => (
									<Fragment key={model.value}>
										{model.channel && model.channel !== providerModels[index - 1]?.channel && (
											<div data-channel className={classes.channel}>
												{model.channel}
											</div>
										)}
										<ModelMenuRow
											model={model}
											controls={controls}
											selected={selection.value === model.value}
											source
											title={model.value}
										>
											<span className={classes.cut}>{itemLabel(model)}</span>
										</ModelMenuRow>
									</Fragment>
								))}
							</div>
						</>
					)}
				</div>
			)}
			{quick && (
				<ModelQuickOverlay origin={quick.origin} onDismiss={dismissQuick}>
					<ModelQuickActions
						{...actions}
						model={byValue.get(quick.model.value) ?? quick.model}
						role={quick.role}
						providerLabels={labels}
						allModels={models}
						onDismiss={dismissQuick}
						onClose={() => {
							setQuick(undefined);
							menu.closeDropdownImmediately();
						}}
					/>
				</ModelQuickOverlay>
			)}
		</div>
	);
}
