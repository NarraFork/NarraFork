import {
	ActionIcon,
	Avatar,
	Box,
	Button,
	Group,
	Loader,
	Menu,
	Popover,
	Text,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import { parseAutoModelValue } from "@shared/auto-model";
import type { SubagentModelInheritance } from "@shared/model-inheritance";
import type { QuotaSnapshotEntry } from "@shared/quota-snapshot";
import {
	IconChevronDown,
	IconDots,
	IconLock,
	IconLockOpen,
	IconPin,
	IconSettings,
	IconShield,
} from "@tabler/icons-react";
import type React from "react";
import { useEffect, useMemo, useState } from "react";
import { useInputMenu } from "../../../hooks/useInputMenu";
import { useAutoSourcePreview } from "../../../hooks/useModelCatalog";
import type { SpecTaskItem } from "../../../lib/api/spec";
import { REMOTE_BUILD } from "../../../lib/build-target";
import {
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_PARENT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	isAutoModelOptionValue,
	type ModelOption,
	statusRegistry,
} from "../../../lib/constants";
import { previewModelSource } from "../../../lib/model-routing";
import { TruncatedText } from "../../common/TruncatedText";
import {
	AwaitingConfirmationBadge,
	type AwaitingConfirmationCounts,
} from "../../outline/task-board/AwaitingConfirmationBadge";
import { UserAvatar } from "../../UserAvatar";
import type {
	getNarratorStatusBarDisplay,
	planNarratorWorkIndicator,
} from "../header/narrator-status-bar";
import {
	BackgroundTasksStatusButton,
	NarratorStatusBar,
	NarratorStatusToolbar,
	type NarratorStatusToolbarAction,
} from "../header/NarratorStatusToolbar";
import { AntigravityQuotaRefreshButton } from "../model/AntigravityQuotaRefreshButton";
import { CodexQuotaIndicator } from "../model/CodexQuotaIndicator";
import { modelInheritanceLabel } from "../model/model-inheritance-label";
import {
	MODEL_MENU_POSITIONING,
	modelMenuOptions,
	modelMenuRuntime,
	modelMenuSelection,
	modelMenuSourceLabel,
	modelMenuTriggerLabel,
	modelProviderPrefix,
} from "../model/model-menu-selection";
import { ModelMenuDialog, useModelMenuDialogs } from "../model/ModelMenuDialog";
import { ModelMenuItems } from "../model/ModelMenuItems";
import {
	hasModelQuickActions,
	ModelQuickActions,
	useModelQuickTriggers,
} from "../model/ModelQuickActions";
import { QuotaSnapshotIndicator } from "../model/QuotaSnapshotIndicator";
import { useModelMenuCatalog } from "../model/use-model-menu-catalog";
import type { useModelMenuProviderBadges } from "../model/use-model-menu-provider-badges";
import type { ProviderHeaderActions } from "../model/use-model-menu-refresh-props";
import { PERM_MODE_ICONS } from "../narrator-panel-types";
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

const DESKTOP_MENU_TRIGGER_STYLE: React.CSSProperties = {
	display: "flex",
	alignItems: "center",
	gap: 6,
	paddingInline: 8,
	height: 30,
	border: "1px solid var(--mantine-color-default-border)",
	borderRadius: "var(--mantine-radius-sm)",
	background: "var(--mantine-color-default)",
	userSelect: "none",
	WebkitTouchCallout: "none",
	flexShrink: 0,
};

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
		turnStartedAt: string | null | undefined;
		turnEndAt: string | null | undefined;
		substatus: readonly string[];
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
		/** Set for administrators only: it changes the instance default. */
		onSetAsDefault?: () => void;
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
			onSetAsDefault?: () => void;
		};
		dangerReflection: {
			supported: boolean;
			override: DangerReflectionOverride;
			effectiveLevel: DangerReflectionLevel;
			globalLevel: DangerReflectionLevel;
			onChange: (value: DangerReflectionOverride) => void;
			onFollowDefault: () => void;
			onSetAsDefault?: () => void;
		};
		questionReflection: {
			supported: boolean;
			override: BooleanOverride;
			effective: boolean;
			global: boolean;
			onChange: (value: BooleanOverride) => void;
			onFollowDefault: () => void;
			onSetAsDefault?: () => void;
		};
		reflectionSettingsDisabled: boolean;
	};

	codexControls: {
		supportsCodexControls: boolean;
		codexAccountPrefix: string | undefined;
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

	const { concrete, observedModel, observedReason } = modelMenuRuntime(
		narrator.model,
		model.summary,
	);
	type ModelMenu = "desktop" | "mobile" | "quickDesktop" | "quickMobile";
	const [openMenu, setOpenMenu] = useState<ModelMenu>();
	const [reasoningMenuOpen, setReasoningMenuOpen] = useState(false);
	const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
	const { dialog, closeDialog, showDetails, editLibrary } = useModelMenuDialogs(
		() => setOpenMenu(undefined),
		observedModel,
	);
	const selectModel = (value: string) => model.mutation.mutate({ id: narratorId, model: value });
	const menuCatalog = useModelMenuCatalog(!!openMenu, {
		allModels: model.allModels,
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
	const selected = narrator.model?.trim() || FOLLOW_DEFAULT_MODEL;
	const summary = model.summary?.selection.value === selected ? model.summary : undefined;
	const followsParent = selected === FOLLOW_PARENT_MODEL;
	const inheritance = followsParent ? modelInheritanceLabel(narrator.modelInheritance, t) : null;
	// Follow the role, but never promote the last automatic connection to a pin.
	const reference = followsParent ? (narrator.modelInheritance?.model ?? selected) : selected;
	const followed =
		reference === FOLLOW_SUMMARY_MODEL
			? model.summaryModelValue || FOLLOW_DEFAULT_MODEL
			: reference;
	const configured = followed === FOLLOW_DEFAULT_MODEL ? model.defaultModelValue : followed;
	const target = modelMenuSelection(
		summary?.selection.target ?? (configured || selected),
		menuCatalog.aliases,
	);
	const pinned = modelProviderPrefix(target);
	const automatic = isAutoModelOptionValue(target);
	const quickVisible = openMenu === "quickDesktop" || openMenu === "quickMobile";
	// Only an open quick menu needs to reconcile all concrete bindings with the
	// router snapshot. The trigger can reuse a single cached row without fetching.
	const entry = useMemo(() => {
		if (!menuCatalog.loaded) return;
		return quickVisible
			? modelMenuOptions(menuCatalog.allModels).get(target)
			: menuCatalog.allModels.find((row) => row.value === target);
	}, [quickVisible, menuCatalog.loaded, menuCatalog.allModels, target]);
	const modelName = modelMenuTriggerLabel(
		target,
		entry?.label ??
			(target === selected || summary?.selection.label !== selected
				? summary?.selection.label
				: undefined),
	);
	let caption = modelName;
	if (followsParent) {
		caption = inheritance
			? t(inheritance.fallback ? "inheritance.fallbackLabel" : "inheritance.followLabel", {
					model: modelName,
				})
			: t("followParent");
	} else if (selected === FOLLOW_DEFAULT_MODEL || selected === FOLLOW_SUMMARY_MODEL) {
		const isDefault = selected === FOLLOW_DEFAULT_MODEL;
		caption =
			pinned || automatic
				? `${t(isDefault ? "modelGroupDefault" : "modelGroupSummary")} · ${modelName}`
				: t(isDefault ? "followDefaultUnset" : "followSummaryUnset");
	}
	// The narrow trigger is one letter: D for the default, otherwise the first letter of the
	// role or model. The tooltip and the menu carry the full name and source.
	const letter =
		(selected === FOLLOW_DEFAULT_MODEL
			? "D"
			: selected === FOLLOW_SUMMARY_MODEL
				? t("modelGroupSummary")
				: followsParent && !inheritance
					? t("followParent")
					: modelName
		)
			.charAt(0)
			.toUpperCase() || "?";
	const sourceName = (prefix: string) =>
		menuCatalog.providerLabels[prefix] ||
		model.providerLabels[prefix] ||
		(summary?.provider?.prefix === prefix && summary.provider.name) ||
		prefix;
	const actual = modelProviderPrefix(observedModel);
	// A closed menu may retain an older disabled directory query. Keep the single-model
	// projection active until the first actual request so policy changes can replace that data.
	const { data: coldPreview } = useAutoSourcePreview(target, automatic && !actual, narratorId);
	const preview =
		automatic && !actual
			? (coldPreview ?? (entry?.autoSources ? previewModelSource(entry) : undefined))
			: undefined;
	const expected = preview?.reason === "unavailable" ? null : modelProviderPrefix(preview?.value);
	const provider = pinned ?? actual;
	let sourceLabel: string | undefined;
	if (provider)
		sourceLabel = modelMenuSourceLabel(
			sourceName(provider),
			pinned ? target : observedModel,
			menuCatalog.allModels,
			summary,
		);
	else if (expected) {
		const name =
			coldPreview?.provider === expected && coldPreview.name
				? coldPreview.name
				: sourceName(expected);
		sourceLabel = t("modelSourcePreview", {
			name: modelMenuSourceLabel(name, preview?.value, menuCatalog.allModels),
		});
	} else if (automatic) sourceLabel = t(preview ? "autoReasonNoneAvailable" : "autoSourceAuto");
	const sourceHint = pinned
		? `${t("modelMenuFixed")} · ${sourceLabel}`
		: actual
			? `${t("autoSourceLastUsed")} · ${sourceLabel}`
			: sourceLabel;
	const tooltip = [
		inheritance?.reason ?? (followsParent ? t("inheritance.followTooltip") : t("modelTooltip")),
		caption,
		sourceHint,
	]
		.filter(Boolean)
		.join(" · ");
	const currentModel: ModelOption = entry ?? {
		value: target,
		label: pinned || automatic ? modelName : caption,
		provider: pinned ?? undefined,
		// A role can outlive its catalog entry. Do not offer to promote a missing model.
		available: false,
	};
	const canManageModels = !REMOTE_BUILD && currentUser?.role === "admin";
	const modelActions = {
		...menuCatalog.refreshProps,
		canManageModels,
		allModels: menuCatalog.allModels,
		providerLabels: menuCatalog.providerLabels,
		observedModel,
		observedReason,
		library: menuCatalog.library,
		onShowPrice: showDetails,
		onEditLibrary: editLibrary,
		onEditDefaultModel: model.onEditDefaultModel,
		onEditSummaryModel: model.onEditSummaryModel,
		onSetAsDefaultModel: model.onSetAsDefaultModel,
		onSetAsSummaryModel: model.onSetAsSummaryModel,
		defaultModelValue: model.defaultModelValue,
		summaryModelValue: model.summaryModelValue,
	};
	const hasQuick = hasModelQuickActions(currentModel, modelActions, selected);
	const desktopTriggers = useModelQuickTriggers(
		hasQuick ? () => setOpenMenu("quickDesktop") : undefined,
	);
	const mobileTriggers = useModelQuickTriggers(
		hasQuick ? () => setOpenMenu("quickMobile") : undefined,
	);
	// Automatic selections edit shared parameters; use an actual or previewed binding
	// solely to load its model. Neither the selection nor observed usage is rewritten.
	const effortBinding = pinned ? target : (concrete ?? (expected ? preview?.value : undefined));
	const effortTarget =
		effortBinding && modelProviderPrefix(effortBinding)
			? {
					value: effortBinding,
					label: modelName,
					libraryId: entry?.libraryId ?? parseAutoModelValue(target) ?? undefined,
					provider: modelProviderPrefix(effortBinding) ?? undefined,
				}
			: undefined;
	const editEfforts =
		canManageModels && effortTarget ? (
			<>
				<Menu.Divider />
				<Menu.Item
					leftSection={<IconSettings size={14} />}
					onClick={() =>
						showDetails(effortTarget, "reasoningLevels", automatic ? "model" : "connection")
					}
				>
					{t("configureReasoningEfforts")}
				</Menu.Item>
			</>
		) : null;

	function renderModelPicker(variant: "desktop" | "mobile") {
		const small = variant === "mobile";
		const quick = small ? "quickMobile" : "quickDesktop";
		const opened = openMenu === variant;
		const quickOpened = openMenu === quick;
		const triggers = small ? mobileTriggers : desktopTriggers;
		const toggle = (menu: ModelMenu, next: boolean) =>
			setOpenMenu((active) => (next ? menu : active === menu ? undefined : active));
		const triggerProps = {
			...inputMenu.targetProps,
			"aria-label": tooltip,
			"aria-haspopup": "menu",
			"aria-expanded": opened,
			"aria-keyshortcuts": hasQuick ? "Shift+F10" : undefined,
			"data-model-trigger": variant,
			onKeyDown(event: React.KeyboardEvent) {
				inputMenu.targetProps.onKeyDown();
				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault();
					toggle(variant, true);
				}
			},
		} as const;
		return (
			<Group gap={small ? 0 : 2} wrap="nowrap" style={{ minWidth: 0 }}>
				<Menu
					{...inputMenu.menuProps}
					{...MODEL_MENU_POSITIONING}
					position="top-end"
					withinPortal
					opened={opened}
					onChange={(next) => toggle(variant, next)}
				>
					{/* The cap sits here so the button's own 100% limit follows a squeezed row. Flex, because
					    an inline-flex ActionIcon in a block sits on the text baseline, off the row's centre. */}
					<div {...triggers} style={{ display: "flex", minWidth: 0, maxWidth: 310 }}>
						<Menu.Target>
							<Tooltip label={tooltip} disabled={opened || quickOpened}>
								{small ? (
									<ActionIcon
										{...triggerProps}
										variant="subtle"
										color={inheritance?.fallback ? "yellow" : "gray"}
										size="sm"
										style={{ userSelect: "none", WebkitTouchCallout: "none" }}
									>
										<Text size="xs" fw={600}>
											{letter}
										</Text>
									</ActionIcon>
								) : (
									<UnstyledButton
										{...triggerProps}
										c={inheritance?.fallback ? "yellow" : undefined}
										style={{
											display: "flex",
											alignItems: "center",
											gap: 7,
											paddingInline: 8,
											height: 30,
											maxWidth: "100%",
											border: "1px solid var(--mantine-color-default-border)",
											borderRadius: "var(--mantine-radius-sm)",
											background: "var(--mantine-color-default)",
											userSelect: "none",
											WebkitTouchCallout: "none",
										}}
									>
										<Text span size="xs" truncate>
											{caption}
										</Text>
										{sourceLabel && (
											<Group
												component="span"
												gap={3}
												wrap="nowrap"
												c="dimmed"
												miw={0}
												maw="48%"
												pl={7}
												style={{
													borderInlineStart: "1px solid var(--mantine-color-default-border)",
													flexShrink: 0,
												}}
											>
												{pinned && <IconPin size={12} aria-hidden style={{ flexShrink: 0 }} />}
												<Text span size="xs" truncate>
													{sourceLabel}
												</Text>
											</Group>
										)}
										<IconChevronDown size={13} aria-hidden style={{ flexShrink: 0 }} />
									</UnstyledButton>
								)}
							</Tooltip>
						</Menu.Target>
					</div>
					<Menu.Dropdown data-model-menu-scroll style={{ maxHeight: "60vh", overflowY: "auto" }}>
						<ModelMenuItems
							{...modelActions}
							opened={opened}
							aliases={menuCatalog.aliases}
							currentModel={narrator.model}
							canFollowParent={!!narrator.variant?.startsWith("subagent:")}
							inheritance={narrator.modelInheritance}
							totalCostUsd={narrator.totalCostUsd}
							onSelect={selectModel}
							providerBadges={menuCatalog.providerBadges}
							providerBalances={menuCatalog.providerBalances}
						/>
					</Menu.Dropdown>
				</Menu>
				{hasQuick && (
					<Popover
						{...inputMenu.menuProps}
						position="top-end"
						width="min(298px, calc(100vw - 16px))"
						withinPortal
						opened={quickOpened}
						onChange={(next) => toggle(quick, next)}
					>
						{small ? (
							// No dots on narrow rows: long press, right click and Shift+F10 on the letter
							// open this popover, which only needs a place to anchor.
							<Popover.Target>
								<Box component="span" aria-hidden h={22} />
							</Popover.Target>
						) : (
							<div {...triggers} style={{ display: "flex", flexShrink: 0 }}>
								<Popover.Target>
									<ActionIcon
										{...inputMenu.targetProps}
										variant="subtle"
										color="gray"
										size="sm"
										aria-label={t("modelQuickActions", { model: caption })}
										onClick={() => toggle(quick, !quickOpened)}
									>
										<IconDots size={16} />
									</ActionIcon>
								</Popover.Target>
							</div>
						)}
						<Popover.Dropdown p={0} style={{ maxHeight: "60dvh", overflowY: "auto" }}>
							{quickOpened && (
								<ModelQuickActions
									{...modelActions}
									model={currentModel}
									role={selected}
									onClose={() => toggle(quick, false)}
								/>
							)}
						</Popover.Dropdown>
					</Popover>
				)}
			</Group>
		);
	}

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
							{workIndicator.turnStartedAt && !isWorkspacePreview && (
								<TurnElapsedTime
									turnStartedAt={workIndicator.turnStartedAt}
									endAt={workIndicator.turnEndAt}
									substatus={workIndicator.substatus}
									isMobile={isMobileViewport}
								/>
							)}
						</Group>
					)}
				</Group>
				{workIndicator.show && !isWorkspacePreview && workIndicator.turnStartedAt && (
					<Box style={{ display: "flex", flexShrink: 0 }}>
						<TurnElapsedTime
							turnStartedAt={workIndicator.turnStartedAt}
							running
							substatus={workIndicator.substatus}
							isMobile={isMobileViewport}
						/>
					</Box>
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
								prefix={codexControls.codexAccountPrefix}
								enabled={codexControls.codexAccountPrefix !== undefined && !isWorkspacePreview}
								isAdmin={currentUser?.role === "admin"}
								compact={isMobileViewport}
							/>
							{!isWorkspacePreview &&
								quota.entries.map((entry, index) => {
									const planName = entry.snapshot?.plan;
									const indicatorTitle =
										entry.prefix === "antigravity"
											? planName && /^gemini/i.test(planName)
												? t("antigravityQuotaGroupGemini")
												: planName && /claude|gpt/i.test(planName)
													? t("antigravityQuotaGroupClaude")
													: "Antigravity"
											: entry.prefix;
									return (
										<QuotaSnapshotIndicator
											key={`${entry.groupId}:${entry.credentialId ?? ""}`}
											snapshot={entry.snapshot}
											title={indicatorTitle}
											waitingForQuota={quota.waitingForQuota}
											waitingText={quota.waitingText}
											isMobile={isMobileViewport}
											detailsFooter={
												entry.prefix === "antigravity" ? (
													currentUser?.role === "admin" ? (
														<AntigravityQuotaRefreshButton />
													) : undefined
												) : index === 0 && recharge.showInDetails ? (
													<Button size="compact-xs" variant="light" onClick={recharge.onOpen}>
														{t("recharge.open")}
													</Button>
												) : undefined
											}
										/>
									);
								})}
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
											// Only the model picker shrinks; the selects keep their labels.
											<Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
												{renderModelPicker("desktop")}

												{/* Reasoning Effort (Codex + Anthropic providers) */}
												{reasoning.supported && (
													<Menu
														{...inputMenu.menuProps}
														position="top-end"
														opened={reasoningMenuOpen}
														onChange={setReasoningMenuOpen}
													>
														<Menu.Target>
															<UnstyledButton
																{...inputMenu.targetProps}
																type="button"
																data-reasoning-trigger="desktop"
																aria-label={`${t("reasoningEffort")} · ${t(`reasoning_${reasoning.displayed}`)}`}
																aria-haspopup="menu"
																aria-expanded={reasoningMenuOpen}
																onKeyDown={(event: React.KeyboardEvent) => {
																	inputMenu.targetProps.onKeyDown();
																	if (event.key === "ArrowDown" || event.key === "ArrowUp") {
																		event.preventDefault();
																		setReasoningMenuOpen(true);
																	}
																}}
																style={DESKTOP_MENU_TRIGGER_STYLE}
															>
																<Text span size="xs">
																	{t(`reasoning_${reasoning.displayed}`)}
																</Text>
																<IconChevronDown size={13} aria-hidden style={{ flexShrink: 0 }} />
															</UnstyledButton>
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
												{narrator.isAskInPassing ? (
													<Tooltip label={t("askInPassing_readOnlyHint")}>
														<UnstyledButton
															type="button"
															disabled
															aria-label={`${t("askInPassing_readOnlyHint")} · ${t("perm_readOnly")}`}
															style={{ ...DESKTOP_MENU_TRIGGER_STYLE, opacity: 0.6 }}
														>
															<span style={{ display: "flex", flexShrink: 0 }} aria-hidden>
																{PERM_MODE_ICONS.readOnly ?? <IconShield size={14} />}
															</span>
															<Text span size="xs">
																{t("perm_readOnly")}
															</Text>
															<IconChevronDown size={13} aria-hidden style={{ flexShrink: 0 }} />
														</UnstyledButton>
													</Tooltip>
												) : (
													<Menu
														{...inputMenu.menuProps}
														position="top-end"
														opened={permissionMenuOpen}
														onChange={setPermissionMenuOpen}
													>
														<Menu.Target>
															<Tooltip label={t("permissionMode")} disabled={permissionMenuOpen}>
																<UnstyledButton
																	{...inputMenu.targetProps}
																	type="button"
																	data-permission-trigger="desktop"
																	aria-label={`${t("permissionMode")} · ${t(`perm_${narrator.permissionMode ?? "default"}`)}`}
																	aria-haspopup="menu"
																	aria-expanded={permissionMenuOpen}
																	onKeyDown={(event: React.KeyboardEvent) => {
																		inputMenu.targetProps.onKeyDown();
																		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
																			event.preventDefault();
																			setPermissionMenuOpen(true);
																		}
																	}}
																	style={DESKTOP_MENU_TRIGGER_STYLE}
																>
																	<span style={{ display: "flex", flexShrink: 0 }} aria-hidden>
																		{PERM_MODE_ICONS[narrator.permissionMode ?? "default"] ?? (
																			<IconShield size={14} />
																		)}
																	</span>
																	<Text span size="xs">
																		{t(`perm_${narrator.permissionMode ?? "default"}`)}
																	</Text>
																	<IconChevronDown
																		size={13}
																		aria-hidden
																		style={{ flexShrink: 0 }}
																	/>
																</UnstyledButton>
															</Tooltip>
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
												{promote.show && (
													<Tooltip label={t("promote_standalone_hint")}>
														<Button
															size="xs"
															variant="light"
															color="teal"
															loading={promote.pending}
															onClick={promote.onPromote}
															style={{ flexShrink: 0 }}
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
											{renderModelPicker("mobile")}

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
			{dialog && (
				<ModelMenuDialog
					dialog={dialog}
					onUseModel={selectModel}
					onSetAsDefaultModel={model.onSetAsDefaultModel}
					onSetAsSummaryModel={model.onSetAsSummaryModel}
					onClose={closeDialog}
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
