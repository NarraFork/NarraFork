import {
	ActionIcon,
	Avatar,
	Box,
	Button,
	Group,
	Loader,
	Menu,
	NativeSelect,
	Text,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import type { SubagentModelInheritance } from "@shared/model-inheritance";
import type { QuotaSnapshotEntry } from "@shared/quota-snapshot";
import { IconLock, IconLockOpen, IconSettings, IconShield } from "@tabler/icons-react";
import type React from "react";
import { useEffect, useMemo, useState } from "react";
import { useInputMenu } from "../../../hooks/useInputMenu";
import type { SpecTaskItem } from "../../../lib/api/spec";
import { REMOTE_BUILD } from "../../../lib/build-target";
import {
	AGG_MODEL_PREFIX,
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_PARENT_MODEL,
	type ModelAggregation,
	type ModelOption,
	parseAggModelValue,
	statusRegistry,
} from "../../../lib/constants";
import { followDefaultLabel } from "../../../lib/follow-model-label";
import { TruncatedText } from "../../common/TruncatedText";
import {
	AwaitingConfirmationBadge,
	type AwaitingConfirmationCounts,
} from "../../outline/task-board/AwaitingConfirmationBadge";
import { UserAvatar } from "../../UserAvatar";
import {
	BackgroundTasksStatusButton,
	NarratorStatusBar,
	NarratorStatusToolbar,
	type NarratorStatusToolbarAction,
} from "../header/NarratorStatusToolbar";
import type {
	getNarratorStatusBarDisplay,
	planNarratorWorkIndicator,
} from "../header/narrator-status-bar";
import { CodexQuotaIndicator } from "../model/CodexQuotaIndicator";
import { ModelMenuItems } from "../model/ModelMenuItems";
import { ModelPriceModal } from "../model/ModelPriceModal";
import { modelInheritanceLabel } from "../model/model-inheritance-label";
import {
	MODEL_MENU_POSITIONING,
	modelMenuRuntime,
	modelMenuSelection,
	modelMenuTriggerLabel,
} from "../model/model-menu-selection";
import { QuotaSnapshotIndicator } from "../model/QuotaSnapshotIndicator";
import { useModelMenuCatalog } from "../model/use-model-menu-catalog";
import type { useModelMenuProviderBadges } from "../model/use-model-menu-provider-badges";
import type { ProviderHeaderActions } from "../model/use-model-menu-refresh-props";
import { PERM_MODE_ICONS, PERM_MODES } from "../narrator-panel-types";
import type { RetryInfo } from "../useNarratorPanelWS";
import { InlineOverrideActions } from "./InlineOverrideActions";
import type { Mutate, PendingMutate } from "./mutate";
import { PermissionMenuContent } from "./PermissionMenuContent";
import { createPlanReflectionStatusAction } from "./PlanReflectionStatusControl";
import { ReasoningEffortMenuItems } from "./ReasoningEffortMenuItems";
import type {
	BooleanOverride,
	DangerReflectionLevel,
	DangerReflectionOverride,
} from "./reflection-types";
import { TurnElapsedTime } from "./TurnElapsedTime";

type ReasoningEffortValue = "none" | "low" | "medium" | "high" | "xhigh" | "max";
type StatusBarDisplay = ReturnType<typeof getNarratorStatusBarDisplay>;
type WorkIndicatorPlan = ReturnType<typeof planNarratorWorkIndicator>;

// Options for the permission-mode NativeSelect trigger. Derived from the shared
// PERM_MODES so the label keys stay in lockstep with the menu items.
const PERM_MODE_DATA = PERM_MODES.map((m) => ({ value: m, label: `perm_${m}` }));

interface ViewerInfo {
	userId: string;
	username: string;
	avatarColor?: string | null;
	avatarImageId?: string | null;
}

interface CompactFailureInfo {
	error?: string | null;
}

export interface NarratorInteractionStatusBarProps {
	// Layout / identity
	narratorId: string;
	/** The narrator object (read-only display of model/permissionMode/etc.). */
	narrator: {
		model?: string | null;
		/** Follow/fallback decision when `model` is `__parent__`. */
		modelInheritance?: SubagentModelInheritance | null;
		/** `subagent:*` narrators may switch back to following their parent. */
		variant?: string | null;
		permissionMode?: string | null;
		totalCostUsd?: number | null;
		isAskInPassing?: boolean | null;
	};
	ownsHorizontalSafeArea?: boolean;
	borderTop?: string;
	isWorkspacePreview: boolean;
	compact?: boolean;
	isMobileViewport: boolean;

	workIndicator: {
		show: boolean;
		color: string;
		plan: WorkIndicatorPlan;
		statusBarDisplay: StatusBarDisplay;
		isRetrying: boolean;
		isCompacting: boolean;
		currentSpecTask: SpecTaskItem | null;
		/**
		 * Goals whose completion waits for a person (outline P2 PR 5: a locked goal the agent ticked
		 * done, D26b), and how many the viewer decides; a click opens the task board.
		 */
		awaitingConfirmation?: AwaitingConfirmationCounts | null;
		retryInfo: RetryInfo | null;
		compactingMarkerMessageId: string | null;
		compactFailure: CompactFailureInfo | null;
		compactProgressFragment: string;
		/** Label for a quota wait, including reset instant when the server reported one. */
		quotaWaitText: string;
		turnElapsedText: string | null;
		turnStartedAtLabel: string | null;
		onOpenSpecTool: () => void;
		onScrollToMessageTarget: (opts: {
			domIds: string[];
			targetIds: string[];
			highlightId: string;
		}) => void;
	};

	queue: {
		positionValue: number | null;
		depthValue: number | null;
		messageValue: string | null;
	};

	tasks: {
		supported: boolean;
		buttonEnabled: boolean;
		runningCount: number;
		workCount?: number;
		serviceCount?: number;
		onOpenPanel: () => void;
	};

	model: {
		summary?: import("@shared/model-runtime").RuntimeModelSummary;
		allModels: ModelOption[];
		aggregations: ModelAggregation[];
		providerLabels: Record<string, string>;
		/** Settings projection, for the allowance/balance badges on provider groups. */
		settingsData?: Parameters<typeof useModelMenuProviderBadges>[0];
		defaultModelValue: string;
		refreshProps: {
			providerActions?: Record<string, ProviderHeaderActions>;
			onOpenProviderSettings?: (prefix: string) => void;
			onPickerOpened?: () => void;
		};
		mutation: Mutate<{ id: string; model: string }>;
		onEditDefaultModel: () => void;
		onEditSummaryModel: () => void;
		/** Promote a concrete model from the menu into the instance default/summary slots. */
		onSetAsDefaultModel?: (model: string) => void;
		onSetAsSummaryModel?: (model: string) => void;
		/** Current global slots, so the three-dot menu can mark the active assignment. */
		summaryModelValue?: string;
	};

	reasoning: {
		supported: boolean;
		displayed: string;
		options: readonly ReasoningEffortValue[];
		followsDefault: boolean;
		mutation: PendingMutate<{ id: string; reasoningEffort: string | null }>;
		onFollowDefault: () => void;
		onSetAsDefault: () => void;
	};

	permission: {
		availableModes: string[];
		unavailableReason?: string;
		mutation: Mutate<{ id: string; permissionMode: string }>;
		hasPlanTrait: boolean;
		togglePlanMode: () => void;
		planModePending: boolean;
		planModeSupported: boolean;
		planModeUnsupportedReason?: string;
		planReflection: {
			supported: boolean;
			override: BooleanOverride;
			effective: boolean;
			global: boolean;
			onChange: (value: BooleanOverride) => void;
			onFollowDefault: () => void;
			onSetAsDefault: () => void;
		};
		dangerReflection: {
			supported: boolean;
			override: DangerReflectionOverride;
			effectiveLevel: DangerReflectionLevel;
			globalLevel: DangerReflectionLevel;
			onChange: (value: DangerReflectionOverride) => void;
			onFollowDefault: () => void;
			onSetAsDefault: () => void;
		};
		questionReflection: {
			supported: boolean;
			override: BooleanOverride;
			effective: boolean;
			global: boolean;
			onChange: (value: BooleanOverride) => void;
			onFollowDefault: () => void;
			onSetAsDefault: () => void;
		};
		reflectionSettingsDisabled: boolean;
	};

	codexControls: {
		supportsCodexControls: boolean;
		isBuiltInCodexModel: boolean;
		renderFastModeControl: (position: "top-end" | "bottom-end") => React.ReactNode;
	};

	quota: {
		entries: QuotaSnapshotEntry[];
		waitingForQuota: boolean;
		waitingText: string | null;
		shouldShowNugRechargeButton: boolean;
		shouldShowNugRechargeInQuotaDetails: boolean;
		onOpenNugRecharge: () => void;
		/** Provider-neutral recharge entry; legacy NUG callers keep their existing fields. */
		recharge?: {
			showButton: boolean;
			showInDetails: boolean;
			onOpen: () => void;
		};
	};

	relaxedPlan: {
		enabled: boolean;
		forced: boolean;
		mutation: PendingMutate<{ id: string; relaxedPlan: boolean }>;
	};

	terminal: {
		toolAvailable: boolean;
		toolOpened: boolean;
		activeCount: number;
		onOpenPanel?: () => void;
		onToggle: () => void;
	};

	promote: {
		show: boolean;
		pending: boolean;
		onPromote: () => void;
	};

	viewers: ViewerInfo[];
	currentUser: { role?: string | null } | null;

	mobile: {
		actions: NarratorStatusToolbarAction[];
		bottomActions?: NarratorStatusToolbarAction[];
		measurementKey: string;
	};

	contextIndicator: React.ReactNode;

	/** narrator translation fn (namespace "narrator"). */
	t: (key: string, opts?: Record<string, unknown>) => string;
	/** terminal translation fn (namespace "terminal"). */
	tt: (key: string) => string;
}

export function NarratorInteractionStatusBar(props: NarratorInteractionStatusBarProps) {
	const inputMenu = useInputMenu();
	const {
		narrator,
		narratorId,
		isWorkspacePreview,
		compact,
		isMobileViewport,
		workIndicator,
		tasks,
		model,
		reasoning,
		permission,
		codexControls,
		quota,
		relaxedPlan,
		promote,
		viewers,
		currentUser,
		mobile,
		contextIndicator,
		t,
	} = props;

	const recharge = quota.recharge ?? {
		showButton: quota.shouldShowNugRechargeButton,
		showInDetails: quota.shouldShowNugRechargeInQuotaDetails,
		onOpen: quota.onOpenNugRecharge,
	};

	// Keep the details dialog alive when its originating menu closes. Reading the
	// runtime summary here never loads a full catalog for a closed picker.
	const [modelDialog, setModelDialog] = useState<{
		model: ModelOption;
		initialEditModel?: string;
	} | null>(null);
	const showDetails = (option: ModelOption) => setModelDialog({ model: option });
	const selectModel = (value: string) => model.mutation.mutate({ id: narratorId, model: value });
	const { concrete, observedModel } = modelMenuRuntime(narrator.model, model.summary);
	const editEfforts =
		!REMOTE_BUILD && currentUser?.role === "admin" && concrete ? (
			<>
				<Menu.Divider />
				<Menu.Item
					leftSection={<IconSettings size={14} />}
					onClick={() =>
						setModelDialog({
							model: {
								value: concrete,
								label: model.summary?.resolvedBareModel ?? concrete,
								provider: model.summary?.resolvedProvider ?? undefined,
							},
							initialEditModel: concrete,
						})
					}
				>
					{t("configureReasoningEfforts")}
				</Menu.Item>
			</>
		) : null;
	const [menuOpenDesktop, setMenuOpenDesktop] = useState(false);
	const [menuOpenMobile, setMenuOpenMobile] = useState(false);
	const menuCatalog = useModelMenuCatalog(menuOpenDesktop || menuOpenMobile, {
		allModels: model.allModels,
		aggregations: model.aggregations,
		providerLabels: model.providerLabels,
		refreshProps: model.refreshProps,
	});

	// Quota-details popover open state + its delayed-close timer. Kept internal to
	// the status bar since nothing else drives it; hovering the balance opens it and
	// leaving schedules a short (150ms) close so a small gap between trigger and
	// dropdown does not snap it shut.

	// Retry countdown ticker. Only the work-indicator text below reads it, so it
	// lives here rather than in NarratorPanel. Recomputes every second while a
	// retry is scheduled; resets to 0 when there is no pending retry.
	const { retryInfo } = workIndicator;
	const [retryCountdown, setRetryCountdown] = useState<number>(0);
	useEffect(() => {
		if (!retryInfo) {
			setRetryCountdown(0);
			return;
		}
		const tick = () => {
			const remaining = Math.max(0, Math.ceil((retryInfo.retryAt - Date.now()) / 1000));
			setRetryCountdown(remaining);
		};
		tick();
		const id = setInterval(tick, 1000);
		return () => clearInterval(id);
	}, [retryInfo]);

	// The single line the work indicator shows. Kept as a string (not inline JSX)
	// so the status bar can hand the exact same text to the overflow tooltip.
	const workIndicatorText = useMemo<string>(() => {
		switch (workIndicator.plan.primary) {
			case "retrying":
				return retryCountdown > 0
					? t("retryingCountdown", {
							count: retryInfo?.retryCount,
							max: retryInfo?.maxRetries === -1 ? "∞" : retryInfo?.maxRetries,
							seconds: retryCountdown,
						})
					: t("retryingNow", {
							count: retryInfo?.retryCount,
							max: retryInfo?.maxRetries === -1 ? "∞" : retryInfo?.maxRetries,
						});
			case "blocking_compact":
				return `${t("compacting")} · ${workIndicator.compactProgressFragment}`;
			case "model_unavailable":
				return workIndicator.quotaWaitText;
			case "quota_exhausted":
				return workIndicator.quotaWaitText;
			case "spec_task":
				return workIndicator.currentSpecTask?.text ?? t("thinking");
			case "reflecting":
				return t("status_reflecting");
			case "waiting":
				return t("status_waiting");
			case "planning":
				return t("planning");
			case "background_compact":
				return `${t("backgroundCompacting")} · ${workIndicator.compactProgressFragment}`;
			default:
				return t("thinking");
		}
	}, [
		workIndicator.plan.primary,
		workIndicator.compactProgressFragment,
		workIndicator.quotaWaitText,
		workIndicator.currentSpecTask,
		retryCountdown,
		retryInfo,
		t,
	]);

	const planReflectionAction = createPlanReflectionStatusAction({
		hasPlanTrait: permission.hasPlanTrait,
		supported: permission.planReflection.supported,
		isWorkspacePreview,
		effective: permission.planReflection.effective,
		globalDefault: permission.planReflection.global,
		disabled: permission.reflectionSettingsDisabled,
		onChange: permission.planReflection.onChange,
		t,
	});
	const planReflectionActions = planReflectionAction ? [planReflectionAction] : [];
	// The translated state label changes the action's intrinsic width, including
	// while it lives in the overflow menu and cannot be measured inline.
	const statusToolbarMeasurementKey = `${mobile.measurementKey}\u0001${
		planReflectionAction
			? t(
					permission.planReflection.effective
						? "planReflectionApprovalOn"
						: "planReflectionApprovalOff",
				)
			: ""
	}`;
	const followsParent = narrator.model === FOLLOW_PARENT_MODEL;
	const canFollowParent = !!narrator.variant?.startsWith("subagent:");
	const inheritance = followsParent ? modelInheritanceLabel(narrator.modelInheritance, t) : null;
	const followLabel = inheritance?.label ?? t("followParent");
	const summaryTriggerValue = modelMenuSelection(
		model.summary?.selection.value,
		menuCatalog.aggregations,
	).baseValue;
	const summaryTriggerOption = menuCatalog.allModels.find(
		(option) => option.value === summaryTriggerValue,
	);
	const summaryDisplayLabel =
		model.summary?.selection.value === FOLLOW_DEFAULT_MODEL
			? followDefaultLabel(t, model.defaultModelValue)
			: model.summary?.selection.value === FOLLOW_PARENT_MODEL
				? followLabel
				: model.summary?.selection.value === "__summary__"
					? t("modelGroupSummary")
					: (summaryTriggerOption?.label ?? model.summary?.selection.label);
	const summaryTriggerLabel = model.summary
		? modelMenuTriggerLabel(model.summary.selection.value, summaryDisplayLabel)
		: undefined;
	const followTooltip = inheritance
		? (inheritance.reason ?? t("inheritance.followTooltip"))
		: t("followParent");

	return (
		<>
			<NarratorStatusBar
				ownsHorizontalSafeArea={props.ownsHorizontalSafeArea}
				borderTop={props.borderTop}
			>
				<Group
					gap={6}
					align="center"
					wrap="nowrap"
					style={{ flex: 1, minWidth: 0, overflow: "hidden" }}
				>
					{workIndicator.show && !isWorkspacePreview ? (
						<UnstyledButtonWorkIndicator {...props} workIndicatorText={workIndicatorText} />
					) : (
						<Group
							gap={6}
							wrap="nowrap"
							style={{
								flex: 1,
								minWidth: 0,
								overflow: "hidden",
							}}
						>
							<Box
								w={8}
								h={8}
								style={{
									borderRadius: "50%",
									backgroundColor: statusRegistry.accentVar(
										workIndicator.statusBarDisplay,
										"filled",
									),
									flexShrink: 0,
								}}
							/>
							<TruncatedText
								size="xs"
								c="dimmed"
								text={t(workIndicator.statusBarDisplay.labelKey)}
							/>
							{tasks.supported && tasks.buttonEnabled && (
								<BackgroundTasksStatusButton
									runningCount={tasks.runningCount}
									workCount={tasks.workCount}
									serviceCount={tasks.serviceCount}
									onOpen={tasks.onOpenPanel}
								/>
							)}
							{!isWorkspacePreview && (
								<AwaitingConfirmationBadge
									counts={workIndicator.awaitingConfirmation}
									onOpen={workIndicator.onOpenSpecTool}
								/>
							)}
							{workIndicator.compactFailure && !workIndicator.isCompacting && (
								<Text
									size="xs"
									c="red"
									style={{ flexShrink: 0 }}
									title={workIndicator.compactFailure.error || undefined}
								>
									· {t("compactFailed")}
								</Text>
							)}
							{workIndicator.turnElapsedText && !isWorkspacePreview && (
								<TurnElapsedTime
									text={`· ${t("lastTurnDuration", { duration: workIndicator.turnElapsedText })}`}
									startedAtLabel={workIndicator.turnStartedAtLabel}
									isMobile={isMobileViewport}
								/>
							)}
						</Group>
					)}
				</Group>
				{workIndicator.show && !isWorkspacePreview && workIndicator.turnElapsedText && (
					<TurnElapsedTime
						text={workIndicator.turnElapsedText}
						startedAtLabel={workIndicator.turnStartedAtLabel}
						isMobile={isMobileViewport}
					/>
				)}

				{isWorkspacePreview ? (
					<Group gap={6} wrap="nowrap" style={{ flexShrink: 0 }}>
						{contextIndicator}
					</Group>
				) : (
					<>
						{/* Model & Permission selectors */}
						<Group gap={6} wrap="nowrap" style={{ flexShrink: 1, minWidth: 0 }}>
							{/* Viewers */}
							{viewers.length > 1 && (
								<Tooltip label={`${t("viewingNow")}: ${viewers.map((v) => v.username).join(", ")}`}>
									<Avatar.Group spacing="xs">
										{viewers.slice(0, 3).map((v) => (
											<UserAvatar
												key={v.userId}
												username={v.username}
												avatarColor={v.avatarColor}
												avatarImageId={v.avatarImageId}
												userId={v.userId}
												size={22}
												showTooltip={false}
											/>
										))}
										{viewers.length > 3 && (
											<Avatar size={22} radius="xl">
												+{viewers.length - 3}
											</Avatar>
										)}
									</Avatar.Group>
								</Tooltip>
							)}
							{contextIndicator}
							<CodexQuotaIndicator
								detailsOnly
								enabled={codexControls.isBuiltInCodexModel && !isWorkspacePreview}
								isAdmin={currentUser?.role === "admin"}
								compact={isMobileViewport}
							/>
							{!isWorkspacePreview &&
								quota.entries.map((entry, index) => (
									<QuotaSnapshotIndicator
										key={`${entry.groupId}:${entry.credentialId ?? ""}`}
										snapshot={entry.snapshot}
										title={entry.prefix}
										waitingForQuota={quota.waitingForQuota}
										waitingText={quota.waitingText}
										isMobile={isMobileViewport}
										detailsFooter={
											index === 0 && recharge.showInDetails ? (
												<Button size="compact-xs" variant="light" onClick={recharge.onOpen}>
													{t("recharge.open")}
												</Button>
											) : undefined
										}
									/>
								))}
							{recharge.showButton && (
								<Button size="compact-xs" variant="subtle" onClick={recharge.onOpen}>
									{t("recharge.open")}
								</Button>
							)}
							{/* Desktop selects */}
							{!compact && (
								<Box visibleFrom="sm" style={{ minWidth: 0 }}>
									<NarratorStatusToolbar
										leading={
											<Group gap={6} wrap="nowrap">
												<Tooltip label={followsParent ? followTooltip : t("modelTooltip")}>
													<Menu
														position="top-end"
														{...inputMenu.menuProps}
														{...MODEL_MENU_POSITIONING}
														opened={menuOpenDesktop}
														onChange={setMenuOpenDesktop}
													>
														<Menu.Target>
															<NativeSelect
																{...inputMenu.targetProps}
																size="xs"
																// The menu renders the full catalog; the trigger only needs
																// the selected option so native sizing ignores longer models.
																data={
																	model.summary
																		? [
																				{
																					value: parseAggModelValue(model.summary.selection.value)
																						? `${AGG_MODEL_PREFIX}${parseAggModelValue(model.summary.selection.value)?.aggId}`
																						: model.summary.selection.value,
																					label:
																						summaryTriggerLabel ?? model.summary.selection.value,
																				},
																			]
																		: followsParent
																			? [{ value: FOLLOW_PARENT_MODEL, label: followLabel }]
																			: model.allModels
																					.filter((m) => {
																						const raw = narrator.model ?? FOLLOW_DEFAULT_MODEL;
																						const agg = parseAggModelValue(raw);
																						return (
																							m.value ===
																							(agg ? `${AGG_MODEL_PREFIX}${agg.aggId}` : raw)
																						);
																					})
																					.map((m) => ({
																						value: m.value,
																						label:
																							m.value === FOLLOW_DEFAULT_MODEL
																								? followDefaultLabel(t, model.defaultModelValue)
																								: m.provider === "__agg__"
																									? `⚡ ${m.label}`
																									: m.provider === "__auto__"
																										? m.label
																										: m.provider
																											? `${m.provider}:${m.label}`
																											: m.label,
																					}))
																}
																value={(() => {
																	const raw = narrator.model ?? FOLLOW_DEFAULT_MODEL;
																	const agg = parseAggModelValue(raw);
																	// For pinned aggregation, map back to the base agg value
																	if (agg) return `${AGG_MODEL_PREFIX}${agg.aggId}`;
																	return raw;
																})()}
																onChange={() => {}}
																onMouseDown={(e: React.MouseEvent) => e.preventDefault()}
																style={{ pointerEvents: "auto" }}
																styles={
																	inheritance?.fallback
																		? { input: { color: "var(--mantine-color-yellow-5)" } }
																		: undefined
																}
															/>
														</Menu.Target>
														<Menu.Dropdown
															data-model-menu-scroll
															style={{ maxHeight: "60vh", overflowY: "auto" }}
														>
															<ModelMenuItems
																opened={menuOpenDesktop}
																aggregations={menuCatalog.aggregations}
																allModels={menuCatalog.allModels}
																currentModel={narrator.model}
																canFollowParent={canFollowParent}
																inheritance={narrator.modelInheritance}
																totalCostUsd={narrator.totalCostUsd}
																onSelect={selectModel}
																onShowPrice={showDetails}
																observedModel={observedModel}
																providerLabels={menuCatalog.providerLabels}
																providerBadges={menuCatalog.providerBadges}
																providerBalances={menuCatalog.providerBalances}
																onEditDefaultModel={model.onEditDefaultModel}
																onEditSummaryModel={model.onEditSummaryModel}
																onSetAsDefaultModel={model.onSetAsDefaultModel}
																onSetAsSummaryModel={model.onSetAsSummaryModel}
																defaultModelValue={model.defaultModelValue}
																summaryModelValue={model.summaryModelValue}
																{...menuCatalog.refreshProps}
															/>
														</Menu.Dropdown>
													</Menu>
												</Tooltip>

												{/* Reasoning Effort (Codex + Anthropic providers) */}
												{reasoning.supported && (
													<Menu {...inputMenu.menuProps} position="top-end">
														<Menu.Target>
															<NativeSelect
																{...inputMenu.targetProps}
																size="xs"
																data={[
																	{
																		value: reasoning.displayed,
																		label: t(`reasoning_${reasoning.displayed}`),
																	},
																]}
																value={reasoning.displayed}
																onChange={() => {}}
																onMouseDown={(e: React.MouseEvent) => e.preventDefault()}
																style={{ pointerEvents: "auto" }}
															/>
														</Menu.Target>
														<Menu.Dropdown style={{ maxHeight: "60vh", overflowY: "auto" }}>
															<ReasoningEffortMenuItems
																currentEffort={reasoning.displayed}
																options={reasoning.options}
																onSelect={(e) =>
																	reasoning.mutation.mutate({ id: narratorId, reasoningEffort: e })
																}
																t={t}
															/>
															{!reasoning.followsDefault && (
																<Box px="sm" py={4} onClick={(event) => event.stopPropagation()}>
																	<InlineOverrideActions
																		visible
																		disabled={reasoning.mutation.isPending}
																		onFollowDefault={reasoning.onFollowDefault}
																		onSetAsDefault={reasoning.onSetAsDefault}
																		t={t}
																	/>
																</Box>
															)}
															{editEfforts}
														</Menu.Dropdown>
													</Menu>
												)}
												{/* Fast Mode toggle (only for Codex-mode providers) */}
												{codexControls.supportsCodexControls &&
													!isMobileViewport &&
													codexControls.renderFastModeControl("top-end")}
												<Tooltip
													label={
														narrator.isAskInPassing
															? t("askInPassing_readOnlyHint")
															: t("permissionMode")
													}
												>
													{narrator.isAskInPassing ? (
														<NativeSelect
															{...inputMenu.targetProps}
															size="xs"
															leftSection={PERM_MODE_ICONS.readOnly ?? <IconShield size={14} />}
															data={[{ value: "readOnly", label: t("perm_readOnly") }]}
															value="readOnly"
															onChange={() => {}}
															disabled
															style={{ pointerEvents: "auto", opacity: 0.6 }}
														/>
													) : (
														<Menu {...inputMenu.menuProps} position="top-end">
															<Menu.Target>
																<NativeSelect
																	{...inputMenu.targetProps}
																	size="xs"
																	leftSection={
																		PERM_MODE_ICONS[narrator.permissionMode ?? "default"] ?? (
																			<IconShield size={14} />
																		)
																	}
																	data={PERM_MODE_DATA.map((d) => ({
																		value: d.value,
																		label: t(d.label),
																	}))}
																	value={narrator.permissionMode ?? "default"}
																	onChange={() => {}}
																	onMouseDown={(e: React.MouseEvent) => e.preventDefault()}
																	style={{ pointerEvents: "auto" }}
																/>
															</Menu.Target>
															<Menu.Dropdown style={{ maxHeight: "60vh", overflowY: "auto" }}>
																<PermissionMenuContent
																	currentMode={narrator.permissionMode ?? "default"}
																	availablePermissionModes={permission.availableModes}
																	permissionModesUnavailableReason={permission.unavailableReason}
																	onSelectPermissionMode={(m) =>
																		permission.mutation.mutate({
																			id: narratorId,
																			permissionMode: m,
																		})
																	}
																	t={t}
																	hasPlanTrait={permission.hasPlanTrait}
																	onTogglePlanMode={permission.togglePlanMode}
																	planModePending={permission.planModePending}
																	planModeSupported={permission.planModeSupported}
																	planModeUnsupportedReason={permission.planModeUnsupportedReason}
																	showPlanReflectionAutoApproveToggle={
																		permission.planReflection.supported &&
																		((narrator.permissionMode ?? "default") === "acceptEdits" ||
																			(narrator.permissionMode ?? "default") ===
																				"bypassPermissions")
																	}
																	planReflectionAutoApproveOverride={
																		permission.planReflection.override
																	}
																	planReflectionAutoApproveEffective={
																		permission.planReflection.effective
																	}
																	planReflectionAutoApproveGlobal={permission.planReflection.global}
																	onPlanReflectionAutoApproveChange={
																		permission.planReflection.onChange
																	}
																	onFollowDefaultPlanReflection={
																		permission.planReflection.onFollowDefault
																	}
																	onSetPlanReflectionAsDefault={
																		permission.planReflection.onSetAsDefault
																	}
																	showQuestionReflectionToggle={
																		permission.questionReflection.supported
																	}
																	questionReflectionOverride={
																		permission.questionReflection.override
																	}
																	questionReflectionEffective={
																		permission.questionReflection.effective
																	}
																	questionReflectionGlobal={permission.questionReflection.global}
																	onQuestionReflectionChange={
																		permission.questionReflection.onChange
																	}
																	onFollowDefaultQuestionReflection={
																		permission.questionReflection.onFollowDefault
																	}
																	onSetQuestionReflectionAsDefault={
																		permission.questionReflection.onSetAsDefault
																	}
																	showDangerReflectionToggle={permission.dangerReflection.supported}
																	dangerReflectionOverride={permission.dangerReflection.override}
																	dangerReflectionEffectiveLevel={
																		permission.dangerReflection.effectiveLevel
																	}
																	dangerReflectionGlobalLevel={
																		permission.dangerReflection.globalLevel
																	}
																	onDangerReflectionChange={permission.dangerReflection.onChange}
																	onFollowDefaultDangerReflection={
																		permission.dangerReflection.onFollowDefault
																	}
																	onSetDangerReflectionAsDefault={
																		permission.dangerReflection.onSetAsDefault
																	}
																	reflectionSettingsDisabled={permission.reflectionSettingsDisabled}
																/>
															</Menu.Dropdown>
														</Menu>
													)}
												</Tooltip>
												{promote.show && (
													<Tooltip label={t("promote_standalone_hint")}>
														<Button
															size="xs"
															variant="light"
															color="teal"
															loading={promote.pending}
															onClick={promote.onPromote}
														>
															{t("promote")}
														</Button>
													</Tooltip>
												)}
												{/* Relaxed Plan toggle (only visible in plan mode) */}
												{permission.hasPlanTrait && (
													<Tooltip
														label={
															relaxedPlan.forced
																? t("relaxed_plan_forced_tooltip")
																: t("relaxed_plan_tooltip")
														}
													>
														<ActionIcon
															variant="subtle"
															color={relaxedPlan.enabled ? "teal" : "gray"}
															size="sm"
															aria-label={t("relaxed_plan")}
															disabled={relaxedPlan.forced || relaxedPlan.mutation.isPending}
															onClick={() =>
																relaxedPlan.mutation.mutate({
																	id: narratorId,
																	relaxedPlan: !relaxedPlan.enabled,
																})
															}
														>
															{relaxedPlan.enabled ? (
																<IconLockOpen size={16} />
															) : (
																<IconLock size={16} />
															)}
														</ActionIcon>
													</Tooltip>
												)}
											</Group>
										}
										actions={[...planReflectionActions, ...(mobile.bottomActions ?? [])]}
										moreLabel={t("moreActions")}
										measurementKey={statusToolbarMeasurementKey}
									/>
								</Box>
							)}
							{/* Mobile: model & permission */}
							<Box
								style={{ minWidth: 0, width: "100%" }}
								{...(compact ? {} : { hiddenFrom: "sm" as const })}
							>
								<NarratorStatusToolbar
									leading={
										<>
											<Tooltip label={followsParent ? followTooltip : t("modelTooltip")}>
												<Menu
													position="top-end"
													withinPortal
													{...inputMenu.menuProps}
													{...MODEL_MENU_POSITIONING}
													opened={menuOpenMobile}
													onChange={setMenuOpenMobile}
												>
													<Menu.Target>
														<ActionIcon
															variant="subtle"
															size="sm"
															color={inheritance?.fallback ? "yellow" : "gray"}
															aria-label={followsParent ? followLabel : t("modelTooltip")}
															{...inputMenu.targetProps}
														>
															<Text size="xs" fw={600}>
																{(() => {
																	if (followsParent)
																		return (inheritance?.model ?? t("followParent"))
																			.charAt(0)
																			.toUpperCase();
																	if (narrator.model === FOLLOW_DEFAULT_MODEL || !narrator.model)
																		return "D";
																	const m = model.allModels.find((x) => x.value === narrator.model);
																	// charAt(0) is safe on empty strings ("" → ""); fall back to "?"
																	// so an empty label never produces `undefined.toUpperCase()`.
																	return (
																		(summaryDisplayLabel || m?.label || narrator.model || "?")
																			.charAt(0)
																			.toUpperCase() || "?"
																	);
																})()}
															</Text>
														</ActionIcon>
													</Menu.Target>
													<Menu.Dropdown
														data-model-menu-scroll
														style={{ maxHeight: "60vh", overflowY: "auto" }}
													>
														<ModelMenuItems
															opened={menuOpenMobile}
															aggregations={menuCatalog.aggregations}
															allModels={menuCatalog.allModels}
															currentModel={narrator.model}
															canFollowParent={canFollowParent}
															inheritance={narrator.modelInheritance}
															totalCostUsd={narrator.totalCostUsd}
															onSelect={selectModel}
															onShowPrice={showDetails}
															observedModel={observedModel}
															providerLabels={menuCatalog.providerLabels}
															providerBadges={menuCatalog.providerBadges}
															providerBalances={menuCatalog.providerBalances}
															onEditDefaultModel={model.onEditDefaultModel}
															onEditSummaryModel={model.onEditSummaryModel}
															onSetAsDefaultModel={model.onSetAsDefaultModel}
															onSetAsSummaryModel={model.onSetAsSummaryModel}
															defaultModelValue={model.defaultModelValue}
															summaryModelValue={model.summaryModelValue}
															{...menuCatalog.refreshProps}
														/>
													</Menu.Dropdown>
												</Menu>
											</Tooltip>

											{/* Reasoning Effort (Codex + Anthropic providers) - Mobile */}
											{reasoning.supported && (
												<Menu {...inputMenu.menuProps} position="top-end" withinPortal>
													<Menu.Target>
														<ActionIcon
															variant="subtle"
															color="gray"
															size="sm"
															aria-label={t("reasoningEffort")}
															{...inputMenu.targetProps}
														>
															<Text size="xs" fw={600}>
																{(() => {
																	const effortMap = {
																		none: "O",
																		low: "L",
																		medium: "M",
																		high: "H",
																		xhigh: "X",
																		max: "MX",
																	};
																	return (
																		effortMap[reasoning.displayed as keyof typeof effortMap] ?? "A"
																	);
																})()}
															</Text>
														</ActionIcon>
													</Menu.Target>
													<Menu.Dropdown style={{ maxHeight: "60vh", overflowY: "auto" }}>
														<ReasoningEffortMenuItems
															currentEffort={reasoning.displayed}
															options={reasoning.options}
															onSelect={(e) =>
																reasoning.mutation.mutate({ id: narratorId, reasoningEffort: e })
															}
															t={t}
														/>
														{!reasoning.followsDefault && (
															<Box px="sm" py={4} onClick={(event) => event.stopPropagation()}>
																<InlineOverrideActions
																	visible
																	disabled={reasoning.mutation.isPending}
																	onFollowDefault={reasoning.onFollowDefault}
																	onSetAsDefault={reasoning.onSetAsDefault}
																	t={t}
																/>
															</Box>
														)}
														{editEfforts}
													</Menu.Dropdown>
												</Menu>
											)}
											{/* Fast Mode toggle (only for Codex-mode providers) - Mobile */}
											{codexControls.supportsCodexControls &&
												(compact || isMobileViewport) &&
												codexControls.renderFastModeControl("bottom-end")}
											<Tooltip
												label={
													narrator.isAskInPassing
														? t("askInPassing_readOnlyHint")
														: t("permissionMode")
												}
											>
												{narrator.isAskInPassing ? (
													<ActionIcon
														variant="subtle"
														color="gray"
														size="sm"
														aria-label={t("askInPassing_readOnlyHint")}
														disabled
														style={{ opacity: 0.6 }}
													>
														{PERM_MODE_ICONS.readOnly ?? <IconShield size={16} />}
													</ActionIcon>
												) : (
													<Menu {...inputMenu.menuProps} position="top-end" withinPortal>
														<Menu.Target>
															<ActionIcon
																variant="subtle"
																color="gray"
																size="sm"
																aria-label={t("permissionMode")}
																{...inputMenu.targetProps}
															>
																{PERM_MODE_ICONS[narrator.permissionMode ?? "default"] ?? (
																	<IconShield size={16} />
																)}
															</ActionIcon>
														</Menu.Target>
														<Menu.Dropdown style={{ maxHeight: "60vh", overflowY: "auto" }}>
															<PermissionMenuContent
																currentMode={narrator.permissionMode ?? "default"}
																availablePermissionModes={permission.availableModes}
																permissionModesUnavailableReason={permission.unavailableReason}
																onSelectPermissionMode={(m) =>
																	permission.mutation.mutate({ id: narratorId, permissionMode: m })
																}
																t={t}
																hasPlanTrait={permission.hasPlanTrait}
																onTogglePlanMode={permission.togglePlanMode}
																planModePending={permission.planModePending}
																planModeSupported={permission.planModeSupported}
																planModeUnsupportedReason={permission.planModeUnsupportedReason}
																showPlanReflectionAutoApproveToggle={
																	permission.planReflection.supported &&
																	((narrator.permissionMode ?? "default") === "acceptEdits" ||
																		(narrator.permissionMode ?? "default") === "bypassPermissions")
																}
																planReflectionAutoApproveOverride={
																	permission.planReflection.override
																}
																planReflectionAutoApproveEffective={
																	permission.planReflection.effective
																}
																planReflectionAutoApproveGlobal={permission.planReflection.global}
																onPlanReflectionAutoApproveChange={
																	permission.planReflection.onChange
																}
																onFollowDefaultPlanReflection={
																	permission.planReflection.onFollowDefault
																}
																onSetPlanReflectionAsDefault={
																	permission.planReflection.onSetAsDefault
																}
																showQuestionReflectionToggle={
																	permission.questionReflection.supported
																}
																questionReflectionOverride={permission.questionReflection.override}
																questionReflectionEffective={
																	permission.questionReflection.effective
																}
																questionReflectionGlobal={permission.questionReflection.global}
																onQuestionReflectionChange={permission.questionReflection.onChange}
																onFollowDefaultQuestionReflection={
																	permission.questionReflection.onFollowDefault
																}
																onSetQuestionReflectionAsDefault={
																	permission.questionReflection.onSetAsDefault
																}
																showDangerReflectionToggle={permission.dangerReflection.supported}
																dangerReflectionOverride={permission.dangerReflection.override}
																dangerReflectionEffectiveLevel={
																	permission.dangerReflection.effectiveLevel
																}
																dangerReflectionGlobalLevel={
																	permission.dangerReflection.globalLevel
																}
																onDangerReflectionChange={permission.dangerReflection.onChange}
																onFollowDefaultDangerReflection={
																	permission.dangerReflection.onFollowDefault
																}
																onSetDangerReflectionAsDefault={
																	permission.dangerReflection.onSetAsDefault
																}
																reflectionSettingsDisabled={permission.reflectionSettingsDisabled}
															/>
														</Menu.Dropdown>
													</Menu>
												)}
											</Tooltip>
										</>
									}
									actions={[...planReflectionActions, ...mobile.actions]}
									moreLabel={t("moreActions")}
									measurementKey={statusToolbarMeasurementKey}
								/>
							</Box>
						</Group>
					</>
				)}
			</NarratorStatusBar>
			{modelDialog && (
				<ModelPriceModal
					model={modelDialog.model}
					initialEditModel={modelDialog.initialEditModel}
					observedModel={observedModel}
					onUseModel={selectModel}
					onSetAsDefaultModel={model.onSetAsDefaultModel}
					onSetAsSummaryModel={model.onSetAsSummaryModel}
					opened
					onClose={() => setModelDialog(null)}
				/>
			)}
		</>
	);
}

/**
 * The "working" left segment: a clickable work indicator (spinner + current task
 * text + queue/compaction suffixes). Split out only to keep the main component's
 * JSX flatter; it reads the same grouped props.
 */
function UnstyledButtonWorkIndicator(
	props: NarratorInteractionStatusBarProps & {
		workIndicatorText: string;
	},
) {
	const { workIndicator, queue, t, workIndicatorText } = props;
	return (
		<UnstyledButton
			disabled={
				workIndicator.isRetrying || (!workIndicator.currentSpecTask && !workIndicator.isCompacting)
			}
			onClick={() => {
				if (workIndicator.isRetrying) return;
				if (workIndicator.isCompacting) {
					if (!workIndicator.compactingMarkerMessageId) return;
					void workIndicator.onScrollToMessageTarget({
						domIds: [`msg-${workIndicator.compactingMarkerMessageId}`],
						targetIds: [workIndicator.compactingMarkerMessageId],
						highlightId: workIndicator.compactingMarkerMessageId,
					});
					return;
				}
				if (!workIndicator.currentSpecTask) return;
				// Task state lives in the Dynamic Spec (spec://tasks.json); open the
				// Spec panel instead of jumping to a (now-removed) todo tool call.
				workIndicator.onOpenSpecTool();
			}}
			style={{ minWidth: 0, flex: 1 }}
		>
			<Group gap={6} wrap="nowrap">
				{workIndicator.plan.primary === "reflecting" ? (
					<Box
						c={workIndicator.color}
						style={{
							display: "flex",
							width: 14,
							height: 14,
							alignItems: "center",
							justifyContent: "center",
							flexShrink: 0,
						}}
					>
						{/* Match the trace row's optical centering without changing the icon slot. */}
						<IconShield size={14} style={{ display: "block", transform: "translateY(-1px)" }} />
					</Box>
				) : (
					<Loader size={14} color={workIndicator.color} style={{ flexShrink: 0 }} />
				)}
				{/* The current task text can be long (spec task titles especially), so
				    reveal the full string on hover/tap when the row clips it. */}
				<TruncatedText size="xs" lh="14px" c={workIndicator.color} text={workIndicatorText} />
				{((queue.positionValue != null && queue.positionValue > 0) || queue.messageValue) && (
					<Text size="xs" c="yellow" style={{ flexShrink: 0 }}>
						·{" "}
						{queue.messageValue ??
							t(
								queue.depthValue != null && queue.depthValue > 0
									? "queuePositionWithDepth"
									: "queuePosition",
								{ position: queue.positionValue, queueDepth: queue.depthValue },
							)}
					</Text>
				)}
				{workIndicator.plan.showBackgroundCompactSuffix && (
					<Text size="xs" c="orange" style={{ flexShrink: 0 }}>
						· {t("backgroundCompactingShort")} · {workIndicator.compactProgressFragment}
					</Text>
				)}
				{workIndicator.plan.showCompactFailureSuffix && (
					<Text
						size="xs"
						c="red"
						style={{ flexShrink: 0 }}
						title={workIndicator.compactFailure?.error || undefined}
					>
						· {t("compactFailed")}
					</Text>
				)}
			</Group>
		</UnstyledButton>
	);
}
