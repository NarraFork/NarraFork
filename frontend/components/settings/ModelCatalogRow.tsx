import {
	ActionIcon,
	Button,
	Group,
	Menu,
	Switch,
	Table,
	Text,
	UnstyledButton,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { ModelDescription } from "@shared/model-catalog/schema/api";
import { parseModelId } from "@shared/model-id";
import type { ModelLibraryAction } from "@shared/model-library";
import {
	IconChevronDown,
	IconChevronRight,
	IconDots,
	IconEye,
	IconEyeOff,
	IconX,
} from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { formatCompactNumber } from "../../lib/compact-number";
import type { ModelOption } from "../../lib/constants";
import { groupStatus, isModelUnavailable } from "../../lib/model-groups";
import { type CatalogRow, type CatalogSource, usableSource } from "./model-catalog-rows";
import type { ModelLibraryEdit } from "./ModelLibraryModal";
import classes from "./ModelCatalogSection.module.css";

export interface CatalogRoles {
	defaultModel?: string;
	summaryModel?: string;
	setDefaultModel?: (value: string) => void;
	setSummaryModel?: (value: string) => void;
}

export interface ParameterTarget {
	model: ModelOption;
	modelId?: string;
	scope: "model" | "connection";
	field?: "contextWindow";
}

type Panel = "sources" | "suggestion";
interface Props extends CatalogRoles {
	row: CatalogRow;
	admin: boolean;
	pending: boolean;
	metadata: ReadonlyMap<string, ModelDescription | undefined>;
	panel?: Panel;
	onPanel: (panel?: Panel) => void;
	onParameters: (target: ParameterTarget) => void;
	onDetails: (model: ModelOption) => void;
	onEdit: (edit: ModelLibraryEdit) => void;
	onChange: (action: ModelLibraryAction) => void;
	onHide?: (sources: CatalogSource[], hide: boolean) => void;
}

function focusSuggestion(node: HTMLDivElement | null) {
	node?.focus({ preventScroll: true });
	node?.scrollIntoView({ block: "nearest" });
}

function windowLabel(values: (number | undefined)[]) {
	const windows = values.filter((value) => value !== undefined);
	if (!windows.length) return "—";
	const low = Math.min(...windows);
	const high = Math.max(...windows);
	const label = formatCompactNumber(low).compact;
	return low === high ? label : `${label}–${formatCompactNumber(high).compact}`;
}

export function ModelCatalogRow({
	row,
	admin,
	pending,
	metadata,
	panel,
	onPanel,
	onParameters,
	onDetails,
	onEdit,
	onChange,
	onHide,
	defaultModel,
	summaryModel,
	setDefaultModel,
	setSummaryModel,
}: Props) {
	const { t } = useTranslation("settings");
	const { t: tn } = useTranslation("narrator");
	const { model, name, sources, suggestion } = row;
	const first = sources[0];
	const representative = sources.find(usableSource) ?? first;
	const count =
		sources.length > 1 ? t("modelSettingsSourceCount", { count: sources.length }) : first.name;
	const hidden = sources.every((s) => s.hidden);
	const status = groupStatus(sources.map((s) => s.status));
	const expanded = panel === "sources";
	const asking = panel === "suggestion" && admin && suggestion;
	const toggle = () => onPanel(expanded ? undefined : "sources");
	function parameters(source?: CatalogSource, field?: "contextWindow") {
		onParameters({
			model: { ...(source ?? representative).option, label: name },
			modelId: model?.id,
			scope: source ? "connection" : "model",
			field,
		});
	}
	function context(source?: CatalogSource, phone = false) {
		const label = windowLabel(
			(source ? [source] : sources).map((s) => {
				const info = metadata.get(s.option.value);
				if (model && !source) return info?.modelContextWindow ?? info?.modelOverride?.contextWindow;
				const field = info?.effective.contextWindow;
				return field && field.origin !== "default" ? field.value : undefined;
			}),
		);
		return (
			<UnstyledButton
				className={phone ? classes.phoneContext : classes.context}
				aria-label={t("modelLibrary.context", { name: source?.option.value ?? name })}
				onClick={() => parameters(source, "contextWindow")}
			>
				{label}
			</UnstyledButton>
		);
	}
	function actions(source?: CatalogSource) {
		const value = source?.option ?? row.selection;
		const single = source ?? (model?.sources.length === 1 ? first : undefined);
		const usable = source ? usableSource(source) : !hidden && !isModelUnavailable(status);
		const isHidden = source?.hidden ?? hidden;
		return (
			<Menu position="bottom-end" shadow="md" withinPortal offset={3}>
				<Menu.Target>
					<ActionIcon
						size={30}
						color="gray"
						variant="subtle"
						aria-label={t("modelLibrary.more", { name: source?.option.value ?? name })}
					>
						<IconDots size={17} />
					</ActionIcon>
				</Menu.Target>
				<Menu.Dropdown>
					<Menu.Item onClick={() => parameters(source)}>
						{t(
							!admin
								? "modelFlow.parameters"
								: source
									? "modelLibrary.editSource"
									: "catalog.editParameters",
						)}
					</Menu.Item>
					<Menu.Item onClick={() => onDetails(value ?? representative.option)}>
						{t("catalog.details")}
					</Menu.Item>
					{admin && model && (
						<>
							<Menu.Divider />
							{!source && (
								<Menu.Item
									disabled={pending}
									onClick={() => onEdit({ kind: "rename", modelId: model.id })}
								>
									{t("modelLibrary.rename")}
								</Menu.Item>
							)}
							{!source && (
								<Menu.Item
									disabled={pending}
									onClick={() => onEdit({ kind: "add", modelId: model.id })}
								>
									{t("modelLibrary.add")}
								</Menu.Item>
							)}
							{single && (
								<Menu.Item
									disabled={pending}
									onClick={() =>
										onEdit({ kind: "move", modelId: model.id, source: single.option.value })
									}
								>
									{t(source ? "modelLibrary.move" : "modelLibrary.mergeInto")}
								</Menu.Item>
							)}
							{source && model.sources.length > 1 && (
								<Menu.Item
									disabled={pending}
									onClick={() =>
										onEdit({ kind: "split", modelId: model.id, source: source.option.value })
									}
								>
									{t("modelLibrary.split")}
								</Menu.Item>
							)}
						</>
					)}
					{admin && (onHide || (usable && value && (setDefaultModel || setSummaryModel))) && (
						<>
							<Menu.Divider />
							{usable && value && setDefaultModel && (
								<Menu.Item
									disabled={value.value === defaultModel}
									onClick={() => setDefaultModel(value.value)}
								>
									{tn("setAsDefaultModel")}
								</Menu.Item>
							)}
							{usable && value && setSummaryModel && (
								<Menu.Item
									disabled={value.value === summaryModel}
									onClick={() => setSummaryModel(value.value)}
								>
									{tn("setAsSummaryModel")}
								</Menu.Item>
							)}
							{onHide && (
								<Menu.Item
									leftSection={isHidden ? <IconEye size={14} /> : <IconEyeOff size={14} />}
									onClick={() => onHide(source ? [source] : sources, !isHidden)}
								>
									{t(isHidden ? "modelFlow.unhide" : "modelFlow.hide")}
								</Menu.Item>
							)}
						</>
					)}
				</Menu.Dropdown>
			</Menu>
		);
	}
	function automatic(source: CatalogSource) {
		const { binding, option } = source;
		if (binding?.excluded) {
			const reason = t("modelLibrary.excluded", { provider: option.provider });
			return (
				<UnstyledButton
					className={classes.manual}
					title={reason}
					onClick={() => notifications.show({ message: reason })}
				>
					{t("modelLibrary.manual")}
				</UnstyledButton>
			);
		}
		if (!admin || !binding)
			return (
				<Text size="xs" c="dimmed">
					{t(source.automatic ? "modelLibrary.automatic" : "modelLibrary.manual")}
				</Text>
			);
		return (
			<Switch
				size="xs"
				aria-label={t("modelLibrary.participate", { source: option.value })}
				checked={source.automatic}
				disabled={pending}
				onChange={(e) =>
					onChange({ action: "automatic", source: option.value, enabled: e.currentTarget.checked })
				}
			/>
		);
	}
	return (
		<>
			<Table.Tr
				data-model={row.id}
				className={classes.row}
				data-active={expanded || undefined}
				onClick={(event) => {
					if (!(event.target as Element).closest("button, [role=menuitem]")) toggle();
				}}
			>
				<Table.Td>
					<div className={classes.name}>
						<UnstyledButton className={classes.title} aria-expanded={expanded} onClick={toggle}>
							{expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
							<span>
								{name}
								{(hidden || status === "partial" || isModelUnavailable(status)) && (
									<Text component="span" size="xs" c={hidden ? "dimmed" : "orange"}>
										{" "}
										· {t(`modelFlow.${hidden ? "hidden" : status}`)}
									</Text>
								)}
							</span>
						</UnstyledButton>
						{context(undefined, true)}
						{admin && suggestion && !asking && (
							<UnstyledButton
								disabled={pending}
								className={classes.merge}
								onClick={() => onPanel("suggestion")}
							>
								{t("modelLibrary.merge")}
							</UnstyledButton>
						)}
					</div>
				</Table.Td>
				<Table.Td className={classes.wide}>{context()}</Table.Td>
				<Table.Td>
					<UnstyledButton
						className={classes.count}
						aria-label={`${name} · ${count}`}
						aria-expanded={expanded}
						onClick={toggle}
					>
						{count}
					</UnstyledButton>
				</Table.Td>
				<Table.Td onClick={(e) => e.stopPropagation()}>{actions()}</Table.Td>
			</Table.Tr>
			{asking && (
				<Table.Tr>
					<Table.Td colSpan={4} className={classes.panel}>
						<div className={classes.ask} role="group" tabIndex={-1} ref={focusSuggestion}>
							<div>
								<Text size="sm" fw={600}>
									{t("modelLibrary.mergeQuestion", { source: first.name, name: suggestion.name })}
								</Text>
								<Text size="xs" c="dimmed">
									{t(first.automatic ? "modelLibrary.keepPreferences" : "modelLibrary.keepManual")}
								</Text>
							</div>
							<Group gap={5}>
								<Button
									size="xs"
									color="gray"
									variant="subtle"
									disabled={pending}
									onClick={() => onChange({ action: "dismiss", source: first.option.value })}
								>
									{t("modelLibrary.dismiss")}
								</Button>
								<Button
									size="xs"
									disabled={pending}
									onClick={() =>
										onChange({
											action: "move",
											source: first.option.value,
											targetId: suggestion.id,
										})
									}
								>
									{t("modelLibrary.confirm")}
								</Button>
								<ActionIcon
									size="sm"
									variant="subtle"
									color="gray"
									aria-label={t("common:close")}
									onClick={() => onPanel()}
								>
									<IconX size={14} />
								</ActionIcon>
							</Group>
						</div>
					</Table.Td>
				</Table.Tr>
			)}
			{expanded && (
				<Table.Tr>
					<Table.Td colSpan={4} className={classes.panel}>
						<div className={classes.sources}>
							<div className={classes.legend}>
								<span>{t("modelFlow.sources")}</span>
								<span className={classes.wide}>{t("catalog.col.context")}</span>
								<span className={classes.auto}>{t("modelLibrary.automatic")}</span>
							</div>
							{sources.map((source) => {
								const { option } = source;
								return (
									<div className={classes.source} key={option.value} data-source={option.value}>
										<div>
											<UnstyledButton
												className={classes.sourceName}
												title={option.value}
												onClick={() => parameters(source)}
											>
												{source.name}
												{metadata.get(option.value)?.connectionOverride && (
													<span className={classes.accent}> · {t("modelLibrary.custom")}</span>
												)}
												{source.hidden && (
													<Text component="span" size="xs" c="dimmed">
														{" "}
														· {t("modelFlow.hidden")}
													</Text>
												)}
												{isModelUnavailable(source.status) && (
													<Text component="span" size="xs" c="orange">
														{" "}
														· {t(`modelFlow.${source.status}`)}
													</Text>
												)}
												<span className={classes.upstream}>{parseModelId(option.value).model}</span>
											</UnstyledButton>
										</div>
										{context(source)}
										<div className={classes.auto}>{automatic(source)}</div>
										{actions(source)}
									</div>
								);
							})}
						</div>
					</Table.Td>
				</Table.Tr>
			)}
		</>
	);
}
