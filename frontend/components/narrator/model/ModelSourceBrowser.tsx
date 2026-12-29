import { ActionIcon, Badge, Group, Text, Tooltip } from "@mantine/core";
import { useInViewport } from "@mantine/hooks";
import { IconCheck, IconDots, IconInfoCircle } from "@tabler/icons-react";
import { type ReactNode, type Ref, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactNumber } from "../../../lib/compact-number";
import type { ModelOption } from "../../../lib/constants";
import { modelSources } from "../../../lib/model-groups";
import { previewModelSource } from "../../../lib/model-routing";
import { formatCountdown } from "../../../lib/relative-time";
import { formatReferencePrice, modelProviderPrefix } from "./model-menu-selection";
import {
	hasModelQuickActions,
	type ModelMenuActions,
	SourceWindowValue,
	useModelQuickTriggers,
} from "./ModelQuickActions";
import { QuotaWindowBars } from "./QuotaWindowBars";
import classes from "./ModelMenuItems.module.css";

export interface RowControls extends ModelMenuActions {
	byValue: ReadonlyMap<string, ModelOption>;
	providerLabels: Record<string, string>;
	onSelect: (value: string) => void;
	onQuick: (model: ModelOption, origin: HTMLElement, role?: string) => void;
}

export function ProviderBadges({
	prefix,
	controls,
}: {
	prefix: string;
	controls: ModelMenuActions;
}) {
	const badge = controls.providerBadges?.[prefix];
	const balance = controls.providerBalances?.[prefix];
	if (!badge && !balance) return null;
	return (
		<Group gap={4} wrap="nowrap" style={{ minWidth: 0 }}>
			{badge && (
				<Tooltip
					label={badge.tooltip}
					disabled={!badge.tooltip}
					multiline
					withinPortal
					style={{ whiteSpace: "pre-line" }}
				>
					{badge.bars?.length ? (
						<span role="img" aria-label={badge.text} style={{ display: "inline-flex" }}>
							<QuotaWindowBars bars={badge.bars} size="xs" stale={badge.stale} />
						</span>
					) : (
						<Badge size="xs" variant="light" color={badge.color} tt="none">
							{badge.text}
						</Badge>
					)}
				</Tooltip>
			)}
			{balance && (
				<Tooltip
					label={balance.tooltip}
					disabled={!balance.tooltip}
					multiline
					withinPortal
					maw={360}
					style={{ whiteSpace: "pre-line" }}
				>
					<Text
						span
						size="xs"
						c="dimmed"
						data-provider-balance={prefix}
						truncate
						maw={140}
						opacity={balance.stale ? 0.6 : undefined}
						tt="none"
						fw={400}
					>
						{balance.text}
					</Text>
				</Tooltip>
			)}
		</Group>
	);
}

/** The primary button, its quick actions, and its source are separate targets. */
export function ModelMenuRow({
	model,
	target = model,
	selectionValue,
	onInspect,
	controls,
	selected,
	selectedRef,
	browse,
	source = false,
	role,
	children,
	open,
	title,
	showMeta,
}: {
	model: ModelOption;
	target?: ModelOption;
	selectionValue?: string;
	/** A manual-only group always opens its bindings instead of choosing its first row. */
	onInspect?: () => void;
	controls: RowControls;
	selected: boolean;
	selectedRef?: Ref<HTMLButtonElement>;
	browse?: ReactNode;
	source?: boolean;
	role?: string;
	children?: ReactNode;
	open?: boolean;
	title?: string;
	/** In the source list, reveal full IDs and costs on demand, not on every hover. */
	showMeta?: boolean;
}) {
	const { t } = useTranslation("narrator");
	const { t: ts } = useTranslation("settings");
	const { value, catalogMissing, autoSources } = model;
	const openQuick = hasModelQuickActions(target, controls, role)
		? (origin: HTMLElement) => controls.onQuick(target, origin, role)
		: undefined;
	const triggers = useModelQuickTriggers(openQuick);
	const showDots = openQuick && !(source && autoSources);
	const lastUsed = source && controls.observedModel === value;
	const context =
		!model.libraryId &&
		model.contextWindow != null &&
		model.contextWindow > 0 &&
		t("modelMenuContext", { size: formatCompactNumber(model.contextWindow).compact });
	const detail = [title, context, model.rateMultiplier != null && `×${model.rateMultiplier}`]
		.filter(Boolean)
		.join(" · ");
	return (
		<div
			className={classes.row}
			data-model-row={value}
			data-open={open || undefined}
			data-role={role}
			title={showMeta == null && detail ? detail : undefined}
			{...triggers}
		>
			<button
				type="button"
				ref={selectedRef}
				role="menuitemradio"
				aria-checked={selected}
				tabIndex={-1}
				className={classes.item}
				data-menu-item
				data-model-option={value}
				data-model-source={source && !autoSources ? value : undefined}
				data-model-auto={source && autoSources ? value : undefined}
				disabled={!onInspect && (model.available === false || catalogMissing)}
				onClick={onInspect ?? (() => controls.onSelect(selectionValue ?? value))}
			>
				<span className={classes.fill}>
					<span className={classes.line}>
						{children ?? <span className={classes.cut}>{model.label}</span>}
					</span>
					{showMeta && detail && <span className={classes.metadata}>{detail}</span>}
					{lastUsed && <span className={classes.observed}>{t("autoSourceLastUsed")}</span>}
					{!onInspect && model.available === false && !catalogMissing && (
						<span className={classes.warn}>
							{t(autoSources ? "autoReasonNoneAvailable" : "modelTemporarilyUnavailable")}
						</span>
					)}
					{!onInspect && catalogMissing && (
						<span className={classes.warn}>
							{t("modelCatalogMissing")} ·{" "}
							{model.pinnedAs?.length
								? t("modelCatalogMissingHint", {
										roles: model.pinnedAs
											.map((pin) => (pin === "default" ? ts("defaultModel") : ts("summaryModel")))
											.join(" / "),
									})
								: t("modelCatalogMissingHintGeneric")}
						</span>
					)}
				</span>
				{selected && (
					<span className={classes.check}>
						<IconCheck size={15} />
					</span>
				)}
			</button>
			{source && !autoSources && model.libraryId && controls.library && (
				<SourceContext
					model={model}
					onEdit={
						controls.canManageModels && !model.catalogMissing ? controls.onShowPrice : undefined
					}
				/>
			)}
			{browse}
			{showDots && (
				<button
					type="button"
					className={classes.dots}
					data-model-quick={target.value}
					aria-haspopup="dialog"
					aria-label={t("modelQuickActions", { model: target.label })}
					onClick={(event) => openQuick(event.currentTarget)}
				>
					<IconDots size={16} />
				</button>
			)}
		</div>
	);
}

/** Only expanded sources read parameters. The same batched query backs settings and
 * the editor; the discovery window may not reflect the user's local override. */
function SourceContext({
	model,
	onEdit,
}: {
	model: ModelOption;
	onEdit?: ModelMenuActions["onShowPrice"];
}) {
	const { t } = useTranslation("narrator");
	const { ref, inViewport } = useInViewport<HTMLElement>();
	const text = inViewport ? <SourceWindowValue model={model} /> : "—";
	if (!onEdit)
		return (
			<span ref={ref} className={classes.more}>
				{text}
			</span>
		);
	return (
		<button
			ref={ref}
			type="button"
			className={classes.more}
			data-model-context={model.value}
			aria-label={t("modelQuickSourceContext", { source: model.value })}
			onClick={() => onEdit(model, "contextWindow")}
		>
			{text}
		</button>
	);
}

/** Automatic and manual-only sources are never interchangeable in the preview. */
export function ModelSourceBrowser({
	model,
	controls,
	currentModel,
}: {
	model: ModelOption;
	controls: RowControls;
	currentModel: string;
}) {
	const { t } = useTranslation("narrator");
	const bindings = modelSources(model, controls.byValue);
	const automatic = new Map(model.autoSources?.map((item) => [item.value, item]));
	const decision = previewModelSource(
		model,
		modelProviderPrefix(controls.observedModel) ?? undefined,
	);
	const choice =
		decision.value && decision.reason !== "unavailable" && automatic.get(decision.value);
	const infoId = useId();
	const [expanded, setExpanded] = useState(false);
	const observed = bindings.find((item) => item.value === controls.observedModel);
	function sourceLabel(value: string) {
		const prefix = modelProviderPrefix(value) ?? "";
		const channel = controls.byValue.get(value)?.channel;
		return `${controls.providerLabels[prefix] ?? prefix}${channel ? ` · ${channel}` : ""}`;
	}
	const predicted = choice && model.available !== false && sourceLabel(choice.value);
	return (
		<div
			onKeyDown={(event) => {
				if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
				if (event.key === "?" || (expanded && event.key === "Escape")) {
					event.preventDefault();
					event.stopPropagation();
					setExpanded(!expanded);
				}
			}}
		>
			{automatic.size > 0 && (
				<ModelMenuRow
					model={model}
					controls={controls}
					selected={currentModel === model.value}
					showMeta={expanded}
					source
					browse={
						<ActionIcon
							type="button"
							data-model-routing-info
							aria-label={t("modelMenuRoutingInfo")}
							aria-expanded={expanded}
							aria-controls={expanded ? infoId : undefined}
							color="gray"
							size="md"
							variant="subtle"
							onClick={() => setExpanded(!expanded)}
						>
							<IconInfoCircle size={15} />
						</ActionIcon>
					}
				>
					<span>{t("autoSourceAuto")}</span>
					{predicted && <span className={classes.hint}>{predicted}</span>}
				</ModelMenuRow>
			)}
			{expanded && automatic.size > 0 && (
				<div id={infoId} className={classes.reasons} role="status" data-model-reasons>
					<div>
						{predicted
							? `${t("modelSourcePreview", { name: predicted })} · ${t(`modelRoutingReason.${decision.reason}`)}`
							: t("autoReasonNoneAvailable")}
					</div>
					{observed && (
						<div>
							{t("autoSourceLastUsed")} · {sourceLabel(observed.value)}
							{controls.observedReason &&
								` · ${t(`modelRoutingReason.${controls.observedReason}`)}`}
						</div>
					)}
				</div>
			)}
			<div className={classes.legend}>{t("modelMenuFixed")}</div>
			{bindings.map((option) => {
				const source = automatic.get(option.value);
				const prefix = modelProviderPrefix(option.value) ?? option.provider ?? "";
				const price = formatReferencePrice(source?.referencePrice);
				const info = [
					option.value,
					price && t("autoSourcePrice", { price }),
					source?.credentialLabel && t("autoSourceCredential", { label: source.credentialLabel }),
				]
					.filter(Boolean)
					.join(" · ");
				return (
					<ModelMenuRow
						key={option.value}
						model={option}
						controls={controls}
						selected={currentModel === option.value}
						source
						title={info}
						showMeta={expanded}
					>
						<span className={classes.cut}>{sourceLabel(option.value)}</span>
						{!source && <small>{t("modelMenuManualOnly")}</small>}
						{source?.subscription && <small>{t("autoSourceSubscription")}</small>}
						{source?.unreachable && <small>{t("autoSourceUnreachable")}</small>}
						{source?.inputLimited && <small>{t("autoSourceInputLimited")}</small>}
						{source && !source.available && source.resetsAt && (
							<small>{t("autoSourceResetsIn", { time: formatCountdown(source.resetsAt) })}</small>
						)}
						<ProviderBadges prefix={prefix} controls={controls} />
					</ModelMenuRow>
				);
			})}
		</div>
	);
}
