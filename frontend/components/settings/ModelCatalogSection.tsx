import {
	ActionIcon,
	Alert,
	Badge,
	Box,
	Button,
	Card,
	Checkbox,
	Group,
	Loader,
	Menu,
	Stack,
	Switch,
	Table,
	Text,
	TextInput,
	UnstyledButton,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { ModelDescription } from "@shared/model-catalog/schema/api";
import { IconDotsVertical, IconEye, IconEyeOff, IconSearch } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useAuth";
import {
	useCatalogStatus,
	useCatalogUpdate,
	useModelDescriptions,
} from "../../hooks/useModelCatalog";
import { useAllModels } from "../../hooks/useModels";
import { formatCompactNumber } from "../../lib/compact-number";
import type { ModelOption } from "../../lib/constants";
import { formatLocaleDate, formatLocaleDateTime } from "../../lib/intl-format";
import {
	groupSelectableModels,
	groupStatus,
	isModelUnavailable,
	modelSourceStatus,
	modelSources,
} from "../../lib/model-groups";
import { createModelQueryMatcher, createModelSearchIndex } from "../../lib/model-search";
import { ModelPriceModal } from "../narrator/model/ModelPriceModal";
import classes from "./ModelCatalogSection.module.css";

export function CatalogStatusCard() {
	const { t } = useTranslation("settings");
	const { data: user } = useCurrentUser();
	const isAdmin = user?.role === "admin";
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

interface Props {
	defaultModel?: string;
	summaryModel?: string;
	setDefaultModel?: (v: string) => void;
	setSummaryModel?: (v: string) => void;
	hiddenModels?: string[];
	setHiddenModels?: (v: string[]) => void;
	hasUnsavedChanges?: boolean;
}

function windowRange(descriptions: (ModelDescription | undefined)[]) {
	const windows = descriptions.flatMap((info) => {
		const field = info?.effective.contextWindow;
		return field && field.origin !== "default" ? [field.value] : [];
	});
	if (!windows.length) return "—";
	const low = Math.min(...windows);
	const high = Math.max(...windows);
	const label = formatCompactNumber(low).compact;
	return low === high ? label : `${label}–${formatCompactNumber(high).compact}`;
}

const PAGE_SIZE = 50;
/** List real, configured models, not the downloadable metadata dictionary. */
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
	const {
		allModels,
		autoModels,
		providerLabels,
		readiness,
		hiddenModels: savedHidden,
		modelsLoading,
		modelsError,
		autoModelsError,
	} = useAllModels();
	const [search, setSearch] = useState("");
	const [issues, setIssues] = useState(false);
	const [includeHidden, showHidden] = useState(false);
	const [onlyCustomized, custom] = useState(false);
	const [editing, edit] = useState<ModelOption>();
	const [limit, more] = useState(PAGE_SIZE);
	const hidden = useMemo(
		() => (hiddenModels ? new Set(hiddenModels) : savedHidden),
		[hiddenModels, savedHidden],
	);
	const options = useMemo(() => {
		const concrete = new Map(allModels.map((option) => [option.value, option]));
		const visible = groupSelectableModels([...autoModels, ...allModels], hidden);
		if (includeHidden) visible.push(...allModels.filter((m) => hidden.has(m.value)));
		return visible.map((option) => ({ option, sources: modelSources(option, concrete) }));
	}, [allModels, autoModels, hidden, includeHidden]);
	// Ordinary browsing describes only displayed rows. A metadata search (including aliases)
	// or an override filter also needs the hidden-by-pagination rows.
	const candidates = useMemo(
		() =>
			issues
				? options.filter(({ sources }) =>
						sources.some((s) => isModelUnavailable(modelSourceStatus(s, readiness))),
					)
				: options,
		[issues, options, readiness],
	);
	const needMetadataForAll = !!search.trim() || onlyCustomized;
	const values = useMemo(
		() => [
			...new Set(
				(needMetadataForAll ? candidates : candidates.slice(0, limit)).flatMap((row) =>
					row.sources.map((source) => source.value),
				),
			),
		],
		[candidates, limit, needMetadataForAll],
	);
	const descriptions = useModelDescriptions(values);
	const metadata = new Map(values.map((value, index) => [value, descriptions[index]?.data]));
	const index = useMemo(
		() => createModelSearchIndex([...allModels, ...autoModels], { providerLabels }),
		[allModels, autoModels, providerLabels],
	);
	const matches = createModelQueryMatcher(search);
	const rows = candidates.filter(({ option, sources }) => {
		if (!needMetadataForAll) return true;
		return sources.some((s) => {
			const info = metadata.get(s.value);
			if (onlyCustomized && !info?.connectionOverride && !info?.modelOverride) return false;
			return matches(
				`${index.get(option.value) ?? ""} ${index.get(s.value) ?? ""} ${info?.catalogName?.toLowerCase() ?? ""}`,
			);
		});
	});
	const toggle = (option: ModelOption, sources: ModelOption[], hide: boolean) => {
		// Never silently strand an automatic default/summary by removing its last source.
		if (
			hide &&
			option.autoSources &&
			(option.value === defaultModel || option.value === summaryModel)
		) {
			notifications.show({ color: "orange", message: t("modelFlow.changeRoleFirst") });
			return;
		}
		const next = new Set(hidden);
		for (const source of sources) {
			if (hide) next.add(source.value);
			else next.delete(source.value);
		}
		setHiddenModels?.([...next]);
	};
	const error = descriptions.find((entry) => entry.error)?.error;
	return (
		<Stack gap="xs" className={classes.catalog}>
			<Group gap="xs" className={classes.filters}>
				<TextInput
					size="xs"
					leftSection={<IconSearch size={14} />}
					aria-label={t("catalog.search")}
					placeholder={t("catalog.search")}
					value={search}
					onChange={(e) => {
						setSearch(e.currentTarget.value);
						more(PAGE_SIZE);
					}}
					className={classes.search}
				/>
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
			</Group>
			{(modelsError || autoModelsError || error) && (
				<Alert p="xs" color="orange">
					{(modelsError ?? autoModelsError ?? error)?.message}
				</Alert>
			)}
			{modelsLoading ? (
				<Loader size="sm" />
			) : rows.length === 0 ? (
				<Text size="sm" c="dimmed">
					{!allModels.length ? t("catalog.noModels") : tn("noModelMatches")}
				</Text>
			) : (
				<Table
					striped
					highlightOnHover
					verticalSpacing={7}
					horizontalSpacing="xs"
					className={classes.grid}
				>
					<Table.Thead>
						<Table.Tr>
							<Table.Th>{t("catalog.col.model")}</Table.Th>
							<Table.Th className={classes.wide}>{t("catalog.col.context")}</Table.Th>
							<Table.Th className={classes.cap}>{t("modelFlow.capability")}</Table.Th>
							<Table.Th>{t("modelFlow.sources")}</Table.Th>
							<Table.Th className={classes.wide}>{t("modelFlow.status")}</Table.Th>
							<Table.Th aria-label={tn("modelActions")} />
						</Table.Tr>
					</Table.Thead>
					<Table.Tbody>
						{rows.slice(0, limit).map(({ option, sources }) => {
							const isHidden = hidden.has(option.value);
							const status = groupStatus(sources.map((s) => modelSourceStatus(s, readiness)));
							const usable = !isHidden && !isModelUnavailable(status);
							const badge = (
								<Badge
									size="xs"
									variant="light"
									color={
										isHidden || status === "unknown"
											? "gray"
											: status === "ready"
												? "teal"
												: "orange"
									}
								>
									{t(`modelFlow.${isHidden ? "hidden" : status}`)}
								</Badge>
							);
							const infos = sources.map((s) => metadata.get(s.value));
							const range = windowRange(infos);
							const capabilities =
								[
									infos.some((m) => m?.effective.inputModalities?.value.includes("image")) &&
										t("catalog.modality.image"),
									infos.some((m) => m?.effective.nativeSearch?.value) && t("modelFlow.web"),
								]
									.filter(Boolean)
									.join(" · ") ||
								(infos.some((m) => m?.effective.inputModalities?.value.includes("text"))
									? t("catalog.modality.text")
									: "—");
							const sourceName =
								providerLabels[sources[0].provider ?? ""] ||
								sources[0].provider ||
								sources[0].value;
							return (
								<Table.Tr
									key={option.value}
									data-model={option.value}
									className={classes.row}
									onClick={() => edit(option)}
								>
									<Table.Td>
										<UnstyledButton onClick={() => edit(option)}>
											<Text size="sm" fw={500}>
												{option.label}
											</Text>
										</UnstyledButton>
										<Text className={classes.narrow} size="xs" c="dimmed">
											{range} · {capabilities}
										</Text>
									</Table.Td>
									<Table.Td className={classes.wide}>{range}</Table.Td>
									<Table.Td className={classes.cap}>{capabilities}</Table.Td>
									<Table.Td>
										{sources.length > 1
											? t("modelSettingsSourceCount", { count: sources.length })
											: sourceName}
										{(isHidden || status !== "ready") && (
											<Box className={classes.narrow}>{badge}</Box>
										)}
									</Table.Td>
									<Table.Td className={classes.wide}>{badge}</Table.Td>
									<Table.Td w={74}>
										<Group
											wrap="nowrap"
											gap={2}
											justify="flex-end"
											onClick={(e) => e.stopPropagation()}
										>
											<Button variant="subtle" size="compact-xs" onClick={() => edit(option)}>
												{t("modelFlow.details")}
											</Button>
											{setHiddenModels && (
												<Menu position="bottom-end" shadow="md" withinPortal>
													<Menu.Target>
														<ActionIcon
															aria-label={tn("modelActions")}
															size="sm"
															color="gray"
															variant="subtle"
														>
															<IconDotsVertical size={14} />
														</ActionIcon>
													</Menu.Target>
													<Menu.Dropdown>
														{usable && setDefaultModel && (
															<Menu.Item
																disabled={option.value === defaultModel}
																onClick={() => setDefaultModel(option.value)}
															>
																{tn("setAsDefaultModel")}
															</Menu.Item>
														)}
														{usable && setSummaryModel && (
															<Menu.Item
																disabled={option.value === summaryModel}
																onClick={() => setSummaryModel(option.value)}
															>
																{tn("setAsSummaryModel")}
															</Menu.Item>
														)}
														<Menu.Item
															leftSection={
																isHidden ? <IconEye size={14} /> : <IconEyeOff size={14} />
															}
															onClick={() => toggle(option, sources, !isHidden)}
														>
															{t(isHidden ? "modelFlow.unhide" : "modelFlow.hide")}
														</Menu.Item>
													</Menu.Dropdown>
												</Menu>
											)}
										</Group>
									</Table.Td>
								</Table.Tr>
							);
						})}
					</Table.Tbody>
				</Table>
			)}
			{rows.length > limit && (
				<Button size="xs" variant="subtle" onClick={() => more(limit + PAGE_SIZE)}>
					{tn("contextComposition.loadMore")}
				</Button>
			)}
			{editing && (
				<ModelPriceModal
					opened
					onClose={() => edit(undefined)}
					model={editing}
					defaultModel={defaultModel}
					summaryModel={summaryModel}
					onSetAsDefaultModel={setDefaultModel}
					onSetAsSummaryModel={setSummaryModel}
					readOnlySelection={hidden.has(editing.value)}
					hasUnsavedChanges={hasUnsavedChanges}
				/>
			)}
		</Stack>
	);
}
