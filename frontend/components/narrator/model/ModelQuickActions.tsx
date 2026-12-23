import { CloseButton } from "@mantine/core";
import type { ModelLibrary } from "@shared/model-library";
import type { RoutingReason } from "@shared/model-routing";
import { IconCheck, IconChevronRight } from "@tabler/icons-react";
import { type HTMLAttributes, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useModelDescription } from "../../../hooks/useModelCatalog";
import { formatCompactNumber } from "../../../lib/compact-number";
import {
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	isAutoModelOptionValue,
	type ModelOption,
} from "../../../lib/constants";
import { modelSources } from "../../../lib/model-groups";
import { previewModelSource } from "../../../lib/model-routing";
import type { ModelLibraryEdit } from "../../settings/ModelLibraryModal";
import { canAssignGlobalModelRole, modelProviderPrefix } from "./model-menu-selection";
import type { ProviderBalanceBadge, ProviderQuotaBadge } from "./use-model-menu-provider-badges";
import type { ProviderHeaderActions } from "./use-model-menu-refresh-props";
import classes from "./ModelMenuItems.module.css";

/** Display the effective window, not a stale gateway limit after a local edit. */
export function SourceWindowValue({ model }: { model: ModelOption }) {
	const { data } = useModelDescription(model.value);
	const size = data?.effective.contextWindow?.value ?? model.contextWindow;
	return size ? formatCompactNumber(size).compact : "—";
}

export interface ModelMenuActions {
	canManageModels?: boolean;
	onShowPrice?: (
		model: ModelOption,
		field?: "contextWindow" | "reasoningLevels",
		scope?: "model" | "connection",
	) => void;
	library?: ModelLibrary;
	onEditLibrary?: (edit: ModelLibraryEdit) => void;
	onEditDefaultModel?: () => void;
	onEditSummaryModel?: () => void;
	onSetAsDefaultModel?: (model: string) => void;
	onSetAsSummaryModel?: (model: string) => void;
	defaultModelValue?: string | null;
	summaryModelValue?: string | null;
	providerActions?: Record<string, ProviderHeaderActions>;
	onOpenProviderSettings?: (prefix: string) => void;
	providerBadges?: Record<string, ProviderQuotaBadge>;
	providerBalances?: Record<string, ProviderBalanceBadge>;
	providerLabels?: Record<string, string>;
	observedModel?: string;
	observedReason?: RoutingReason;
}

/** Keep a touch scroll or the synthetic click after a long press from picking a model. */
export function useModelQuickTriggers(
	onOpen?: (origin: HTMLElement) => void,
): HTMLAttributes<HTMLElement> {
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const start = useRef({ x: 0, y: 0 });
	const held = useRef(false);
	function cancel() {
		clearTimeout(timer.current);
		timer.current = undefined;
	}
	useEffect(() => cancel, []);
	if (!onOpen) return {};
	return {
		onContextMenu(event) {
			event.preventDefault();
			event.stopPropagation();
			const handled = held.current;
			if (timer.current) held.current = true;
			cancel();
			if (!handled) onOpen(event.currentTarget);
		},
		onKeyDown(event) {
			if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
			if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
				event.preventDefault();
				event.stopPropagation();
				onOpen(event.currentTarget);
			}
		},
		onPointerDown(event) {
			cancel();
			held.current = false;
			if (event.pointerType !== "touch" || !event.isPrimary) return;
			const origin = event.currentTarget;
			start.current = { x: event.clientX, y: event.clientY };
			timer.current = setTimeout(() => {
				held.current = true;
				onOpen(origin);
			}, 460);
		},
		onPointerMove(event) {
			if (
				timer.current &&
				Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) > 9
			)
				cancel();
		},
		// The browser re-hit-tests the compatibility click after touchend. In a narrow
		// viewport it may land on an action that has just appeared under the finger.
		onTouchEnd(event) {
			if (held.current) event.preventDefault();
		},
		onPointerCancel: cancel,
		onPointerUp: cancel,
		onPointerLeave: cancel,
		onClickCapture(event) {
			if (held.current && event.detail !== 0) {
				event.preventDefault();
				event.stopPropagation();
			}
			held.current = false;
		},
	};
}

/** A role row may resolve to a real model but the sentinel itself is never assignable. */
function quickCommands(model: ModelOption, actions: ModelMenuActions, role?: string) {
	const { value, catalogMissing } = model;
	const real = !!modelProviderPrefix(value);
	const admin = actions.canManageModels;
	const manualGroup = !model.autoSources && (model.manualSources?.length ?? 0) > 1;
	const assign =
		admin &&
		!manualGroup &&
		canAssignGlobalModelRole(value) &&
		!catalogMissing &&
		model.available !== false;
	return {
		setDefault: assign && actions.onSetAsDefaultModel,
		setSummary: assign && actions.onSetAsSummaryModel,
		editDefault:
			admin && (catalogMissing || role === FOLLOW_DEFAULT_MODEL) && actions.onEditDefaultModel,
		editSummary:
			admin && (catalogMissing || role === FOLLOW_SUMMARY_MODEL) && actions.onEditSummaryModel,
		details: (real || isAutoModelOptionValue(value)) && actions.onShowPrice,
	};
}

export function hasModelQuickActions(model: ModelOption, actions: ModelMenuActions, role?: string) {
	const prefix = modelProviderPrefix(model.value);
	return (
		Object.values(quickCommands(model, actions, role)).some(Boolean) ||
		!!(
			actions.canManageModels &&
			((model.libraryId && actions.onEditLibrary) ||
				(prefix &&
					(actions.providerActions?.[prefix]?.onRefresh || actions.onOpenProviderSettings)))
		)
	);
}

interface QuickProps extends ModelMenuActions {
	model: ModelOption;
	role?: string;
	allModels: ModelOption[];
	onClose: () => void;
	onDismiss?: () => void;
}

/** Shared by the picker and status bar. Selection of an edit target is strictly local:
 * global defaults retain the original auto or fixed value, never the edit target. */
export function ModelQuickActions({
	model,
	role,
	allModels,
	onClose,
	onDismiss = onClose,
	...actions
}: QuickProps) {
	const { t } = useTranslation("narrator");
	const box = useRef<HTMLDivElement>(null);
	const { value } = model;
	const auto = isAutoModelOptionValue(value);
	const { setDefault, setSummary, editDefault, editSummary, details } = quickCommands(
		model,
		actions,
		role,
	);
	const [choice, setChoice] = useState<string>();
	const sources = useMemo(
		() =>
			modelSources(model, new Map(allModels.map((item) => [item.value, item]))).filter((item) =>
				modelProviderPrefix(item.value),
			),
		[model, allModels],
	);
	const predicted =
		auto && previewModelSource(model, modelProviderPrefix(actions.observedModel) ?? undefined);
	const source =
		sources.find((item) => item.value === choice) ??
		sources.find((item) => item.value === actions.observedModel) ??
		sources.find((item) => predicted && item.value === predicted.value) ??
		sources[0];
	const prefix = modelProviderPrefix(source?.value);
	const refresh = prefix && actions.canManageModels ? actions.providerActions?.[prefix] : undefined;
	const editable = actions.canManageModels && source && !source.catalogMissing && details;
	const owner =
		actions.canManageModels && model.libraryId
			? actions.library?.models.find((item) => item.id === model.libraryId)
			: undefined;
	const edit = owner && actions.onEditLibrary;
	const { t: ts } = useTranslation("settings");
	const settings = prefix && actions.canManageModels && actions.onOpenProviderSettings;
	const providerName = (provider: string) => actions.providerLabels?.[provider] ?? provider;
	const sourceLabel = prefix
		? `${providerName(prefix)}${source.channel ? ` · ${source.channel}` : ""}`
		: "";
	function run(action: () => void) {
		onClose();
		action();
	}
	useLayoutEffect(() => {
		box.current?.focus({ preventScroll: true });
	}, []);
	return (
		<div
			ref={box}
			role="dialog"
			aria-label={t("modelQuickActions", { model: model.label })}
			className={classes.quick}
			tabIndex={-1}
			data-model-role-actions={value}
			onKeyDown={(event) => {
				event.stopPropagation();
				if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
				if (event.key === "Escape") {
					event.preventDefault();
					onDismiss();
					return;
				}
				const tab = event.key === "Tab";
				if (!tab && (event.target as HTMLElement).tagName === "SELECT") return;
				if (!tab && event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
				event.preventDefault();
				const items = Array.from(
					event.currentTarget.querySelectorAll<HTMLElement>(
						tab ? "button:not(:disabled), select" : "[data-quick]:not(:disabled)",
					),
				);
				const at = items.indexOf(event.target as HTMLElement);
				const up = event.key === "ArrowUp" || (tab && event.shiftKey);
				items[
					at < 0 ? (up ? items.length - 1 : 0) : (at + items.length + (up ? -1 : 1)) % items.length
				]?.focus();
			}}
		>
			<div className={classes.title}>
				<strong className={classes.cut}>{model.label}</strong>
				<CloseButton size="sm" aria-label={t("modelQuickClose")} onClick={onDismiss} />
			</div>
			{(setDefault || setSummary || editDefault || editSummary) && (
				<>
					<div className={classes.legend}>
						<span>{t("modelQuickGlobal")}</span>
						<span className={classes.cut}>{auto ? t("autoSourceAuto") : sourceLabel}</span>
					</div>
					{setDefault && (
						<button
							type="button"
							data-quick="default"
							aria-pressed={actions.defaultModelValue === value}
							onClick={() => run(() => setDefault(value))}
						>
							{t("setAsDefaultModel")}
							{actions.defaultModelValue === value && <IconCheck size={14} />}
						</button>
					)}
					{setSummary && (
						<button
							type="button"
							data-quick="summary"
							aria-pressed={actions.summaryModelValue === value}
							onClick={() => run(() => setSummary(value))}
						>
							{t("modelQuickSummary")}
							{actions.summaryModelValue === value && <IconCheck size={14} />}
						</button>
					)}
					{editDefault && (
						<button type="button" data-quick="editDefault" onClick={() => run(editDefault)}>
							{t("editDefaultModel")}
						</button>
					)}
					{editSummary && (
						<button type="button" data-quick="editSummary" onClick={() => run(editSummary)}>
							{t("editSummaryModel")}
						</button>
					)}
				</>
			)}
			{editable && owner && (
				<button
					type="button"
					data-quick="common"
					onClick={() => run(() => editable(source, undefined, "model"))}
				>
					{t("modelQuickCommon")}
					<IconChevronRight size={13} />
				</button>
			)}
			{edit && owner && (
				<>
					<button
						type="button"
						data-quick="rename"
						onClick={() => run(() => edit({ kind: "rename", modelId: owner.id }))}
					>
						{ts("modelLibrary.rename")}
					</button>
					<button
						type="button"
						data-quick="add"
						onClick={() => run(() => edit({ kind: "add", modelId: owner.id }))}
					>
						{ts("modelLibrary.add")}
					</button>
				</>
			)}
			{(editable || settings || refresh?.onRefresh || edit) && (
				<div className={classes.legend}>
					<span>{t("modelQuickSource")}</span>
					{sources.length > 1 ? (
						<select
							aria-label={t("modelChooseEditSource")}
							value={source.value}
							onChange={(event) => setChoice(event.currentTarget.value)}
						>
							{sources.map((item) => {
								const name = providerName(modelProviderPrefix(item.value)!);
								return (
									<option key={item.value} value={item.value}>
										{name}
										{item.channel && ` · ${item.channel}`}
									</option>
								);
							})}
						</select>
					) : (
						<span className={classes.cut}>{sourceLabel}</span>
					)}
				</div>
			)}
			{editable && (
				<>
					<button
						type="button"
						data-quick="contextWindow"
						onClick={() => run(() => editable(source, "contextWindow"))}
					>
						<span className={classes.fill}>{t("modelQuickContext")}</span>
						{owner ? (
							<small>
								<SourceWindowValue model={source} />
							</small>
						) : (
							source.contextWindow != null &&
							source.contextWindow > 0 && (
								<small>{formatCompactNumber(source.contextWindow).compact}</small>
							)
						)}
						<IconChevronRight size={13} />
					</button>
					<button
						type="button"
						data-quick="reasoningLevels"
						onClick={() => run(() => editable(source, "reasoningLevels"))}
					>
						{t("modelQuickReasoning")}
						<IconChevronRight size={13} />
					</button>
				</>
			)}
			{edit && owner && source && (
				<>
					<button
						type="button"
						data-quick="move"
						onClick={() =>
							run(() => edit({ kind: "move", modelId: owner.id, source: source.value }))
						}
					>
						{ts(owner.sources.length === 1 ? "modelLibrary.mergeInto" : "modelLibrary.move")}
					</button>
					{owner.sources.length > 1 && (
						<button
							type="button"
							data-quick="split"
							onClick={() =>
								run(() => edit({ kind: "split", modelId: owner.id, source: source.value }))
							}
						>
							{ts("modelLibrary.split")}
						</button>
					)}
				</>
			)}
			{refresh?.onRefresh && (
				<button
					type="button"
					data-quick="refresh"
					disabled={refresh.refreshing}
					onClick={refresh.onRefresh}
				>
					{t("refreshProviderModels")}
				</button>
			)}
			{settings && (
				<button type="button" data-quick="settings" onClick={() => run(() => settings(prefix))}>
					{t("openProviderSettings")}
				</button>
			)}
			{details && (
				<button
					type="button"
					data-quick="details"
					data-model-details={value}
					onClick={() => run(() => details(!auto && source ? source : model))}
				>
					{t("modelMenuDetails", { model: model.label })}
				</button>
			)}
		</div>
	);
}
