import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Card,
	Checkbox,
	Group,
	Indicator,
	Loader,
	Popover,
	Portal,
	Stack,
	Switch,
	Table,
	Text,
	TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { autoModelValue } from "@shared/auto-model";
import type { ModelLibrary, ModelLibraryAction } from "@shared/model-library";
import { IconCheck, IconFilter, IconSearch, IconX } from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import {
	useCatalogStatus,
	useCatalogUpdate,
	useModelDescriptions,
} from "../../hooks/useModelCatalog";
import { useModelLibrary } from "../../hooks/useModelLibrary";
import { useAllModels } from "../../hooks/useModels";
import type { ModelOption } from "../../lib/constants";
import { formatLocaleDate, formatLocaleDateTime } from "../../lib/intl-format";
import { isModelUnavailable } from "../../lib/model-groups";
import {
	createModelQueryMatcher,
	modelProviderPrefix,
	modelSearchText,
} from "../../lib/model-search";
import { Z } from "../../lib/z-index";
import { useConfirmDialog } from "../common/confirm-dialog-context";
import { ModelParametersModal } from "../narrator/model/ModelParametersModal";
import { ModelPriceModal } from "../narrator/model/ModelPriceModal";
import {
	type CatalogRow,
	catalogRows,
	type CatalogSource,
	usableSource,
} from "./model-catalog-rows";
import { type CatalogRoles, ModelCatalogRow, type ParameterTarget } from "./ModelCatalogRow";
import { type ModelLibraryEdit, ModelLibraryModal } from "./ModelLibraryModal";
import classes from "./ModelCatalogSection.module.css";

export function CatalogStatusCard() {
	const { t } = useTranslation("settings");
	const { data: user, isPlaceholderData } = useCurrentUser();
	const isAdmin = !isPlaceholderData && user?.role === "admin";
	const status = useCatalogStatus();
	const update = useCatalogUpdate();
	const run = (input: Parameters<typeof update.mutate>[0]) =>
		update.mutate(input, {
			onSuccess: (next) => {
				if ("action" in input && input.action === "check" && !next.lastError && !next.pending)
					notifications.show({ message: t("catalog.upToDate") });
			},
			onError: (error) => notifications.show({ message: error.message, color: "red" }),
		});
	const data = status.data;
	if (!data) return status.isLoading ? <Loader size="sm" /> : null;
	return (
		<Card withBorder padding="md">
			<Stack gap="xs">
				<Group justify="space-between" wrap="wrap" gap="xs">
					<Group gap={6}>
						<Text size="sm">
							{t("catalog.version", {
								version: data.version,
								date: formatLocaleDate(data.publishedAt, { dateStyle: "medium" }),
								count: data.models,
							})}
						</Text>
						<Badge size="xs" variant="light" color={data.source === "builtin" ? "gray" : "blue"}>
							{t(`catalog.source.${data.source}`)}
						</Badge>
					</Group>
					<Group gap="xs">
						<Switch
							size="sm"
							label={t("catalog.autoUpdate")}
							checked={data.autoUpdate}
							disabled={!isAdmin || update.isPending}
							onChange={(event) => run({ autoUpdate: event.currentTarget.checked })}
						/>
						{isAdmin && (
							<Button
								size="xs"
								variant="light"
								loading={update.isPending}
								onClick={() => run({ action: "check" })}
							>
								{t("catalog.checkNow")}
							</Button>
						)}
					</Group>
				</Group>
				{data.lastCheckedAt && (
					<Text size="xs" c="dimmed">
						{t("catalog.lastChecked", {
							time: formatLocaleDateTime(data.lastCheckedAt, {
								dateStyle: "medium",
								timeStyle: "short",
							}),
						})}
					</Text>
				)}
				{data.pending && (
					<Alert color="blue" variant="light">
						<Group justify="space-between" gap="xs">
							<Text size="sm">
								{t("catalog.pending", {
									added: data.pending.added,
									changed: data.pending.changed,
								})}
							</Text>
							{isAdmin && (
								<Button size="xs" onClick={() => run({ action: "apply" })}>
									{t("catalog.apply")}
								</Button>
							)}
						</Group>
					</Alert>
				)}
				{data.lastError && (
					<Text size="xs" c="red">
						{t("catalog.updateFailed", { error: data.lastError })}
					</Text>
				)}
				{isAdmin && data.source === "downloaded" && (
					<Group>
						<Button
							size="xs"
							variant="subtle"
							color="gray"
							onClick={() => run({ action: "restore-builtin" })}
						>
							{t("catalog.restoreBuiltin")}
						</Button>
					</Group>
				)}
			</Stack>
		</Card>
	);
}

interface Props extends CatalogRoles {
	hiddenModels?: string[];
	setHiddenModels?: (v: string[]) => void;
	hasUnsavedChanges?: boolean;
}

interface Panel {
	id: string;
	kind: "sources" | "suggestion";
	revision?: string;
}

const PAGE_SIZE = 50;

/** Moving a source to the last model must not fetch and mount every intervening page. */
function page(rows: CatalogRow[], limit: number, expanded?: string) {
	const shown = rows.slice(0, limit);
	if (expanded && !shown.some((row) => row.id === expanded)) {
		const target = rows.find((row) => row.id === expanded);
		if (target) shown.push(target);
	}
	return shown;
}
/** List configured models, not the downloadable metadata dictionary. */
export function ModelCatalogSection({
	defaultModel,
	summaryModel,
	setDefaultModel,
	setSummaryModel,
	hiddenModels,
	setHiddenModels,
	hasUnsavedChanges,
}: Props = {}) {
	const { t } = useTranslation("settings");
	const { t: tn } = useTranslation("narrator");
	const { data: user, isPlaceholderData } = useCurrentUser();
	const admin = !isPlaceholderData && user?.role === "admin";
	const confirm = useConfirmDialog();
	const { library, issue, change, pending } = useModelLibrary();
	const {
		allModels,
		autoModels,
		providerLabels,
		readiness,
		disabledProviders,
		hiddenModels: savedHidden,
		modelsLoading,
		modelsError,
		autoModelsError,
	} = useAllModels();
	const [search, setSearch] = useState("");
	const [issues, setIssues] = useState(false);
	const [includeHidden, showHidden] = useState(false);
	const [onlyCustomized, custom] = useState(false);
	const [limit, more] = useState(PAGE_SIZE);
	const [panel, setPanel] = useState<Panel>();
	const [editing, edit] = useState<ModelLibraryEdit>();
	const [parameters, openParams] = useState<ParameterTarget>();
	const [details, inspect] = useState<ModelOption>();
	const [notice, setNotice] = useState<{
		revision: string;
		message: string;
		previous?: Panel;
		search: string;
		includeHidden: boolean;
		issues: boolean;
		onlyCustomized: boolean;
		limit: number;
	}>();
	const table = useRef<HTMLTableElement>(null);
	const searchInput = useRef<HTMLInputElement>(null);
	const hidden = useMemo(
		() => (hiddenModels ? new Set(hiddenModels) : savedHidden),
		[hiddenModels, savedHidden],
	);
	const options = useMemo(
		() =>
			catalogRows({
				library,
				allModels,
				autoModels,
				providerLabels,
				readiness,
				disabledProviders,
				hidden,
				includeHidden,
			}),
		[
			library,
			allModels,
			autoModels,
			providerLabels,
			readiness,
			disabledProviders,
			hidden,
			includeHidden,
		],
	);
	const candidates = useMemo(
		() =>
			issues
				? options.filter(({ sources }) => sources.some((s) => isModelUnavailable(s.status)))
				: options,
		[issues, options],
	);
	// Ordinary browsing describes only displayed rows. A metadata search (including aliases)
	// or an override filter also needs the hidden-by-pagination rows.
	const needMetadataForAll = !!search.trim() || onlyCustomized;
	const values = useMemo(
		() => [
			...new Set(
				(needMetadataForAll ? candidates : page(candidates, limit, panel?.id)).flatMap((row) =>
					row.sources.map((s) => s.option.value),
				),
			),
		],
		[candidates, limit, needMetadataForAll, panel?.id],
	);
	const descriptions = useModelDescriptions(values);
	const metadata = new Map(values.map((value, index) => [value, descriptions[index]?.data]));
	const matches = createModelQueryMatcher(search);
	const rows = candidates.filter(
		({ id, name, sources }) =>
			!needMetadataForAll ||
			sources.some((s) => {
				const info = metadata.get(s.option.value);
				if (onlyCustomized && !info?.connectionOverride && !info?.modelOverride) return false;
				return matches(`${id} ${name} ${s.search} ${info?.catalogName ?? ""}`.toLowerCase());
			}),
	);
	function filter(value: string) {
		setSearch(value);
		more(PAGE_SIZE);
		if (panel?.kind === "suggestion") setPanel(undefined);
	}
	function focusRow(id: string) {
		requestAnimationFrame(() => {
			const row = Array.from(table.current?.rows ?? []).find((node) => node.dataset.model === id);
			row?.querySelector("button")?.focus({ preventScroll: true });
			row?.scrollIntoView({ block: "nearest" });
		});
	}
	function saved(next: ModelLibrary, action: ModelLibraryAction) {
		if (action.action === "undo") {
			if (notice) {
				setSearch(notice.search);
				more(notice.limit);
				showHidden(notice.includeHidden);
				setIssues(notice.issues);
				custom(notice.onlyCustomized);
				setPanel(notice.previous?.kind === "sources" ? notice.previous : undefined);
				if (notice.previous) focusRow(notice.previous.id);
			}
			setNotice(undefined);
			notifications.show({ message: t("modelLibrary.undone") });
			return;
		}
		let message = t(action.action === "dismiss" ? "modelLibrary.kept" : "modelLibrary.saved");
		if (action.action === "dismiss") {
			setPanel(undefined);
			if (panel) focusRow(panel.id);
		} else if (action.action !== "automatic") {
			const target = next.models.find((m) =>
				action.action === "rename"
					? m.id === action.modelId
					: m.sources.some((s) => s.value === action.source),
			);
			if (target) {
				const previous = new Map(
					options.flatMap((row) => row.sources.map((s) => [s.option.value, s] as const)),
				);
				if (action.action === "move") {
					message = t("modelLibrary.moved", {
						source: previous.get(action.source)?.name ?? modelProviderPrefix(action.source),
						name: target.name,
					});
				}
				// Follow the edited model even when a former name was the only search match.
				if (
					search &&
					!target.sources.some(({ value }) => {
						const text = modelSearchText(
							{ ...previous.get(value)?.option, value, label: target.name },
							{ providerLabels },
						);
						return matches(
							`${target.id} ${text} ${metadata.get(value)?.catalogName ?? ""}`.toLowerCase(),
						);
					})
				)
					setSearch("");
				if (target.sources.every((s) => hidden.has(s.value))) showHidden(true);
				if (action.action !== "rename") {
					setIssues(false);
					custom(false);
				}
				setPanel({ id: target.id, kind: "sources" });
				focusRow(target.id);
			}
		}
		setNotice({
			revision: next.revision,
			message,
			previous: panel,
			search,
			includeHidden,
			issues,
			onlyCustomized,
			limit,
		});
	}
	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(() => setNotice(undefined), 10000);
		return () => clearTimeout(timer);
	}, [notice]);
	const used = (value: string) => value === defaultModel || value === summaryModel;
	function usedAuto(row: CatalogRow) {
		return row.model
			? used(autoModelValue(row.id)) ||
					row.model.aliases?.some((alias) => used(autoModelValue(alias)))
			: !!row.selection?.autoSources && used(row.selection.value);
	}
	function toggleHidden(row: CatalogRow, sources: CatalogSource[], hide: boolean) {
		if (!admin) return;
		const next = new Set(hidden);
		for (const { option } of sources) {
			if (hide) next.add(option.value);
			else next.delete(option.value);
		}
		if (
			hide &&
			(sources.some((s) => used(s.option.value)) ||
				(usedAuto(row) &&
					!row.sources.some((s) => s.automatic && usableSource(s) && !next.has(s.option.value))))
		) {
			notifications.show({ color: "orange", message: t("modelFlow.changeRoleFirst") });
			return;
		}
		setHiddenModels?.([...next]);
	}
	async function apply(action: ModelLibraryAction, row?: CatalogRow) {
		if (!admin || !library || pending) return;
		const revision =
			action.action === "undo"
				? notice?.revision
				: panel?.kind === "suggestion"
					? panel.revision
					: library.revision;
		if (
			action.action === "automatic" &&
			!action.enabled &&
			row &&
			!row.sources.some((s) => s.option.value !== action.source && s.automatic && usableSource(s))
		) {
			if (usedAuto(row)) {
				notifications.show({ color: "orange", message: t("modelLibrary.lastInUse") });
				return;
			}
			if (
				!(await confirm({
					title: t("modelLibrary.lastTitle"),
					message: t("modelLibrary.lastHint", { name: row.name }),
					confirmLabel: t("modelLibrary.disable"),
				}))
			)
				return;
		}
		try {
			saved(await change(action, revision), action);
		} catch (err) {
			if (panel?.kind === "suggestion") setPanel(undefined);
			notifications.show({
				color: "red",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	}
	const error = modelsError ?? autoModelsError ?? descriptions.find((entry) => entry.error)?.error;
	const filterCount = Number(issues) + Number(includeHidden) + Number(onlyCustomized);
	return (
		<Stack gap="xs" className={classes.catalog}>
			<Group gap="xs" wrap="nowrap">
				<TextInput
					ref={searchInput}
					size="xs"
					leftSection={<IconSearch size={14} />}
					aria-label={t("catalog.search")}
					placeholder={t("catalog.search")}
					value={search}
					onChange={(e) => filter(e.currentTarget.value)}
					className={classes.search}
					rightSection={
						search && (
							<ActionIcon
								variant="subtle"
								color="gray"
								size="sm"
								aria-label={t("modelLibrary.clearSearch")}
								onClick={() => {
									filter("");
									searchInput.current?.focus();
								}}
							>
								<IconX size={14} />
							</ActionIcon>
						)
					}
				/>
				<Text c="dimmed" size="xs">
					{t("modelLibrary.count", { count: rows.length })}
					<span className={classes.wide}>
						{" "}
						·{" "}
						{t("modelSettingsSourceCount", {
							count: rows.reduce((sum, row) => sum + row.sources.length, 0),
						})}
					</span>
				</Text>
				<Popover position="bottom-end" shadow="md" trapFocus returnFocus>
					<Indicator label={filterCount} disabled={!filterCount} size={15} offset={4}>
						<Popover.Target>
							<ActionIcon
								size={30}
								color={filterCount ? "indigo" : "gray"}
								variant={filterCount ? "light" : "subtle"}
								title={t("modelLibrary.filters")}
								aria-label={t("modelLibrary.filters")}
							>
								<IconFilter size={17} />
							</ActionIcon>
						</Popover.Target>
					</Indicator>
					<Popover.Dropdown>
						<Stack gap="sm">
							<Checkbox
								size="xs"
								label={t("modelFlow.issues")}
								checked={issues}
								onChange={(e) => setIssues(e.currentTarget.checked)}
							/>
							<Checkbox
								size="xs"
								label={t("modelFlow.includeHidden")}
								checked={includeHidden}
								onChange={(e) => showHidden(e.currentTarget.checked)}
							/>
							<Checkbox
								size="xs"
								label={t("catalog.onlyCustomized")}
								checked={onlyCustomized}
								onChange={(e) => custom(e.currentTarget.checked)}
							/>
						</Stack>
					</Popover.Dropdown>
				</Popover>
			</Group>
			{error && (
				<Alert p="xs" color="orange">
					{error.message}
				</Alert>
			)}
			{admin && issue && (
				<Alert p="xs" color="orange">
					{t(`modelLibrary.issue.${issue}`)}
				</Alert>
			)}
			{modelsLoading && !library ? (
				<Loader size="sm" />
			) : rows.length === 0 ? (
				<Text size="sm" c="dimmed">
					{!(library?.models.length ?? allModels.length)
						? t("catalog.noModels")
						: tn("noModelMatches")}
				</Text>
			) : (
				<Table
					ref={table}
					className={classes.grid}
					onKeyDown={(event) => {
						if (
							event.key !== "Escape" ||
							event.defaultPrevented ||
							!panel ||
							!event.currentTarget.contains(event.target as Node)
						)
							return;
						setPanel(undefined);
						focusRow(panel.id);
					}}
				>
					<Table.Thead>
						<Table.Tr>
							<Table.Th>{t("catalog.col.model")}</Table.Th>
							<Table.Th className={classes.wide}>{t("catalog.col.context")}</Table.Th>
							<Table.Th>{t("modelFlow.sources")}</Table.Th>
							<Table.Th aria-label={tn("modelActions")} />
						</Table.Tr>
					</Table.Thead>
					<Table.Tbody>
						{page(rows, limit, panel?.id).map((row) => (
							<ModelCatalogRow
								key={row.id}
								row={row}
								admin={admin}
								pending={pending}
								metadata={metadata}
								panel={panel?.id === row.id ? panel.kind : undefined}
								onPanel={(kind) =>
									setPanel(kind ? { kind, id: row.id, revision: library?.revision } : undefined)
								}
								onChange={(action) => void apply(action, row)}
								onEdit={edit}
								onParameters={openParams}
								onDetails={inspect}
								defaultModel={defaultModel}
								summaryModel={summaryModel}
								setDefaultModel={setDefaultModel}
								setSummaryModel={setSummaryModel}
								onHide={
									setHiddenModels ? (sources, hide) => toggleHidden(row, sources, hide) : undefined
								}
							/>
						))}
					</Table.Tbody>
				</Table>
			)}
			{rows.length > limit && (
				<Button size="xs" variant="subtle" onClick={() => more(limit + PAGE_SIZE)}>
					{tn("contextComposition.loadMore")}
				</Button>
			)}
			{notice && admin && notice.revision === library?.revision && (
				<Portal>
					<Group
						wrap="nowrap"
						gap={8}
						role="status"
						className={classes.notice}
						style={{ zIndex: Z.toast }}
					>
						<IconCheck size={16} />
						<Text size="sm" className={classes.wrap}>
							{notice.message}
						</Text>
						{library.canUndo && (
							<Button
								size="compact-xs"
								variant="subtle"
								disabled={pending}
								onClick={() => void apply({ action: "undo" })}
							>
								{t("modelLibrary.undo")}
							</Button>
						)}
						<ActionIcon
							size="sm"
							color="gray"
							variant="subtle"
							aria-label={t("common:close")}
							onClick={() => setNotice(undefined)}
						>
							<IconX size={14} />
						</ActionIcon>
					</Group>
				</Portal>
			)}
			{editing && admin && (
				<ModelLibraryModal edit={editing} onClose={() => edit(undefined)} onSaved={saved} />
			)}
			{parameters && (
				<ModelParametersModal
					{...parameters}
					onClose={() => openParams(undefined)}
					onDetails={() => {
						inspect(parameters.model);
						openParams(undefined);
					}}
				/>
			)}
			{details && (
				<ModelPriceModal
					opened
					onClose={() => inspect(undefined)}
					model={details}
					defaultModel={defaultModel}
					summaryModel={summaryModel}
					onSetAsDefaultModel={admin ? setDefaultModel : undefined}
					onSetAsSummaryModel={admin ? setSummaryModel : undefined}
					readOnlySelection={
						hidden.has(details.value) || details.available === false || details.catalogMissing
					}
					hasUnsavedChanges={hasUnsavedChanges}
				/>
			)}
		</Stack>
	);
}
