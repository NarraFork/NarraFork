import type { FastModeOverride, FastModeTier } from "@shared/fast-mode";
import type { ModelCard } from "@shared/model-catalog/card";
import type { RuntimeModelSummary } from "@shared/model-runtime";
import type { TFunction } from "i18next";
import type React from "react";
import { FOLLOW_PARENT_MODEL, type ModelOption } from "../../../lib/constants";
import type { Mutate, PendingMutate } from "./mutate";
import type { NarratorInteractionStatusBarProps } from "./NarratorInteractionStatusBar";
import type { DangerReflectionLevel } from "./reflection-types";
import { useFastModeControl } from "./use-fast-mode-control";
import { type ModelSelectionSettings, useModelSelection } from "./use-model-selection";
import { usePermissionModeControl } from "./use-permission-mode-control";

/**
 * Assembles the {@link NarratorInteractionStatusBar} props from raw inputs,
 * computing the model / reasoning / codex / fast-mode / permission control
 * sub-objects here (via the extracted control hooks) rather than in NarratorPanel.
 *
 * The panel used to build this ~130-line object inline and call four control
 * hooks solely to feed it; that logic now lives beside the status bar it drives.
 * Values that are bound to the panel's WS-subscription lifecycle (work indicator,
 * quota, queue, context indicator) are passed in pre-shaped, since they cannot be
 * derived without `useNarratorPanelWS`.
 */
export interface UseStatusBarPropsOptions {
	// ── Identity / layout ──
	narratorId: string;
	narrator: NarratorInteractionStatusBarProps["narrator"];
	ownsHorizontalSafeArea: boolean | undefined;
	borderTop: string | undefined;
	isWorkspacePreview: boolean;
	compact: boolean | undefined;
	isMobileViewport: boolean;
	t: TFunction<"narrator">;
	tt: (key: string) => string;

	// ── WS-bound pass-through groups (derived from useNarratorPanelWS) ──
	contextIndicator: React.ReactNode;
	viewers: NarratorInteractionStatusBarProps["viewers"];
	currentUser: NarratorInteractionStatusBarProps["currentUser"];
	workIndicator: NarratorInteractionStatusBarProps["workIndicator"];
	queue: NarratorInteractionStatusBarProps["queue"];
	quota: NarratorInteractionStatusBarProps["quota"];
	tasks: NarratorInteractionStatusBarProps["tasks"];
	terminal: NarratorInteractionStatusBarProps["terminal"];
	promote: NarratorInteractionStatusBarProps["promote"];
	relaxedPlan: NarratorInteractionStatusBarProps["relaxedPlan"];
	mobile: NarratorInteractionStatusBarProps["mobile"];

	// ── Model menu display inputs ──
	model: NarratorInteractionStatusBarProps["model"];

	// ── Inputs for the control hooks computed here ──
	// useResolvedModel result (resolvedModel stays in the panel; it feeds WS/NUG).
	resolvedModel: string;
	resolvedBareModel: string;
	resolvedModelOption: ModelOption | undefined;
	narratorReasoningEffort: string | null | undefined;
	settingsData: ModelSelectionSettings | undefined;
	modelCard?: ModelCard | null;
	modelSummary?: RuntimeModelSummary;
	reasoningEffortMutation: PendingMutate<{ id: string; reasoningEffort: string | null }>;
	updateSettingsMutation: {
		mutate: (data: Record<string, unknown>, options?: { onSuccess?: () => void }) => void;
		mutateAsync: (data: Record<string, unknown>) => Promise<unknown>;
	};

	// fast mode
	narratorFastModeOverride: FastModeOverride | null | undefined;
	effectiveFastModeTier: FastModeTier | null | undefined;
	effectiveFastMode: boolean | undefined;
	fastModeSource: string | undefined;
	isSubagent: boolean;
	fastModeDefault: boolean;
	fastModeUsesTapSettings: boolean;
	fastModeMutation: Mutate<{ id: string; fastModeOverride: FastModeOverride }>;
	updateUserPrefs: Mutate<{ fastModeDefault: boolean }>;

	// permission mode + reflection
	availablePermissionModes: string[];
	permissionModesUnavailableReason: string | undefined;
	permModeMutation: Mutate<{ id: string; permissionMode: string }>;
	hasPlanTrait: boolean;
	planModePending: boolean;
	planModeSupported: boolean;
	planModeUnsupportedReason: string | undefined;
	planReflectionSupported: boolean;
	dangerReflectionSupported: boolean;
	questionReflectionSupported: boolean;
	narratorPlanReflectionAutoApproveOverride: unknown;
	narratorDangerReflectionOverride: unknown;
	narratorQuestionReflectionOverride: unknown;
	planReflectionAutoApproveGlobal: boolean;
	dangerReflectionGlobal: boolean;
	questionReflectionGlobal: boolean;
	dangerReflectionGlobalLevel: DangerReflectionLevel;
	settingsLoaded: boolean;
	enterPlanModeMutation: Mutate<string>;
	exitPlanModeMutation: Mutate<string>;
	reflectionOverridesMutation: Mutate<{
		id: string;
		planReflectionAutoApproveOverride?: "inherit" | "on" | "off";
		dangerReflectionOverride?: "inherit" | "on" | "off" | "light" | "standard" | "strict";
		questionReflectionOverride?: "inherit" | "on" | "off";
	}>;
	confirm: (options: { message: React.ReactNode }) => Promise<boolean>;
	reflectionSettingsDisabled: boolean;
}

export function useStatusBarProps(
	options: UseStatusBarPropsOptions,
): NarratorInteractionStatusBarProps {
	const modelSelection = useModelSelection({
		narratorId: options.narratorId,
		resolvedModel: options.resolvedModel,
		resolvedBareModel: options.resolvedBareModel,
		resolvedModelOption: options.resolvedModelOption,
		narratorReasoningEffort: options.narratorReasoningEffort,
		// Only a following child inherits; a pinned child's inheritance is stale.
		inheritedReasoningEffort:
			options.narrator.model === FOLLOW_PARENT_MODEL
				? options.narrator.modelInheritance?.parentReasoningEffort
				: undefined,
		settingsData: options.settingsData,
		modelCard: options.modelCard,
		modelSummary: options.modelSummary,
		reasoningEffortMutation: options.reasoningEffortMutation,
		updateSettingsMutation: options.updateSettingsMutation,
	});

	const { renderFastModeControl } = useFastModeControl({
		fastModeTiers: modelSelection.fastModeTiers,
		effectiveFastModeTier: options.effectiveFastModeTier,
		narratorFastModeOverride: options.narratorFastModeOverride,
		effectiveFastMode: options.effectiveFastMode,
		fastModeSource: options.fastModeSource,
		isSubagent: options.isSubagent,
		fastModeDefault: options.fastModeDefault,
		fastModeUsesTapSettings: options.fastModeUsesTapSettings,
		onOverrideChange: (fastModeOverride) =>
			options.fastModeMutation.mutate({ id: options.narratorId, fastModeOverride }),
		updateUserPrefs: options.updateUserPrefs,
		t: options.t,
	});

	const permissionControl = usePermissionModeControl({
		narratorId: options.narratorId,
		narratorPlanReflectionAutoApproveOverride: options.narratorPlanReflectionAutoApproveOverride,
		narratorDangerReflectionOverride: options.narratorDangerReflectionOverride,
		narratorQuestionReflectionOverride: options.narratorQuestionReflectionOverride,
		hasPlanTrait: options.hasPlanTrait,
		planModeSupported: options.planModeSupported,
		planReflectionSupported: options.planReflectionSupported,
		dangerReflectionSupported: options.dangerReflectionSupported,
		questionReflectionSupported: options.questionReflectionSupported,
		planReflectionAutoApproveGlobal: options.planReflectionAutoApproveGlobal,
		dangerReflectionGlobal: options.dangerReflectionGlobal,
		dangerReflectionGlobalLevel: options.dangerReflectionGlobalLevel,
		questionReflectionGlobal: options.questionReflectionGlobal,
		settingsLoaded: options.settingsLoaded,
		enterPlanModeMutation: options.enterPlanModeMutation,
		exitPlanModeMutation: options.exitPlanModeMutation,
		reflectionOverridesMutation: options.reflectionOverridesMutation,
		updateSettingsMutation: options.updateSettingsMutation,
		confirm: options.confirm,
		t: options.t,
	});
	// "Set as default" changes the setting for the whole instance.
	const isAdmin = options.currentUser?.role === "admin";

	return {
		narratorId: options.narratorId,
		narrator: options.narrator,
		ownsHorizontalSafeArea: options.ownsHorizontalSafeArea,
		borderTop: options.borderTop,
		isWorkspacePreview: options.isWorkspacePreview,
		compact: options.compact,
		isMobileViewport: options.isMobileViewport,
		t: options.t,
		tt: options.tt,
		contextIndicator: options.contextIndicator,
		viewers: options.viewers,
		currentUser: options.currentUser,
		workIndicator: options.workIndicator,
		queue: options.queue,
		tasks: options.tasks,
		model: { ...options.model, summary: options.modelSummary },
		reasoning: {
			supported: modelSelection.supportsReasoningEffort,
			displayed: modelSelection.displayedReasoningEffort,
			options: modelSelection.reasoningEffortOptions,
			followsDefault: modelSelection.reasoningFollowsDefault,
			mutation: options.reasoningEffortMutation,
			onFollowDefault: modelSelection.handleFollowDefaultReasoning,
			onSetAsDefault: isAdmin ? modelSelection.handleSetReasoningAsDefault : undefined,
		},
		permission: {
			availableModes: options.availablePermissionModes,
			unavailableReason: options.permissionModesUnavailableReason,
			mutation: options.permModeMutation,
			hasPlanTrait: options.hasPlanTrait,
			togglePlanMode: permissionControl.togglePlanMode,
			planModePending: options.planModePending,
			planModeSupported: options.planModeSupported,
			planModeUnsupportedReason: options.planModeUnsupportedReason,
			planReflection: {
				supported: options.planReflectionSupported,
				override: permissionControl.planReflectionAutoApproveOverride,
				effective: permissionControl.planReflectionAutoApproveEffective,
				global: options.planReflectionAutoApproveGlobal,
				onChange: permissionControl.handlePlanReflectionAutoApproveOverride,
				onFollowDefault: permissionControl.handleFollowDefaultPlanReflection,
				onSetAsDefault: isAdmin ? permissionControl.handleSetPlanReflectionAsDefault : undefined,
			},
			questionReflection: {
				supported: options.questionReflectionSupported,
				override: permissionControl.questionReflectionOverride,
				effective: permissionControl.questionReflectionEffective,
				global: options.questionReflectionGlobal,
				onChange: permissionControl.handleQuestionReflectionOverride,
				onFollowDefault: permissionControl.handleFollowDefaultQuestionReflection,
				onSetAsDefault: isAdmin
					? permissionControl.handleSetQuestionReflectionAsDefault
					: undefined,
			},
			dangerReflection: {
				supported: options.dangerReflectionSupported,
				override: permissionControl.dangerReflectionOverride,
				effectiveLevel: permissionControl.dangerReflectionEffectiveLevel,
				globalLevel: options.dangerReflectionGlobalLevel,
				onChange: permissionControl.handleDangerReflectionOverride,
				onFollowDefault: permissionControl.handleFollowDefaultDangerReflection,
				onSetAsDefault: isAdmin ? permissionControl.handleSetDangerReflectionAsDefault : undefined,
			},
			reflectionSettingsDisabled: options.reflectionSettingsDisabled,
		},
		codexControls: {
			supportsCodexControls: modelSelection.fastModeTiers.length > 0,
			isBuiltInCodexModel: modelSelection.isBuiltInCodexModel,
			renderFastModeControl,
		},
		quota: options.quota,
		relaxedPlan: options.relaxedPlan,
		terminal: options.terminal,
		promote: options.promote,
		mobile: options.mobile,
	};
}
